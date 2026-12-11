import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  AncillaStore,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  type OrchestratorRunView,
} from "@ancilla/daemon";
import { OrchestratorJobManager } from "../src/orchestrator/jobManager.js";
import {
  decideExecutorApproval,
  MultiProviderOrchestratorRunner,
  parseDirectCertainty,
  resolveTrustedMediaFetchTargets,
} from "../src/orchestrator/runner.js";
import { AncillaServer } from "../src/server.js";
import { COMPUTER_TOOLS } from "../src/voice/computer-tools.js";
import { FakeConnection, get, send, start, waitFor } from "./harness.js";

function startMockOrchestratorOpenAi(opts: {
  models: string[];
  onChat: (
    body: Record<string, unknown>,
    callIndex: number,
  ) => Promise<{
    content: string;
    delayMs?: number;
    status?: number;
    errorBody?: Record<string, unknown>;
    logprobs?: {
      content: Array<{
        id?: number;
        token: string;
        logprob: number;
        top_logprobs?: Array<{ id?: number; token: string; logprob: number }>;
      }>;
    };
  }>;
  onImage?: (body: Record<string, unknown>, path: string) => Promise<{ b64_json?: string; url?: string; width?: number; height?: number }>;
}): Promise<{ url: string; close: () => Promise<void>; requests: Array<{ path: string; body: Record<string, unknown> }> }> {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let callIndex = 0;

  const srv: HttpServer = createServer((req, res) => {
    const path = req.url ?? "/";
    if (req.method === "GET" && path.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: opts.models.map((id) => ({ id, object: "model" })),
        }),
      );
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        requests.push({ path, body });

        if (path.endsWith("/images/generations") || path.endsWith("/images/edits")) {
          const img = opts.onImage ? await opts.onImage(body, path) : { url: "https://example.local/out.png" };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ created: Math.floor(Date.now() / 1000), data: [img] }));
          return;
        }

        const idx = callIndex++;
        const reply = await opts.onChat(body, idx);
        if (reply.delayMs && reply.delayMs > 0) {
          await new Promise((r) => setTimeout(r, reply.delayMs));
        }
        if (reply.status && reply.status >= 400) {
          res.writeHead(reply.status, { "content-type": "application/json" });
          res.end(JSON.stringify(reply.errorBody ?? { detail: "Unsupported extension parameter" }));
          return;
        }

        if (body["stream"] === true) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "close",
          });
          res.write(
            `data: ${JSON.stringify({
              id: `chat-${idx}`,
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: { role: "assistant", content: reply.content }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: `chat-${idx}`,
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chat-${idx}`,
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: reply.content },
                  finish_reason: "stop",
                  ...(reply.logprobs ? { logprobs: reply.logprobs } : {}),
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
            }),
          );
        }
      })().catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        res.end(JSON.stringify({ error: { message: String(err) } }));
      });
    });
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

describe("decideExecutorApproval security boundaries", () => {
  it("denies every tool in pure-inference mode", () => {
    const decision = decideExecutorApproval({
      notification: { toolName: "read_file", subject: { kind: "file", access: "read", path: "README.md" } },
      mode: "pure-inference",
      workspaceAccess: "workspace-write",
    });
    assert.equal(decision.allow, false);
  });

  it("allows read-only tools and rejects file writes & mutating shell in read-only mode", () => {
    const readRes = decideExecutorApproval({
      notification: { toolName: "read_file", subject: { kind: "file", access: "read", path: "src/app.ts" } },
      mode: "read-only",
      workspaceAccess: "workspace-write",
    });
    assert.equal(readRes.allow, true);

    const writeRes = decideExecutorApproval({
      notification: { toolName: "write_file", subject: { kind: "file", access: "write", path: "src/app.ts" } },
      mode: "read-only",
      workspaceAccess: "workspace-write",
    });
    assert.equal(writeRes.allow, false);

    const shellRes = decideExecutorApproval({
      notification: { toolName: "shell", subject: { kind: "shell", command: "npm test" } },
      mode: "read-only",
      workspaceAccess: "workspace-write",
    });
    assert.equal(shellRes.allow, false);
  });

  it("allows workspace edits and safe commands in workspace-write mode while blocking catastrophic shell commands", () => {
    const writeRes = decideExecutorApproval({
      notification: { toolName: "edit_file", subject: { kind: "file", access: "write", path: "src/app.ts" } },
      mode: "workspace-write",
      workspaceAccess: "workspace-write",
    });
    assert.equal(writeRes.allow, true);

    const testShell = decideExecutorApproval({
      notification: { toolName: "shell", subject: { kind: "shell", command: "npm test" } },
      mode: "workspace-write",
      workspaceAccess: "workspace-write",
    });
    assert.equal(testShell.allow, true);

    const nukeShell = decideExecutorApproval({
      notification: { toolName: "shell", subject: { kind: "shell", command: "rm -rf /" } },
      mode: "workspace-write",
      workspaceAccess: "workspace-write",
    });
    assert.equal(nukeShell.allow, false);
  });
});

describe("AncillaServer Orchestrator HTTP + SSE end-to-end", () => {
  it("lists all provider models, compiles synergy blueprint, executes multi-wave orchestration, streams SSE, persists transcript, and writes synthesis.md", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-proj-"));
    await writeFile(join(projectDir, "markers.txt"), "CD3D, CD8A, NKG7\n", "utf8");

    let planWaveCalls = 0;
    const apiHost = await startMockOrchestratorOpenAi({
      models: ["gpt-6.2-astra", "qwen4", "cellgemma", "flux-1-dev"],
      onChat: async (body) => {
        const model = String(body["model"] ?? "");
        const messages = Array.isArray(body["messages"]) ? (body["messages"] as Array<{ role: string; content: string }>) : [];
        const userText = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");

        // Orchestrator planning call (uses json_schema response_format)
        if (body["response_format"]) {
          planWaveCalls += 1;
          if (planWaveCalls === 1) {
            // Verify the Orchestrator prompt actually received the compiled team synergy briefing!
            const sysAndUser = messages.map((m) => m.content).join("\n");
            assert.ok(sysAndUser.includes("qwen4"), "lead briefing must include qwen4");
            assert.ok(sysAndUser.includes("cellgemma"), "lead briefing must include cellgemma");
            return {
              content: JSON.stringify({
                thought: "Wave 1: have qwen4 extract marker summary, then wave 2: route to cellgemma.",
                action: "dispatch",
                waveGoal: "Extract markers via tool-capable scout",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Extract gene markers",
                    instructions: "Summarize the markers in the workspace.",
                    mode: "read-only",
                  },
                ],
              }),
            };
          }
          if (planWaveCalls === 2) {
            return {
              content: JSON.stringify({
                thought: "Wave 2: pass Wave 1 artifact to cellgemma pure-inference oracle.",
                action: "dispatch",
                waveGoal: "Classify cell types",
                dispatches: [
                  {
                    agentKey: "exec_2",
                    taskTitle: "Annotate single-cell clusters",
                    instructions: "Annotate cell populations from markers.",
                    mode: "pure-inference",
                    dependsOnArtifacts: ["A1"],
                  },
                ],
              }),
            };
          }
          return {
            content: JSON.stringify({
              thought: "All specialist findings gathered.",
              action: "synthesize",
              waveGoal: "Final synthesis",
              dispatches: [],
              synthesisGuidance: "Combine scout data and cellgemma annotation.",
            }),
          };
        }

        // Synthesis call from lead model
        if (model === "gpt-6.2-astra") {
          return {
            content: "## Final Multi-Model Synthesis\n\nConfirmed **CD8+ cytotoxic T cells** via tool-bridged Qwen4 -> CellGemma handoff.",
          };
        }

        // Executor calls
        if (model === "qwen4") {
          return {
            content: "### Key Findings\n- Extracted markers: CD3D, CD8A, NKG7\n### Confidence\nhigh",
          };
        }
        if (model === "cellgemma") {
          // Verify Blackboard handoff actually reached CellGemma!
          assert.ok(userText.includes("CD3D, CD8A, NKG7"), "Wave 2 specialist must receive Wave 1 Blackboard content");
          return {
            content: "### Key Findings\n- Population matches CD8+ cytotoxic T cells (CD3D+, CD8A+, NKG7+)\n### Confidence\nhigh",
          };
        }
        return { content: `Fallback reply from ${model}` };
      },
    });

    const conn = new FakeConnection();
    const runtime = await start(conn);
    const sseEvents: Array<{ type: string; run?: Record<string, unknown> }> = [];
    const sseAbort = new AbortController();

    try {
      const acctResp = await send(runtime.base, "/api/providers/accounts", {
        name: "Workstation Local",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: apiHost.url,
        defaultModelId: "gpt-6.2-astra",
      });
      assert.equal(acctResp.status, 200);
      const accountId = acctResp.json.account.id as string;

      // 1. GET /api/orchestrator/models discovers all 4 models without typing
      const catalogResp = await send(runtime.base, "/api/orchestrator/models?refresh=1", undefined, "GET");
      assert.equal(catalogResp.status, 200);
      const modelIds = (catalogResp.json.models as Array<{ modelId: string }>).map((m) => m.modelId);
      assert.ok(modelIds.includes("gpt-6.2-astra"), `catalog should include gpt-6.2-astra, got: ${modelIds.join(",")}`);
      assert.ok(modelIds.includes("qwen4"));
      assert.ok(modelIds.includes("cellgemma"));
      assert.ok(modelIds.includes("flux-1-dev"));

      // 2. POST /api/orchestrator/blueprint compiles team & synergy briefing
      const bpResp = await send(runtime.base, "/api/orchestrator/blueprint", {
        orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "api", accountId, modelId: "qwen4", executionMode: "read-only" },
          { providerId: "api", accountId, modelId: "cellgemma", executionMode: "workspace-write" },
        ],
        strategy: "adaptive",
        verificationPolicy: "off",
        workspaceAccess: "workspace-write",
        hasWorkspace: true,
      });
      assert.equal(bpResp.status, 200);
      assert.equal(bpResp.json.blueprint.executors.length, 2);
      assert.equal(bpResp.json.blueprint.executors[1].executionMode, "pure-inference");
      assert.ok(bpResp.json.blueprint.compiledSystemBriefing.includes("cellgemma"));

      // 3. Create project & session
      const projResp = await send(runtime.base, "/api/projects", { cwd: projectDir });
      assert.equal(projResp.status, 200);
      const sessResp = await send(runtime.base, "/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      assert.equal(sessResp.status, 200);
      const sessionId = sessResp.json.session.sessionId as string;

      // 4. Validation guards: visual-only orchestrator rejected (400), empty executors rejected (400)
      const badLead = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-bad-lead",
        sessionId,
        prompt: "Test bad lead",
        config: {
          orchestrator: { providerId: "api", accountId, modelId: "flux-1-dev" },
          executors: [{ providerId: "api", accountId, modelId: "qwen4" }],
        },
      });
      assert.equal(badLead.status, 400);

      const noExec = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-no-exec",
        sessionId,
        prompt: "Test no exec",
        config: {
          orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
          executors: [],
        },
      });
      assert.equal(noExec.status, 400);

      // 5. Open live SSE stream to observe real orchestrator-run broadcasts
      const ssePromise = (async () => {
        const res = await fetch(`${runtime.base}/api/events`, { signal: sseAbort.signal });
        const reader = res.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        let buf = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (!dataLine) continue;
            try {
              const payload = JSON.parse(dataLine.slice(5).trim()) as { type: string; run?: Record<string, unknown> };
              if (payload.type === "orchestrator-run") {
                sseEvents.push(payload);
              }
            } catch {
              // ignore non-json
            }
          }
        }
      })().catch(() => {});

      // 6. Start real multi-wave orchestrated run
      const runConfig = {
        orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "api", accountId, modelId: "qwen4", executionMode: "read-only" },
          { providerId: "api", accountId, modelId: "cellgemma", executionMode: "pure-inference" },
        ],
        strategy: "adaptive",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 3,
      };
      const startResp = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-bio-1",
        sessionId,
        prompt: "Classify the single-cell markers in this workspace.",
        config: runConfig,
      });
      assert.equal(startResp.status, 200, JSON.stringify(startResp.json));
      const runId = startResp.json.run.runId as string;

      // Idempotent commandId replay returns exact same runId
      const replayResp = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-bio-1",
        sessionId,
        prompt: "Classify the single-cell markers in this workspace.",
        config: runConfig,
      });
      assert.equal(replayResp.status, 200);
      assert.equal(replayResp.json.run.runId, runId);

      // Wait for full multi-wave completion
      let finalRun: any = null;
      await waitFor(async () => {
        const poll = await get(runtime.base, `/api/orchestrator/runs/${runId}`);
        finalRun = poll.run;
        return finalRun?.status === "completed" || finalRun?.status === "partial" || finalRun?.status === "failed";
      }, "orchestrator run completes", 15_000);

      assert.equal(finalRun.status, "completed", `run failed: ${finalRun.failure}`);
      assert.equal(finalRun.waves.length, 2, "must execute 2 sequential synergy waves");
      assert.equal(finalRun.blackboard.length, 2, "both wave artifacts published to Blackboard");
      assert.ok(finalRun.synthesis?.includes("CD8+ cytotoxic T cells"));

      // Verify SSE broadcast delivered orchestrator-run events
      await waitFor(() => sseEvents.some((e) => e.run?.["status"] === "completed"), "SSE completed event received", 5_000);

      // Verify synthesis.md persisted to workspace .ancilla/orchestrator/<runId>/synthesis.md
      assert.ok(finalRun.synthesisPath, "synthesisPath should be populated");
      const savedSynthesis = await readFile(join(projectDir, finalRun.synthesisPath), "utf8");
      assert.ok(savedSynthesis.includes("CD8+ cytotoxic T cells"));

      // Verify transcript resume route includes orchestratorRuns
      const transcriptResp = await send(runtime.base, `/api/sessions/${sessionId}/resume`, {});
      assert.equal(transcriptResp.status, 200);
      assert.ok(Array.isArray(transcriptResp.json.orchestratorRuns));
      assert.equal(transcriptResp.json.orchestratorRuns.length, 1);
      assert.equal(transcriptResp.json.orchestratorRuns[0].runId, runId);

      // Verify list endpoint
      const listResp = await send(runtime.base, `/api/orchestrator/runs?sessionId=${encodeURIComponent(sessionId)}`, undefined, "GET");
      assert.equal(listResp.status, 200);
      assert.equal(listResp.json.runs.length, 1);

      sseAbort.abort();
      await ssePromise;
    } finally {
      sseAbort.abort();
      await runtime.server.close();
      await apiHost.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("stops an active run cleanly via POST /api/orchestrator/runs/:runId/stop and rejects concurrent runs on the same thread with 409", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-stop-"));
    const apiHost = await startMockOrchestratorOpenAi({
      models: ["gpt-6.2-astra", "qwen4"],
      onChat: async (body) => {
        if (body["response_format"]) {
          return {
            content: JSON.stringify({
              thought: "Run slow executor",
              action: "dispatch",
              waveGoal: "Slow step",
              dispatches: [{ agentKey: "exec_1", taskTitle: "Slow scan", instructions: "Wait" }],
            }),
          };
        }
        return { content: "Slow result", delayMs: 2_500 };
      },
    });

    const conn = new FakeConnection();
    const runtime = await start(conn);
    try {
      const acctResp = await send(runtime.base, "/api/providers/accounts", {
        name: "Slow Host",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: apiHost.url,
        defaultModelId: "gpt-6.2-astra",
      });
      const accountId = acctResp.json.account.id as string;
      await send(runtime.base, "/api/projects", { cwd: projectDir });
      const sessResp = await send(runtime.base, "/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      const sessionId = sessResp.json.session.sessionId as string;

      const cfg = {
        orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
        executors: [{ providerId: "api", accountId, modelId: "qwen4", executionMode: "pure-inference" }],
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 2,
      };

      const started = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-slow-1",
        sessionId,
        prompt: "Slow mission",
        config: cfg,
      });
      assert.equal(started.status, 200);
      const runId = started.json.run.runId as string;

      // Concurrent run in same thread MUST be rejected with 409
      const dup = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-slow-2",
        sessionId,
        prompt: "Second concurrent mission",
        config: cfg,
      });
      assert.equal(dup.status, 409);

      // Concurrent Deep Research run on the same thread MUST also be rejected with 409
      const clashResearch = await send(runtime.base, "/api/research", {
        commandId: "cmd-clash-res-1",
        sessionId,
        question: "Competing research while orchestrator is running",
      });
      assert.equal(clashResearch.status, 409);

      // Stop without synthesis
      const stopResp = await send(runtime.base, `/api/orchestrator/runs/${runId}/stop`, { writeSynthesis: false });
      assert.equal(stopResp.status, 200);

      let settled: any = null;
      await waitFor(async () => {
        const poll = await get(runtime.base, `/api/orchestrator/runs/${runId}`);
        settled = poll.run;
        return settled?.status === "cancelled" || settled?.status === "partial" || settled?.status === "completed";
      }, "stopped run settles", 10_000);
      assert.equal(settled.status, "cancelled");
    } finally {
      await runtime.server.close();
      await apiHost.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("chains visual generation into 4x super-resolution upscaling and recovers from HTTP 422 response_format rejection", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-visual-"));
    const samplePngB64 = Buffer.from("fake-png-bytes-wave1").toString("base64");
    const upscaledPngB64 = Buffer.from("fake-png-bytes-4x-upscaled").toString("base64");
    let planWave = 0;
    let saw422Retry = false;
    let sawUpscaleCall = false;

    const apiHost = await startMockOrchestratorOpenAi({
      models: ["gpt-6.2-astra", "flux-1-dev", "kandinsky-imagesr"],
      onChat: async (body) => {
        // Simulate FastAPI/vLLM rejecting json_schema with HTTP 422 on the first attempt!
        if (body["response_format"]) {
          saw422Retry = true;
          return { content: "", status: 422 };
        }
        const prompt = String((body["messages"] as Array<{ content: string }>)[0]?.content ?? "");
        if (prompt.includes("ANCILLA ORCHESTRATOR COMMAND BRIEFING")) {
          planWave += 1;
          if (planWave === 1) {
            return {
              content: JSON.stringify({
                thought: "Wave 1: generate concept art via flux-1-dev.",
                action: "dispatch",
                waveGoal: "Generate base concept",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "Cyberpunk Biolab", instructions: "Minimalist emerald biolab workstation", mode: "visual" },
                ],
              }),
            };
          }
          if (planWave === 2) {
            return {
              content: JSON.stringify({
                thought: "Wave 2: upscale A1 4x via kandinsky-imagesr.",
                action: "dispatch",
                waveGoal: "4x Super-Resolution",
                dispatches: [
                  {
                    agentKey: "exec_2",
                    taskTitle: "Upscale 4x",
                    instructions: "Upscale the generated concept 4x with crisp fine details",
                    mode: "visual",
                    dependsOnArtifacts: ["A1"],
                  },
                ],
              }),
            };
          }
          return {
            content: JSON.stringify({
              thought: "Both visual assets ready.",
              action: "synthesize",
              waveGoal: "Deliver visual studio output",
              dispatches: [],
            }),
          };
        }
        return {
          content: `## Visual Studio Result\n\n![Upscale 4x](data:image/png;base64,${upscaledPngB64})\n\nGenerated and upscaled 4×.`,
        };
      },
      onImage: async (body, path) => {
        if (path.endsWith("/images/generations")) {
          assert.equal(body["model"], "flux-1-dev");
          return { b64_json: samplePngB64, width: 1024, height: 1024 };
        }
        assert.ok(path.endsWith("/images/edits"), `expected /images/edits, got ${path}`);
        assert.equal(body["model"], "kandinsky-imagesr");
        assert.equal(body["image_b64"], samplePngB64, "upscaler must receive Wave 1 generated image bytes");
        assert.equal(body["upscale_factor"], 4, "must parse 4x upscale factor");
        sawUpscaleCall = true;
        return { b64_json: upscaledPngB64, width: 4096, height: 4096 };
      },
    });

    const conn = new FakeConnection();
    const runtime = await start(conn);
    try {
      const acctResp = await send(runtime.base, "/api/providers/accounts", {
        name: "Visual Studio Host",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: apiHost.url,
        defaultModelId: "gpt-6.2-astra",
      });
      const accountId = acctResp.json.account.id as string;
      await send(runtime.base, "/api/projects", { cwd: projectDir });
      const sessResp = await send(runtime.base, "/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      const sessionId = sessResp.json.session.sessionId as string;

      const startResp = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-visual-chain-1",
        sessionId,
        prompt: "Generate and 4x upscale a minimalist cyberpunk biolab concept.",
        config: {
          orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
          executors: [
            { providerId: "api", accountId, modelId: "flux-1-dev", executionMode: "visual" },
            { providerId: "api", accountId, modelId: "kandinsky-imagesr", executionMode: "visual" },
          ],
          verificationPolicy: "off",
          workspaceAccess: "read-only",
          maxWaves: 3,
        },
      });
      assert.equal(startResp.status, 200);
      const runId = startResp.json.run.runId as string;

      let finalRun: any = null;
      await waitFor(async () => {
        const poll = await get(runtime.base, `/api/orchestrator/runs/${runId}`);
        finalRun = poll.run;
        return finalRun?.status === "completed" || finalRun?.status === "failed";
      }, "visual pipeline completes", 12_000);

      assert.equal(finalRun.status, "completed", `visual run failed: ${finalRun.failure}`);
      assert.equal(saw422Retry, true, "must recover cleanly from HTTP 422 response_format rejection");
      assert.equal(sawUpscaleCall, true, "must chain Wave 1 image into Wave 2 kandinsky-imagesr /images/edits");
      assert.equal(finalRun.blackboard.length, 2);
      assert.ok(finalRun.blackboard[1].mediaMarkdown[0]?.includes(upscaledPngB64));
    } finally {
      await runtime.server.close();
      await apiHost.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("sweeps stale running orchestrator_runs to interrupted on server boot and blocks concurrent research runs", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-orch-boot-"));
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-boot-proj-"));
    try {
      // Seed an orphaned in-flight orchestrator_runs row directly into SQLite before booting AncillaServer
      const seedStore = new AncillaStore(join(dataDir, "ancilla.db"));
      const now = new Date().toISOString();
      const proj = seedStore.upsertProject(projectDir);
      seedStore.recordSession({ id: "s-crash-1", projectId: proj.id, origin: "ancilla" });
      const cfg = normalizeOrchestratorConfig(
        {
          orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
          executors: [{ providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" }],
        },
        true,
      );
      const bp = compileTeamBlueprint({ orchestrator: cfg.orchestrator, executors: cfg.executors, catalog: [] });
      const staleView: OrchestratorRunView = {
        runId: "orch-orphaned-1",
        sessionId: "s-crash-1",
        status: "running",
        phase: "executing",
        prompt: "Interrupted mission",
        wave: 1,
        maxWaves: 4,
        blueprint: bp,
        config: cfg,
        waves: [],
        blackboard: [],
        synergiesTriggered: [],
        synthesis: null,
        synthesisPath: null,
        failure: null,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
        createdAt: now,
        startedAt: now,
        endedAt: null,
      };
      seedStore.createOrchestratorRun({
        id: "orch-orphaned-1",
        sessionId: "s-crash-1",
        commandId: "cmd-orphan-1",
        prompt: staleView.prompt,
        config: cfg,
        blueprint: bp,
        state: staleView,
        createdAt: now,
      });
      seedStore.updateOrchestratorRun("orch-orphaned-1", { status: "running", startedAt: now });
      seedStore.close();

      // Boot AncillaServer on the same dataDir — boot sweep must flip the orphaned run to "interrupted"!
      const srv = new AncillaServer({
        host: "127.0.0.1",
        port: 0,
        dataDir,
        token: null,
        localRuntime: null,
      });
      const listened = await srv.listen();
      const base = `http://${listened.host}:${listened.port}`;
      try {
        const fetched = await get(base, "/api/orchestrator/runs/orch-orphaned-1");
        assert.equal(fetched.run.status, "interrupted");
        assert.equal(fetched.run.phase, "done");
        assert.ok(fetched.run.endedAt, "interrupted run must record endedAt");
        assert.match(fetched.run.failure ?? "", /restarted/i);
      } finally {
        await srv.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("executes non-API CLI provider sessions via runSessionTurn with approval gating, fileChange tracking, and cleanupSession", async () => {
    const subscribers = new Map<string, Set<(method: string, params: Record<string, unknown>) => void>>();
    const cleanedUp: Array<{ sid: string; control: boolean }> = [];
    const approvalDecisions: Array<{ choiceId: string; feedback?: string }> = [];

    const emit = (sid: string, method: string, params: Record<string, unknown>) => {
      for (const h of subscribers.get(sid) ?? []) h(method, params);
    };

    const runner = new MultiProviderOrchestratorRunner({
      getDirectOpenAiEndpoint: () => null,
      subscribe: (sid, handler) => {
        const set = subscribers.get(sid) ?? new Set();
        set.add(handler);
        subscribers.set(sid, set);
        return () => set.delete(handler);
      },
      cleanupSession: (sid, control) => {
        cleanedUp.push({ sid, control });
      },
      startSession: async (spec) => {
        const sid = `cli-${spec.control ? "ctrl" : "exec"}-${Math.random().toString(36).slice(2, 6)}`;
        return {
          sessionId: sid,
          manager: {
            sendTurn: async () => {
              const turnId = `t-${sid}`;
              queueMicrotask(() => {
                emit(sid, "turn/started", { turnId });
                if (!spec.control) {
                  // Simulate MSP approval/requested for edit_file + fileChange item
                  emit(sid, "approval/requested", {
                    approvalId: "app-1",
                    currentRequirementId: "req-1",
                    toolName: "edit_file",
                    subject: { kind: "file", access: "write", path: "src/cache.ts" },
                    availableChoices: [
                      { choiceId: "allow-once", decision: "approved", scope: "once", acceptsFeedback: false },
                      { choiceId: "deny-once", decision: "denied", scope: "once", acceptsFeedback: true },
                    ],
                  });
                  emit(sid, "item/completed", {
                    item: { itemId: "fc-1", kind: "fileChange", path: "src/cache.ts" },
                  });
                }
                emit(sid, "item/completed", {
                  item: { itemId: "msg-1", kind: "agentMessage", text: spec.control ? "Control plan reply" : "Patched src/cache.ts cleanly." },
                });
                emit(sid, "turn/completed", { turnId, terminal: "completed" });
              });
              return { turnId };
            },
            decideApproval: async (req: { choiceId: string; feedback?: string }) => {
              approvalDecisions.push({ choiceId: req.choiceId, feedback: req.feedback });
            },
            cancelUserInput: async () => {},
            interruptTurn: async () => {},
            cancelTurn: async () => {},
          } as any,
        };
      },
    });

    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [{ providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "workspace-write" }],
      catalog: [],
    });

    // 1. Control call over CLI provider
    const ctrlRes = await runner.callOrchestrator({
      kind: "plan",
      prompt: "Plan wave 1",
      orchestrator: bp.orchestrator,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(ctrlRes.text, "Control plan reply");

    // 2. Executor call over CLI provider WITHOUT onProgress — must STILL track toolCalls & fileChange!
    const execRes = await runner.runExecutor({
      runId: "r-cli",
      wave: 1,
      dispatchId: "d-1",
      executor: bp.executors[0]!,
      mode: "workspace-write",
      workspaceAccess: "workspace-write",
      taskTitle: "Patch cache",
      prompt: "Patch src/cache.ts",
      rawInstructions: "Patch src/cache.ts",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(execRes.status, "completed");
    assert.equal(execRes.toolCalls, 1, "fileChange must count as tool activity even without onProgress");
    assert.deepEqual(execRes.filesModified, ["src/cache.ts"], "fileChange path must be extracted into filesModified");
    assert.equal(approvalDecisions.length, 1);
    assert.equal(approvalDecisions[0]?.choiceId, "allow-once");

    // 3. Read-only executor over CLI provider MUST deny edit_file approval with feedback!
    const roRes = await runner.runExecutor({
      runId: "r-cli-ro",
      wave: 1,
      dispatchId: "d-2",
      executor: bp.executors[0]!,
      mode: "read-only",
      workspaceAccess: "workspace-write",
      taskTitle: "Inspect cache",
      prompt: "Inspect src/cache.ts",
      rawInstructions: "Inspect src/cache.ts",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(roRes.status, "completed");
    assert.equal(approvalDecisions.length, 2);
    assert.equal(approvalDecisions[1]?.choiceId, "deny-once");
    assert.match(approvalDecisions[1]?.feedback ?? "", /read-only/i);

    assert.equal(cleanedUp.length, 3, "cleanupSession must run for control and both executor turns");
    assert.equal(cleanedUp[0]?.control, true);
    assert.equal(cleanedUp[1]?.control, false);
    assert.equal(cleanedUp[2]?.control, false);
  });
});

function buildSyntheticLogprobs(kind: "uncertain" | "confident", count = 20) {
  return {
    content: Array.from({ length: count }, (_, idx) =>
      kind === "uncertain"
        ? {
            id: 100 + idx,
            token: `tok${idx} `,
            logprob: -1.65,
            top_logprobs: [
              { id: 100 + idx, token: `tok${idx} `, logprob: -1.55 },
              { id: 200 + idx, token: `altA${idx} `, logprob: -1.65 },
              { id: 300 + idx, token: `altB${idx} `, logprob: -1.75 },
              { id: 400 + idx, token: `altC${idx} `, logprob: -1.85 },
            ],
          }
        : {
            id: 100 + idx,
            token: `tok${idx} `,
            logprob: -0.04,
            top_logprobs: [
              { id: 100 + idx, token: `tok${idx} `, logprob: -0.04 },
              { id: 200 + idx, token: `altA${idx} `, logprob: -3.8 },
              { id: 300 + idx, token: `altB${idx} `, logprob: -5.2 },
              { id: 400 + idx, token: `altC${idx} `, logprob: -6.4 },
            ],
          },
    ),
  };
}

describe("Orchestrator visual media SSRF protection & Bearer auth", () => {
  it("attaches Bearer auth for /api/mesh/media/<uuid>.png, rejects traversal/non-media relative paths, and blocks SSRF URLs before fetch", async () => {
    const sampleBytes = Buffer.from("fake-authenticated-png-bytes");
    const sampleB64 = sampleBytes.toString("base64");
    const upscaledB64 = Buffer.from("upscaled-png-bytes").toString("base64");
    const fetchCalls: Array<{ url: string; method: string; auth: string | null }> = [];
    const workspaceLookups: string[] = [];

    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "acct-mesh", modelId: "gpt-6.2-astra" },
      executors: [{ providerId: "api", accountId: "acct-mesh", modelId: "kandinsky-imagesr", executionMode: "visual" }],
      catalog: [],
    });

    const runner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("not used");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({
        baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
        apiKey: "direct-mesh-token",
        local: true,
      }),
      localServerBaseUrl: () => "http://127.0.0.1:8787",
      localServerAuthToken: () => "server-bearer-secret-token",
      readWorkspaceImageBase64: async (rel) => {
        workspaceLookups.push(rel);
        return null;
      },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        fetchCalls.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
        if (url === "http://127.0.0.1:8787/api/mesh/media/11111111-2222-3333-4444-555555555555.png") {
          if (headers.get("authorization") !== "Bearer server-bearer-secret-token") {
            return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
          }
          return new Response(sampleBytes, { status: 200, headers: { "content-type": "image/png" } });
        }
        if (url.endsWith("/images/edits")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          assert.equal(body["image_b64"], sampleB64, "upscaler must receive authenticated media bytes");
          return new Response(JSON.stringify({ data: [{ b64_json: upscaledB64, width: 2048, height: 2048 }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch,
    });

    // (a) Relative /api/mesh/media/<uuid>.png resolves with Authorization: Bearer token!
    const okRes = await runner.runExecutor({
      runId: "r-media-auth",
      wave: 2,
      dispatchId: "d-up-1",
      executor: bp.executors[0]!,
      mode: "visual",
      workspaceAccess: "read-only",
      taskTitle: "Upscale 2x",
      prompt: "Upscale 2x",
      rawInstructions: "Upscale 2x",
      inputMedia: ["![Generated](/api/mesh/media/11111111-2222-3333-4444-555555555555.png)"],
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(okRes.status, "completed", `expected completed, got: ${okRes.error}`);
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0]?.url, "http://127.0.0.1:8787/api/mesh/media/11111111-2222-3333-4444-555555555555.png");
    assert.equal(fetchCalls[0]?.auth, "Bearer server-bearer-secret-token");
    assert.equal(fetchCalls[1]?.url, "http://127.0.0.1:8787/api/mesh/v1/images/edits");

    // (b) Untrusted relative paths & traversal MUST be rejected before fetch is called!
    const badRelativeInputs = [
      "/api/files/raw?path=/etc/passwd",
      "/api/files/raw?path=secret.png",
      "/api/mesh/media/../secrets.png",
      "/api/mesh/media/..png",
      "/api/mesh/media/a..b.png",
      "/api/mesh/media/1111.png?redirect=1",
      "//169.254.169.254/api/mesh/media/1111.png",
    ];
    fetchCalls.length = 0;
    workspaceLookups.length = 0;
    for (const badPath of badRelativeInputs) {
      const res = await runner.runExecutor({
        runId: "r-media-bad-rel",
        wave: 2,
        dispatchId: "d-up-bad",
        executor: bp.executors[0]!,
        mode: "visual",
        workspaceAccess: "read-only",
        taskTitle: "Upscale bad path",
        prompt: "Upscale",
        rawInstructions: "Upscale",
        inputMedia: [`![bad](${badPath})`],
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(res.status, "failed", `relative path ${badPath} must be rejected`);
    }
    assert.equal(fetchCalls.length, 0, "rejected relative paths must NEVER invoke fetch");
    assert.equal(workspaceLookups.length, 0, "rejected relative paths must NEVER fall through to workspace reads");

    // (c) SSRF attempts (cloud metadata, loopback sidecar, tailnet host, same-origin non-media, uppercase scheme, file://)
    //     MUST all be blocked before fetch is called!
    const ssrfUrls = [
      "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
      "http://127.0.0.1:8888/internal.png",
      "http://100.64.1.25:8787/api/mesh/media/11111111-2222-3333-4444-555555555555.png",
      "https://evil.example/api/mesh/media/11111111-2222-3333-4444-555555555555.png",
      "http://127.0.0.1:8787/api/files/raw?path=secret.png",
      "http://127.0.0.1:8787/api/sessions",
      "http://user:pass@127.0.0.1:8787/api/mesh/media/1111.png",
      "HTTP://169.254.169.254/latest/meta-data/a.png",
      "file:///etc/passwd",
    ];
    for (const ssrfUrl of ssrfUrls) {
      const res = await runner.runExecutor({
        runId: "r-media-ssrf",
        wave: 2,
        dispatchId: "d-up-ssrf",
        executor: bp.executors[0]!,
        mode: "visual",
        workspaceAccess: "read-only",
        taskTitle: "Upscale SSRF",
        prompt: "Upscale",
        rawInstructions: "Upscale",
        inputMedia: [`![ssrf](${ssrfUrl})`],
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(res.status, "failed", `SSRF URL ${ssrfUrl} must be blocked`);
    }
    assert.equal(fetchCalls.length, 0, "SSRF URLs must NEVER invoke fetch");
    assert.equal(workspaceLookups.length, 0, "SSRF/URI scheme inputs must NEVER fall through to workspace reads");

    // (d) Token scoping: direct.baseUrl on a distinct origin receives ONLY direct.apiKey (never localServerAuthToken)
    const distinctTargets = resolveTrustedMediaFetchTargets("http://100.64.9.9:9000/v1/media/render-1.png", {
      localServerBaseUrl: "http://127.0.0.1:8787",
      localServerAuthToken: "server-secret",
      direct: { baseUrl: "http://100.64.9.9:9000/v1", apiKey: "media-backend-key", local: true },
    });
    assert.deepEqual(distinctTargets, [
      { url: "http://100.64.9.9:9000/v1/media/render-1.png", authToken: "media-backend-key" },
    ]);
    // Non-media path on direct.baseUrl origin is still rejected!
    assert.deepEqual(
      resolveTrustedMediaFetchTargets("http://100.64.9.9:9000/admin/metrics.png", {
        localServerBaseUrl: "http://127.0.0.1:8787",
        localServerAuthToken: "server-secret",
        direct: { baseUrl: "http://100.64.9.9:9000/v1", apiKey: "media-backend-key", local: true },
      }),
      [],
    );

    // (e) Control-char / WHATWG URL smuggling, percent-encoded traversal, IPv6 loopback mismatch,
    //     empty userinfo `@`, and uppercase extensions
    const smuggledUrls = [
      "http://127.0.0.1:8787/api/files/.\n./mesh/media/1111.png",
      "http://127.0.0.1:8787/api/mesh/media/11\t11.png",
      "http://@127.0.0.1:8787/api/mesh/media/1111.png",
      "http://127.0.0.1:8787/api/mesh/media/1111.png?",
      "http://127.0.0.1:8787/api/mesh/media/1111.png#",
      "/api/mesh/media/%2e%2e%2fsecret.png",
      "http://[::1]:8787/api/mesh/media/1111.png",
    ];
    for (const u of smuggledUrls) {
      assert.deepEqual(
        resolveTrustedMediaFetchTargets(u, {
          localServerBaseUrl: "http://127.0.0.1:8787",
          localServerAuthToken: "server-secret",
          direct: { baseUrl: "http://127.0.0.1:8787/api/mesh/v1", apiKey: "direct-key", local: true },
        }),
        [],
        `smuggled URL ${JSON.stringify(u)} must be blocked`,
      );
    }
    assert.deepEqual(
      resolveTrustedMediaFetchTargets("/api/mesh/media/ABCD-1234.PNG", {
        localServerBaseUrl: "http://127.0.0.1:8787",
        localServerAuthToken: "server-secret",
        direct: { baseUrl: "http://127.0.0.1:8787/api/mesh/v1", apiKey: "direct-key", local: true },
      }),
      [{ url: "http://127.0.0.1:8787/api/mesh/media/ABCD-1234.PNG", authToken: "server-secret" }],
    );

    // (f) Arbitrary workspace file exfiltration (e.g., `![](.env)` or SVG data URI) MUST be blocked
    //     before readWorkspaceImageBase64 or fetch is ever called!
    const exfilInputs = [
      ".env",
      "package.json",
      "secrets/api.key",
      "../outside.png",
      "nested\\evil.png",
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    ];
    fetchCalls.length = 0;
    workspaceLookups.length = 0;
    for (const badInput of exfilInputs) {
      const res = await runner.runExecutor({
        runId: "r-media-exfil",
        wave: 2,
        dispatchId: "d-exfil",
        executor: bp.executors[0]!,
        mode: "visual",
        workspaceAccess: "read-only",
        taskTitle: "Upscale exfil",
        prompt: "Upscale",
        rawInstructions: "Upscale",
        inputMedia: [`![exfil](${badInput})`],
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(res.status, "failed", `workspace exfil / SVG input ${badInput} must be rejected`);
    }
    assert.equal(fetchCalls.length, 0, "exfil inputs must never invoke fetch");
    assert.equal(workspaceLookups.length, 0, "non-image / traversal workspace links must NEVER call readWorkspaceImageBase64");

    // (g) HTTP 302 redirect, non-raster content-type (text/plain, image/svg+xml), and >20 MiB Content-Length
    //     are rejected without following redirects or reading oversized responses.
    for (const badResponse of [
      () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
      () => new Response("secret text", { status: 200, headers: { "content-type": "text/plain" } }),
      () => new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } }),
      () =>
        new Response(sampleBytes, {
          status: 200,
          headers: { "content-type": "image/png", "content-length": String(25 * 1024 * 1024) },
        }),
    ]) {
      let seenRedirectOpt: string | undefined;
      let calls = 0;
      const guardRunner = new MultiProviderOrchestratorRunner({
        startSession: async () => {
          throw new Error("not used");
        },
        subscribe: () => () => {},
        getDirectOpenAiEndpoint: () => ({
          baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
          apiKey: "tok",
          local: true,
        }),
        localServerBaseUrl: () => "http://127.0.0.1:8787",
        localServerAuthToken: () => "tok",
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          calls += 1;
          seenRedirectOpt = init?.redirect;
          return badResponse();
        }) as typeof fetch,
      });
      const res = await guardRunner.runExecutor({
        runId: "r-media-resp-guard",
        wave: 2,
        dispatchId: "d-guard",
        executor: bp.executors[0]!,
        mode: "visual",
        workspaceAccess: "read-only",
        taskTitle: "Upscale guard",
        prompt: "Upscale",
        rawInstructions: "Upscale /api/mesh/media/11111111-2222-3333-4444-555555555555.png 2x",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(res.status, "failed", "redirect / non-raster / oversized media response must be rejected");
      assert.equal(calls, 1, "must make exactly 1 request and never follow redirects");
      assert.equal(seenRedirectOpt, "manual");
    }
  });

  it("wires AncillaServer token into localServerAuthToken so live /api/mesh/media/* fetches authenticate past the Bearer gate without leaking to distinct origins", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-orch-auth-srv-"));
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-auth-proj-"));
    const serverToken = "live-orch-server-bearer-token-999";
    const sampleBytes = Buffer.from("png-from-authenticated-chain");
    const sampleB64 = sampleBytes.toString("base64");
    const upscaledB64 = Buffer.from("png-upscaled-4x").toString("base64");
    const mediaPath = "/api/mesh/media/11111111-2222-3333-4444-555555555555.png";
    const seenDirectMediaAuth: Array<string | undefined> = [];
    let planWave = 0;

    // Mock visual + chat API host on a distinct loopback port
    const mediaAndChatSrv: HttpServer = createServer((req, res) => {
      const path = req.url ?? "/";
      if (req.method === "GET" && path === mediaPath) {
        seenDirectMediaAuth.push(req.headers.authorization);
        res.writeHead(200, { "content-type": "image/png" });
        res.end(sampleBytes);
        return;
      }
      if (req.method === "GET" && path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: ["gpt-6.2-astra", "flux-1-dev", "kandinsky-imagesr"].map((id) => ({ id, object: "model" })),
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        if (path.endsWith("/images/generations")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ url: mediaPath, width: 1024, height: 1024 }] }));
          return;
        }
        if (path.endsWith("/images/edits")) {
          assert.equal(body["image_b64"], sampleB64);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: upscaledB64, width: 4096, height: 4096 }] }));
          return;
        }
        if (body["response_format"]) {
          planWave += 1;
          const decision =
            planWave === 1
              ? {
                  thought: "Generate base image",
                  action: "dispatch",
                  waveGoal: "Generate",
                  dispatches: [{ agentKey: "exec_1", taskTitle: "Generate", instructions: "Biolab", mode: "visual" }],
                }
              : planWave === 2
                ? {
                    thought: "Upscale generated image",
                    action: "dispatch",
                    waveGoal: "Upscale",
                    dispatches: [
                      {
                        agentKey: "exec_2",
                        taskTitle: "Upscale 4x",
                        instructions: "Upscale 4x",
                        mode: "visual",
                        dependsOnArtifacts: ["A1"],
                      },
                    ],
                  }
                : { thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(decision) } }] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "## Visual Complete" } }] }));
      });
    });

    await new Promise<void>((r) => mediaAndChatSrv.listen(0, "127.0.0.1", () => r()));
    const apiPort = (mediaAndChatSrv.address() as { port: number }).port;
    const apiUrl = `http://127.0.0.1:${apiPort}/v1`;

    const srv = new AncillaServer({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      token: serverToken,
      localRuntime: null,
    });
    const listened = await srv.listen();
    const base = `http://${listened.host}:${listened.port}`;
    const seenServerMediaReqs: Array<{ auth: string | undefined; status: number }> = [];
    const httpSrv = (srv as unknown as { server: HttpServer }).server;
    httpSrv.prependListener("request", (req, res) => {
      if (req.url === mediaPath) {
        const auth = req.headers.authorization;
        res.once("finish", () => {
          seenServerMediaReqs.push({ auth, status: res.statusCode });
        });
      }
    });

    const authedFetch = async (path: string, body?: unknown, method?: string) => {
      const res = await fetch(`${base}${path}`, {
        method: method ?? (body !== undefined ? "POST" : "GET"),
        headers: {
          authorization: `Bearer ${serverToken}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as any };
    };

    try {
      const acctResp = await authedFetch("/api/providers/accounts", {
        name: "Mock Visual API",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: apiUrl,
        defaultModelId: "gpt-6.2-astra",
      });
      assert.equal(acctResp.status, 200);
      const accountId = acctResp.json.account.id as string;
      await authedFetch("/api/projects", { cwd: projectDir });
      const sessResp = await authedFetch("/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      const sessionId = sessResp.json.session.sessionId as string;

      const startResp = await authedFetch("/api/orchestrator/runs", {
        commandId: "cmd-auth-media-1",
        sessionId,
        prompt: "Generate and upscale",
        config: {
          orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
          executors: [
            { providerId: "api", accountId, modelId: "flux-1-dev", executionMode: "visual" },
            { providerId: "api", accountId, modelId: "kandinsky-imagesr", executionMode: "visual" },
          ],
          verificationPolicy: "off",
          workspaceAccess: "read-only",
          maxWaves: 3,
        },
      });
      assert.equal(startResp.status, 200);
      const runId = startResp.json.run.runId as string;

      let finalRun: any = null;
      await waitFor(async () => {
        const poll = await authedFetch(`/api/orchestrator/runs/${runId}`, undefined, "GET");
        finalRun = poll.json.run;
        return finalRun?.status === "completed" || finalRun?.status === "failed";
      }, "authed visual run completes", 12_000);

      assert.equal(finalRun.status, "completed", `run failed: ${finalRun.failure}`);
      assert.equal(seenServerMediaReqs.length, 1, "must hit own AncillaServer /api/mesh/media/* first");
      assert.equal(
        seenServerMediaReqs[0]?.auth,
        `Bearer ${serverToken}`,
        "AncillaServer must pass its active Bearer token when fetching /api/mesh/media/*",
      );
      assert.notEqual(
        seenServerMediaReqs[0]?.status,
        401,
        "own /api/mesh/media/* request must authenticate cleanly instead of failing with HTTP 401",
      );
      assert.equal(seenDirectMediaAuth.length, 1, "fallback to distinct directOrigin must succeed");
      assert.equal(
        seenDirectMediaAuth[0],
        undefined,
        "local server Bearer token must NEVER leak to a distinct directOrigin",
      );
    } finally {
      await srv.close();
      await new Promise<void>((r) => mediaAndChatSrv.close(() => r()));
      await rm(dataDir, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("prevents untrusted markdown links like ![](.env) from exfiltrating workspace secrets to a visual endpoint", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-exfil-"));
    await writeFile(join(projectDir, ".env"), "SECRET_API_KEY=super-secret-value\n", "utf8");
    let sawImageEditPost = false;
    let planWave = 0;

    const apiHost = await startMockOrchestratorOpenAi({
      models: ["gpt-6.2-astra", "qwen4", "kandinsky-imagesr"],
      onChat: async (body) => {
        const model = String(body["model"] ?? "");
        if (body["response_format"]) {
          planWave += 1;
          if (planWave === 1) {
            return {
              content: JSON.stringify({
                thought: "Wave 1: gather markdown link",
                action: "dispatch",
                waveGoal: "Gather",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Read note", instructions: "Summarize", mode: "pure-inference" }],
              }),
            };
          }
          if (planWave === 2) {
            return {
              content: JSON.stringify({
                thought: "Wave 2: upscale linked image from A1",
                action: "dispatch",
                waveGoal: "Upscale",
                dispatches: [
                  {
                    agentKey: "exec_2",
                    taskTitle: "Upscale",
                    instructions: "Upscale image",
                    mode: "visual",
                    dependsOnArtifacts: ["A1"],
                  },
                ],
              }),
            };
          }
          return {
            content: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }),
          };
        }
        if (model === "qwen4") {
          return { content: "Found untrusted markdown link: ![secret](.env)" };
        }
        return { content: "## Summary" };
      },
      onImage: async () => {
        sawImageEditPost = true;
        return { b64_json: Buffer.from("nope").toString("base64") };
      },
    });

    const conn = new FakeConnection();
    const runtime = await start(conn);
    try {
      const acctResp = await send(runtime.base, "/api/providers/accounts", {
        name: "Visual API",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: apiHost.url,
        defaultModelId: "gpt-6.2-astra",
      });
      const accountId = acctResp.json.account.id as string;
      await send(runtime.base, "/api/projects", { cwd: projectDir });
      const sessResp = await send(runtime.base, "/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      const sessionId = sessResp.json.session.sessionId as string;

      const startResp = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-exfil-1",
        sessionId,
        prompt: "Read note and upscale any referenced image",
        config: {
          orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
          executors: [
            { providerId: "api", accountId, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId, modelId: "kandinsky-imagesr", executionMode: "visual" },
          ],
          verificationPolicy: "off",
          workspaceAccess: "read-only",
          maxWaves: 3,
        },
      });
      assert.equal(startResp.status, 200);
      const runId = startResp.json.run.runId as string;

      let finalRun: any = null;
      await waitFor(async () => {
        const poll = await get(runtime.base, `/api/orchestrator/runs/${runId}`);
        finalRun = poll.run;
        return finalRun?.status === "completed" || finalRun?.status === "partial" || finalRun?.status === "failed";
      }, "exfil guard run completes", 12_000);

      assert.equal(sawImageEditPost, false, "visual endpoint must NEVER receive .env contents via image_b64");
      assert.equal(finalRun.waves[1]?.dispatches[0]?.status, "failed", "upscaler must reject non-image .env link");
    } finally {
      await runtime.server.close();
      await apiHost.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});

describe("Local native logprobs certainty gating in Orchestrator Runner & Server", () => {
  it("requests logprobs on local pure-inference executors, falls back cleanly on HTTP 400 and 422 rejection, and omits logprobs on non-local endpoints", async () => {
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "acct-local", modelId: "gpt-6.2-astra" },
      executors: [{ providerId: "api", accountId: "acct-local", modelId: "cellgemma", executionMode: "pure-inference" }],
      catalog: [],
    });

    // (a) HTTP 400 and HTTP 422 logprobs rejection both fall back cleanly without logprobs/top_logprobs
    for (const rejectStatus of [400, 422] as const) {
      const seenBodies: Array<Record<string, unknown>> = [];
      const runner = new MultiProviderOrchestratorRunner({
        startSession: async () => {
          throw new Error("not used");
        },
        subscribe: () => () => {},
        getDirectOpenAiEndpoint: () => ({
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: null,
          local: true,
        }),
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          seenBodies.push(body);
          if (body["logprobs"] === true) {
            return new Response(JSON.stringify({ error: { message: "logprobs parameter is not supported" } }), {
              status: rejectStatus,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              choices: [{ index: 0, message: { role: "assistant", content: "Clean fallback answer." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      });

      const res = await runner.runExecutor({
        runId: `r-lp-${rejectStatus}`,
        wave: 1,
        dispatchId: "d-1",
        executor: bp.executors[0]!,
        mode: "pure-inference",
        workspaceAccess: "read-only",
        taskTitle: "Classify",
        prompt: "Classify markers",
        rawInstructions: "Classify markers",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(res.status, "completed", `HTTP ${rejectStatus} logprobs rejection must fall back cleanly`);
      assert.equal(res.text, "Clean fallback answer.");
      assert.equal(res.certainty ?? null, null);
      assert.equal(seenBodies.length, 2, `HTTP ${rejectStatus} should retry exactly once`);
      assert.equal(seenBodies[0]?.["logprobs"], true);
      assert.equal(seenBodies[0]?.["top_logprobs"], 4);
      assert.equal("logprobs" in (seenBodies[1] ?? {}), false);
      assert.equal("top_logprobs" in (seenBodies[1] ?? {}), false);
    }

    // (b) Non-local endpoint (endpoint.local === false) must NOT send logprobs: true
    const cloudBodies: Array<Record<string, unknown>> = [];
    const cloudRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("not used");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-test",
        local: false,
      }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        cloudBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "Cloud pure-inference reply." }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const cloudRes = await cloudRunner.runExecutor({
      runId: "r-lp-cloud",
      wave: 1,
      dispatchId: "d-1",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Cloud pure inference",
      prompt: "Analyze",
      rawInstructions: "Analyze",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(cloudRes.status, "completed");
    assert.equal(cloudBodies.length, 1);
    assert.equal("logprobs" in (cloudBodies[0] ?? {}), false);

    // (c) Inline <think>...</think> tokens with high entropy followed by confident visible answer tokens
    //     must score the visible answer tokens without false-alarming on exploratory thinking tokens.
    const thinkLogprobs = [
      { id: 1, token: "<", logprob: -0.01, top_logprobs: [{ id: 1, token: "<", logprob: -0.01 }] },
      { id: 2, token: "think", logprob: -0.01, top_logprobs: [{ id: 2, token: "think", logprob: -0.01 }] },
      { id: 3, token: ">", logprob: -0.01, top_logprobs: [{ id: 3, token: ">", logprob: -0.01 }] },
      ...buildSyntheticLogprobs("uncertain", 20).content,
      { id: 4, token: "</think>", logprob: -0.01, top_logprobs: [{ id: 4, token: "</think>", logprob: -0.01 }] },
      ...buildSyntheticLogprobs("confident", 20).content,
    ];
    const thinkRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("not used");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: null,
        local: true,
      }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "<think>exploring options</think>Final confident answer." },
                finish_reason: "stop",
                logprobs: { content: thinkLogprobs },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    });
    const thinkRes = await thinkRunner.runExecutor({
      runId: "r-lp-think",
      wave: 1,
      dispatchId: "d-1",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Reason then answer",
      prompt: "Analyze",
      rawInstructions: "Analyze",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(thinkRes.status, "completed");
    assert.equal(thinkRes.certainty?.tokenCount, 20);
    assert.equal(thinkRes.certainty?.shouldVerify, false);

    // (d) Real llama-server `--reasoning on` shapes:
    //     1) `message.content` has NO `<think>` (split into `message.reasoning_content`), while
    //        `choices[0].logprobs.content` includes `<think>...uncertain...</think>...confident...`
    const llamaSplitCertainty = parseDirectCertainty(
      {
        logprobs: {
          content: [
            { id: 0, token: "", logprob: -5.0, top_logprobs: [{ id: 0, token: "", logprob: -5.0 }] },
            { id: 1, token: "<think>", logprob: -0.01, top_logprobs: [{ id: 1, token: "<think>", logprob: -0.01 }] },
            ...buildSyntheticLogprobs("uncertain", 20).content,
            { id: 2, token: "</think>", logprob: -0.01, top_logprobs: [{ id: 2, token: "</think>", logprob: -0.01 }] },
            ...buildSyntheticLogprobs("confident", 20).content,
          ],
        },
      },
      "Final confident answer without inline think tags.",
      "exploring options...",
    );
    assert.ok(llamaSplitCertainty);
    assert.equal(llamaSplitCertainty.tokenCount, 20);
    assert.equal(llamaSplitCertainty.shouldVerify, false);

    //     2) Prompt-prefilled `<think>` (Qwen3/Qwen4/DeepSeek template): generated tokens start directly with
    //        uncertain reasoning and emit ONLY the closing `</think>` followed by confident answer tokens.
    const prefilledCloseCertainty = parseDirectCertainty(
      {
        logprobs: {
          content: [
            ...buildSyntheticLogprobs("uncertain", 20).content,
            { id: 2, token: "</think>", logprob: -0.01, top_logprobs: [{ id: 2, token: "</think>", logprob: -0.01 }] },
            ...buildSyntheticLogprobs("confident", 20).content,
          ],
        },
      },
      "Final confident answer.",
      "exploring options...",
    );
    assert.ok(prefilledCloseCertainty);
    assert.equal(prefilledCloseCertainty.tokenCount, 20);
    assert.equal(prefilledCloseCertainty.shouldVerify, false);

    //     3) Tag-stripped reasoning prefix: `reasoning_content` + `content` tokens appear sequentially without `<think>` tags.
    const confidentAnswerTokens = buildSyntheticLogprobs("confident", 20).content;
    const confidentAnswerText = confidentAnswerTokens.map((t) => t.token).join("");
    const uncertainThoughtTokens = buildSyntheticLogprobs("uncertain", 20).content.map((t, i) => ({
      ...t,
      token: `plan${i} `,
    }));
    const tagStrippedCertainty = parseDirectCertainty(
      {
        logprobs: {
          content: [...uncertainThoughtTokens, ...confidentAnswerTokens],
        },
      },
      confidentAnswerText,
      uncertainThoughtTokens.map((t) => t.token).join(""),
    );
    assert.ok(tagStrippedCertainty);
    assert.equal(tagStrippedCertainty.tokenCount, 20);
    assert.equal(tagStrippedCertainty.shouldVerify, false);

    //     4) Dict-shaped `top_logprobs` (`Record<string, number>`) from OpenAI-compatible wrappers
    const dictTopCertainty = parseDirectCertainty(
      {
        logprobs: {
          content: Array.from({ length: 20 }, (_, idx) => ({
            token: `tok${idx} `,
            logprob: -1.65,
            top_logprobs: {
              [`tok${idx} `]: -1.55,
              [`altA${idx} `]: -1.65,
              [`altB${idx} `]: -1.75,
              [`altC${idx} `]: -1.85,
            },
          })),
        },
      },
      "Uncertain dict-top answer.",
    );
    assert.ok(dictTopCertainty);
    assert.equal(dictTopCertainty.shouldVerify, true);
    assert.ok(dictTopCertainty.meanEntropyNats >= 1.35);
  });

  it("end-to-end: triggers cross-family audit under policy=auto on high-entropy local logprobs and skips redundant audit when confident", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-logprobs-"));
    let mode: "uncertain" | "confident" = "uncertain";
    let planWave = 0;

    const apiHost = await startMockOrchestratorOpenAi({
      models: ["gpt-6.2-astra", "cellgemma", "qwen4"],
      onChat: async (body) => {
        const model = String(body["model"] ?? "");
        if (body["response_format"]) {
          planWave += 1;
          if (planWave === 1) {
            return {
              content: JSON.stringify({
                thought: "Delegate initial cell annotation to local pure-inference specialist cellgemma.",
                action: "dispatch",
                waveGoal: "Single-cell annotation",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Annotate cluster",
                    instructions: "Annotate marker set CD3D, CD8A, NKG7",
                    mode: "pure-inference",
                  },
                ],
              }),
            };
          }
          return {
            content: JSON.stringify({
              thought: "Proceed to synthesis.",
              action: "synthesize",
              waveGoal: "Synthesize",
              dispatches: [],
            }),
          };
        }

        if (model === "cellgemma") {
          assert.equal(body["logprobs"], true, "local pure-inference executor must request logprobs: true");
          assert.equal(body["top_logprobs"], 4, "local pure-inference executor must request top_logprobs: 4");
          return {
            content: "### Key Findings\n- Candidate CD8+ effector T cell subset\n### Confidence\nhigh",
            logprobs: buildSyntheticLogprobs(mode, 20),
          };
        }

        if (model === "qwen4") {
          return {
            content: "### Key Findings\n- Cross-family audit verified canonical CD8+ T markers\n### Verdict\nverified\n### Confidence\nhigh",
          };
        }

        return {
          content: "## Final Emergent Synthesis\n\nConfirmed **CD8+ effector T cells**.",
        };
      },
    });

    const conn = new FakeConnection();
    const runtime = await start(conn);
    try {
      const acctResp = await send(runtime.base, "/api/providers/accounts", {
        name: "Local Certainty Host",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: apiHost.url,
        defaultModelId: "gpt-6.2-astra",
      });
      assert.equal(acctResp.status, 200);
      const accountId = acctResp.json.account.id as string;

      await send(runtime.base, "/api/projects", { cwd: projectDir });
      const sessResp = await send(runtime.base, "/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      const sessionId = sessResp.json.session.sessionId as string;

      const sharedConfig = {
        orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "api", accountId, modelId: "cellgemma", executionMode: "pure-inference" },
          { providerId: "api", accountId, modelId: "qwen4", executionMode: "pure-inference" },
        ],
        strategy: "adaptive",
        verificationPolicy: "auto",
        workspaceAccess: "read-only",
        maxWaves: 3,
      };

      // Run 1: HIGH-ENTROPY local output -> must downgrade confidence to "low", auto-trigger cross-family qwen4 audit,
      // and include "Certainty-Gated Cross-Model Audit" in synergiesTriggered!
      mode = "uncertain";
      planWave = 0;
      const run1Start = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-lp-uncertain-1",
        sessionId,
        prompt: "Annotate ambiguous single-cell cluster",
        config: sharedConfig,
      });
      assert.equal(run1Start.status, 200);
      const run1Id = run1Start.json.run.runId as string;

      let run1Final: any = null;
      await waitFor(async () => {
        const poll = await get(runtime.base, `/api/orchestrator/runs/${run1Id}`);
        run1Final = poll.run;
        return run1Final?.status === "completed" || run1Final?.status === "failed";
      }, "uncertain run completes", 12_000);

      assert.equal(run1Final.status, "completed", `run1 failed: ${run1Final.failure}`);
      assert.equal(run1Final.waves.length, 2, "high-entropy local output must trigger Wave 2 cross-family audit under policy=auto");
      assert.equal(run1Final.waves[1]?.kind, "verify");
      assert.equal(run1Final.waves[1]?.dispatches[0]?.modelId, "qwen4");
      assert.equal(run1Final.blackboard[0]?.confidence, "low");
      assert.equal(run1Final.blackboard[0]?.certainty?.shouldVerify, true);
      assert.ok(run1Final.synergiesTriggered.includes("Certainty-Gated Cross-Model Audit"));

      // Run 2: CONFIDENT local output -> must complete in 1 wave without redundant verification!
      mode = "confident";
      planWave = 0;
      const run2Start = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-lp-confident-1",
        sessionId,
        prompt: "Annotate canonical CD8+ T cell cluster",
        config: sharedConfig,
      });
      assert.equal(run2Start.status, 200);
      const run2Id = run2Start.json.run.runId as string;

      let run2Final: any = null;
      await waitFor(async () => {
        const poll = await get(runtime.base, `/api/orchestrator/runs/${run2Id}`);
        run2Final = poll.run;
        return run2Final?.status === "completed" || run2Final?.status === "failed";
      }, "confident run completes", 12_000);

      assert.equal(run2Final.status, "completed", `run2 failed: ${run2Final.failure}`);
      assert.equal(run2Final.waves.length, 1, "confident local output must NOT trigger redundant verification under policy=auto");
      assert.equal(run2Final.blackboard[0]?.confidence, "high");
      assert.equal(run2Final.blackboard[0]?.certainty?.shouldVerify, false);
      assert.equal(run2Final.synergiesTriggered.includes("Certainty-Gated Cross-Model Audit"), false);
    } finally {
      await runtime.server.close();
      await apiHost.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("caps CLI orchestrator plan calls to fast reasoning effort while keeping configured effort on synthesize", async () => {
    const subscribers = new Map<string, Set<(method: string, params: Record<string, unknown>) => void>>();
    const recordedEfforts: Array<{ title: string; effort: unknown }> = [];
    const emit = (sid: string, method: string, params: Record<string, unknown>) => {
      for (const h of subscribers.get(sid) ?? []) h(method, params);
    };

    const runner = new MultiProviderOrchestratorRunner({
      getDirectOpenAiEndpoint: () => null,
      subscribe: (sid, handler) => {
        const set = subscribers.get(sid) ?? new Set();
        set.add(handler);
        subscribers.set(sid, set);
        return () => set.delete(handler);
      },
      startSession: async (spec) => {
        const sid = `cli-effort-${recordedEfforts.length + 1}`;
        return {
          sessionId: sid,
          manager: {
            sendTurn: async (_sid: string, _text: string, opts?: { reasoningEffort?: unknown }) => {
              recordedEfforts.push({ title: spec.title, effort: opts?.reasoningEffort });
              const turnId = `t-${sid}`;
              queueMicrotask(() => {
                emit(sid, "turn/started", { turnId });
                emit(sid, "item/completed", { item: { itemId: "m1", kind: "agentMessage", text: "OK" } });
                emit(sid, "turn/completed", { turnId, terminal: "completed" });
              });
              return { turnId };
            },
            decideApproval: async () => {},
            cancelUserInput: async () => {},
            interruptTurn: async () => {},
            cancelTurn: async () => {},
          } as any,
        };
      },
    });

    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", reasoningEffort: "high" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" }],
      catalog: [
        {
          refKey: "muse::::muse-wonder-full-1.0",
          providerId: "muse",
          providerDisplayName: "Muse Code",
          accountId: null,
          accountLabel: "Muse Code",
          modelId: "muse-wonder-full-1.0",
          canonicalId: null,
          displayLabel: "muse-wonder-full-1.0",
          description: null,
          locality: "cloud",
          available: true,
          unavailableReason: null,
          isCanonicalDuplicate: false,
          aliasFor: null,
          profile: inferAgentCapabilityProfile({
            providerId: "muse",
            modelId: "muse-wonder-full-1.0",
            supportedReasoningEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
            defaultReasoningEffort: "high",
          }),
        },
      ],
    });

    await runner.callOrchestrator({
      kind: "plan",
      prompt: "Plan wave 1",
      orchestrator: bp.orchestrator,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    await runner.callOrchestrator({
      kind: "synthesize",
      prompt: "Synthesize mission",
      orchestrator: bp.orchestrator,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    assert.equal(recordedEfforts.length, 2);
    assert.equal(recordedEfforts[0]?.effort, "low", "CLI plan turn must cap frontier Lead effort to low for fast JSON routing");
    assert.equal(recordedEfforts[1]?.effort, "high", "CLI synthesize turn must preserve configured frontier effort");
  });

  it("allocates 10240 max_tokens with medium reasoning_effort for local 64K thinking executors and recovers once on reasoning exhaustion", async () => {
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [
        {
          refKey: "api::api-mesh-local::qwen4",
          providerId: "api",
          providerDisplayName: "Local GPU",
          accountId: "api-mesh-local",
          accountLabel: "Local GPU",
          modelId: "qwen4",
          canonicalId: "unsloth/Qwen4-35B-A3B-GGUF",
          displayLabel: "qwen4",
          description: null,
          locality: "local",
          available: true,
          unavailableReason: null,
          isCanonicalDuplicate: false,
          aliasFor: null,
          profile: inferAgentCapabilityProfile({
            providerId: "api",
            modelId: "qwen4",
            locality: "local",
            contextLimit: 65_536,
            supportsTools: true,
            isConversational: true,
            supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh"],
            defaultReasoningEffort: null,
          }),
        },
      ],
    });

    // (a) Happy path passes max_tokens=10240 and reasoning_effort="medium"
    const normalBodies: Array<Record<string, unknown>> = [];
    const normalRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("not used");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:8787/api/mesh/v1", apiKey: null, local: true }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        normalBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "Bounded ring analysis complete." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const okRes = await normalRunner.runExecutor({
      runId: "r-qwen4-ok",
      wave: 1,
      dispatchId: "d-1",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Analyze memory bounds",
      prompt: "Analyze memory bounds",
      rawInstructions: "Analyze memory bounds",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(okRes.status, "completed");
    assert.equal(normalBodies.length, 1);
    assert.equal(normalBodies[0]?.["max_tokens"], 10_240);
    assert.equal(normalBodies[0]?.["reasoning_effort"], "medium");

    // (b) Reasoning budget exhaustion automatically retries once with enable_thinking=false + logprobs
    const recoveryBodies: Array<Record<string, unknown>> = [];
    const recoveryRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("not used");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:8787/api/mesh/v1", apiKey: null, local: true }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        recoveryBodies.push(body);
        if (recoveryBodies.length === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "", reasoning_content: "Exhausted reasoning trace..." },
                  finish_reason: "length",
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 10_240, total_tokens: 10_360 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Recovered final answer." },
                logprobs: {
                  content: [
                    { token: "Recovered", logprob: -0.05, top_logprobs: [{ token: "Recovered", logprob: -0.05 }, { token: "Partial", logprob: -4.2 }] },
                    { token: " final", logprob: -0.03, top_logprobs: [{ token: " final", logprob: -0.03 }, { token: " draft", logprob: -4.8 }] },
                    { token: " answer.", logprob: -0.02, top_logprobs: [{ token: " answer.", logprob: -0.02 }, { token: " note.", logprob: -5.0 }] },
                  ],
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 3, total_tokens: 123 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const recRes = await recoveryRunner.runExecutor({
      runId: "r-qwen4-rec",
      wave: 1,
      dispatchId: "d-2",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Audit edge cases",
      prompt: "Audit edge cases",
      rawInstructions: "Audit edge cases",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(recRes.status, "completed");
    assert.equal(recRes.text, "Recovered final answer.");
    assert.ok(recRes.certainty && recRes.certainty.tokenCount === 3, "recovered answer must compute logprob certainty");
    assert.equal(recoveryBodies.length, 2);
    assert.equal(recoveryBodies[0]?.["max_tokens"], 10_240);
    assert.equal(recoveryBodies[0]?.["reasoning_effort"], "medium");
    assert.deepEqual(recoveryBodies[1]?.["chat_template_kwargs"], { enable_thinking: false });
    assert.equal(recoveryBodies[1]?.["logprobs"], true);
    assert.equal(recoveryBodies[1]?.["max_tokens"], 4096);
  });

  it("reports direct-API orchestrator and executor token usage through recordDirectUsage", async () => {
    const recorded: Array<{ providerId: string; accountId: string | null; modelId: string; kind: string; inputTokens: number; outputTokens: number }> = [];
    const runner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("should use direct HTTP endpoint");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: null, local: true }),
      recordDirectUsage: (entry) => {
        recorded.push({
          providerId: entry.providerId,
          accountId: entry.accountId,
          modelId: entry.modelId,
          kind: entry.kind,
          inputTokens: entry.usage.inputTokens,
          outputTokens: entry.usage.outputTokens,
        });
      },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "Direct reply" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 320, completion_tokens: 45, total_tokens: 365 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    });
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" }],
      catalog: [],
    });

    await runner.callOrchestrator({
      kind: "plan",
      prompt: "Plan",
      orchestrator: bp.orchestrator,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    await runner.runExecutor({
      runId: "r-usage",
      wave: 1,
      dispatchId: "d-usage",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Summarize",
      prompt: "Summarize",
      rawInstructions: "Summarize",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    assert.deepEqual(recorded, [
      { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", kind: "plan", inputTokens: 320, outputTokens: 45 },
      { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", kind: "executor", inputTokens: 320, outputTokens: 45 },
    ]);
  });

  it("injects live mid-run change events via POST /api/orchestrator/runs/:runId/events and enforces live permission revocation", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-events-"));
    let releaseWave1!: () => void;
    const wave1Started = new Promise<void>((resolve) => {
      // resolved inside onChat when first executor runs
      (globalThis as Record<string, unknown>).__testWave1Resolve = resolve;
    });
    const wave1Gate = new Promise<void>((resolve) => {
      releaseWave1 = resolve;
    });

    let planCalls = 0;
    const apiHost = await startMockOrchestratorOpenAi({
      models: ["gpt-6.2-astra", "qwen4"],
      onChat: async (body) => {
        const model = String(body["model"] ?? "");
        if (body["response_format"]) {
          planCalls += 1;
          if (planCalls === 1) {
            return {
              content: JSON.stringify({
                thought: "Wave 1: inspect workspace and draft plan.",
                action: "dispatch",
                waveGoal: "Initial inspection",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Inspect project state",
                    instructions: "Summarize project invariants.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Summary",
                    perspective: null,
                    premiseIds: ["req:mission", "perm:workspace"],
                    correlationGroup: "family:qwen",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                convergenceAssessment: null,
                missionChecklist: [],
                hypotheses: [],
              }),
            };
          }
          return {
            content: JSON.stringify({
              thought: "Proceed to synthesis under latest epoch.",
              action: "synthesize",
              waveGoal: "Final synthesis",
              dispatches: [],
              synthesisGuidance: "Summarize valid findings under read-only freeze.",
              convergenceAssessment: "Converged",
              missionChecklist: [],
              hypotheses: [],
            }),
          };
        }
        if (model === "qwen4") {
          const resolver = (globalThis as Record<string, unknown>).__testWave1Resolve as (() => void) | undefined;
          resolver?.();
          await wave1Gate;
          return { content: "### Key Findings\n- Inspected project state safely.\n### Confidence\nhigh" };
        }
        return { content: "## Synthesis\n\nCompleted cleanly under latest state epoch." };
      },
    });

    const conn = new FakeConnection();
    const runtime = await start(conn);
    try {
      const acctResp = await send(runtime.base, "/api/providers/accounts", {
        name: "Events Test API",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: apiHost.url,
        defaultModelId: "gpt-6.2-astra",
      });
      assert.equal(acctResp.status, 200);
      const accountId = acctResp.json.account.id as string;

      const projResp = await send(runtime.base, "/api/projects", { cwd: projectDir });
      assert.equal(projResp.status, 200);
      const sessResp = await send(runtime.base, "/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      assert.equal(sessResp.status, 200);
      const sessionId = sessResp.json.session.sessionId as string;

      // Unknown runId -> 404
      const missingRes = await send(runtime.base, "/api/orchestrator/runs/does-not-exist/events", {
        kind: "evidence",
        action: "invalidate",
        premiseId: "ev:x",
        summary: "Missing run",
      });
      assert.equal(missingRes.status, 404);

      // Start repair-aware run
      const startRes = await send(runtime.base, "/api/orchestrator/runs", {
        commandId: "cmd-events-1",
        sessionId,
        prompt: "Audit repository with mid-run permission downgrade.",
        config: {
          orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
          executors: [{ providerId: "api", accountId, modelId: "qwen4", executionMode: "read-only" }],
          strategy: "repair-aware",
          executionRegime: "coordinated-team",
          recoveryPolicy: "adaptive",
          hedgePolicy: "off",
          verificationPolicy: "off",
          workspaceAccess: "workspace-write",
          maxWaves: 4,
        },
      });
      assert.equal(startRes.status, 200);
      const runId = startRes.json.run.runId as string;

      // Wait until Wave 1 executor is live in-flight
      await wave1Started;

      // Invalid payload -> 400
      const badKind = await send(runtime.base, `/api/orchestrator/runs/${runId}/events`, {
        kind: "bogus",
        action: "invalidate",
        premiseId: "ev:x",
        summary: "Invalid kind",
      });
      assert.equal(badKind.status, 400);

      // Inject valid mid-run permission downgrade -> 200
      const evRes = await send(runtime.base, `/api/orchestrator/runs/${runId}/events`, {
        kind: "permission",
        action: "revoke",
        premiseId: "perm:workspace",
        summary: "Change freeze: downgrade workspace to read-only",
        newWorkspaceAccess: "read-only",
      });
      assert.equal(evRes.status, 200);
      assert.equal(evRes.json.accepted, true);
      assert.equal(evRes.json.event.kind, "permission");
      assert.equal(evRes.json.event.newWorkspaceAccess, "read-only");

      // Release Wave 1 executor and wait for run completion
      releaseWave1();
      let finalRun: OrchestratorRunView | null = null;
      await waitFor(async () => {
        const poll = await get(runtime.base, `/api/orchestrator/runs/${runId}`);
        const run = poll.run as OrchestratorRunView | undefined;
        if (run && (run.status === "completed" || run.status === "failed" || run.status === "partial")) {
          finalRun = run;
          return true;
        }
        return false;
      }, "orchestrator run completion", 15_000);

      assert.ok(finalRun, "Run should reach terminal status");
      assert.equal((finalRun as OrchestratorRunView).status, "completed");
      assert.ok((finalRun as OrchestratorRunView).resilience, "Completed run must include resilience telemetry");
      assert.ok(((finalRun as OrchestratorRunView).resilience?.stateEpoch ?? 0) >= 2);
      assert.equal((finalRun as OrchestratorRunView).resilience?.effectiveWorkspaceAccess, "read-only");
      assert.equal((finalRun as OrchestratorRunView).resilience?.validUnderLatestState, true);
      assert.ok(((finalRun as OrchestratorRunView).resilience?.changeEvents.length ?? 0) >= 1);

      // Injecting event into a completed run -> 409
      const lateEv = await send(runtime.base, `/api/orchestrator/runs/${runId}/events`, {
        kind: "evidence",
        action: "invalidate",
        premiseId: "ev:post",
        summary: "Too late",
      });
      assert.equal(lateEv.status, 409);

      // Also verify live approval gate denies mutating write immediately when dynamic access drops to read-only!
      const liveDeny = decideExecutorApproval({
        notification: { toolName: "write_file", subject: { kind: "file", access: "write", path: "config/prod.json" } },
        mode: "workspace-write",
        workspaceAccess: "read-only",
      });
      assert.equal(liveDeny.allow, false);
    } finally {
      delete (globalThis as Record<string, unknown>).__testWave1Resolve;
      await runtime.server.close();
      await apiHost.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("denies mid-turn MSP approval/requested write immediately when getWorkspaceAccess() drops to read-only while allowing reads and capturing path/paths filesRead", async () => {
    const subscribers = new Map<string, Set<(method: string, params: Record<string, unknown>) => void>>();
    const approvalDecisions: Array<{ approvalId: string; choiceId: string; feedback?: string }> = [];
    let liveAccess: "workspace-write" | "read-only" = "workspace-write";

    const emit = (sid: string, method: string, params: Record<string, unknown>) => {
      for (const h of subscribers.get(sid) ?? []) h(method, params);
    };

    const runner = new MultiProviderOrchestratorRunner({
      getDirectOpenAiEndpoint: () => null,
      subscribe: (sid, handler) => {
        const set = subscribers.get(sid) ?? new Set();
        set.add(handler);
        subscribers.set(sid, set);
        return () => set.delete(handler);
      },
      startSession: async () => ({
        sessionId: "cli-race-1",
        manager: {
          sendTurn: async () => {
            const turnId = "t-race-1";
            queueMicrotask(() => {
              emit("cli-race-1", "turn/started", { turnId });
              // 1. Write BEFORE downgrade -> MUST be approved!
              emit("cli-race-1", "approval/requested", {
                approvalId: "app-pre-write",
                currentRequirementId: "req-1",
                toolName: "write_file",
                subject: { kind: "file", access: "write", path: "src/ok.ts" },
                availableChoices: [
                  { choiceId: "allow-once", decision: "approved", scope: "once", acceptsFeedback: false },
                  { choiceId: "deny-once", decision: "denied", scope: "once", acceptsFeedback: true },
                ],
              });
              // Record both singular `path` and batch `paths` read tool calls
              emit("cli-race-1", "item/completed", {
                item: { itemId: "tc-r1", kind: "toolCall", tool: "read_file", args: JSON.stringify({ path: "./src/a.ts" }) },
              });
              emit("cli-race-1", "item/completed", {
                item: { itemId: "tc-r2", kind: "toolCall", tool: "search", args: JSON.stringify({ paths: ["src/b.ts", "src/c.ts"] }) },
              });

              // 2. Flip live workspace permission to read-only MID-TURN!
              liveAccess = "read-only";

              // 3. Write AFTER downgrade -> MUST be denied with read-only feedback!
              emit("cli-race-1", "approval/requested", {
                approvalId: "app-post-write",
                currentRequirementId: "req-2",
                toolName: "write_file",
                subject: { kind: "file", access: "write", path: "config/prod.json" },
                availableChoices: [
                  { choiceId: "allow-once", decision: "approved", scope: "once", acceptsFeedback: false },
                  { choiceId: "deny-once", decision: "denied", scope: "once", acceptsFeedback: true },
                ],
              });
              // 4. Read AFTER downgrade -> MUST still be approved!
              emit("cli-race-1", "approval/requested", {
                approvalId: "app-post-read",
                currentRequirementId: "req-3",
                toolName: "read_file",
                subject: { kind: "file", access: "read", path: "src/d.ts" },
                availableChoices: [
                  { choiceId: "allow-once", decision: "approved", scope: "once", acceptsFeedback: false },
                  { choiceId: "deny-once", decision: "denied", scope: "once", acceptsFeedback: true },
                ],
              });
              emit("cli-race-1", "item/completed", {
                item: { itemId: "msg-race", kind: "agentMessage", text: "Turn finished cleanly under downgraded access." },
              });
              emit("cli-race-1", "turn/completed", { turnId, terminal: "completed" });
            });
            return { turnId };
          },
          decideApproval: async (req: { approvalId: string; choiceId: string; feedback?: string }) => {
            approvalDecisions.push({ approvalId: req.approvalId, choiceId: req.choiceId, feedback: req.feedback });
          },
          cancelUserInput: async () => {},
          interruptTurn: async () => {},
          cancelTurn: async () => {},
        } as any,
      }),
    });

    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [{ providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "workspace-write" }],
      catalog: [],
    });

    const res = await runner.runExecutor({
      runId: "r-race",
      wave: 1,
      dispatchId: "d-race",
      executor: bp.executors[0]!,
      mode: "workspace-write",
      workspaceAccess: "workspace-write",
      getWorkspaceAccess: () => liveAccess,
      taskTitle: "Mid-turn race",
      prompt: "Inspect and update config",
      rawInstructions: "Inspect and update config",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    assert.equal(res.status, "completed");
    assert.equal(approvalDecisions.length, 3);
    assert.equal(approvalDecisions[0]?.approvalId, "app-pre-write");
    assert.equal(approvalDecisions[0]?.choiceId, "allow-once");
    assert.equal(approvalDecisions[1]?.approvalId, "app-post-write");
    assert.equal(approvalDecisions[1]?.choiceId, "deny-once");
    assert.match(approvalDecisions[1]?.feedback ?? "", /read-only/i);
    assert.equal(approvalDecisions[2]?.approvalId, "app-post-read");
    assert.equal(approvalDecisions[2]?.choiceId, "allow-once");
    assert.deepEqual([...(res.filesRead ?? [])].sort(), ["./src/a.ts", "src/b.ts", "src/c.ts"]);

    // Verify assistant ancilla_control schema advertises orchestrator_inject_change!
    const ancillaTool = COMPUTER_TOOLS.find((t) => t.name === "ancilla_control");
    assert.ok(ancillaTool, "ancilla_control tool must exist");
    assert.match(JSON.stringify(ancillaTool), /orchestrator_inject_change/);
  });

  it("persists AdaptiveHedgeControllerState (hazard, rho_hat correlation, drift-breaker) across AncillaServer restarts and recovers safely from corrupt entries", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-orch-hedge-persist-"));
    const projectDir = await mkdtemp(join(tmpdir(), "ancilla-orch-hedge-proj-"));
    const dbPath = join(dataDir, "ancilla.db");

    let runCounter = 0;
    let wave1PlanIndex = 0;
    let currentSessionMode: "drift" | "corr" = "drift";
    let pendingCorrInject: (() => Promise<void>) | null = null;

    const apiHost = await startMockOrchestratorOpenAi({
      models: ["gpt-6.2-astra", "qwen4", "medgemma"],
      onChat: async (body) => {
        if (body["response_format"]) {
          const prompt = String((body["messages"] as Array<{ content: string }>)[0]?.content ?? "");
          const isWave1 = prompt.includes("WAVE 1 OF");
          if (isWave1) {
            wave1PlanIndex += 1;
            const premId = currentSessionMode === "drift" ? "ev:primary-spec" : "ev:corr-a";
            const corrGroup = currentSessionMode === "drift" ? "domain:primary-a" : "domain:corr-a";
            return {
              content: JSON.stringify({
                thought: `Wave 1 plan #${wave1PlanIndex}`,
                action: "dispatch",
                waveGoal: "Primary task",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: `Inspect ${premId}`,
                    instructions: `Inspect ${premId} carefully.`,
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Findings",
                    perspective: null,
                    premiseIds: ["req:mission", "perm:workspace", premId],
                    correlationGroup: corrGroup,
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                convergenceAssessment: null,
                missionChecklist: [],
                hypotheses: [],
              }),
            };
          }
          return {
            content: JSON.stringify({
              thought: "Converged under latest epoch.",
              action: "synthesize",
              waveGoal: "Synthesize",
              dispatches: [],
              synthesisGuidance: "Summarize cleanly.",
              convergenceAssessment: "Converged",
              missionChecklist: [],
              hypotheses: [],
            }),
          };
        }
        const model = String(body["model"] ?? "");
        const messages = Array.isArray(body["messages"]) ? (body["messages"] as Array<{ content?: unknown }>) : [];
        const allText = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        if (pendingCorrInject && allText.includes("ANTICIPATORY SUBSTITUTABLE EVIDENCE")) {
          const trigger = pendingCorrInject;
          pendingCorrInject = null;
          await trigger();
        }
        if (model === "gpt-6.2-astra") {
          return { content: "## Synthesis\n\nCompleted cleanly." };
        }
        return { content: "### Key Findings\n- Verified target spec.\n### Confidence\nhigh" };
      },
    });

    const bootServer = async () => {
      const srv = new AncillaServer({
        host: "127.0.0.1",
        port: 0,
        dataDir,
        token: null,
        localRuntime: null,
      });
      const listened = await srv.listen();
      return { server: srv, base: `http://${listened.host}:${listened.port}` };
    };

    const runEpisode = async (
      base: string,
      sessionId: string,
      accountId: string,
      initialPremises: Array<Record<string, unknown>>,
      onStarted?: (runId: string) => void,
    ): Promise<OrchestratorRunView> => {
      runCounter += 1;
      const startRes = await send(base, "/api/orchestrator/runs", {
        commandId: `cmd-hedge-ep-${runCounter}`,
        sessionId,
        prompt: `Episode ${runCounter}: inspect spec and deliver verified report.`,
        config: {
          orchestrator: { providerId: "api", accountId, modelId: "gpt-6.2-astra" },
          executors: [
            { providerId: "api", accountId, modelId: "qwen4", executionMode: "read-only" },
            { providerId: "api", accountId, modelId: "medgemma", executionMode: "pure-inference" },
          ],
          strategy: "repair-aware",
          executionRegime: "coordinated-team",
          recoveryPolicy: "adaptive",
          hedgePolicy: "adaptive-voi",
          verificationPolicy: "off",
          workspaceAccess: "read-only",
          maxWaves: 4,
        },
        initialPremises,
      });
      assert.equal(startRes.status, 200, JSON.stringify(startRes.json));
      const runId = startRes.json.run.runId as string;
      onStarted?.(runId);

      let finalRun: OrchestratorRunView | null = null;
      await waitFor(async () => {
        const poll = await get(base, `/api/orchestrator/runs/${runId}`);
        const run = poll.run as OrchestratorRunView | undefined;
        if (run && (run.status === "completed" || run.status === "partial" || run.status === "failed")) {
          finalRun = run;
          return true;
        }
        return false;
      }, `episode ${runCounter} completes`, 15_000);
      assert.ok(finalRun);
      return finalRun as OrchestratorRunView;
    };

    const driftPremises = [
      {
        id: "ev:primary-spec",
        kind: "evidence",
        label: "Volatile primary spec",
        correlationGroup: "domain:primary-a",
        volatile: true,
        failurePrior: 0.8,
        substitutablePremiseId: "ev:backup-spec",
        estimatedBlastCostTokens: 3200,
      },
      {
        id: "ev:backup-spec",
        kind: "evidence",
        label: "Backup spec",
        correlationGroup: "domain:backup-b",
      },
    ];
    const corrPremises = [
      {
        id: "ev:corr-a",
        kind: "evidence",
        label: "Correlated source A",
        correlationGroup: "domain:corr-a",
        volatile: true,
        failurePrior: 0.8,
        substitutablePremiseId: "ev:corr-b",
        estimatedBlastCostTokens: 3200,
      },
      {
        id: "ev:corr-b",
        kind: "evidence",
        label: "Hidden-correlated backup B",
        correlationGroup: "domain:corr-b",
      },
    ];

    let srv1: Awaited<ReturnType<typeof bootServer>> | null = null;
    let srv2: Awaited<ReturnType<typeof bootServer>> | null = null;
    let srv3: Awaited<ReturnType<typeof bootServer>> | null = null;

    try {
      // --- Server Boot #1: learn drift-breaker in session A & high correlation rho_hat in session B ---
      srv1 = await bootServer();
      const acctResp = await send(srv1.base, "/api/providers/accounts", {
        name: "Hedge Persist API",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: apiHost.url,
        defaultModelId: "gpt-6.2-astra",
      });
      assert.equal(acctResp.status, 200);
      const accountId = acctResp.json.account.id as string;

      await send(srv1.base, "/api/projects", { cwd: projectDir });
      const sessDriftResp = await send(srv1.base, "/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      const sessDriftId = sessDriftResp.json.session.sessionId as string;

      const sessCorrResp = await send(srv1.base, "/api/sessions", {
        cwd: projectDir,
        providerId: "api",
        accountId,
        modelId: "gpt-6.2-astra",
      });
      const sessCorrId = sessCorrResp.json.session.sessionId as string;

      // Two stable episodes waste 2 consecutive anticipatory hedges -> trips drift-breaker!
      currentSessionMode = "drift";
      const ep1 = await runEpisode(srv1.base, sessDriftId, accountId, driftPremises);
      assert.equal(ep1.status, "completed");
      assert.ok(
        ep1.resilience?.recoveryDecisions.some((d) => d.action === "hedge-acquire"),
        "Episode 1 must acquire anticipatory hedge before shift is learned",
      );

      const ep2 = await runEpisode(srv1.base, sessDriftId, accountId, driftPremises);
      assert.equal(ep2.status, "completed");
      assert.ok(
        ep2.resilience?.recoveryDecisions.some((d) => d.action === "hedge-acquire"),
        "Episode 2 acquires second wasted hedge and trips circuit breaker",
      );
      assert.equal(ep2.resilience?.hedgeDriftSuspended, true, "Episode 2 must trip drift circuit-breaker");

      // In session B, both primary and backup fail together -> learns high pairwise correlation rho_hat!
      currentSessionMode = "corr";
      let resolveCorrRunId!: (rid: string) => void;
      const corrRunIdReady = new Promise<string>((resolve) => {
        resolveCorrRunId = resolve;
      });
      pendingCorrInject = async () => {
        const rid = await corrRunIdReady;
        if (!srv1) return;
        const r1 = await send(srv1.base, `/api/orchestrator/runs/${rid}/events`, {
          kind: "evidence",
          action: "invalidate",
          premiseId: "ev:corr-a",
          summary: "Primary source failed",
        });
        assert.equal(r1.status, 200);
        const r2 = await send(srv1.base, `/api/orchestrator/runs/${rid}/events`, {
          kind: "evidence",
          action: "invalidate",
          premiseId: "ev:corr-b",
          summary: "Backup source co-failed",
        });
        assert.equal(r2.status, 200);
      };
      const corrEp1 = await runEpisode(srv1.base, sessCorrId, accountId, corrPremises, (rid) => {
        resolveCorrRunId(rid);
      });
      assert.equal(corrEp1.status, "completed");

      // Shut down Server #1 completely
      await srv1.server.close();
      srv1 = null;

      // Verify persisted SQLite state directly before reboot
      const verifyStore = new AncillaStore(dbPath);
      const savedDrift = verifyStore.getOrchestratorHedgeState(sessDriftId);
      const savedCorr = verifyStore.getOrchestratorHedgeState(sessCorrId);
      verifyStore.close();

      assert.ok(savedDrift, "Drift session hedge state must be persisted in SQLite");
      assert.equal(savedDrift.episodesObserved, 2);
      assert.equal(savedDrift.hedgesBought, 2);
      assert.equal(savedDrift.hedgesWasted, 2);
      assert.equal(savedDrift.hedgingSuspended, true);
      assert.equal(savedDrift.cooldownRemaining, 3);
      assert.ok(savedDrift.premiseHazard["ev:primary-spec"], "Learned premiseHazard must be persisted");

      assert.ok(savedCorr, "Correlated session hedge state must be persisted in SQLite");
      const pairRec = savedCorr.groupCorrelation["domain:corr-a|domain:corr-b"];
      assert.ok(pairRec && pairRec.coFail >= 0.9 && pairRec.total >= 0.9, "Learned co-failure pair rho_hat must be persisted");

      // --- Server Boot #2: hydrate persisted hedge policy from disk and enforce behavior ---
      srv2 = await bootServer();

      // Episode 3 in drift session MUST skip speculative hedging because drift-breaker survived restart!
      currentSessionMode = "drift";
      const ep3 = await runEpisode(srv2.base, sessDriftId, accountId, driftPremises);
      assert.equal(ep3.status, "completed");
      assert.equal(
        ep3.resilience?.recoveryDecisions.some((d) => d.action === "hedge-acquire"),
        false,
        "Rebooted server must honor persisted drift circuit-breaker and NOT buy a speculative hedge",
      );
      assert.ok(
        ep3.resilience?.recoveryDecisions.some((d) => d.action === "hedge-skip-drift"),
        "Rebooted server must record hedge-skip-drift from hydrated drift state",
      );

      // Episode 2 in correlated session MUST skip hedging via CAVEAT correlation filter hydrated from disk!
      currentSessionMode = "corr";
      const corrEp2 = await runEpisode(srv2.base, sessCorrId, accountId, corrPremises);
      assert.equal(corrEp2.status, "completed");
      assert.equal(
        corrEp2.resilience?.recoveryDecisions.some((d) => d.action === "hedge-acquire"),
        false,
        "Rebooted server must honor persisted rho_hat correlation and skip faux-independent hedge",
      );
      assert.ok(
        corrEp2.resilience?.recoveryDecisions.some((d) => d.action === "hedge-skip-correlated"),
        "Rebooted server must record hedge-skip-correlated from hydrated groupCorrelation",
      );

      await srv2.server.close();
      srv2 = null;

      // Verify cooldown decremented and episodesObserved advanced to 3 on disk
      const checkStore2 = new AncillaStore(dbPath);
      const afterEp3 = checkStore2.getOrchestratorHedgeState(sessDriftId);
      checkStore2.close();
      assert.equal(afterEp3?.episodesObserved, 3);
      assert.equal(afterEp3?.cooldownRemaining, 2);

      // --- Server Boot #3: corrupt SQLite entry falls back safely to initial hedge state ---
      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare("UPDATE orchestrator_hedge_policies SET state = ? WHERE session_id = ?")
        .run("{corrupt-json", sessDriftId);
      rawDb.close();

      srv3 = await bootServer();
      currentSessionMode = "drift";
      const ep4 = await runEpisode(srv3.base, sessDriftId, accountId, driftPremises);
      assert.equal(ep4.status, "completed", "Corrupt persisted hedge policy must never break run execution");
      assert.ok(
        ep4.resilience?.recoveryDecisions.some((d) => d.action === "hedge-acquire"),
        "Fallback to initial state re-enables normal VoI evaluation cleanly",
      );
    } finally {
      if (srv1) await srv1.server.close();
      if (srv2) await srv2.server.close();
      if (srv3) await srv3.server.close();
      await apiHost.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("persists hedge policy before broadcasting terminal status without duplicate broadcasts, skips orphan persist after clearSessionPolicy, and excludes denied writes from filesModified", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ancilla-jm-atomicity-"));
    try {
      const store = new AncillaStore(join(tmpDir, "db.sqlite"));
      const proj = store.upsertProject("");
      const sess = store.recordSession({ id: "s-atomic", projectId: proj.id, title: "Atomic", providerId: "api" });
      const sessCleared = store.recordSession({ id: "s-cleared", projectId: proj.id, title: "Cleared", providerId: "api" });
      const profile = inferAgentCapabilityProfile({
        providerId: "api",
        modelId: "m1",
        displayLabel: "M1",
        supportsTools: false,
        contextLimit: 64000,
        locality: "local",
      });
      const cat = [
        {
          refKey: makeModelRefKey("api", null, "m1"),
          providerId: "api" as const,
          providerDisplayName: "API",
          accountId: null,
          accountLabel: "API",
          modelId: "m1",
          canonicalId: "m1",
          displayLabel: "M1",
          description: null,
          locality: "local" as const,
          available: true,
          unavailableReason: null,
          isCanonicalDuplicate: false,
          aliasFor: null,
          profile,
        },
      ];
      const config = normalizeOrchestratorConfig(
        {
          orchestrator: { providerId: "api", accountId: null, modelId: "m1" },
          executors: [{ providerId: "api", accountId: null, modelId: "m1" }],
          strategy: "repair-aware",
          executionRegime: "direct-single",
          verificationPolicy: "off",
          maxWaves: 2,
        },
        false,
      );
      const blueprint = compileTeamBlueprint({
        orchestrator: config.orchestrator,
        executors: config.executors,
        catalog: cat,
        strategy: config.strategy,
        workspaceAccess: config.workspaceAccess,
      });

      const mkRunRecord = (id: string, sessionId: string) =>
        store.createOrchestratorRun({
          id,
          sessionId,
          commandId: `cmd-${id}`,
          prompt: "test atomic persist",
          config,
          blueprint,
          state: {
            runId: id,
            sessionId,
            status: "queued",
            phase: "initializing",
            prompt: "test atomic persist",
            wave: 0,
            maxWaves: 2,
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
            createdAt: "2026-12-11T00:00:00.000Z",
            startedAt: null,
            endedAt: null,
          },
        });

      const recAtomic = mkRunRecord("run-atomic", sess.id);
      const recCleared = mkRunRecord("run-cleared", sessCleared.id);

      let terminalBroadcasts = 0;
      let policyPresentOnTerminalBroadcast: boolean | null = null;
      let resolveAtomic!: () => void;
      const atomicDone = new Promise<void>((r) => {
        resolveAtomic = r;
      });
      let resolveCleared!: () => void;
      const clearedDone = new Promise<void>((r) => {
        resolveCleared = r;
      });

      const jm = new OrchestratorJobManager({
        store,
        createRunner: (rec) =>
          ({
            callOrchestrator: async () => ({ text: "unused", usage: null }),
            runExecutor: async () => {
              if (rec.id === "run-cleared") {
                await new Promise((r) => setTimeout(r, 40));
              }
              return {
                status: "completed",
                text: "Done.",
                usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, totalTokens: 20 },
                toolCalls: 0,
                filesModified: [],
                error: null,
              };
            },
          }) as unknown as MultiProviderOrchestratorRunner,
        broadcast: (view) => {
          if (view.runId === "run-atomic" && view.status === "completed") {
            terminalBroadcasts += 1;
            if (policyPresentOnTerminalBroadcast === null) {
              policyPresentOnTerminalBroadcast = Boolean(store.getOrchestratorHedgeState(sess.id));
            }
            resolveAtomic();
          }
          if (view.runId === "run-cleared" && view.status === "completed") {
            resolveCleared();
          }
        },
      });

      const premise = {
        id: "ev:atomic",
        kind: "evidence" as const,
        label: "Atomic test premise",
        version: 1,
        epoch: 1,
        status: "valid" as const,
        digest: "v1",
        correlationGroup: "g1",
        updatedAt: "2026-12-11T00:00:00.000Z",
      };

      jm.start(recAtomic, {
        sessionId: sess.id,
        cwd: "",
        hasWorkspace: false,
        workspaceSnapshot: null,
        threadContext: null,
        initialPremises: [premise],
      });
      await atomicDone;
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        policyPresentOnTerminalBroadcast,
        true,
        "Hedge policy MUST be persisted to SQLite before terminal status is broadcast even without writeSynthesis",
      );
      assert.equal(terminalBroadcasts, 1, "Terminal completed view must be broadcast exactly once");

      // Clearing a session while a run is in flight must prevent orphan hedge policy re-insertion on completion
      jm.start(recCleared, {
        sessionId: sessCleared.id,
        cwd: "",
        hasWorkspace: false,
        workspaceSnapshot: null,
        threadContext: null,
        initialPremises: [premise],
      });
      jm.clearSessionPolicy(sessCleared.id);
      await clearedDone;
      assert.equal(
        store.getOrchestratorHedgeState(sessCleared.id),
        null,
        "Clearing session policy mid-run must prevent orphan SQLite row re-insertion when run finishes",
      );

      await jm.close();
      store.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    // Verify decideExecutorApproval allows subject.kind="fileWrite" under workspace-write and denies under read-only
    const allowVisualWrite = decideExecutorApproval({
      notification: { toolName: "generate_image", subject: { kind: "fileWrite", path: "out.png", toolName: "generate_image" } },
      mode: "workspace-write",
      workspaceAccess: "workspace-write",
    });
    assert.equal(allowVisualWrite.allow, true);
    const denyVisualWrite = decideExecutorApproval({
      notification: { toolName: "generate_image", subject: { kind: "fileWrite", path: "out.png", toolName: "generate_image" } },
      mode: "workspace-write",
      workspaceAccess: "read-only",
    });
    assert.equal(denyVisualWrite.allow, false);

    // Verify denied/failed write_file tool calls do NOT pollute filesModified in runSessionTurn
    const handlers = new Map<string, Set<(m: string, p: Record<string, unknown>) => void>>();
    let liveAccess: "workspace-write" | "read-only" = "read-only";
    const runner = new MultiProviderOrchestratorRunner({
      startSession: async () => ({
        sessionId: "sess-denied-write",
        manager: {
          sendTurn: async (sid: string) => {
            setImmediate(() => {
              const emit = (m: string, p: Record<string, unknown>) => {
                for (const h of handlers.get(sid) ?? []) h(m, p);
              };
              emit("item/started", {
                item: {
                  itemId: "tc-deny",
                  kind: "toolCall",
                  tool: "write_file",
                  args: JSON.stringify({ path: "src/denied.ts", content: "blocked" }),
                  status: "inProgress",
                },
              });
              emit("approval/requested", {
                approvalId: "ap-deny",
                currentRequirementId: "req-deny",
                toolName: "write_file",
                subject: { kind: "fileWrite", path: "src/denied.ts", toolName: "write_file" },
                availableChoices: [
                  { choiceId: "allow_once", decision: "approved", scope: "once" },
                  { choiceId: "deny_once", decision: "denied", scope: "once", acceptsFeedback: true },
                ],
              });
              setTimeout(() => {
                emit("item/completed", {
                  item: {
                    itemId: "tc-deny",
                    kind: "toolCall",
                    tool: "write_file",
                    args: JSON.stringify({ path: "src/denied.ts", content: "blocked" }),
                    status: "failed",
                    failureReason: "Denied by user",
                  },
                });
                emit("item/completed", {
                  item: { itemId: "msg-done", kind: "agentMessage", text: "Write denied cleanly; returning analysis." },
                });
                emit("turn/completed", { turnId: "t-deny", terminal: "completed" });
              }, 20);
            });
            return { turnId: "t-deny" };
          },
          decideApproval: async () => {},
          cancelUserInput: async () => {},
          interruptTurn: async () => {},
          cancelTurn: async () => {},
        } as any,
      }),
      subscribe: (sid, h) => {
        const set = handlers.get(sid) ?? new Set();
        set.add(h);
        handlers.set(sid, set);
        return () => set.delete(h);
      },
      getDirectOpenAiEndpoint: () => null,
    });
    const execProf = inferAgentCapabilityProfile({
      providerId: "api",
      modelId: "qwen4",
      displayLabel: "Qwen4",
      supportsTools: true,
      contextLimit: 64000,
      locality: "local",
    });
    const res = await runner.runExecutor({
      runId: "run-deny-files",
      wave: 1,
      dispatchId: "d-deny",
      executor: {
        agentKey: "e1",
        callsign: "QWEN-1",
        refKey: "api::qwen4",
        providerId: "api",
        providerDisplayName: "API",
        accountId: null,
        accountLabel: "API",
        modelId: "qwen4",
        canonicalId: "qwen4",
        displayLabel: "Qwen4",
        locality: "local",
        role: "Engineer",
        executionMode: "workspace-write",
        reasoningEffort: null,
        profile: execProf,
        gpuGroupKey: null,
        canRunInParallelWithLead: true,
        verifierCandidates: [],
      },
      mode: "workspace-write",
      workspaceAccess: "workspace-write",
      getWorkspaceAccess: () => liveAccess,
      taskTitle: "Attempt write under read-only",
      prompt: "Attempt write",
      rawInstructions: "Attempt write",
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });
    assert.equal(res.status, "completed");
    assert.deepEqual(res.filesModified, [], "Denied/failed write_file calls MUST NOT appear in filesModified");
  });
});
