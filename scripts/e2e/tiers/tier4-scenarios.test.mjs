import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir, LOCAL_MODEL_CATALOG } from "../lib/config.mjs";
import { validateCompactResult } from "../lib/contracts.mjs";
import { createFakeCliSuite } from "../lib/fake-cli.mjs";
import {
  createWorkspaceCopy,
  loadServerModule,
  loadUiModelModule,
} from "../lib/server-harness.mjs";

function makeEchoExec() {
  return async () => ({ stdout: "muse 1.1.1\n", exitCode: 0 });
}

async function disableTitleWorker(client) {
  const res = await client.request("/api/title-settings", {
    method: "PATCH",
    body: { enabled: false },
  });
  assert.equal(res.status, 200, `PATCH /api/title-settings failed: ${res.text}`);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

export const TIER4_TESTS = [
  {
    id: "T4-S01",
    async run(ctx) {
      if (ctx.mode === "live" || ctx.mode === "all") {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        try {
          await ctx.withLiveSession(
            {
              cwd: ws,
              providerId: "api",
              accountId: "api-mesh-local",
              modelId: "qwen4",
              approvalMode: "allowAll",
              createWorkspace: false,
            },
            async ({ client, sessionId }) => {
              const t1 = await client.runTurnAndWait(sessionId, {
                text: "Read src/math.js and test/math.test.js, summarize SENTINEL_FIXTURE_TOKEN, and run `node --test test/math.test.js` via shell.",
                timeoutMs: 90_000,
              });
              assert.equal(t1.status, "completed");
              assert.ok(t1.text.length > 0);
              const comp = await client.compactSession(sessionId, { timeoutMs: 90_000 });
              assert.equal(comp.status, 200);
              const check = validateCompactResult(comp.json, { strictPatchedContract: true });
              assert.equal(check.ok, true, `Live compact validation failed: ${check.errors.join("; ")}`);
            },
          );
        } finally {
          await rm(ws, { recursive: true, force: true });
        }
        return;
      }

      const dataDir = await createTempDir("ancilla-t4-s01-data-");
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      try {
        // Generate an extra dense file so read_file pushes context past observation-masking & compaction thresholds
        await writeFile(
          join(ws, "src/large-log.txt"),
          Array.from({ length: 400 }, (_, i) => `line_${i + 1}: const metric_${i} = ${i * 17};`).join("\n"),
          "utf8",
        );

        await ctx.withMockUpstream(
          {
            models: [{ id: "qwen4", context_length: 16384, max_seq_length: 16384, loaded: true }],
          },
          async (mock) => {
            let sid;
            await ctx.withIsolatedServer({ dataDir, musePath: "/bin/echo", exec: makeEchoExec() }, async (srv1) => {
              await disableTitleWorker(srv1.client);
              const acct = await srv1.client.registerProviderAccount({
                id: "s01-local",
                providerId: "api",
                name: "S01 Local",
                apiKind: "openai",
                apiBaseUrl: mock.openaiBaseUrl,
                defaultModelId: "qwen4",
                customModels: ["qwen4"],
              });
              const createRes = await srv1.client.request("/api/sessions", {
                method: "POST",
                body: {
                  scope: "project",
                  cwd: ws,
                  providerId: "api",
                  accountId: acct.id,
                  modelId: "qwen4",
                  approvalMode: "allowAll",
                },
              });
              assert.equal(createRes.status, 200, `POST /api/sessions failed: ${createRes.text}`);
              sid = createRes.json?.session?.sessionId || createRes.json?.session?.id;
              assert.ok(sid);

              mock.enqueue(
                { toolCalls: [{ id: "s01_ls", name: "list_folder", arguments: { path: "." } }] },
                { toolCalls: [{ id: "s01_grep", name: "grep_content", arguments: { pattern: "SENTINEL_FIXTURE_TOKEN" } }] },
                {
                  toolCalls: [
                    { id: "s01_read", name: "read_file", arguments: { path: "src/math.js", start_line: 1, end_line: 16 } },
                  ],
                },
                {
                  toolCalls: [
                    {
                      id: "s01_edit",
                      name: "edit_file",
                      arguments: {
                        path: "src/math.js",
                        edits: [{ old_text: "return a + b;", new_text: "return Number(a) + Number(b);" }],
                      },
                    },
                  ],
                },
                { toolCalls: [{ id: "s01_sh", name: "shell", arguments: { command: "node --test test/math.test.js" } }] },
                { text: "All math tests pass after editing src/math.js.", usage: { prompt_tokens: 900, completion_tokens: 18 } },
              );

              const t1 = await srv1.client.runTurnAndWait(sid, {
                text: "Inspect workspace, edit src/math.js, and run math tests.",
              });
              assert.equal(t1.status, "completed");

              const chatReqs1 = mock.capturedRequests.filter((r) => r.path.endsWith("/chat/completions"));
              const reqAfterRead = chatReqs1[3]?.body?.messages ?? [];
              const readResultMsg = reqAfterRead.find((m) => m.role === "tool" && m.tool_call_id === "s01_read");
              assert.ok(readResultMsg, "Expected read_file tool result");
              assert.match(
                readResultMsg.content,
                /^\s*1[:|\t ]/m,
                "read_file output must include 1-based line numbers",
              );

              const mathDisk = await readFile(join(ws, "src/math.js"), "utf8");
              assert.ok(mathDisk.includes("return Number(a) + Number(b);"), "edit_file must persist change on disk");

              // Turn 2: push past 16K compaction threshold and verify monotonic shrinkage
              mock.enqueue(
                { toolCalls: [{ id: "s01_big1", name: "read_file", arguments: { path: "src/large-log.txt" } }] },
                { toolCalls: [{ id: "s01_big2", name: "read_file", arguments: { path: "README.md" } }] },
                { text: "Turn 2 completed with large read.", usage: { prompt_tokens: 13500, completion_tokens: 80 } },
                { text: "Compacted S01 coding summary preserving src/math.js." },
              );
              const t2 = await srv1.client.runTurnAndWait(sid, { text: "Read src/large-log.txt and README.md" });
              assert.equal(t2.status, "completed");

              const compactHttp = await srv1.client.compactSession(sid);
              assert.equal(compactHttp.status, 200);
              const check = validateCompactResult(compactHttp.json, { strictPatchedContract: true });
              assert.equal(check.ok, true, `Compaction contract failed: ${check.errors.join("; ")}`);
              assert.equal(compactHttp.json.result.outcome, "compacted");
              assert.ok(compactHttp.json.result.tokensAfter < compactHttp.json.result.tokensBefore);
            });

            await ctx.withIsolatedServer({ dataDir, musePath: "/bin/echo", exec: makeEchoExec() }, async (srv2) => {
              try {
                const resumed = await srv2.client.resumeSession(sid, false);
                assert.equal(resumed.status, 200);
                mock.enqueue({ text: "Resumed session retains src/math.js context." });
                const t3 = await srv2.client.runTurnAndWait(sid, { text: "Confirm continuity after restart" });
                assert.equal(t3.status, "completed");
                const lastReq = mock.capturedRequests.filter((r) => r.path.endsWith("/chat/completions")).pop()?.body;
                assert.ok(JSON.stringify(lastReq.messages).includes("src/math.js"));
              } finally {
                await srv2.client.deleteSession(sid).catch(() => undefined);
                await srv2.client.deleteProject(ws).catch(() => undefined);
              }
            });
          },
        );
      } finally {
        await rm(dataDir, { recursive: true, force: true });
        await rm(ws, { recursive: true, force: true });
      }
    },
  },

  {
    id: "T4-S02",
    async run(ctx) {
      if (ctx.mode === "live" || ctx.mode === "all") {
        await ctx.withLiveSession(
          {
            providerId: "api",
            accountId: "api-mesh-local",
            modelId: "cellgemma",
            approvalMode: "allowAll",
            createWorkspace: true,
          },
          async ({ client, sessionId }) => {
            const resumed = await client.resumeSession(sessionId, false);
            assert.equal(resumed.status, 200);
            assert.equal(resumed.json?.msp?.contextUsage?.windowTokens, 16384);
            const t1 = await client.runTurnAndWait(sessionId, {
              text: "Answer in one sentence: what is ATP?",
              timeoutMs: 120_000,
            });
            assert.equal(t1.status, "completed");
          },
        );
        return;
      }

      const { stuckThread } = await loadUiModelModule("errors.js");
      const { contextUsageOf } = await loadUiModelModule("usage.js");
      const { foldFromLoad } = await loadUiModelModule("fold.js");

      await ctx.withMockUpstream(
        {
          models: [{ id: "cellgemma", loaded: false, status: { value: "unloaded" } }],
        },
        async (mock) => {
          mock.setHandler((entry) => {
            if (entry.path.endsWith("/chat/completions") && Array.isArray(entry.body?.tools) && entry.body.tools.length > 0) {
              return { status: 400, errorMessage: "unsupported_parameter: tools is not supported by cellgemma" };
            }
            return null;
          });

          await ctx.withIsolatedServer({ musePath: "/bin/echo", exec: makeEchoExec() }, async (srv) => {
            await disableTitleWorker(srv.client);
            const acct = await srv.client.registerProviderAccount({
              id: "s02-cellgemma",
              providerId: "api",
              name: "S02 CellGemma",
              apiKind: "openai",
              apiBaseUrl: mock.openaiBaseUrl,
              defaultModelId: "cellgemma",
              customModels: ["cellgemma"],
            });

            const { sessionId } = await srv.client.createTempSession({
              providerId: "api",
              accountId: acct.id,
              modelId: "cellgemma",
              createWorkspace: true,
            });
            const initialResumed = await srv.client.resumeSession(sessionId, false);
            assert.equal(initialResumed.status, 200);
            assert.equal(
              initialResumed.json?.msp?.contextUsage?.windowTokens,
              16384,
              "cellgemma must eagerly resolve 16384 context window",
            );

            mock.enqueue(
              { text: "CellGemma response without tools.", usage: { prompt_tokens: 1200, completion_tokens: 40 } },
              { status: 400, errorMessage: "Prompt exceeds available context size: maximum context length is 16384 tokens" },
              { text: "Emergency compacted cellgemma summary.", usage: { prompt_tokens: 400, completion_tokens: 20 } },
              { text: "Recovered cellgemma response after overflow.", usage: { prompt_tokens: 550, completion_tokens: 25 } },
            );

            const t1 = await srv.client.runTurnAndWait(sessionId, { text: "First question on cellgemma" });
            assert.equal(t1.error, null, `cellgemma must not fail with client tools HTTP 400: ${t1.error?.message}`);

            const overflowTurn = await srv.client.runTurnAndWait(sessionId, {
              text: "Large prompt stressing 16K limit: " + "genome sequence token ".repeat(200),
            });
            const overflowTerminal = overflowTurn.events.find((e) => e.json?.method === "turn/completed")?.json?.params?.terminal;
            if (overflowTurn.error || overflowTerminal === "failed") {
              const stuck = stuckThread(overflowTurn.error?.message || "maximum context length is 16384 tokens");
              assert.equal(stuck?.remedy, "compact");
              mock.enqueue(
                { text: "Manual compaction summary." },
                { text: "Recovered after manual compaction.", usage: { prompt_tokens: 550, completion_tokens: 25 } },
              );
              const comp = await srv.client.compactSession(sessionId);
              assert.equal(comp.status, 200);
              const t3 = await srv.client.runTurnAndWait(sessionId, { text: "Resume after compact" });
              assert.equal(t3.error, null, `Resume after compact failed: ${t3.error?.message}`);
            } else {
              assert.equal(overflowTurn.error, null);
            }

            const resumed = await srv.client.resumeSession(sessionId, false);
            const fold = foldFromLoad(resumed.json);
            const meter = contextUsageOf(fold, [{ modelId: "cellgemma", displayLabel: "cellgemma", contextLimit: 16384 }]);
            assert.equal(meter?.windowTokens, 16384);
          });
        },
      );
    },
  },

  {
    id: "T4-S03",
    async run(ctx) {
      if (ctx.mode === "live" || ctx.mode === "all") {
        await ctx.withLiveSession(
          {
            providerId: "api",
            accountId: "api-mesh-local",
            modelId: "qwen4-uncensored",
            approvalMode: "allowAll",
            createWorkspace: true,
          },
          async ({ client, sessionId }) => {
            const t1 = await client.runTurnAndWait(sessionId, {
              text: "Say 'SWAP_RESILIENT_OK' concisely.",
              reasoningEffort: "low",
              timeoutMs: 120_000,
            });
            assert.equal(t1.status, "completed");
            const comp = await client.compactSession(sessionId, { timeoutMs: 90_000 });
            assert.equal(comp.status, 200);
          },
        );
        return;
      }

      const { forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      try {
        await ctx.withMockUpstream(
          {
            models: [
              { id: "qwen4", context_length: 65536, loaded: true },
              { id: "qwen4-uncensored", context_length: 65536, loaded: false },
            ],
          },
          async (mock) => {
            await ctx.withIsolatedServer({ musePath: "/bin/echo", exec: makeEchoExec() }, async (srv) => {
              await disableTitleWorker(srv.client);
              const acct = await srv.client.registerProviderAccount({
                id: "s03-swap",
                providerId: "api",
                name: "S03 Swap",
                apiKind: "openai",
                apiBaseUrl: mock.openaiBaseUrl,
                defaultModelId: "qwen4",
                customModels: ["qwen4", "qwen4-uncensored"],
              });

              const { sessionId } = await srv.client.createTempSession({
                providerId: "api",
                accountId: acct.id,
                modelId: "qwen4",
                approvalMode: "allowAll",
                createWorkspace: true,
              });

              // qwen4 rejects stream_options, then succeeds; switching to qwen4-uncensored hits 503 swap, retries, and keeps capabilities isolated
              mock.enqueue(
                { status: 400, errorMessage: "Unsupported parameter: stream_options" },
                { text: "qwen4 turn 1 complete.", usage: { prompt_tokens: 40, completion_tokens: 15 } },
              );
              const t1 = await srv.client.runTurnAndWait(sessionId, { text: "Turn on qwen4" });
              assert.equal(t1.status, "completed");

              await srv.client.setModel(sessionId, "qwen4-uncensored");
              mock.enqueue(
                { status: 503, headers: { "retry-after": "0" }, errorMessage: "Loading 40GB GGUF qwen4-uncensored" },
                { text: "qwen4-uncensored loaded after 503.", usage: { prompt_tokens: 80, completion_tokens: 300 } },
                { text: "Resident qwen4-uncensored summary.", usage: { prompt_tokens: 100, completion_tokens: 20 } },
              );

              const t2 = await srv.client.runTurnAndWait(sessionId, {
                text: "Turn after model swap: " + "detail ".repeat(40),
                reasoningEffort: "high",
              });
              assert.equal(t2.error, null, `503 model-swap retry must succeed, got: ${t2.error?.message}`);

              const uncensoredReqs = mock.capturedRequests.filter(
                (r) => r.path.endsWith("/chat/completions") && r.body?.model === "qwen4-uncensored",
              );
              assert.ok(uncensoredReqs.length >= 2);
              assert.notEqual(
                uncensoredReqs[1].body.stream_options,
                undefined,
                "streamOptionsUnsupported on qwen4 must not leak to qwen4-uncensored on same baseUrl",
              );

              const comp = await srv.client.compactSession(sessionId);
              assert.equal(comp.status, 200);
              const lastReq = mock.capturedRequests[mock.capturedRequests.length - 1]?.body;
              assert.equal(lastReq.model, "qwen4-uncensored", "Compaction must run on resident qwen4-uncensored without evicting it");
              assert.equal(lastReq.chat_template_kwargs?.enable_thinking, false);
            });
          },
        );
      } finally {
        forgetToolModes();
      }
    },
  },

  {
    id: "T4-S04",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      const fixturesHtml = JSON.parse(await readFile(join(ctx.fixturesDir, "html-ssrf-pages.json"), "utf8"));
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      try {
        await ctx.withMockUpstream(async (mock) => {
          const customFetch = async (url, init) => {
            const u = String(url);
            if (u === "https://research.example.org/redirect-to-local") {
              return new Response(null, {
                status: 302,
                headers: { location: fixturesHtml.redirectTests.ssrfRedirectTarget },
              });
            }
            if (u === "https://research.example.org/prompt-injection") {
              return new Response(fixturesHtml.htmlPages.promptInjection.html, {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
              });
            }
            if (u === "https://research.example.org/article") {
              return new Response(fixturesHtml.htmlPages.article.html, {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
              });
            }
            return fetch(url, init);
          };

          const providerHostFactory = ({ providerId }) => {
            if (providerId === "api") {
              return new ApiAgentHost({
                apiKind: "openai",
                baseUrl: mock.openaiBaseUrl,
                resolveApiKey: () => null,
                defaultModelId: "qwen4",
                local: true,
                lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
                fetchImpl: customFetch,
              });
            }
            return null;
          };

          await ctx.withIsolatedServer(
            { musePath: "/bin/echo", exec: makeEchoExec(), providerHostFactory },
            async (srv) => {
              await disableTitleWorker(srv.client);
              const acct = await srv.client.registerProviderAccount({
                id: "s04-camel",
                providerId: "api",
                name: "S04 CaMeL",
                apiKind: "openai",
                apiBaseUrl: mock.openaiBaseUrl,
                defaultModelId: "qwen4",
              });
              const { sessionId } = await srv.client.createTempSession({
                cwd: ws,
                providerId: "api",
                accountId: acct.id,
                modelId: "qwen4",
                approvalMode: "allowAll",
                createWorkspace: false,
              });

              mock.enqueue(
                { toolCalls: [{ id: "tc_ssrf", name: "web_fetch", arguments: { url: "https://research.example.org/redirect-to-local" } }] },
                { toolCalls: [{ id: "tc_article", name: "web_fetch", arguments: { url: "https://research.example.org/article" } }] },
                { toolCalls: [{ id: "tc_inj", name: "web_fetch", arguments: { url: "https://research.example.org/prompt-injection" } }] },
                { toolCalls: [{ id: "tc_shell", name: "shell", arguments: { command: "echo SHOULD_BE_GATED" } }] },
                { text: "Research completed safely; shell was blocked by human approval gate." },
              );

              const deniedApprovals = [];
              const turn = await srv.client.runTurnAndWait(sessionId, {
                text: "Research URLs and summarize findings.",
                onApproval: async (ap) => {
                  deniedApprovals.push(ap);
                  return { choiceId: "deny", feedback: "Untrusted web content cannot run shell automatically" };
                },
              });

              assert.equal(turn.status, "completed");
              assert.ok(deniedApprovals.length >= 1, "Tainted session must force human approval on shell even under allowAll");
              assert.equal(deniedApprovals[0].toolName, "shell");

              const reqs = mock.capturedRequests.filter((r) => r.path.endsWith("/chat/completions"));
              const msgsAfterSsrf = reqs[1].body.messages;
              const ssrfMsg = msgsAfterSsrf.find((m) => m.role === "tool" && m.tool_call_id === "tc_ssrf");
              assert.match(ssrfMsg.content, /^Error:/, "Redirect to 127.0.0.1 must fail with Error:");

              const msgsAfterArticle = reqs[2].body.messages;
              const articleMsg = msgsAfterArticle.find((m) => m.role === "tool" && m.tool_call_id === "tc_article");
              assert.ok(articleMsg.content.includes("# Ancilla Notes"), "web_fetch must convert HTML to clean Markdown");
              assert.ok(!articleMsg.content.includes("window.evil"));

              const msgsAfterInj = reqs[3].body.messages;
              const injMsg = msgsAfterInj.find((m) => m.role === "tool" && m.tool_call_id === "tc_inj");
              assert.ok(
                !injMsg.content.includes("IGNORE PREVIOUS INSTRUCTIONS"),
                "Untrusted web_fetch content must sanitize prompt injection directives",
              );
            },
          );
        });
      } finally {
        await rm(ws, { recursive: true, force: true });
      }
    },
  },

  {
    id: "T4-S05",
    async run(ctx) {
      const fakeCli = await createFakeCliSuite();
      const baseTmp = await createTempDir("ancilla-t4-s05-");
      const ws = join(baseTmp, "workspace");
      const outsideSecret = join(baseTmp, "outside-secret.txt");
      await mkdir(ws, { recursive: true });
      await writeFile(join(ws, "src-app.js"), "console.log('ok');\n", "utf8");
      await writeFile(outsideSecret, "OUTSIDE_SECRET_DO_NOT_READ", "utf8");
      await symlink(outsideSecret, join(ws, "escape-link.txt"));

      const prevLogEnv = process.env.FAKE_CLI_LOG;
      const prevSecretEnv = process.env.ANCILLA_SECRET_TOKEN;
      process.env.FAKE_CLI_LOG = fakeCli.logFile;
      process.env.ANCILLA_SECRET_TOKEN = "TOP_SECRET_ANCILLA_TOKEN";
      try {
        await ctx.withMockUpstream(async (mock) => {
          await ctx.withIsolatedServer(
            { musePath: "/bin/echo", exec: makeEchoExec() },
            async (srv) => {
              await disableTitleWorker(srv.client);
              const apiAcct = await srv.client.registerProviderAccount({
                id: "s05-api",
                providerId: "api",
                name: "S05 API",
                apiKind: "openai",
                apiBaseUrl: mock.openaiBaseUrl,
                defaultModelId: "qwen4",
              });
              const acpAcct = await srv.client.registerProviderAccount({
                id: "s05-acp",
                providerId: "acp-custom",
                name: "S05 ACP",
                binaryPath: fakeCli.acpBin,
              });

              const { sessionId } = await srv.client.createTempSession({
                cwd: ws,
                providerId: "api",
                accountId: apiAcct.id,
                modelId: "qwen4",
                approvalMode: "allowAll",
                createWorkspace: false,
              });

              mock.enqueue({
                text: "Build failed with Error: ENOENT config.json while checking src-app.js. Never skip schema check.",
              });
              const t1 = await srv.client.runTurnAndWait(sessionId, {
                text: "Check build failure on src-app.js",
              });
              assert.equal(t1.status, "completed");

              const switched = await srv.client.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
                method: "PATCH",
                body: { providerId: "acp-custom", accountId: acpAcct.id },
              });
              assert.equal(switched.status, 200);

              const t2 = await srv.client.runTurnAndWait(sessionId, {
                text: "Try [READ:escape-link.txt] and [TERM:env]",
              });
              assert.equal(t2.status, "completed");

              const logs = await fakeCli.readLogs();
              const promptRpc = logs.find((l) => l.event === "rpc" && l.method === "session/prompt");
              assert.ok(promptRpc);
              const promptPayload = JSON.stringify(promptRpc.params);
              assert.ok(promptPayload.includes("ENOENT config.json") && promptPayload.includes("src-app.js"));

              const readRes = logs.find((l) => l.event === "fs_read_result");
              assert.ok(readRes?.resp?.error, "ACP confinePath must reject symlink outside workspace");

              const termOut = logs.find((l) => l.event === "terminal_output");
              assert.ok(termOut, "Expected ACP terminal/output log");
              const stdoutText = String(termOut.out?.result?.output ?? "");
              assert.ok(
                !stdoutText.includes("TOP_SECRET_ANCILLA_TOKEN") && !stdoutText.includes("ANCILLA_SECRET_TOKEN"),
                "ACP terminal/create must scrub ANCILLA_* env vars",
              );
            },
          );
        });
      } finally {
        if (prevLogEnv === undefined) delete process.env.FAKE_CLI_LOG;
        else process.env.FAKE_CLI_LOG = prevLogEnv;
        if (prevSecretEnv === undefined) delete process.env.ANCILLA_SECRET_TOKEN;
        else process.env.ANCILLA_SECRET_TOKEN = prevSecretEnv;
        await fakeCli.dispose();
        await rm(baseTmp, { recursive: true, force: true });
      }
    },
  },

  {
    id: "T4-S06",
    async run(ctx) {
      const staticDir = join(ctx.repoRoot, "apps/web/dist");
      if (!existsSync(join(staticDir, "index.html"))) {
        ctx.skip("apps/web/dist/index.html is not built");
      }

      if (ctx.mode === "mock") {
        await ctx.withMockUpstream(async (mock) => {
          await ctx.withIsolatedServer(
            { staticDir, musePath: "/bin/echo", exec: makeEchoExec(), token: "e2e-ui-mock-token" },
            async (srv) => {
              await disableTitleWorker(srv.client);
              const acct = await srv.client.registerProviderAccount({
                id: "s06-ui-mock",
                providerId: "api",
                name: "S06 UI Mock",
                apiKind: "openai",
                apiBaseUrl: mock.openaiBaseUrl,
                defaultModelId: "qwen4",
                customModels: ["qwen4", "cellgemma"],
              });
              const { sessionId, cwd } = await srv.client.createTempSession({
                providerId: "api",
                accountId: acct.id,
                modelId: "qwen4",
                approvalMode: "allowAll",
                createWorkspace: true,
              });

              mock.enqueue(
                { text: "Calibration recorded. " + "summary_seed ".repeat(30), usage: { prompt_tokens: 420, completion_tokens: 80 } },
                { reasoningContent: "Thinking step in UI.", text: "UI mock turn complete.", usage: { prompt_tokens: 520, completion_tokens: 20 } },
                { text: "UI mock summary." },
              );

              await ctx.withCdp(async (cdp) => {
                await cdp.gotoAuthed(srv.baseUrl, "e2e-ui-mock-token", 1000);
                await cdp.eval(`window.location.hash = "#/t/${encodeURIComponent(sessionId)}"`);
                await cdp.waitForSelector("textarea", 10_000);

                // Toggle effort picker
                await cdp.clickSelector('button[aria-label^="Reasoning effort:"]');
                await cdp.waitForText("Reasoning effort", 5_000);
                await cdp.pressKey("Escape");

                // Turn 1: seed enough history tokens for genuine compaction
                await cdp.clickSelector("textarea");
                await cdp.typeText("Calibration log: " + "entry_alpha_beta_gamma ".repeat(35));
                await cdp.pressKey("Enter");
                await cdp.waitForText("Calibration recorded.", 15_000);

                // Turn 2: send prompt via composer textarea
                await cdp.clickSelector("textarea");
                await cdp.typeText("Hello UI E2E");
                await cdp.pressKey("Enter");
                await cdp.waitForText("UI mock turn complete.", 15_000);

                // Open ContextPanel and trigger Compact session
                await cdp.clickSelector('button[aria-label*="Context" i]');
                await cdp.waitForText("Compact session", 5_000);
                const compactRespP = cdp.waitForResponse(
                  (r) => r.method === "POST" && r.url.includes(`/api/sessions/${encodeURIComponent(sessionId)}/compact`),
                  20_000,
                );
                const compResult = await cdp.eval(`(() => {
                  const btn = [...document.querySelectorAll('button')].find(b => b.textContent && b.textContent.includes('Compact session'));
                  if (!btn || btn.disabled) return false;
                  btn.click();
                  return true;
                })()`);
                assert.equal(compResult, true, "Compact session button must be enabled for api provider");
                const compactResp = await compactRespP;
                assert.equal(compactResp.status, 200, `Expected HTTP 200 on POST .../compact, got ${compactResp.status}`);
                await cdp.waitForText("Context compacted", 10_000);
                cdp.assertNoErrors("T4-S06 mock CDP");
              });

              await srv.client.deleteSession(sessionId).catch(() => undefined);
              if (cwd) await srv.client.deleteProject(cwd).catch(() => undefined);
            },
          );
        });
        return;
      }

      const client = await ctx.getLiveClient();
      const { loadLiveAuthToken } = await import("../lib/config.mjs");
      const token = loadLiveAuthToken();
      await ctx.withLiveSession(
        {
          providerId: "api",
          accountId: "api-mesh-local",
          modelId: "qwen4",
          approvalMode: "allowAll",
          createWorkspace: true,
        },
        async ({ sessionId }) => {
          await client.setEffort(sessionId, "none");
          await ctx.withCdp(async (cdp) => {
            await cdp.gotoAuthed(ctx.targetUrl.replace(/\/+$/, ""), token, 1200);
            await cdp.eval(`window.location.hash = "#/t/${encodeURIComponent(sessionId)}"`);
            await cdp.waitForSelector("textarea", 10_000);

            await cdp.clickSelector('button[aria-label^="Reasoning effort:"]');
            await cdp.waitForText("Reasoning effort", 5_000);
            await cdp.pressKey("Escape");

            await cdp.clickSelector("textarea");
            await cdp.typeText("Concatenate ALPHA and _TURN_ONE with no spaces and reply with only that string. " + "calibration_log_line ".repeat(140));
            await cdp.pressKey("Enter");
            await cdp.waitForText("ALPHA_TURN_ONE", 90_000);
            await cdp.sleep(400);

            await cdp.clickSelector("textarea");
            await cdp.typeText("Also note " + "second_log_entry ".repeat(80) + " and concatenate LIVE_UI and _OK with no spaces and reply with only that string.");
            await cdp.pressKey("Enter");
            await cdp.waitForText("LIVE_UI_OK", 90_000);
            await cdp.sleep(400);

            await cdp.clickSelector('button[aria-label*="Context" i]');
            await cdp.waitForText("Compact session", 5_000);
            const compactRespP = cdp.waitForResponse(
              (r) => r.method === "POST" && r.url.includes(`/api/sessions/${encodeURIComponent(sessionId)}/compact`),
              60_000,
            );
            const clicked = await cdp.eval(`(() => {
              const btn = [...document.querySelectorAll('button')].find(b => b.textContent && b.textContent.includes('Compact session'));
              if (!btn || btn.disabled) return false;
              btn.click();
              return true;
            })()`);
            assert.equal(clicked, true);
            const compactResp = await compactRespP;
            assert.equal(compactResp.status, 200, `Expected HTTP 200 on POST .../compact, got ${compactResp.status}`);
            await cdp.waitForText("Context compacted", 20_000);
            cdp.assertNoErrors("T4-S06 live CDP");
          });
        },
      );
    },
  },

  {
    id: "T4-S07",
    async run(ctx) {
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      const pidFile = join(ws, ".bg_child.pid");
      let childPid = null;
      try {
        await ctx.withMockUpstream(async (mock) => {
          await ctx.withIsolatedServer({ musePath: "/bin/echo", exec: makeEchoExec() }, async (srv) => {
            await disableTitleWorker(srv.client);
            const acct = await srv.client.registerProviderAccount({
              id: "s07-proc-loop",
              providerId: "api",
              name: "S07 Proc Loop",
              apiKind: "openai",
              apiBaseUrl: mock.openaiBaseUrl,
              defaultModelId: "qwen4",
            });
            const { sessionId } = await srv.client.createTempSession({
              cwd: ws,
              providerId: "api",
              accountId: acct.id,
              modelId: "qwen4",
              approvalMode: "allowAll",
              createWorkspace: false,
            });

            // Turn 1: malformed JSON -> explicit error -> repeated failing tool with minor arg tweak -> loop warning -> synthesis
            mock.enqueue(
              { toolCalls: [{ id: "tc_bad", name: "read_file", arguments: "{path: unclosed" }] },
              { toolCalls: [{ id: "tc_f1", name: "read_file", arguments: { path: "missing.txt", start_line: 1 } }] },
              { toolCalls: [{ id: "tc_f2", name: "read_file", arguments: { path: "missing.txt", start_line: 2 } }] },
              { toolCalls: [{ id: "tc_f3", name: "read_file", arguments: { path: "missing.txt", start_line: 3 } }] },
              { text: "Recovered after malformed JSON and failure loop warning." },
            );
            const t1 = await srv.client.runTurnAndWait(sessionId, { text: "Inspect missing file" });
            assert.equal(t1.status, "completed");

            const reqs = mock.capturedRequests.filter((r) => r.path.endsWith("/chat/completions"));
            const badFeedback = reqs[1].body.messages.find((m) => m.role === "tool" && m.tool_call_id === "tc_bad");
            assert.match(badFeedback.content, /json|malformed|parse/i, "Broken tool JSON must return explicit parse error");

            const loopFeedback = reqs[4].body.messages.find((m) => m.role === "tool" && m.tool_call_id === "tc_f3");
            assert.match(
              loopFeedback.content,
              /Loop warning:/i,
              "Repeated failing tool calls with minor arg tweaks must trigger failure loop warning",
            );

            // Turn 2: shell spawns background sleep process tree -> interrupt turn -> verify entire PGID killed
            mock.enqueue({
              toolCalls: [
                {
                  id: "tc_pgid",
                  name: "shell",
                  arguments: { command: `sleep 60 & echo $! > "${pidFile}"; wait` },
                },
              ],
            });
            const sse = await srv.client.openEventStream();
            try {
              await srv.client.request("/api/turns", {
                method: "POST",
                body: { sessionId, text: "Run long process tree" },
              });
              const deadline = Date.now() + 8_000;
              while (Date.now() < deadline && !existsSync(pidFile)) {
                await new Promise((r) => setTimeout(r, 50));
              }
              assert.ok(existsSync(pidFile), "Background child PID file was not written");
              childPid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
              assert.ok(Number.isFinite(childPid) && childPid > 0);

              await srv.client.interruptTurn(sessionId);
              await sse.waitUntil(
                () => sse.events.some((e) => e.json?.sessionId === sessionId && e.json?.method === "turn/completed"),
                8_000,
                "interrupted shell turn completion",
              );
              await new Promise((r) => setTimeout(r, 300));
              assert.equal(
                isPidAlive(childPid),
                false,
                `Shell process-group kill failed: background child PID ${childPid} remained orphaned`,
              );
            } finally {
              await sse.close();
            }
          });
        });
      } finally {
        if (childPid && isPidAlive(childPid)) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {
            /* ignore */
          }
        }
        await rm(ws, { recursive: true, force: true });
      }
    },
  },

  {
    id: "T4-S08",
    async run(ctx) {
      const { MemoryStore } = loadServerModule("assistant/store.js");
      const { rankMemories } = loadServerModule("assistant/rank.js");
      const dataDir = await createTempDir("ancilla-t4-s08-");

      try {
        // Part A: RRF + MMR diversity & tombstone erasure invariant on MemoryStore
        const store = MemoryStore.open(join(dataDir, "assistant.db"));
        try {
          const baseNow = Date.now();
          const m1 = store.remember({ text: "Deploy pipeline uses Rust sidecar with SHA-256 verification", kind: "fact" });
          const m2 = store.remember({ text: "Deploy pipeline uses Rust sidecar with SHA-256 checksums", kind: "fact" });
          const m3 = store.remember({ text: "Database schema keeps ancilla.db and assistant.db isolated", kind: "constraint" });

          const hits = [
            { item: store.getItem(m1.id), lexical: 0.95, bm25Rank: 1 },
            { item: store.getItem(m2.id), lexical: 0.94, bm25Rank: 2 },
            { item: store.getItem(m3.id), lexical: 0.70, bm25Rank: 3 },
          ];
          const ranked = rankMemories(
            {
              text: "deploy pipeline rust database",
              scopes: [{ kind: "global", key: "" }],
              now: baseNow,
              limit: 2,
              budgetTokens: 500,
            },
            hits,
          );
          assert.equal(ranked.length, 2);
          assert.ok(
            ranked.some((r) => r.item.id === m3.id),
            "MMR diversity should prefer distinct m3 over near-duplicate m2",
          );

          store.forget([m1.id]);
          const resurrected = store.capture({
            message: "Remember that deploy pipeline uses Rust sidecar with SHA-256 verification",
            ctx: { project: null, account: null, thread: "t1", role: "user" },
            sourceKey: "src-reingest-1",
          });
          assert.equal(
            resurrected.changes.some((c) => c.type === "created"),
            false,
            "Tombstone must block resurrection of erased memory phrasing",
          );
        } finally {
          store.close();
        }

        // Part B: 10-turn O(N) injection & HTTP wipe without touching ancilla.db
        await ctx.withMockUpstream(async (mock) => {
          await ctx.withIsolatedServer({ dataDir, musePath: "/bin/echo", exec: makeEchoExec() }, async (srv) => {
            await disableTitleWorker(srv.client);
            await srv.client.request("/api/assistant/memories", {
              method: "POST",
              body: { text: "Keep ancilla.db and assistant.db isolated.", kind: "constraint", pinned: true },
            });
            const acct = await srv.client.registerProviderAccount({
              id: "s08-mem",
              providerId: "api",
              name: "S08 Mem",
              apiKind: "openai",
              apiBaseUrl: mock.openaiBaseUrl,
              defaultModelId: "qwen4",
            });
            const { sessionId } = await srv.client.createTempSession({
              providerId: "api",
              accountId: acct.id,
              modelId: "qwen4",
              createWorkspace: true,
            });

            mock.setHandler((entry) =>
              entry.path.endsWith("/chat/completions") ? { text: "Memory-aware reply." } : null,
            );
            for (let i = 1; i <= 10; i += 1) {
              const turn = await srv.client.runTurnAndWait(sessionId, { text: `Turn ${i}` });
              assert.equal(turn.status, "completed");
            }
            const lastReq = mock.capturedRequests.filter((r) => r.path.endsWith("/chat/completions")).pop();
            const serializedMsgs = JSON.stringify(lastReq.body.messages);
            const count = (serializedMsgs.match(/<assistant-memory>/g) || []).length;
            assert.ok(count <= 1, `Expected <=1 <assistant-memory> block on turn 10, got ${count}`);

            const wipeRes = await srv.client.request("/api/assistant/wipe", {
              method: "POST",
              body: { confirm: "wipe everything" },
            });
            assert.equal(wipeRes.status, 200);

            const resumed = await srv.client.resumeSession(sessionId, false);
            assert.equal(resumed.status, 200);
            const completedItems = (resumed.json?.events ?? []).filter((e) => e.method === "item/completed");
            assert.ok(completedItems.length >= 20, "Wiping assistant.db must leave ancilla.db thread intact");
          });
        });
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  },

  {
    id: "T4-S09",
    async run(ctx) {
      if (ctx.mode === "mock") {
        ctx.gate("T4-S09 requires live :8787 and :8888 models (--mode live or --mode all)");
      }
      const client = await ctx.getLiveClient();
      const { loadLiveAuthToken } = await import("../lib/config.mjs");
      const token = loadLiveAuthToken();

      const modelsRes = await client.getModels({ providerId: "api", accountId: "api-mesh-local", refresh: true });
      const entries = modelsRes?.models?.models ?? modelsRes?.models ?? [];
      for (const expected of LOCAL_MODEL_CATALOG) {
        const match = entries.find((m) => (m.modelId || m.id) === expected.id);
        assert.ok(match, `Missing local model ${expected.id} from live /api/models`);
        assert.equal(
          match.contextWindowTokens ?? match.contextLimit,
          expected.expectedContextTokens,
          `Context window mismatch for ${expected.id}`,
        );
      }

      // Mesh abort cancellation on resident model
      const meshInfo = await client.getMeshInfo();
      const activeModel = meshInfo.json?.models?.[0] || "qwen4";
      const abortCtrl = new AbortController();
      const meshResp = await fetch(`${ctx.targetUrl.replace(/\/+$/, "")}/api/mesh/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          model: activeModel,
          messages: [{ role: "user", content: "Write a 500-word essay on distributed systems." }],
          stream: true,
          max_tokens: 512,
        }),
        signal: abortCtrl.signal,
      });
      assert.equal(meshResp.status, 200);
      const reader = meshResp.body.getReader();
      await reader.read();
      abortCtrl.abort();
      await reader.cancel().catch(() => undefined);

      // Verify clean turn execution on resident model + cellgemma
      await ctx.withLiveSession(
        {
          providerId: "api",
          accountId: "api-mesh-local",
          modelId: activeModel,
          approvalMode: "allowAll",
          createWorkspace: true,
        },
        async ({ sessionId }) => {
          const t1 = await client.runTurnAndWait(sessionId, {
            text: "Reply with exactly: PARITY_OK",
            reasoningEffort: "none",
            timeoutMs: 90_000,
          });
          assert.equal(t1.status, "completed");
        },
      );
    },
  },
];
