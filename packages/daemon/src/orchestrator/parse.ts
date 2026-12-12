import { computeSemanticDigest, extractFileReferencesFromText } from "./resilience.js";
import type { ProviderIsolationTier } from "../providers/types.js";
import type {
  CompiledExecutorSpec,
  ExecutorMode,
  OrchestratorArtifact,
  OrchestratorCertaintyMetrics,
  OrchestratorHypothesis,
  OrchestratorMissionItem,
  OrchestratorWaveDecision,
  OrchestratorWorkspaceAccess,
  PlannedDispatch,
  VerificationVerdict,
} from "./types.js";
import type { HarborVerificationSummary, TaintTag } from "./txnTypes.js";

/** Strict JSON Schema for structured independent verification verdicts (`outputSchema` / `--json-schema`). */
export const ORCHESTRATOR_VERDICT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "rationale", "keyFindings", "counterexamples", "confidence"],
  properties: {
    verdict: { type: "string", enum: ["verified", "issues-found", "contradicted"] },
    rationale: { type: "string" },
    keyFindings: { type: "array", items: { type: "string" } },
    counterexamples: { type: "array", items: { type: "string" } },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
  },
} as const;

export const ORCHESTRATOR_WAVE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "action",
    "waveGoal",
    "thought",
    "dispatches",
    "synthesisGuidance",
    "convergenceAssessment",
    "missionChecklist",
    "hypotheses",
  ],
  properties: {
    action: {
      type: "string",
      enum: ["dispatch", "verify", "refine", "debate", "repair", "hedge", "restart", "synthesize"],
    },
    waveGoal: { type: "string" },
    thought: { type: "string" },
    dispatches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "agentKey",
          "taskTitle",
          "instructions",
          "mode",
          "dependsOnArtifacts",
          "verifyArtifactId",
          "expectedOutput",
          "perspective",
          "premiseIds",
          "correlationGroup",
          "supersedesArtifactId",
          "hedgeForArtifactId",
        ],
        properties: {
          agentKey: { type: "string" },
          taskTitle: { type: "string" },
          instructions: { type: "string" },
          mode: { type: "string", enum: ["workspace-write", "read-only", "pure-inference", "visual"] },
          dependsOnArtifacts: { type: "array", items: { type: "string" } },
          verifyArtifactId: { type: ["string", "null"] },
          expectedOutput: { type: ["string", "null"] },
          perspective: { type: ["string", "null"] },
          premiseIds: { type: "array", items: { type: "string" } },
          correlationGroup: { type: ["string", "null"] },
          supersedesArtifactId: { type: ["string", "null"] },
          hedgeForArtifactId: { type: ["string", "null"] },
        },
      },
    },
    synthesisGuidance: { type: ["string", "null"] },
    convergenceAssessment: { type: ["string", "null"] },
    missionChecklist: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "label", "status", "evidenceArtifactIds"],
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          status: { type: "string", enum: ["pending", "in-progress", "verified", "blocked"] },
          evidenceArtifactIds: { type: "array", items: { type: "string" } },
        },
      },
    },
    hypotheses: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "statement", "status", "supportingArtifacts", "challengingArtifacts"],
        properties: {
          id: { type: "string" },
          statement: { type: "string" },
          status: { type: "string", enum: ["proposed", "corroborated", "contested", "falsified"] },
          supportingArtifacts: { type: "array", items: { type: "string" } },
          challengingArtifacts: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
} as const;

export function buildOrchestratorWaveJsonSchema(
  executors: readonly Pick<CompiledExecutorSpec, "agentKey">[],
): Record<string, unknown> {
  const keys = [...new Set(executors.map((e) => e.agentKey.trim()).filter(Boolean))];
  const base = ORCHESTRATOR_WAVE_JSON_SCHEMA;
  return {
    ...base,
    required: [...base.required],
    properties: {
      ...base.properties,
      dispatches: {
        ...base.properties.dispatches,
        items: {
          ...base.properties.dispatches.items,
          required: [...base.properties.dispatches.items.required],
          properties: {
            ...base.properties.dispatches.items.properties,
            agentKey: keys.length > 0 ? { type: "string", enum: keys } : { type: "string" },
          },
        },
      },
    },
  };
}

/**
 * Shared predicate determining whether `verifierAgentKey` independently verifies an artifact
 * authored by `targetAgentKey`:
 * - When fewer than 2 non-visual executors exist on the team, preserves single-executor self-audit
 *   only when `allowSingleExecutorSelfAudit` is true (never claiming cross-model audit tags/boosts).
 * - When 2+ non-visual executors exist, ALWAYS forbids self-verification (`verifierAgentKey === targetAgentKey`).
 * - When 2+ distinct non-visual families exist and `requireCrossFamily !== false`, requires a
 *   cross-family verifier whenever a cross-family non-visual peer exists for the target.
 */
export function isIndependentVerification(params: {
  verifierAgentKey: string;
  targetAgentKey: string;
  executors?: readonly CompiledExecutorSpec[];
  allowSingleExecutorSelfAudit?: boolean;
  requireCrossFamily?: boolean;
  unavailableAgentKeys?: ReadonlySet<string>;
}): boolean {
  const executors = params.executors ?? [];
  const nonVisual = executors.filter((e) => e.profile.tier !== "visual" && e.executionMode !== "visual");
  if (executors.length > 0 && nonVisual.length < 2) {
    return params.allowSingleExecutorSelfAudit !== false;
  }
  if (params.verifierAgentKey === params.targetAgentKey) {
    return false;
  }
  if (params.requireCrossFamily !== false && nonVisual.length >= 2) {
    const verifier = nonVisual.find((e) => e.agentKey === params.verifierAgentKey);
    const target = nonVisual.find((e) => e.agentKey === params.targetAgentKey);
    if (verifier && target) {
      const hasCrossFamilyPeer = nonVisual.some(
        (e) =>
          e.agentKey !== target.agentKey &&
          e.profile.family !== target.profile.family &&
          !(params.unavailableAgentKeys?.has(e.agentKey)),
      );
      if (hasCrossFamilyPeer && verifier.profile.family === target.profile.family) {
        return false;
      }
    }
  }
  return true;
}

export function stripThinkBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, "")
    .replace(/<(?:think|\|channel>thought)[\s\S]*$/gi, "")
    .replace(/<\/think>|<channel\|>/gi, "")
    .trim();
}

function extractAllBalancedJson(text: string): string[] {
  const results: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("{", cursor);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end >= start) {
      results.push(text.slice(start, end + 1));
      cursor = end + 1;
    } else {
      cursor = start + 1;
    }
  }
  return results;
}

function sanitizeJsonCandidate(cand: string): string {
  // Strip trailing commas and standalone // comments safely outside string literals.
  let out = "";
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < cand.length; i += 1) {
    const ch = cand[i]!;
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && cand[i + 1] === "/") {
      const nl = cand.indexOf("\n", i + 2);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripThinkBlocks(raw);
  const candidates: string[] = [];

  // 1. Fenced JSON blocks (prefer the last one in case of prose preamble)
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  const fenced: string[] = [];
  while ((match = fenceRe.exec(cleaned)) !== null) {
    if (match[1]?.trim()) fenced.push(match[1].trim());
  }
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    candidates.push(fenced[i]!);
  }
  candidates.push(cleaned);
  // 2. All balanced JSON objects in reverse order (last valid decision object wins over earlier tool/prose snippets)
  const allBalanced = extractAllBalancedJson(cleaned);
  for (let i = allBalanced.length - 1; i >= 0; i -= 1) {
    candidates.push(allBalanced[i]!);
  }

  let fallbackObj: Record<string, unknown> | null = null;
  for (const cand of candidates) {
    const attempts = [cand, sanitizeJsonCandidate(cand)];
    for (const attempt of attempts) {
      try {
        const parsed = JSON.parse(attempt) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec["action"] === "string" || Array.isArray(rec["dispatches"])) {
            return rec;
          }
          if (!fallbackObj) fallbackObj = rec;
        }
      } catch {
        // Try next candidate
      }
    }
  }
  return fallbackObj;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasTokenBoundaryMatch(haystack: string, needle: string): boolean {
  if (!needle) return false;
  // Guard both alphanumeric/dash/underscore boundaries and dot-separated version suffixes
  // so e.g. "gpt-5" never falsely matches "gpt-5.4-turbo" and "MEDGEMMA" never matches "MEDGEMMA-2".
  const re = new RegExp(
    `(?:^|[^a-z0-9_-])(?<![a-z0-9]\\.)${escapeRegExp(needle)}(?=$|[^a-z0-9_-])(?!\\.[a-z0-9])`,
    "i",
  );
  return re.test(haystack);
}

function resolveExecutor(
  rawKey: string,
  executors: readonly CompiledExecutorSpec[],
  usedWaveKeys?: ReadonlySet<string>,
): CompiledExecutorSpec | null {
  const norm = rawKey.trim().toLowerCase();
  if (!norm) return null;

  const pickUnusedFirst = (matches: readonly CompiledExecutorSpec[]): CompiledExecutorSpec | null => {
    if (matches.length === 0) return null;
    if (usedWaveKeys && matches.length > 1) {
      const unused = matches.find((e) => !usedWaveKeys.has(e.agentKey));
      if (unused) return unused;
    }
    return matches[0] ?? null;
  };

  // 1. Exact agentKey match
  const exactKey = executors.find((e) => e.agentKey.toLowerCase() === norm);
  if (exactKey) return exactKey;

  // 2. Explicit exec_N / agentKey boundary token match (sorted by descending key length so exec_10 beats exec_1)
  const keysByDescLen = [...executors].sort((a, b) => b.agentKey.length - a.agentKey.length);
  for (const ex of keysByDescLen) {
    if (hasTokenBoundaryMatch(norm, ex.agentKey.toLowerCase())) {
      return ex;
    }
  }

  // 3. Exact callsign match — unless rawKey also matches a duplicated modelId whose callsign-matched
  //    peer was already used in this wave, in which case disambiguate to an unused peer sharing that modelId.
  const exactCallsign = executors.find((e) => e.callsign.toLowerCase() === norm);
  const exactModelMatches = executors.filter((e) => e.modelId.toLowerCase() === norm);
  if (exactCallsign) {
    if (exactModelMatches.length > 1 && usedWaveKeys?.has(exactCallsign.agentKey)) {
      const unusedPeer = exactModelMatches.find((e) => !usedWaveKeys.has(e.agentKey));
      if (unusedPeer) return unusedPeer;
    }
    return exactCallsign;
  }

  // 4. Exact modelId or displayLabel match, disambiguating duplicate modelIds across unused wave keys
  const pickedModel = pickUnusedFirst(exactModelMatches);
  if (pickedModel) return pickedModel;

  const exactLabelMatches = executors.filter((e) => e.displayLabel.toLowerCase() === norm);
  const pickedLabel = pickUnusedFirst(exactLabelMatches);
  if (pickedLabel) return pickedLabel;

  // 5. Fallback boundary-checked match in strict specificity order:
  //    (a) Unique callsign tokens first (descending length so "MEDGEMMA-2" always beats "MEDGEMMA"
  //        and never loses to a longer shared displayLabel in e.g. "MedGemma 26B (MEDGEMMA-2)"),
  //    (b) modelId tokens (descending length, preferring unused wave keys for duplicate modelIds),
  //    (c) displayLabel tokens (descending length, preferring unused wave keys).
  const matchTier = (
    extractToken: (ex: CompiledExecutorSpec) => string,
    allowDuplicateModelDisambig: boolean,
  ): CompiledExecutorSpec | null => {
    const tierCandidates = executors
      .map((ex) => ({ ex, token: extractToken(ex).trim().toLowerCase() }))
      .filter((c) => c.token.length > 0)
      .sort((a, b) => {
        if (b.token.length !== a.token.length) return b.token.length - a.token.length;
        if (usedWaveKeys) {
          const aUsed = usedWaveKeys.has(a.ex.agentKey) ? 1 : 0;
          const bUsed = usedWaveKeys.has(b.ex.agentKey) ? 1 : 0;
          if (aUsed !== bUsed) return aUsed - bUsed;
        }
        return 0;
      });
    for (const cand of tierCandidates) {
      if (!hasTokenBoundaryMatch(norm, cand.token)) continue;
      if (
        allowDuplicateModelDisambig &&
        usedWaveKeys?.has(cand.ex.agentKey) &&
        cand.token === cand.ex.modelId.trim().toLowerCase()
      ) {
        const sameModelPeers = executors.filter(
          (e) => e.modelId.trim().toLowerCase() === cand.token,
        );
        if (sameModelPeers.length > 1) {
          const unusedPeer = sameModelPeers.find((e) => !usedWaveKeys.has(e.agentKey));
          if (unusedPeer) return unusedPeer;
        }
      }
      return cand.ex;
    }
    return null;
  };

  return (
    matchTier((e) => e.callsign, true) ??
    matchTier((e) => e.modelId, true) ??
    matchTier((e) => e.displayLabel, false) ??
    null
  );
}

const MODE_PRIVILEGE_RANK: Readonly<Record<Exclude<ExecutorMode, "visual">, number>> = {
  "pure-inference": 0,
  "read-only": 1,
  "workspace-write": 2,
};

function enforceModeForExecutor(
  requested: unknown,
  executor: CompiledExecutorSpec,
  workspaceAccess: OrchestratorWorkspaceAccess,
): ExecutorMode {
  if (executor.profile.tier === "visual" || executor.executionMode === "visual") {
    return "visual";
  }
  if (!executor.profile.supportsTools || executor.executionMode === "pure-inference") {
    return "pure-inference";
  }
  const parsed: ExecutorMode =
    requested === "workspace-write" || requested === "read-only" || requested === "pure-inference" || requested === "visual"
      ? requested
      : executor.executionMode;
  if (parsed === "visual") {
    return executor.profile.visualCapabilities.length > 0 ? "visual" : "read-only";
  }
  // Never let the Lead LLM escalate an executor beyond the user-configured mode ceiling.
  const ceiling = executor.executionMode;
  const clamped =
    MODE_PRIVILEGE_RANK[parsed] > MODE_PRIVILEGE_RANK[ceiling] ? ceiling : parsed;
  if (clamped === "workspace-write" && workspaceAccess === "read-only") {
    return "read-only";
  }
  return clamped;
}

export function isPureVisualUpscaler(ex: CompiledExecutorSpec): boolean {
  return (
    ex.profile.visualCapabilities.includes("image-upscaling") &&
    !ex.profile.visualCapabilities.includes("image-generation")
  );
}

const IMAGE_SOURCE_HINT_RE = /\.(?:png|jpe?g|webp|bmp)\b|\/api\/mesh\/media\//i;

export type ParseWaveResult =
  | { ok: true; value: OrchestratorWaveDecision }
  | { ok: false; reason: string };

/**
 * Parses and validates the Orchestrator's structured JSON wave decision, resolving agent references,
 * enforcing capability/workspace boundaries, and rejecting malformed plans cleanly.
 */
export function parseWaveDecision(
  raw: string,
  opts: {
    executors: readonly CompiledExecutorSpec[];
    knownArtifactIds: ReadonlySet<string>;
    artifactAuthors?: ReadonlyMap<string, string>;
    unavailableAgentKeys?: ReadonlySet<string>;
    workspaceAccess: OrchestratorWorkspaceAccess;
    maxDispatches?: number;
  },
): ParseWaveResult {
  const obj = tryParseJsonObject(raw);
  if (!obj) {
    return { ok: false, reason: "Response did not contain a valid JSON object." };
  }

  const rawAction = typeof obj["action"] === "string" ? obj["action"].trim().toLowerCase() : "";
  const rawDispatches = Array.isArray(obj["dispatches"]) ? obj["dispatches"] : [];
  let action: OrchestratorWaveDecision["action"];
  if (rawAction === "dispatch" || rawAction === "execute" || rawAction === "delegate") {
    action = "dispatch";
  } else if (rawAction === "verify" || rawAction === "critique" || rawAction === "review" || rawAction === "audit") {
    action = "verify";
  } else if (rawAction === "repair" || rawAction === "local-repair" || rawAction === "recompute") {
    action = "repair";
  } else if (rawAction === "hedge" || rawAction === "anticipate" || rawAction === "backup") {
    action = "hedge";
  } else if (rawAction === "restart" || rawAction === "replan" || rawAction === "reset") {
    action = "restart";
  } else if (rawAction === "refine" || rawAction === "fix" || rawAction === "iterate" || rawAction === "revise") {
    action = "refine";
  } else if (rawAction === "debate" || rawAction === "reconcile" || rawAction === "arbitrate" || rawAction === "adversarial") {
    action = "debate";
  } else if (rawAction === "synthesize" || rawAction === "finish" || rawAction === "complete" || rawAction === "done") {
    action = "synthesize";
  } else if (!rawAction && rawDispatches.length > 0) {
    const hasVerifyTarget = rawDispatches.some(
      (d) => d && typeof d === "object" && !Array.isArray(d) && typeof (d as Record<string, unknown>)["verifyArtifactId"] === "string",
    );
    action = hasVerifyTarget && opts.knownArtifactIds.size > 0 ? "verify" : "dispatch";
  } else {
    return {
      ok: false,
      reason: `Unknown action "${String(obj["action"] ?? "")}". Expected "dispatch", "verify", "refine", "repair", "hedge", "restart", "debate", or "synthesize".`,
    };
  }

  if (opts.knownArtifactIds.size === 0) {
    if (action === "verify" || action === "refine" || action === "debate" || action === "repair") {
      return {
        ok: false,
        reason: `Cannot run action "${action}" when the Blackboard is empty. Use action "dispatch" first to produce primary artifacts.`,
      };
    }
    if (action === "synthesize") {
      return {
        ok: false,
        reason: 'Cannot run action "synthesize" when the Blackboard is empty. Use action "dispatch" to delegate primary tasks first.',
      };
    }
  }

  const thought = typeof obj["thought"] === "string" ? obj["thought"].trim() : "";
  const waveGoal =
    typeof obj["waveGoal"] === "string" && obj["waveGoal"].trim()
      ? obj["waveGoal"].trim()
      : action === "synthesize"
        ? "Converge & Synthesize"
        : action === "verify"
          ? "Cross-Model Verification"
          : action === "repair"
            ? "Selective Dependency Repair"
            : action === "hedge"
              ? "Anticipatory Substitutable Evidence"
              : action === "restart"
                ? "Clean-Slate Restart Under Latest State"
                : action === "refine"
                  ? "Reflexive Refinement & Repair"
                  : action === "debate"
                    ? "Dialectical Multi-Agent Debate"
                    : "Coordinated Execution Wave";
  const synthesisGuidance =
    typeof obj["synthesisGuidance"] === "string" && obj["synthesisGuidance"].trim()
      ? obj["synthesisGuidance"].trim()
      : null;
  const convergenceAssessment =
    typeof obj["convergenceAssessment"] === "string" && obj["convergenceAssessment"].trim()
      ? obj["convergenceAssessment"].trim().slice(0, 400)
      : null;

  const limit = Math.max(1, opts.maxDispatches ?? Math.max(8, opts.executors.length));
  const dispatches: PlannedDispatch[] = [];
  const usedWaveKeys = new Set<string>();
  const validKeysSummary = opts.executors.map((e) => `"${e.agentKey}" (${e.callsign})`).join(", ");

  for (let idx = 0; idx < rawDispatches.length; idx += 1) {
    const entry = rawDispatches[idx];
    if (dispatches.length >= limit) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        reason: `Malformed dispatch entry at index ${idx}: expected a JSON object.`,
      };
    }
    const rec = entry as Record<string, unknown>;
    const rawAgent = typeof rec["agentKey"] === "string" ? rec["agentKey"] : typeof rec["agent"] === "string" ? rec["agent"] : "";
    const resolved = resolveExecutor(rawAgent, opts.executors, usedWaveKeys);
    if (!resolved) {
      return {
        ok: false,
        reason: `Unrecognized executor agentKey "${rawAgent}". Valid agentKey values are: ${validKeysSummary}.`,
      };
    }

    const instructions = typeof rec["instructions"] === "string" ? rec["instructions"].trim() : "";
    if (!instructions) {
      return {
        ok: false,
        reason: `Dispatch for "${resolved.agentKey}" (${resolved.callsign}) is missing non-empty instructions.`,
      };
    }

    const taskTitle =
      typeof rec["taskTitle"] === "string" && rec["taskTitle"].trim()
        ? rec["taskTitle"].trim().slice(0, 120)
        : `${resolved.callsign}: ${resolved.role}`;

    const extractKnownArtifactIds = (rawValue: string): string[] => {
      const cleanedVal = rawValue.trim().replace(/^@artifact:/i, "");
      if (opts.knownArtifactIds.has(cleanedVal)) return [cleanedVal];
      const matches = cleanedVal.match(/\bA\d+\b/gi) ?? [];
      const found: string[] = [];
      for (const m of matches) {
        const upper = m.toUpperCase();
        if (opts.knownArtifactIds.has(upper) && !found.includes(upper)) found.push(upper);
      }
      return found;
    };

    const mode = enforceModeForExecutor(rec["mode"], resolved, opts.workspaceAccess);
    const rawDeps = Array.isArray(rec["dependsOnArtifacts"])
      ? rec["dependsOnArtifacts"]
      : typeof rec["dependsOnArtifacts"] === "string"
        ? [rec["dependsOnArtifacts"]]
        : [];
    const dependsOnArtifacts = [
      ...new Set(
        rawDeps
          .filter((id): id is string => typeof id === "string")
          .flatMap((id) => extractKnownArtifactIds(id)),
      ),
    ];

    const rawVerify = typeof rec["verifyArtifactId"] === "string" ? rec["verifyArtifactId"] : null;
    let verifyArtifactId = rawVerify ? (extractKnownArtifactIds(rawVerify)[0] ?? null) : null;
    // Recover explicit Blackboard artifact references written inside taskTitle/instructions by models that omit verifyArtifactId/dependsOnArtifacts.
    if (
      opts.knownArtifactIds.size > 0 &&
      (action === "verify" || action === "refine" || action === "debate" || action === "repair") &&
      verifyArtifactId === null &&
      dependsOnArtifacts.length === 0
    ) {
      const mentioned = extractKnownArtifactIds(`${taskTitle} ${instructions}`);
      if (mentioned.length > 0) {
        for (const id of mentioned) {
          if (!dependsOnArtifacts.includes(id)) dependsOnArtifacts.push(id);
        }
        if (action === "verify") {
          verifyArtifactId = mentioned[0] ?? null;
        }
      }
    }
    if (action === "verify" && verifyArtifactId === null && dependsOnArtifacts.length > 0) {
      const preferredDep = opts.artifactAuthors
        ? dependsOnArtifacts.find((depId) => {
            const authorKey = opts.artifactAuthors!.get(depId);
            return (
              authorKey !== undefined &&
              isIndependentVerification({
                verifierAgentKey: resolved.agentKey,
                targetAgentKey: authorKey,
                executors: opts.executors,
                allowSingleExecutorSelfAudit: true,
                requireCrossFamily: true,
                unavailableAgentKeys: opts.unavailableAgentKeys,
              })
            );
          })
        : undefined;
      verifyArtifactId = preferredDep ?? dependsOnArtifacts[0] ?? null;
    }
    if (verifyArtifactId && !dependsOnArtifacts.includes(verifyArtifactId)) {
      dependsOnArtifacts.push(verifyArtifactId);
    }

    // Close self-verification / same-family-echo loophole at parse time when artifact authors are known.
    if (verifyArtifactId && opts.artifactAuthors?.has(verifyArtifactId)) {
      const targetAuthorKey = opts.artifactAuthors.get(verifyArtifactId)!;
      const isValidVerifier = isIndependentVerification({
        verifierAgentKey: resolved.agentKey,
        targetAgentKey: targetAuthorKey,
        executors: opts.executors,
        allowSingleExecutorSelfAudit: true,
        requireCrossFamily: true,
        unavailableAgentKeys: opts.unavailableAgentKeys,
      });
      if (!isValidVerifier) {
        const validVerifiers = opts.executors
          .filter(
            (e) =>
              e.executionMode !== "visual" &&
              !(opts.unavailableAgentKeys?.has(e.agentKey)) &&
              isIndependentVerification({
                verifierAgentKey: e.agentKey,
                targetAgentKey: targetAuthorKey,
                executors: opts.executors,
                allowSingleExecutorSelfAudit: false,
                requireCrossFamily: true,
                unavailableAgentKeys: opts.unavailableAgentKeys,
              }),
          )
          .map((e) => `"${e.agentKey}" (${e.callsign})`);
        const isSelf = resolved.agentKey === targetAuthorKey;
        return {
          ok: false,
          reason: isSelf
            ? `Self-verification rejected: "${resolved.agentKey}" (${resolved.callsign}) authored ${verifyArtifactId} and cannot verify its own artifact. Assign an independent verifier (${validVerifiers.join(", ") || "another executor"}).`
            : `Same-family verification rejected: "${resolved.agentKey}" (${resolved.callsign}) shares model family "${resolved.profile.family}" with the author of ${verifyArtifactId}. Assign a cross-family verifier (${validVerifiers.join(", ")}) for independent verification.`,
        };
      }
    }

    const expectedOutput =
      typeof rec["expectedOutput"] === "string" && rec["expectedOutput"].trim()
        ? rec["expectedOutput"].trim().slice(0, 400)
        : null;

    const perspective =
      typeof rec["perspective"] === "string" && rec["perspective"].trim()
        ? rec["perspective"].trim().slice(0, 120)
        : null;

    const premiseIds = Array.isArray(rec["premiseIds"])
      ? rec["premiseIds"].filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
      : undefined;
    const correlationGroup =
      typeof rec["correlationGroup"] === "string" && rec["correlationGroup"].trim()
        ? rec["correlationGroup"].trim().slice(0, 80)
        : undefined;
    const rawSupersedes = typeof rec["supersedesArtifactId"] === "string" ? rec["supersedesArtifactId"] : null;
    const supersedesArtifactId = rawSupersedes ? (extractKnownArtifactIds(rawSupersedes)[0] ?? null) : null;
    const rawHedgeFor = typeof rec["hedgeForArtifactId"] === "string" ? rec["hedgeForArtifactId"] : null;
    const hedgeForArtifactId = rawHedgeFor ? (extractKnownArtifactIds(rawHedgeFor)[0] ?? null) : null;

    usedWaveKeys.add(resolved.agentKey);
    dispatches.push({
      agentKey: resolved.agentKey,
      taskTitle,
      instructions,
      mode,
      dependsOnArtifacts,
      verifyArtifactId,
      expectedOutput,
      ...(perspective ? { perspective } : {}),
      ...(premiseIds && premiseIds.length > 0 ? { premiseIds } : {}),
      ...(correlationGroup ? { correlationGroup } : {}),
      ...(supersedesArtifactId ? { supersedesArtifactId } : {}),
      ...(hedgeForArtifactId ? { hedgeForArtifactId } : {}),
    });
  }

  if (
    (action === "dispatch" ||
      action === "verify" ||
      action === "refine" ||
      action === "debate" ||
      action === "repair" ||
      action === "hedge" ||
      action === "restart") &&
    dispatches.length === 0
  ) {
    return {
      ok: false,
      reason: `Action "${action}" requires at least one valid dispatch referencing a known executor agentKey.`,
    };
  }
  if (
    action === "verify" &&
    !dispatches.some((d) => d.verifyArtifactId !== null || d.dependsOnArtifacts.length > 0)
  ) {
    return {
      ok: false,
      reason: 'Action "verify" requires at least one dispatch with a valid verifyArtifactId or dependsOnArtifacts referencing an existing Blackboard artifact.',
    };
  }
  if (action === "dispatch" && dispatches.length > 0) {
    const allPureUpscalersWithoutInput = dispatches.every((d) => {
      const ex = opts.executors.find((e) => e.agentKey === d.agentKey);
      return (
        Boolean(ex && isPureVisualUpscaler(ex)) &&
        d.dependsOnArtifacts.length === 0 &&
        !IMAGE_SOURCE_HINT_RE.test(d.instructions)
      );
    });
    if (allPureUpscalersWithoutInput) {
      const nonUpscalers = opts.executors.filter((e) => !isPureVisualUpscaler(e));
      if (nonUpscalers.length > 0) {
        const generators = opts.executors.filter((e) => e.profile.visualCapabilities.includes("image-generation"));
        const suggested = generators.length > 0 ? generators : nonUpscalers;
        return {
          ok: false,
          reason: `Pure image-upscaling executor(s) require an upstream generated image artifact in dependsOnArtifacts (or an explicit workspace image path). Dispatch ${suggested.map((g) => `${g.agentKey} (${g.callsign})`).join(" or ")} first to generate the source image, then chain the upscaler in the next wave.`,
        };
      }
    }
  }

  const missionChecklist: OrchestratorMissionItem[] = [];
  if (Array.isArray(obj["missionChecklist"])) {
    for (const rawItem of obj["missionChecklist"].slice(0, 12)) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const rec = rawItem as Record<string, unknown>;
      const label = typeof rec["label"] === "string" ? rec["label"].trim().slice(0, 180) : "";
      if (!label) continue;
      const id =
        typeof rec["id"] === "string" && rec["id"].trim()
          ? rec["id"].trim().slice(0, 32)
          : `M${missionChecklist.length + 1}`;
      const rawSt = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "pending";
      const status: OrchestratorMissionItem["status"] =
        rawSt === "verified" || rawSt === "in-progress" || rawSt === "blocked" ? rawSt : "pending";
      const evidenceArtifactIds = Array.isArray(rec["evidenceArtifactIds"])
        ? rec["evidenceArtifactIds"]
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim().replace(/^@artifact:/i, ""))
            .filter((x) => opts.knownArtifactIds.has(x))
        : undefined;
      missionChecklist.push({
        id,
        label,
        status,
        ...(evidenceArtifactIds && evidenceArtifactIds.length > 0 ? { evidenceArtifactIds } : {}),
      });
    }
  }

  const hypotheses: OrchestratorHypothesis[] = [];
  if (Array.isArray(obj["hypotheses"])) {
    for (const rawHyp of obj["hypotheses"].slice(0, 10)) {
      if (!rawHyp || typeof rawHyp !== "object" || Array.isArray(rawHyp)) continue;
      const rec = rawHyp as Record<string, unknown>;
      const statement = typeof rec["statement"] === "string" ? rec["statement"].trim().slice(0, 240) : "";
      if (!statement) continue;
      const id =
        typeof rec["id"] === "string" && rec["id"].trim()
          ? rec["id"].trim().slice(0, 32)
          : `H${hypotheses.length + 1}`;
      const rawSt = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "proposed";
      const status: OrchestratorHypothesis["status"] =
        rawSt === "corroborated" || rawSt === "contested" || rawSt === "falsified" ? rawSt : "proposed";
      const supportingArtifacts = Array.isArray(rec["supportingArtifacts"])
        ? rec["supportingArtifacts"]
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim().replace(/^@artifact:/i, ""))
            .filter((x) => opts.knownArtifactIds.has(x))
        : undefined;
      const challengingArtifacts = Array.isArray(rec["challengingArtifacts"])
        ? rec["challengingArtifacts"]
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim().replace(/^@artifact:/i, ""))
            .filter((x) => opts.knownArtifactIds.has(x))
        : undefined;
      hypotheses.push({
        id,
        statement,
        status,
        ...(supportingArtifacts && supportingArtifacts.length > 0 ? { supportingArtifacts } : {}),
        ...(challengingArtifacts && challengingArtifacts.length > 0 ? { challengingArtifacts } : {}),
      });
    }
  }

  return {
    ok: true,
    value: {
      thought,
      action,
      waveGoal,
      dispatches,
      synthesisGuidance,
      ...(convergenceAssessment ? { convergenceAssessment } : {}),
      ...(missionChecklist.length > 0 ? { missionChecklist } : {}),
      ...(hypotheses.length > 0 ? { hypotheses } : {}),
    },
  };
}

const IMAGE_LINK_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;

function extractSectionLines(text: string, headingPattern: RegExp): string[] {
  const lines = text.split(/\r?\n/);
  let capturing = false;
  const out: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^#{1,4}\s+/.test(trimmed) || /^\*\*[A-Z][A-Z\s/_-]+:?\*\*$/i.test(trimmed)) {
      const normalized = trimmed.replace(/^#+\s*/, "").replace(/^\*\*|\*\*$/g, "").replace(/:$/, "").trim();
      if (headingPattern.test(normalized)) {
        capturing = true;
        continue;
      }
      if (capturing) break;
    }
    if (!capturing) continue;
    if (!trimmed) continue;
    const bullet = trimmed.replace(/^[-*•]\s+|^\d+\.\s+/, "").trim();
    if (bullet && bullet.toLowerCase() !== "none" && bullet !== "—") {
      out.push(bullet.slice(0, 320));
    }
    if (out.length >= 12) break;
  }
  return out;
}

function extractConfidence(text: string): "high" | "medium" | "low" | null {
  const inline = /(?:\*{1,2})?\bconfidence(?:\*{1,2})?\s*[:=-]\s*(?:\*{1,2})?\s*(high|medium|low)\b/i.exec(text);
  if (inline) {
    const v = inline[1]!.toLowerCase();
    return v === "high" || v === "medium" || v === "low" ? v : null;
  }
  const heading = /^#{1,4}\s*confidence\s*\n+\s*(?:[-*]\s*)?(?:\*{1,2})?(high|medium|low)\b/im.exec(text);
  if (heading) {
    const v = heading[1]!.toLowerCase();
    return v === "high" || v === "medium" || v === "low" ? v : null;
  }
  return null;
}

const NEGATED_OR_RESOLVED_FINDING_RE =
  /(?:^|\b)(?:(?:no|zero|0|without|neither|none of the)\s+(?:[a-z0-9_-]+\s+){0,3}?(?:contradict\w*|falsif\w*|incorrect(?:\s+claims?)?|fatal\s+flaw\w*|critical\s+bug\w*|issues?|flaws?|bugs?|warnings?|gaps?|missing(?:\s+[a-z0-9_-]+)?|edge\s+cases?)(?:\s*(?:,|or|and|nor)\s*(?:no\s+)?(?:[a-z0-9_-]+\s+){0,2}?(?:contradict\w*|falsif\w*|incorrect(?:\s+claims?)?|fatal\s+flaw\w*|critical\s+bug\w*|issues?|flaws?|bugs?|warnings?|gaps?|missing(?:\s+[a-z0-9_-]+)?|edge\s+cases?))*|(?:fixed|resolved|addressed|cleared|corrected|eliminated)\s+(?:all\s+|every\s+|the\s+|this\s+|that\s+)?(?:contradict\w*|issues?|flaws?|bugs?|warnings?|gaps?|edge\s+cases?)|(?:not|never|isn't|aren't|wasn't|weren't)\s+(?:contradict\w*|falsif\w*|incorrect|flaw\w*|missing\b))\b/gi;

function normalizeParsedVerdict(raw: string): VerificationVerdict | null {
  const lower = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (lower === "verified" || lower === "pass" || lower === "passed") return "verified";
  if (lower === "contradicted") return "contradicted";
  if (lower === "issues-found" || lower === "fail" || lower === "failed") return "issues-found";
  return null;
}

function tryExtractJsonVerdict(text: string): VerificationVerdict | null {
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  const candidates: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fencedRegex.exec(text)) !== null) {
    if (match[1]) candidates.push(match[1].trim());
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }
  for (const candidate of candidates) {
    if (!candidate.includes("{") || !candidate.includes("verdict")) continue;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && typeof parsed["verdict"] === "string") {
        const normalized = normalizeParsedVerdict(parsed["verdict"]);
        if (normalized) return normalized;
      }
    } catch {
      /* ignore malformed JSON candidates */
    }
  }
  return null;
}

export function extractVerdictWithMeta(
  text: string,
  isVerification: boolean,
): { verdict: VerificationVerdict | null; fallback: boolean } {
  if (!isVerification) return { verdict: null, fallback: false };
  const jsonVerdict = tryExtractJsonVerdict(text);
  if (jsonVerdict) return { verdict: jsonVerdict, fallback: false };

  const inline = /(?:\*{1,2})?\bverdict(?:\*{1,2})?\s*[:=-]\s*(?:\*{1,2})?\s*(verified|issues[-_\s]?found|contradicted|pass|passed|fail|failed)\b/i.exec(text);
  const heading = /^#{1,4}\s*verdict\s*\n+\s*(?:[-*]\s*)?(?:\*{1,2})?(verified|issues[-_\s]?found|contradicted|pass|passed|fail|failed)\b/im.exec(text);
  const m = inline ?? heading;
  if (m) {
    const normalized = normalizeParsedVerdict(m[1]!);
    if (normalized) return { verdict: normalized, fallback: false };
  }

  // Strip explicitly negated or resolved findings before scanning heuristic issue keywords
  // so phrases like "No contradictions or incorrect claims found" or "fixed the bug" never trigger false failures.
  const stripped = stripThinkBlocks(text).replace(NEGATED_OR_RESOLVED_FINDING_RE, " ");
  if (/\b(?:contradict\w*|falsif\w*|incorrect|critical bug\w*|fatal flaw\w*)\b/i.test(stripped)) {
    return { verdict: "contradicted", fallback: true };
  }
  if (/\b(?:issue\w*|flaw\w*|bug\w*|warning\w*|gap\w*|missing|edge case\w*)\b/i.test(stripped)) {
    return { verdict: "issues-found", fallback: true };
  }
  if (
    /\b(?:verified|confirmed accurate|all checks pass(?:ed)?|passes? all checks|no contradictions|no issues found|zero issues|looks good|lgtm)\b/i.test(
      text,
    )
  ) {
    return { verdict: "verified", fallback: true };
  }
  // Ambiguous prose with no explicit verdict or clean confirmation defaults conservatively to issues-found.
  return { verdict: "issues-found", fallback: true };
}

export function extractVerdict(text: string, isVerification: boolean): VerificationVerdict | null {
  return extractVerdictWithMeta(text, isVerification).verdict;
}

function buildCompactSummary(text: string, keyFindings: readonly string[]): string {
  if (keyFindings.length > 0) {
    return keyFindings.slice(0, 2).join(" · ").slice(0, 280);
  }
  const paragraphs = stripThinkBlocks(text)
    .split(/\n{2,}/)
    .map((p) => p.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0 && !p.startsWith("```"));
  return (paragraphs[0] ?? text.trim()).slice(0, 280);
}

/**
 * Distills an executor's raw text output into a structured Blackboard artifact while preserving
 * full content, inline visual Markdown links, modified files, uncertainties, and verification verdict.
 */
export function buildBlackboardArtifact(params: {
  artifactId: string;
  wave: number;
  dispatchId: string;
  executor: CompiledExecutorSpec;
  mode: ExecutorMode;
  taskTitle: string;
  rawText: string;
  verifyArtifactId: string | null;
  extraMediaMarkdown?: readonly string[];
  extraFilesModified?: readonly string[];
  extraFilesRead?: readonly string[];
  explicitDecisionDigest?: string | null;
  certainty?: OrchestratorCertaintyMetrics | null;
  perspective?: string | null;
  salvagedPartial?: boolean;
  harbor?: HarborVerificationSummary | null;
  taintTags?: readonly TaintTag[];
  isolationTier?: ProviderIsolationTier;
  hostEscapeDetected?: boolean;
  createdAt: string;
}): OrchestratorArtifact {
  const content = stripThinkBlocks(params.rawText);
  const keyFindings = extractSectionLines(content, /^key\s+findings|findings|highlights|takeaways$/i);
  const explicitClaims = extractSectionLines(content, /^claims|assertions|verified\s+facts|evidence$/i);
  const claims = (explicitClaims.length > 0 ? explicitClaims : keyFindings).slice(0, 8);
  const parsedFiles = extractSectionLines(content, /^files?\s+(?:modified|changed|touched|created)$/i);
  const uncertainties = extractSectionLines(content, /^uncertaint(?:y|ies)|open\s+questions|risks?|caveats$/i);

  const mediaSet = new Set<string>(params.extraMediaMarkdown ?? []);
  let m: RegExpExecArray | null;
  IMAGE_LINK_RE.lastIndex = 0;
  while ((m = IMAGE_LINK_RE.exec(content)) !== null) {
    mediaSet.add(m[0]);
  }

  const filesSet = new Set<string>([
    ...(params.extraFilesModified ?? []),
    ...parsedFiles.map((f) => f.replace(/^`|`$/g, "").split(/\s+/)[0] ?? f).filter(Boolean),
  ]);
  const filesReadSet = new Set<string>([
    ...(params.extraFilesRead ?? []),
    ...extractFileReferencesFromText(content).filter((f) => !filesSet.has(f)),
  ]);

  const certainty = params.certainty ?? null;
  const confidence = params.salvagedPartial ? "low" : certainty?.shouldVerify === true ? "low" : extractConfidence(content);
  const verdictMeta = extractVerdictWithMeta(content, Boolean(params.verifyArtifactId));
  const verdict = verdictMeta.verdict;
  const summary = buildCompactSummary(content, keyFindings);
  const filesModified = [...filesSet];
  const filesRead = [...filesReadSet];
  const decisionDigest = computeSemanticDigest({
    text: content,
    claims,
    keyFindings,
    filesModified,
    explicitDigest: params.explicitDecisionDigest ?? null,
  });

  return {
    artifactId: params.artifactId,
    wave: params.wave,
    dispatchId: params.dispatchId,
    agentKey: params.executor.agentKey,
    callsign: params.executor.callsign,
    modelId: params.executor.modelId,
    displayLabel: params.executor.displayLabel,
    providerId: params.executor.providerId,
    role: params.executor.role,
    mode: params.mode,
    taskTitle: params.taskTitle,
    summary,
    content,
    keyFindings,
    ...(claims.length > 0 ? { claims } : {}),
    filesModified,
    ...(filesRead.length > 0 ? { filesRead } : {}),
    mediaMarkdown: [...mediaSet],
    uncertainties,
    confidence,
    ...(certainty ? { certainty } : {}),
    verdict,
    verifiedArtifactId: params.verifyArtifactId,
    ...(params.perspective ? { perspective: params.perspective } : {}),
    ...(params.salvagedPartial ? { salvagedPartial: true } : {}),
    ...(params.harbor ? { harbor: params.harbor } : {}),
    ...(params.taintTags && params.taintTags.length > 0 ? { taintTags: [...new Set(params.taintTags)] } : {}),
    ...(params.isolationTier ? { isolationTier: params.isolationTier } : {}),
    ...(params.hostEscapeDetected ? { hostEscapeDetected: true } : {}),
    ...(verdictMeta.fallback ? { verdictParseFallback: true } : {}),
    decisionDigest,
    createdAt: params.createdAt,
  };
}
