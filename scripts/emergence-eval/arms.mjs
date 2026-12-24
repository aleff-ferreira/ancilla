// The arms compared on each task:
//   single  one member answers the task alone;
//   lead    the Lead model answers alone (the control when the Lead is stronger than the members);
//   pooled  the same three members answer alone and their answers are combined the naive way (the "sum of the
//           parts": per-item majority for lists, per-cell majority for grids, per-value majority for totals);
//   engine  Ancilla's Orchestrator runs the team, from a given build of @ancilla/daemon.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { lastJsonWith } from "./tasks.mjs";

/** Team presets. Labels are the model names the engine sees; `model` is what actually answers. */
export const TEAMS = {
  // Every member a fast model without reasoning, as a team of small local models would be.
  weak: {
    lead: { label: "qwen3-32b", model: "claude-haiku-4-5", thinking: false },
    members: [
      { label: "qwen3-14b", model: "claude-haiku-4-5", thinking: false },
      { label: "gemma-3-12b", model: "claude-haiku-4-5", thinking: false },
      { label: "llama-3.3-8b", model: "claude-haiku-4-5", thinking: false },
    ],
  },
  // One strong member among weak ones, under a weak Lead: the team must not lose what that member gets right.
  expert: {
    lead: { label: "qwen3-32b", model: "claude-haiku-4-5", thinking: false },
    members: [
      { label: "qwen3-14b", model: "claude-haiku-4-5", thinking: false },
      { label: "gemma-3-12b", model: "claude-haiku-4-5", thinking: false },
      { label: "claude-opus-5", model: "haiku", thinking: false },
    ],
  },
  // The same weak members with a reasoning Lead.
  mixed: {
    lead: { label: "deepseek-v3", model: "claude-haiku-4-5", thinking: true },
    members: [
      { label: "qwen3-14b", model: "claude-haiku-4-5", thinking: false },
      { label: "gemma-3-12b", model: "claude-haiku-4-5", thinking: false },
      { label: "llama-3.3-8b", model: "claude-haiku-4-5", thinking: false },
    ],
  },
};

async function askAlone(backend, member, task, sample) {
  const reply = await backend.call({ model: member.model, thinking: member.thinking, prompt: task.prompt, sample });
  return reply;
}

export async function runSingle({ backend, task, team }) {
  const reply = await askAlone(backend, team.members[0], task, 0);
  return { answer: reply.text, usage: reply.usage, calls: 1 };
}

export async function runLead({ backend, task, team }) {
  const reply = await askAlone(backend, team.lead, task, 0);
  return { answer: reply.text, usage: reply.usage, calls: 1 };
}

const majorityOf = (values) => {
  const counts = new Map();
  for (const v of values) counts.set(JSON.stringify(v), (counts.get(JSON.stringify(v)) ?? 0) + 1);
  const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return best ? JSON.parse(best[0]) : undefined;
};

/** Combines separate answers without any model in the loop. */
export function poolAnswers(task, answers) {
  if (task.family === "audit") {
    const lists = answers.map((a) => lastJsonWith(a, "violations")?.violations ?? []).map((l) => new Set(l.map(String)));
    const all = new Set(lists.flatMap((l) => [...l]));
    return JSON.stringify({ violations: [...all].filter((id) => lists.filter((l) => l.has(id)).length * 2 > lists.length) });
  }
  if (task.family === "ledger") {
    const totals = answers.map((a) => lastJsonWith(a, "totals")?.totals ?? {});
    const departments = [...new Set(totals.flatMap((t) => Object.keys(t)))];
    return JSON.stringify({ totals: Object.fromEntries(departments.map((d) => [d, majorityOf(totals.map((t) => t[d]))])) });
  }
  const grids = answers.map((a) => lastJsonWith(a, "desks")?.desks ?? []);
  const size = task.truth[0].length;
  const desks = Array.from({ length: size }, (_, i) => {
    const rows = grids.map((g) => g.find((r) => Number(r?.desk) === i + 1) ?? g[i] ?? {});
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((k) => k !== "desk");
    return { desk: i + 1, ...Object.fromEntries(keys.map((k) => [k, majorityOf(rows.map((r) => String(r[k] ?? "")))])) };
  });
  return JSON.stringify({ desks });
}

export async function runPooled({ backend, task, team }) {
  const replies = await Promise.all(team.members.map((m, i) => askAlone(backend, m, task, i)));
  const usage = replies.reduce(
    (sum, r) => ({
      inputTokens: sum.inputTokens + r.usage.inputTokens,
      outputTokens: sum.outputTokens + r.usage.outputTokens,
      totalTokens: sum.totalTokens + r.usage.totalTokens,
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  );
  return { answer: poolAnswers(task, replies.map((r) => r.text)), usage, calls: replies.length, members: replies.map((r) => r.text) };
}

const engines = new Map();
async function loadEngine(dist) {
  const entry = pathToFileURL(resolve(dist, "src/index.js")).href;
  if (!engines.has(entry)) engines.set(entry, import(entry));
  return engines.get(entry);
}

function catalogEntry(engine, spec) {
  const profile = engine.inferAgentCapabilityProfile({
    providerId: "api",
    modelId: spec.label,
    displayLabel: spec.label,
    contextLimit: 64_000,
    supportsTools: false,
    isConversational: true,
    locality: "cloud",
  });
  return {
    refKey: engine.makeModelRefKey("api", null, spec.label),
    providerId: "api",
    providerDisplayName: "API",
    accountId: null,
    accountLabel: "API",
    modelId: spec.label,
    canonicalId: spec.label,
    displayLabel: spec.label,
    description: null,
    locality: "cloud",
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

/** The server's sandbox for programs that agents write, from the build next to the engine's; null in older builds. */
async function loadSandbox(dist) {
  const file = resolve(dist, "../../server/dist/src/orchestrator/compute.js");
  return existsSync(file) ? (await import(pathToFileURL(file).href)).runProgram : null;
}

/** Runs the Orchestrator exactly as the server would for a request with no workspace. */
export async function runEngine({ backend, task, team, dist, config = {}, trace }) {
  const engine = await loadEngine(dist);
  const runProgram = await loadSandbox(dist);
  const catalog = [team.lead, ...team.members].map((spec) => catalogEntry(engine, spec));
  const raw = engine.normalizeOrchestratorConfig(
    {
      orchestrator: { providerId: "api", accountId: null, modelId: team.lead.label },
      executors: team.members.map((m, i) => ({ agentKey: `exec_${i + 1}`, providerId: "api", accountId: null, modelId: m.label, executionMode: "pure-inference" })),
      ...config,
    },
    false,
  );
  const blueprint = engine.compileTeamBlueprint({
    orchestrator: raw.orchestrator,
    executors: raw.executors,
    catalog,
    strategy: raw.strategy,
    workspaceAccess: raw.workspaceAccess,
  });
  const specOf = new Map(team.members.map((m, i) => [`exec_${i + 1}`, m]));
  // The engine names the model for each Lead call: a member may write the final answer.
  const byLabel = new Map([team.lead, ...team.members].map((spec) => [spec.label, spec]));
  const lead = (req) => byLabel.get(req.orchestrator.modelId) ?? team.lead;
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let calls = 0;
  const ask = async (spec, prompt, schema, label) => {
    const started = Date.now();
    const reply = await backend.call({ model: spec.model, thinking: spec.thinking, prompt, schema: schema ?? null, sample: spec.sample });
    calls += 1;
    for (const k of Object.keys(usage)) usage[k] += reply.usage[k];
    trace?.push({ label, model: spec.label, ms: Date.now() - started, inputTokens: reply.usage.inputTokens,
      outputTokens: reply.usage.outputTokens, prompt, reply: reply.text });
    if (process.env.EVAL_PROGRESS) process.stderr.write(`  ${task.id} ${label} ${spec.label} in=${reply.usage.inputTokens} out=${reply.usage.outputTokens} ${((Date.now() - started) / 1000).toFixed(0)}s\n`);
    return { text: reply.text, usage: { ...reply.usage, cachedInputTokens: reply.usage.cachedInputTokens ?? 0 } };
  };
  const log = [];
  const outcome = await engine.runOrchestratorEngine(
    {
      runId: `eval-${task.id}`,
      sessionId: "eval",
      prompt: task.prompt,
      config: raw,
      blueprint,
      workspaceSnapshot: null,
      threadContext: null,
      hasWorkspace: false,
      createdAt: "2026-12-23T00:00:00.000Z",
      stopWritesSynthesis: false,
    },
    {
      now: () => Date.now(),
      log: (m) => log.push(m),
      onUpdate: () => {},
      onCheckpoint: async () => {},
      callOrchestrator: (req) => ask(lead(req), req.prompt, req.jsonSchema, `lead:${req.kind}`),
      judgeClaims: (req) => ask(lead(req), req.prompt, req.jsonSchema, "lead:judge"),
      ...(runProgram ? { runProgram: (req) => runProgram(req) } : {}),
      runExecutor: async (req) => {
        const spec = specOf.get(req.executor.agentKey);
        const reply = await ask(spec, req.prompt, req.expectJsonSchema, `w${req.wave}:${req.executor.agentKey}`);
        return { status: "completed", text: reply.text, usage: reply.usage, toolCalls: 0, error: null };
      },
    },
    new AbortController().signal,
  );
  return {
    answer: outcome.synthesis ?? "",
    usage,
    calls,
    status: outcome.status,
    waves: outcome.view.waves.map((w) => w.kind),
    artifacts: outcome.view.blackboard.length,
    // What each member had on its own, with the same tools, before the team reconciled anything.
    alone: outcome.view.blackboard
      .filter((a) => a.wave === 1)
      .map((a) => ({ agent: a.agentKey, model: a.modelId, answer: a.content, program: a.program ?? null, failedChecks: a.programNotes?.length ?? 0 })),
    agreeing: outcome.view.agreeingAgents ?? 0,
    log,
  };
}
