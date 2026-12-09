/**
 * The research run: scope, optionally draft, research in supervisor rounds, write, done.
 *
 * Port of the phase sequence of Deep Dog 2 `deep_research/integration.py` L331-402 (`run_research`),
 * `research_agent_scope.py` L78-185 (brief and draft) and `multi_agent_supervisor.py` L869-1023
 * (`write_final_report`) at commit `fc7981a`. Every model call goes through `deps.model`, every delegated task
 * through `deps.worker`, every instant through `deps.now()`. The engine emits `run_started` through
 * `run_resumed`; `run_interrupted` belongs to the host, which is the only party that can see a process die.
 */

import type { ResearchConfig } from "./config.js";
import { buildFinalRegistry, finalizeCitations } from "./citations.js";
import { RunCancelled, RunContext, hasFindings } from "./context.js";
import { parseBrief } from "./parse.js";
import { BRIEF_RETRY_NUDGE, buildBriefPrompt } from "./prompts/brief.js";
import { DEFAULT_TARGET_LANGUAGE } from "./prompts/common.js";
import { buildDraftPrompt } from "./prompts/draft.js";
import { WRITER_RETRY_NUDGE, buildWriterPrompt } from "./prompts/writer.js";
import { runSupervisorLoop, type LoopExit } from "./supervisor.js";
import {
  ResearchFailure,
  ZERO_USAGE,
  type ResearchDeps,
  type ResearchInput,
  type ResearchOutcome,
  type ResearchPhase,
  type ResearchRunState,
} from "./types.js";

/** Refusal signatures for the short-output writer check (upstream `config.looks_like_refusal`, English markers). */
const REFUSAL_MARKERS = [
  "rejected because",
  "considered high risk",
  "content filter",
  "content policy",
  "cannot",
  "i can't",
  "unable to",
  "refuse",
];

/** Lenient check: very short output that reads like a content-filter refusal. */
export function looksLikeRefusal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 200) return false;
  const lowered = trimmed.toLowerCase().replace(/’/g, "'");
  return REFUSAL_MARKERS.some((marker) => lowered.includes(marker));
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** A fresh state for a new run; every field is JSON so it can be checkpointed as is. */
export function createRunState(input: ResearchInput, config: ResearchConfig, nowMs: number): ResearchRunState {
  return {
    version: 1,
    runId: input.runId,
    question: input.question,
    config,
    phase: "scoping",
    brief: null,
    inputLanguage: null,
    targetLanguage: null,
    draft: null,
    rounds: [],
    registry: [],
    curated: [],
    notes: [],
    consecutiveFailures: 0,
    aborted: false,
    abortReason: null,
    usage: { ...ZERO_USAGE },
    startedAt: iso(nowMs),
    pausedMs: 0,
    lastActiveAt: iso(nowMs),
    researchDeadlineAt: iso(nowMs + config.windowMaxMinutes * 60_000),
    nextAgentId: 1,
    eventSeq: 0,
  };
}

const PHASES: readonly string[] = ["scoping", "drafting", "researching", "writing", "done"];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);
const isDate = (value: unknown): boolean => typeof value === "string" && Number.isFinite(Date.parse(value));

/**
 * What is wrong with a stored state, as a short phrase naming the first thing found, or null when the engine can
 * go on from it. The store only vouches for the outer shape (version one, its four lists); the engine reads far
 * more of it (every round, delegation and result, the token counts, the dates), and a state damaged inside
 * would otherwise throw somewhere in the middle of the run.
 */
export function researchRunStateDamage(saved: unknown): string | null {
  if (!isObject(saved)) return "it is not an object";
  if (saved["version"] !== 1) return "its version is not 1";
  if (typeof saved["runId"] !== "string") return "it has no run id";
  if (typeof saved["question"] !== "string") return "its question is not text";
  if (!isObject(saved["config"])) return "its settings are missing";
  if (typeof saved["phase"] !== "string" || !PHASES.includes(saved["phase"])) return "its phase is not one the engine knows";
  if (!isDate(saved["startedAt"])) return "its start is not a date";
  if (!isDate(saved["researchDeadlineAt"])) return "its research deadline is not a date";
  if (!isCount(saved["nextAgentId"])) return "its agent counter is missing";
  if (!isCount(saved["consecutiveFailures"])) return "its failure counter is missing";
  const usage = saved["usage"];
  if (usage !== undefined && usage !== null) {
    if (!isObject(usage) || !["inputTokens", "outputTokens", "cachedInputTokens", "totalTokens"].every((key) => isCount(usage[key]))) {
      return "its token counts are not numbers";
    }
  }
  for (const key of ["rounds", "registry", "curated", "notes"] as const) {
    if (!Array.isArray(saved[key])) return `its ${key} are not a list`;
  }
  if (!(saved["notes"] as unknown[]).every((note) => typeof note === "string")) return "a note is not text";
  for (const key of ["registry", "curated"] as const) {
    if (!(saved[key] as unknown[]).every((entry) => isObject(entry) && typeof entry["url"] === "string")) return `an entry of its ${key} is not a source`;
  }
  for (const [index, round] of (saved["rounds"] as unknown[]).entries()) {
    const where = `round ${index + 1}`;
    if (!isObject(round)) return `${where} is not an object`;
    if (!isCount(round["round"])) return `${where} has no number`;
    if (typeof round["reflection"] !== "string") return `${where} has no reflection`;
    if (round["endedAt"] !== null && typeof round["endedAt"] !== "string") return `${where} has no end`;
    if (!Array.isArray(round["delegations"])) return `${where} has no delegations list`;
    if (!round["delegations"].every((d) => isObject(d) && isCount(d["agentId"]) && typeof d["topic"] === "string")) return `a delegation of ${where} is damaged`;
    if (!Array.isArray(round["results"])) return `${where} has no results list`;
    if (!round["results"].every((r) => isObject(r) && isCount(r["agentId"]) && typeof r["status"] === "string" && isCount(r["findingsChars"]) && isCount(r["savedCount"]))) {
      return `a result of ${where} is damaged`;
    }
  }
  return null;
}

/** A resumable copy of a checkpointed state: unfinished last round dropped, missing fields defaulted. */
function restoreState(saved: ResearchRunState): ResearchRunState {
  const state: ResearchRunState = JSON.parse(JSON.stringify(saved));
  state.eventSeq = typeof state.eventSeq === "number" ? state.eventSeq : 0;
  state.resumes = (typeof state.resumes === "number" && Number.isFinite(state.resumes) ? state.resumes : 0) + 1;
  state.pausedMs = typeof state.pausedMs === "number" && Number.isFinite(state.pausedMs) && state.pausedMs >= 0 ? state.pausedMs : 0;
  state.usage = state.usage ?? { ...ZERO_USAGE };
  state.notes = state.notes ?? [];
  state.registry = state.registry ?? [];
  state.curated = state.curated ?? [];
  state.rounds = state.rounds ?? [];
  const last = state.rounds[state.rounds.length - 1];
  if (last && last.endedAt === null) state.rounds.pop();
  if (state.phase === "done") state.phase = "writing";
  return state;
}

async function setPhase(ctx: RunContext, phase: ResearchPhase): Promise<void> {
  ctx.state.phase = phase;
  await ctx.checkpoint();
}

async function scope(ctx: RunContext): Promise<void> {
  const { state } = ctx;
  ctx.emit("scope_started", {});
  const prompt = buildBriefPrompt({ question: state.question, nowMs: ctx.now() });
  let brief: { researchBrief: string; inputLanguage: string | null; targetLanguage: string | null } | null = null;
  try {
    const first = parseBrief(await ctx.complete("brief", prompt));
    if (first.ok) {
      brief = first.value;
    } else {
      ctx.log(`brief rejected (${first.reason}); retrying with a nudge`);
      const second = parseBrief(await ctx.complete("brief", `${prompt}\n\n${BRIEF_RETRY_NUDGE}`));
      if (second.ok) brief = second.value;
      else ctx.log(`brief rejected again (${second.reason}); using the question as the brief`);
    }
  } catch (error) {
    // One attempt for transport trouble: anything short of fatal falls back to the question itself.
    if (error instanceof RunCancelled || (error instanceof ResearchFailure && error.fatal)) throw error;
    ctx.log(`brief call failed (${error instanceof Error ? error.message : String(error)}); using the question as the brief`);
  }
  state.brief = brief?.researchBrief ?? state.question;
  state.inputLanguage = brief?.inputLanguage ?? null;
  state.targetLanguage = brief?.targetLanguage ?? brief?.inputLanguage ?? DEFAULT_TARGET_LANGUAGE;
  ctx.emit("scope_completed", {
    briefChars: state.brief.length,
    inputLanguage: state.inputLanguage,
    targetLanguage: state.targetLanguage,
    fallback: brief === null,
  });
}

async function draft(ctx: RunContext): Promise<void> {
  const { state } = ctx;
  ctx.emit("draft_started", {});
  try {
    const prompt = buildDraftPrompt({
      brief: state.brief ?? state.question,
      targetLanguage: state.targetLanguage ?? DEFAULT_TARGET_LANGUAGE,
      nowMs: ctx.now(),
    });
    const text = await ctx.complete("draft", prompt);
    state.draft = text.trim() || null;
  } catch (error) {
    // The draft is a scaffold, never evidence; research goes on without it unless the failure is fatal.
    if (error instanceof RunCancelled || (error instanceof ResearchFailure && error.fatal)) throw error;
    ctx.log(`draft call failed (${error instanceof Error ? error.message : String(error)}); continuing without a draft`);
    state.draft = null;
  }
  ctx.emit("draft_completed", { chars: state.draft?.length ?? 0, fallback: state.draft === null });
}

/**
 * Decision D17: how a run ends when its report was written but no source could be cited. `partial` says the report
 * stands on findings with nothing to check them against; `completed` would not. Flip it here and nowhere else.
 */
export const ZERO_CITABLE_STATUS: "completed" | "partial" = "partial";

type WriteResult = { ok: true; report: string; citable: number } | { ok: false; error: string };

/**
 * Two attempts with upstream's rejection rules, then the deterministic citation pass. A rejected answer gets the
 * second attempt with a nudge and so does a transport failure worth retrying; a failure that would not change on
 * a second call (an `invalid_output`, say) ends the attempts at once.
 */
async function write(ctx: RunContext, salvage: boolean): Promise<WriteResult> {
  const { state } = ctx;
  const registry = buildFinalRegistry(state.registry, state.curated);
  ctx.emit("report_started", { sources: registry.length, salvage });
  const lastReflection = [...state.rounds].reverse().find((round) => round.reflection.trim())?.reflection ?? null;
  const prompt = buildWriterPrompt({
    question: state.question,
    brief: state.brief ?? state.question,
    draft: state.draft,
    notes: state.notes,
    lastReflection,
    registry,
    targetLanguage: state.targetLanguage ?? DEFAULT_TARGET_LANGUAGE,
    nowMs: ctx.now(),
    salvage,
  });
  const draftText = (state.draft ?? "").trim();
  const invalidReason = (text: string): string | null => {
    if (!text.trim()) return "empty report";
    if (draftText && text.trim() === draftText) return "report is identical to the initial draft";
    if (looksLikeRefusal(text)) return "content-filter refusal";
    return null;
  };
  let lastReason = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let text: string;
    try {
      text = await ctx.complete("writer", attempt === 1 ? prompt : `${prompt}\n\n${WRITER_RETRY_NUDGE}`);
    } catch (error) {
      if (error instanceof ResearchFailure && error.retryable) {
        lastReason = `${error.kind}: ${error.message}`;
        ctx.log(`writer attempt ${attempt} failed (${lastReason})`);
        continue;
      }
      if (error instanceof ResearchFailure) return { ok: false, error: `Final report generation failed: ${error.kind}: ${error.message}` };
      throw error;
    }
    let reason = invalidReason(text);
    if (reason === null) {
      const finalized = finalizeCitations(text, registry);
      reason = invalidReason(finalized.report);
      if (reason === null) {
        ctx.emit("citations_validated", {
          cited: finalized.cited.length,
          unknown: finalized.unknownCodes.length,
          sources: registry.length,
          reportChars: finalized.report.length,
          attempt,
        });
        return { ok: true, report: finalized.report, citable: finalized.cited.length };
      }
      reason = `after citation cleanup: ${reason}`;
    }
    lastReason = reason;
    ctx.log(`writer attempt ${attempt} rejected (${reason})`);
  }
  return { ok: false, error: `Final report generation failed after two attempts: ${lastReason}` };
}

function whatExists(state: ResearchRunState): string {
  const notes = state.rounds.reduce((n, round) => n + round.results.filter((r) => r.status === "completed").length, 0);
  const citable = state.registry.filter((entry) => entry.verified).length;
  return `Collected: ${state.draft ? "a draft" : "no draft"}, ${notes} worker note(s), ${citable} citable source(s).`;
}

async function finish(ctx: RunContext, outcome: ResearchOutcome): Promise<ResearchOutcome> {
  ctx.state.phase = "done";
  await ctx.checkpoint();
  const elapsedMinutes = Math.round(ctx.elapsedMinutes() * 100) / 100;
  const rounds = ctx.state.rounds.length;
  if (outcome.status === "completed" || outcome.status === "partial") {
    const reportChars = outcome.report?.length ?? 0;
    ctx.emit("run_completed", { status: outcome.status, reportChars, failure: outcome.failure, elapsedMinutes, rounds });
  } else if (outcome.status === "failed") {
    ctx.emit("run_failed", { reason: outcome.failure, elapsedMinutes, rounds });
  }
  return outcome;
}

/** Writes after the loop ended and turns the result into an outcome. */
async function writeAndFinish(ctx: RunContext, salvage: boolean, why: string | null): Promise<ResearchOutcome> {
  const { state } = ctx;
  const written = await write(ctx, salvage);
  if (written.ok) {
    // A report with nothing citable behind it is recorded as such on the run; the report itself is left as written.
    // A resumed run that now cites a source drops a flag its earlier writing left.
    if (written.citable === 0) state.noCitableSources = true;
    else delete state.noCitableSources;
    if (salvage) return finish(ctx, { status: "partial", report: written.report, state, failure: why });
    if (written.citable === 0) return finish(ctx, { status: ZERO_CITABLE_STATUS, report: written.report, state, failure: null });
    return finish(ctx, { status: "completed", report: written.report, state, failure: null });
  }
  if (state.draft || hasFindings(state)) {
    return finish(ctx, { status: "partial", report: null, state, failure: `${written.error} ${whatExists(state)}` });
  }
  return finish(ctx, { status: "failed", report: null, state, failure: written.error });
}

async function cancel(ctx: RunContext): Promise<ResearchOutcome> {
  const { state, input } = ctx;
  const elapsedMinutes = Math.round(ctx.elapsedMinutes() * 100) / 100;
  // A user who stops and asks for a report gets one whenever anything was found: the time fraction that gates
  // an automatic salvage (upstream's rule for an aborted loop) does not apply to an explicit request.
  const salvage = input.stopWritesReport === true && hasFindings(state);
  const reason = salvage ? "cancelled; writing a salvage report" : "cancelled";
  ctx.emit("run_cancelled", { reason, elapsedMinutes, rounds: state.rounds.length });
  if (!salvage) {
    state.phase = "done";
    await ctx.checkpoint();
    return { status: "cancelled", report: null, state, failure: "cancelled" };
  }
  // The run's signal has fired, so the salvage write gets its own; the writer timeout bounds it, and the host's
  // `hardStop` (a second stop, or a shutdown) ends it early when one is given.
  const salvageSignal = new AbortController().signal;
  ctx.writeSignal = ctx.deps.hardStop ? AbortSignal.any([ctx.deps.hardStop, salvageSignal]) : salvageSignal;
  // Recorded before the checkpoint, as the loop's own exit is: a run continued from this state writes a salvage report.
  state.loopExit = { salvage: true, reason: "cancelled; report written from the findings collected so far" };
  state.phase = "writing";
  await ctx.checkpoint();
  try {
    return await writeAndFinish(ctx, true, "cancelled; report written from the findings collected so far");
  } catch (error) {
    if (error instanceof RunCancelled) {
      // A dependency refused the salvage write as cancelled; there is nothing left to try.
      return finish(ctx, { status: "cancelled", report: null, state, failure: "cancelled" });
    }
    if (error instanceof ResearchFailure) {
      const failure = `cancelled; salvage report failed: ${error.message}. ${whatExists(state)}`;
      return finish(ctx, { status: "partial", report: null, state, failure });
    }
    throw error;
  }
}

/**
 * Runs one research job from question to cited report. Resolves with an outcome in every case but a thrown
 * programming error: cancellation, budget exhaustion and model trouble all come back as a status.
 * `resumeFrom` continues a checkpointed run at the start of its next supervisor round; its own config and question
 * are used, and `config` is ignored. A checkpoint whose last round has `endedAt: null` loses that round.
 */
export async function runResearch(
  input: ResearchInput,
  config: ResearchConfig,
  deps: ResearchDeps,
  signal: AbortSignal,
  resumeFrom?: ResearchRunState,
): Promise<ResearchOutcome> {
  const damage = resumeFrom ? researchRunStateDamage(resumeFrom) : null;
  if (resumeFrom && damage) {
    // Nothing is written over it and no model is asked: the run ends with the reason, for whoever reads it to see.
    const failure = `The saved state of this run is damaged (${damage}), so it cannot be continued.`;
    const last = (resumeFrom as { eventSeq?: unknown }).eventSeq;
    deps.events.emit({
      type: "run_failed",
      runId: input.runId,
      seq: typeof last === "number" && Number.isFinite(last) ? last + 1 : 1,
      at: iso(deps.now()),
      phase: null,
      round: null,
      agentId: null,
      payload: { reason: failure },
    });
    return { status: "failed", report: null, state: resumeFrom, failure };
  }
  const state = resumeFrom ? restoreState(resumeFrom) : createRunState(input, config, deps.now());
  if (resumeFrom) {
    const anchor =
      resumeFrom.lastActiveAt ??
      resumeFrom.rounds.at(-1)?.endedAt ??
      resumeFrom.rounds.at(-1)?.startedAt ??
      resumeFrom.startedAt;
    const anchorMs = Date.parse(anchor);
    if (Number.isFinite(anchorMs)) {
      state.pausedMs = (state.pausedMs ?? 0) + Math.max(0, deps.now() - anchorMs);
    }
    state.lastActiveAt = iso(deps.now());
    const startedMs = Date.parse(state.startedAt);
    if (Number.isFinite(startedMs)) {
      state.researchDeadlineAt = iso(startedMs + (state.pausedMs ?? 0) + state.config.windowMaxMinutes * 60_000);
    }
  }
  const ctx = new RunContext(state, deps, input, signal);
  try {
    if (resumeFrom) {
      const droppedRound = resumeFrom.rounds.length !== state.rounds.length;
      ctx.emit("run_resumed", { phase: state.phase, rounds: state.rounds.length, droppedRound });
    } else {
      ctx.emit("run_started", {
        questionChars: state.question.length,
        windowMinMinutes: config.windowMinMinutes,
        windowMaxMinutes: config.windowMaxMinutes,
        maxRounds: config.maxRounds,
        maxParallel: config.maxParallel,
        draftFirst: config.draftFirst,
      });
      await ctx.checkpoint();
    }

    if (state.phase === "scoping") {
      ctx.checkCancelled();
      await scope(ctx);
      await setPhase(ctx, state.config.draftFirst ? "drafting" : "researching");
    }
    if (state.phase === "drafting") {
      ctx.checkCancelled();
      if (state.config.draftFirst) await draft(ctx);
      await setPhase(ctx, "researching");
    }

    let loopExit: LoopExit | null = null;
    if (state.phase === "researching") {
      ctx.checkCancelled();
      loopExit = await runSupervisorLoop(ctx);
      if (loopExit.kind === "aborted") {
        return await finish(ctx, { status: "failed", report: null, state, failure: loopExit.reason });
      }
      // Recorded before the phase checkpoint, so a run resumed at the writing phase still ends `partial` when
      // the loop ended in a salvage rather than a finished round.
      state.loopExit = { salvage: loopExit.salvage, reason: loopExit.reason };
      await setPhase(ctx, "writing");
    }

    ctx.checkCancelled();
    // A resumed run has no loop exit of its own and takes the one its checkpoint recorded.
    const exit = loopExit ?? state.loopExit ?? null;
    return await writeAndFinish(ctx, exit?.salvage ?? false, exit?.reason ?? null);
  } catch (error) {
    if (error instanceof RunCancelled) return cancel(ctx);
    if (error instanceof ResearchFailure) {
      return finish(ctx, { status: "failed", report: null, state, failure: `${error.kind}: ${error.message}` });
    }
    throw error;
  }
}
