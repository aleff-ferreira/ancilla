import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AncillaStore,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  type OrchestratorCatalogEntry,
} from "@ancilla/daemon";
import { OrchestratorJobManager } from "../src/orchestrator/jobManager.js";
import { MultiProviderOrchestratorRunner } from "../src/orchestrator/runner.js";

function entry(modelId: string): OrchestratorCatalogEntry {
  const profile = inferAgentCapabilityProfile({
    providerId: "api",
    modelId,
    displayLabel: modelId,
    supportsTools: false,
    contextLimit: 64_000,
    locality: "local",
  });
  return {
    refKey: makeModelRefKey("api", null, modelId),
    providerId: "api",
    providerDisplayName: "API",
    accountId: null,
    accountLabel: "API",
    modelId,
    canonicalId: modelId,
    displayLabel: modelId,
    description: null,
    locality: "local",
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

function team() {
  const select = (modelId: string) => ({ providerId: "api" as const, accountId: null, modelId });
  // The Lead judges claims in the regime it plans itself; converging runs reconcile in the final answer.
  const config = normalizeOrchestratorConfig(
    { orchestrator: select("qwen4"), executors: [select("qwen4"), select("gemma-4")], executionRegime: "coordinated-team" },
    false,
  );
  const blueprint = compileTeamBlueprint({
    orchestrator: config.orchestrator,
    executors: config.executors,
    catalog: [entry("qwen4"), entry("gemma-4")],
    strategy: config.strategy,
    workspaceAccess: config.workspaceAccess,
  });
  return { config, blueprint };
}

describe("Lead turns on the server", () => {
  for (const [kind, reply] of [["judge-claims", '{"same":[],"conflicts":[]}'], ["read-verdict", '{"objection":"","verdict":"verified"}']] as const)
  it(`sends a short question (${kind}) as a schema-bound turn without long reasoning and records its usage`, async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const recorded: string[] = [];
    const runner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1", apiKey: null, local: true }),
      recordDirectUsage: (u) => recorded.push(u.kind),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
            usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    const schema = { type: "object", required: Object.keys(JSON.parse(reply) as object) };

    const res = await runner.callOrchestrator({
      kind,
      prompt: "A short question",
      orchestrator: team().blueprint.orchestrator,
      jsonSchema: schema,
      expectJsonSchema: true,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    assert.equal(res.text, reply);
    assert.deepEqual((bodies[0]?.["response_format"] as { json_schema: { schema: unknown } }).json_schema.schema, schema);
    assert.deepEqual(bodies[0]?.["chat_template_kwargs"], { enable_thinking: false });
    assert.deepEqual(recorded, [kind]);
  });

  it("gives the engine a Lead that judges claims and reads verdicts when it runs a job", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-claim-judge-"));
    const store = new AncillaStore(join(dir, "db.sqlite"));
    try {
      const project = store.upsertProject("");
      const session = store.recordSession({ id: "s-judge", projectId: project.id, title: "Judge", providerId: "api" });
      const { config, blueprint } = team();
      const record = store.createOrchestratorRun({
        id: "run-judge",
        sessionId: session.id,
        commandId: "cmd-judge",
        prompt: "Why does the worker run out of memory?",
        config,
        blueprint,
        state: {
          runId: "run-judge",
          sessionId: session.id,
          status: "queued",
          phase: "initializing",
          prompt: "Why does the worker run out of memory?",
          wave: 0,
          maxWaves: config.maxWaves,
          blueprint,
          config,
          waves: [],
          blackboard: [],
          synergiesTriggered: [],
          convergence: null,
          synthesis: null,
          synthesisPath: null,
          failure: null,
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
          createdAt: "2026-12-22T00:00:00.000Z",
          startedAt: null,
          endedAt: null,
        },
      });
      const kinds: string[] = [];
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const manager = new OrchestratorJobManager({
        store,
        createRunner: () =>
          ({
            callOrchestrator: async (req: { kind: string }) => {
              kinds.push(req.kind);
              if (req.kind === "judge-claims") return { text: '{"same":[],"conflicts":[]}', usage: null };
              if (req.kind === "read-verdict") return { text: '{"verdict":"verified"}', usage: null };
              if (req.kind === "synthesize") return { text: "Answer.", usage: null };
              const first = kinds.filter((k) => k === "plan").length === 1;
              return {
                usage: null,
                text: JSON.stringify({
                  thought: "Plan.",
                  action: first ? "dispatch" : "synthesize",
                  waveGoal: "Work",
                  dispatches: first
                    ? blueprint.executors.map((e) => ({ agentKey: e.agentKey, taskTitle: "Analyze", instructions: "Analyze.", mode: "pure-inference", dependsOnArtifacts: [] }))
                    : [],
                }),
              };
            },
            runExecutor: async (req: { executor: { agentKey: string } }) => ({
              status: "completed",
              text: `## Key Findings\n- Observation from ${req.executor.agentKey} about the queue.`,
              usage: null,
              toolCalls: 0,
              error: null,
            }),
          }) as unknown as MultiProviderOrchestratorRunner,
        broadcast: (view) => {
          if (view.status === "completed" || view.status === "partial" || view.status === "failed") finish();
        },
      });

      manager.start(record, { sessionId: session.id, cwd: "", hasWorkspace: false, workspaceSnapshot: null, threadContext: null });
      await finished;
      await manager.close();
      assert.ok(kinds.includes("judge-claims"), `Lead calls: ${kinds.join(", ")}`);
      assert.ok(kinds.includes("read-verdict"), `no check here states its verdict; Lead calls: ${kinds.join(", ")}`);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not cut off a model that reasons silently before writing the answer", async () => {
    const handlers = new Set<(method: string, params: Record<string, unknown>) => void>();
    const emit = (method: string, params: Record<string, unknown>) => {
      for (const handle of handlers) handle(method, params);
    };
    const runner = new MultiProviderOrchestratorRunner({
      getDirectOpenAiEndpoint: () => null,
      controlStallMs: 40,
      subscribe: (_sessionId, handler) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      startSession: async () => ({
        sessionId: "sess-writer",
        manager: {
          sendTurn: async () => {
            setTimeout(() => {
              emit("turn/started", { turnId: "t-1" });
              emit("item/completed", { turnId: "t-1", item: { itemId: "m1", kind: "agentMessage", text: "Final answer." } });
              emit("turn/completed", { turnId: "t-1", terminal: "completed" });
            }, 200);
            return { turnId: "t-1" };
          },
          interruptTurn: async () => emit("turn/completed", { turnId: "t-1", terminal: "cancelled" }),
          cancelTurn: async () => emit("turn/completed", { turnId: "t-1", terminal: "cancelled" }),
        } as never,
      }),
    });

    const out = await runner.callOrchestrator({
      kind: "synthesize",
      prompt: "Write the answer",
      orchestrator: team().blueprint.orchestrator,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    assert.equal(out.text, "Final answer.");
  });
});
