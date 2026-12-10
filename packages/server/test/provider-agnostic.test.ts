import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AncillaStore, type ProviderAccountRecord } from "@ancilla/daemon";
import { AncillaServer } from "../src/server.js";
import { isLocalOrPrivateNetworkUrl, isLocalOrTailscaleUrl } from "../src/companion/fleet.js";
import { buildOrchestratorCatalog } from "../src/orchestrator/catalog.js";
import { directEndpointFromAccount } from "../src/orchestrator/runner.js";
import { ApiAgentHost } from "../src/providers/apiAgentHost.js";
import { voiceWorkers } from "../src/voice/worker-routing.js";
import { AmbiguousStartError, Executive, type ExecutiveHost } from "../src/assistant/executive.js";
import { FakeHost, flush } from "../src/assistant/eval/fakeHost.js";
import { MemoryStore } from "../src/assistant/store.js";
import { TaskStore, parseTaskSpec } from "../src/assistant/tasks.js";
import { MuseThreadBrain, type MuseBrainHost } from "../src/voice/muse-brain.js";
import type { BrainEvent, ChatMessage } from "../src/voice/brain.js";
import { get, send, sseEvents, waitFor } from "./harness.js";

function startMockOpenAiServer(
  responder: (body: Record<string, unknown>, callIndex: number) => Record<string, unknown>[],
): Promise<{ url: string; close: () => Promise<void>; requests: Record<string, unknown>[] }> {
  const requests: Record<string, unknown>[] = [];
  let callIndex = 0;
  const srv: HttpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      requests.push(parsed);
      const idx = callIndex++;
      const sseFrames = responder(parsed, idx);
      if (parsed.stream === false) {
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        const content = String(
          ((sseFrames[0] as { choices?: Array<{ delta?: { content?: string } }> } | undefined)?.choices?.[0]?.delta?.content) ?? "Mock Title",
        );
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] }));
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "close",
      });
      for (const frame of sseFrames) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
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

describe("provider-agnostic server and store behavior", () => {
  it("tracks explicit thread provider selection and resets provider_override when the last custom account is deleted", () => {
    const store = new AncillaStore(":memory:");
    try {
      assert.equal(store.hasExplicitThreadProvider(), false);
      store.upsertProviderAccount({
        id: "api-1",
        providerId: "api",
        name: "Primary Local",
        apiKind: "openai",
        apiBaseUrl: "http://127.0.0.1:11434/v1",
        defaultModelId: "qwen-test",
      });
      store.upsertProviderAccount({
        id: "api-2",
        providerId: "api",
        name: "Backup Local",
        apiKind: "openai",
        apiBaseUrl: "http://127.0.0.1:11435/v1",
        defaultModelId: "llama-test",
      });
      store.upsertProject("");
      store.setDefaultProvider("", "api", "api-1");
      assert.equal(store.hasExplicitThreadProvider(), true);
      assert.deepEqual(store.threadProvider(), { providerId: "api", accountId: "api-1" });

      store.deleteProviderAccount("api-1");
      assert.equal(store.hasExplicitThreadProvider(), true, "reassigned to remaining api account");
      assert.deepEqual(store.threadProvider(), { providerId: "api", accountId: "api-2" });

      store.deleteProviderAccount("api-2");
      assert.equal(store.hasExplicitThreadProvider(), false, "cleared explicit override after last custom account was removed");
      assert.equal(store.threadProvider().accountId, null);
    } finally {
      store.close();
    }
  });

  it("auto-resolves away from Muse when Muse is absent, avoids Muse spawns on discover/slash, strips legacy Muse title models, and tags host SSE events", async () => {
    const root = await mkdtemp(join(tmpdir(), "ancilla-no-muse-"));
    const dataDir = join(root, "data");
    const homeDir = join(root, "home");
    const projectDir = join(root, "workspace");
    await mkdir(dataDir);
    await mkdir(homeDir);
    await mkdir(projectDir);
    // Simulate an upgraded install that previously had a Muse model saved in voice.json on disk.
    await writeFile(
      join(dataDir, "voice.json"),
      JSON.stringify({ brain: { kind: "muse", model: "muse-spark-1.3" } }),
      "utf8",
    );

    const execCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const mockApi = await startMockOpenAiServer((body) => {
      if (body.stream === false) {
        return [{ choices: [{ delta: { content: "Provider Agnostic Summary" }, finish_reason: "stop" }] }];
      }
      return [{ choices: [{ delta: { content: "Direct API reply works cleanly." }, finish_reason: "stop" }] }];
    });

    const server = new AncillaServer({
      port: 0,
      dataDir,
      home: homeDir,
      platform: "linux",
      musePath: join(root, "missing-muse-cli"),
      exec: async (cmd, args) => {
        execCalls.push({ cmd, args });
        return { stdout: "", exitCode: 127 };
      },
    });

    try {
      const bound = await server.listen();
      const base = `http://127.0.0.1:${bound.port}`;

      const env = await get(base, "/api/env");
      assert.equal(env.museFound, false);

      // /api/providers must agree with /api/env that Muse is absent even when --muse points to a missing binary.
      const providersRes = await get(base, "/api/providers");
      const museProv = (providersRes.providers as Array<{ id: string; binary: { available: boolean; binaryPath: string | null } }>).find(
        (p) => p.id === "muse",
      );
      assert.ok(museProv);
      assert.equal(museProv.binary.available, false, "GET /api/providers must report muse unavailable when musePath is missing");
      assert.equal(museProv.binary.binaryPath, null);

      // GET /api/models?providerId=muse when Muse is absent must return an empty catalog without spawning Muse or emitting host failure.
      const museModelsRes = await send(base, "/api/models?providerId=muse", undefined, "GET");
      assert.equal(museModelsRes.status, 200, JSON.stringify(museModelsRes.json));
      assert.deepEqual((museModelsRes.json.models as { models: unknown[] }).models, []);

      // Register a Direct API endpoint; without Muse installed, thread-provider auto-resolves to a non-Muse provider.
      const createdAccount = await send(base, "/api/providers/accounts", {
        name: "Local Test API",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: mockApi.url,
        defaultModelId: "local-test-model",
      });
      assert.equal(createdAccount.status, 200, JSON.stringify(createdAccount.json));
      const accountId = createdAccount.json.account.id as string;

      const autoDefault = await get(base, "/api/settings/thread-provider");
      assert.notEqual(autoDefault.providerId, "muse", `expected auto-resolved non-Muse provider, got ${JSON.stringify(autoDefault)}`);

      // Pin the Direct API endpoint explicitly so project & general sessions exercise it end-to-end.
      const setDefault = await send(base, "/api/settings/thread-provider", { providerId: "api", accountId }, "PATCH");
      assert.equal(setDefault.status, 200);
      assert.deepEqual(setDefault.json, { providerId: "api", accountId });

      // GET /api/models with no providerId must follow the active non-Muse thread provider without spawning Muse.
      const defaultModelsRes = await send(base, "/api/models", undefined, "GET");
      assert.equal(defaultModelsRes.status, 200, JSON.stringify(defaultModelsRes.json));

      // Voice catalog models must NOT re-inject static META_MUSE_CODE_MODEL_IDS once env confirms Muse is absent,
      // and legacy voice.json pinned to a Muse model on disk must heal to the active non-Muse provider.
      const voiceModels = server["voiceFor"]()["deps"].museCatalogModels?.() ?? [];
      assert.deepEqual(voiceModels, [], "voice vocabulary must not inject static Muse models when env.museFound === false");
      const voiceStatus = await get(base, "/api/voice");
      const voiceBrain = voiceStatus.brain as { label: string; kind?: string };
      assert.doesNotMatch(voiceBrain.label, /\bmuse\b/i, `stale Muse voice.json should heal when Muse is absent: ${JSON.stringify(voiceBrain)}`);
      const effectiveVoice = server["voiceFor"]().effectiveSettings();
      assert.equal(effectiveVoice.brain.kind, "provider");
      assert.equal(effectiveVoice.brain.providerId, "api");

      // Research model sanitization strips legacy muse-* overrides for non-Muse providers while preserving them for Muse.
      const legacyResearchModels = {
        supervisor: "muse-wonder-1.0",
        worker: "local-test-model",
        writer: "muse-wonder-full-1.0",
      };
      assert.deepEqual(server["sanitizeResearchModels"](legacyResearchModels, "api"), {
        supervisor: null,
        worker: "local-test-model",
        writer: null,
      });
      assert.deepEqual(server["sanitizeResearchModels"](legacyResearchModels, "muse"), legacyResearchModels);

      // waitForStartSlot blames the active provider rather than Muse when saturated.
      server["abandonedStarts"].set("api:slot-test", 99);
      await assert.rejects(
        () => server["waitForStartSlot"]("api:slot-test", undefined, "Direct API & Local"),
        /Direct API & Local is still waiting on/,
      );
      server["abandonedStarts"].delete("api:slot-test");

      // Add a project inheriting the global default and verify discover + slash never spawn Muse.
      const addedProject = await send(base, "/api/projects", { cwd: projectDir });
      assert.equal(addedProject.status, 200, JSON.stringify(addedProject.json));
      const projectsList = await get(base, "/api/projects");
      const listedProj = (projectsList.projects as Array<{ cwd: string; defaultProviderId: string; defaultAccountId: string | null }>).find(
        (p) => p.cwd === projectDir,
      );
      assert.ok(listedProj);
      assert.equal(listedProj.defaultProviderId, "api");
      assert.equal(listedProj.defaultAccountId, accountId);

      const execCountBefore = execCalls.length;
      const discovered = await send(base, "/api/discover", {});
      assert.equal(discovered.status, 200);
      assert.deepEqual(discovered.json.sessions, []);

      const projectSlash = await get(base, `/api/slash?cwd=${encodeURIComponent(projectDir)}`);
      assert.deepEqual(projectSlash.skills, []);
      assert.equal(projectSlash.error, null);

      // Create a session without passing providerId in the payload: inherits the non-Muse default.
      const createdSession = await send(base, "/api/sessions", { cwd: projectDir });
      assert.equal(createdSession.status, 200, JSON.stringify(createdSession.json));
      const session = createdSession.json.session as { sessionId: string; providerId: string; accountId: string };
      assert.equal(session.providerId, "api");
      assert.equal(session.accountId, accountId);

      const sessionSlash = await get(base, `/api/slash?sessionId=${encodeURIComponent(session.sessionId)}`);
      assert.deepEqual(sessionSlash.skills, []);
      assert.equal(sessionSlash.error, null);

      const museSpawns = execCalls.slice(execCountBefore).filter((c) => c.cmd.includes("muse"));
      assert.deepEqual(museSpawns, [], "discover and slash must not spawn muse when Muse is absent or non-Muse provider is active");

      // Send a real turn with a legacy Muse title model override configured: the Direct API endpoint must never receive a muse-* model.
      await send(base, "/api/settings/titles", { enabled: true, modelOverride: "muse-ember-1.0" }, "PATCH");
      const turnRes = await send(base, "/api/turns", { sessionId: session.sessionId, text: "Check provider-agnostic routing" });
      assert.equal(turnRes.status, 200, JSON.stringify(turnRes.json));
      await waitFor(
        () =>
          server["store"]
            .listSessionEvents(session.sessionId)
            .some((e) => e.method === "turn/completed" && e.params.turnId === turnRes.json.turnId),
        "api turn completion",
      );
      assert.ok(mockApi.requests.length >= 1);
      for (const reqBody of mockApi.requests) {
        assert.notEqual(
          String(reqBody.model ?? "").toLowerCase().startsWith("muse-"),
          true,
          `API endpoint must never receive a legacy muse-* model ID: ${JSON.stringify(reqBody)}`,
        );
      }

      // Restart hosts and verify the SSE host event identifies the Direct API host rather than blaming Muse.
      const hostEvents = await sseEvents(base, "host", async () => {
        const restarted = await send(base, "/api/hosts/restart", {});
        assert.equal(restarted.status, 200);
      });
      const apiRestartEvent = hostEvents.find((ev) => ev.state === "restarted" && ev.providerId === "api");
      assert.ok(apiRestartEvent, `expected restarted host event with providerId="api", got ${JSON.stringify(hostEvents)}`);
      assert.equal(apiRestartEvent.providerName, "Direct API & Local");
      assert.doesNotMatch(String(apiRestartEvent.message ?? ""), /\bmuse\b/i);

      // Cold PATCH /api/projects/default-account (inherit: true) and assistantHost().hostAvailable()
      // must resolve away from Muse even when resolvedAutoProvider cache is empty.
      server["resolvedAutoProvider"] = null;
      const inheritRes = await send(base, "/api/projects/default-account", { cwd: projectDir, inherit: true }, "PATCH");
      assert.equal(inheritRes.status, 200);
      assert.equal(inheritRes.json.defaultProviderId, "api");
      assert.equal(inheritRes.json.defaultAccountId, accountId);

      // Reset explicit global override and verify deleting the active Direct API account falls back cleanly.
      const createdBackup = await send(base, "/api/providers/accounts", {
        name: "Backup Local API",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: mockApi.url,
        defaultModelId: "backup-model",
      });
      assert.equal(createdBackup.status, 200);
      const backupId = createdBackup.json.account.id as string;
      const delPrimary = await send(base, `/api/providers/accounts/${encodeURIComponent(accountId)}`, undefined, "DELETE");
      assert.equal(delPrimary.status, 200);
      const afterPrimaryDel = await get(base, "/api/settings/thread-provider");
      assert.deepEqual(afterPrimaryDel, { providerId: "api", accountId: backupId });

      // Anthropic API endpoint with no model configured must NOT receive hardcoded OpenAI "gpt-5.3-codex" on title generation.
      const anthAcc = await send(base, "/api/providers/accounts", {
        name: "Anthropic Local",
        providerId: "api",
        apiKind: "anthropic",
        apiBaseUrl: mockApi.url,
      });
      assert.equal(anthAcc.status, 200);
      const anthId = anthAcc.json.account.id as string;
      const reqCountBeforeAnthTitle = mockApi.requests.length;
      const anthTitle = await server["generateApiThreadTitle"](
        {
          id: "sess-anth",
          projectId: 1,
          title: "Untitled",
          titleSource: "auto",
          status: "idle",
          origin: "ancilla",
          turnCount: 1,
          modelId: null,
          chosenModelId: null,
          archived: false,
          settledOverride: null,
          settledAt: null,
          unsettledAt: null,
          sandboxDisabled: null,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
          activityAt: "2026-10-01T00:00:00.000Z",
          providerId: "api",
          accountId: anthId,
          hostPosture: null,
        },
        "Test prompt",
        "muse-spark-1.3",
      );
      assert.equal(anthTitle, null, "Anthropic endpoint with no configured model must skip title call rather than sending gpt-5.3-codex");
      assert.equal(mockApi.requests.length, reqCountBeforeAnthTitle);
    } finally {
      await server.close();
      await mockApi.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recognizes keyless private LAN and .local API endpoints as usable during automatic default provider resolution", async () => {
    const root = await mkdtemp(join(tmpdir(), "ancilla-lan-auto-"));
    const dataDir = join(root, "data");
    const homeDir = join(root, "home");
    await mkdir(dataDir);
    await mkdir(homeDir);

    // Simulate an installed-but-unauthenticated CLI (`codex`) alongside a keyless cloud API account
    // so that only accounts recognized by `usableAccount` take precedence over unauthenticated CLIs
    // and earlier keyless cloud accounts.
    const server = new AncillaServer({
      port: 0,
      dataDir,
      home: homeDir,
      platform: "linux",
      musePath: join(root, "missing-muse-cli"),
      exec: async (cmd, args) => {
        if (cmd === "sh" && args[0] === "-lc" && typeof args[1] === "string" && args[1].includes("command -v codex")) {
          return { stdout: "/usr/local/bin/codex\n", exitCode: 0 };
        }
        return { stdout: "", exitCode: 127 };
      },
    });

    try {
      const bound = await server.listen();
      const base = `http://127.0.0.1:${bound.port}`;

      // Register an unusable keyless cloud API endpoint first.
      const cloudRes = await send(base, "/api/providers/accounts", {
        name: "Keyless Cloud",
        providerId: "api",
        apiKind: "openai",
        apiBaseUrl: "https://cloud.example.invalid/v1",
      });
      assert.equal(cloudRes.status, 200, JSON.stringify(cloudRes.json));

      // Non-private public IP addresses just outside RFC 1918 (172.15.x.x, 172.32.x.x) and
      // public domains with numeric-looking prefixes (10.evil.com, 192.168.evil.com, 172.16.evil.com,
      // 10.0.0.1.nip.io) or malformed `.local` without keys must NOT be treated as usable local endpoints.
      for (const nonPrivateUrl of [
        "http://172.15.0.1:11434/v1",
        "http://172.32.0.1:11434/v1",
        "https://10.evil.com/v1",
        "https://192.168.evil.com/v1",
        "https://172.16.evil.com/v1",
        "https://10.0.0.1.nip.io/v1",
        "http://.local:11434/v1",
      ]) {
        assert.equal(isLocalOrPrivateNetworkUrl(nonPrivateUrl), false, `expected ${nonPrivateUrl} to be non-private`);
        const created = await send(base, "/api/providers/accounts", {
          name: `Public ${nonPrivateUrl}`,
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: nonPrivateUrl,
        });
        assert.equal(created.status, 200, JSON.stringify(created.json));
        const resolved = await get(base, "/api/settings/thread-provider");
        assert.deepEqual(
          resolved,
          { providerId: "codex", accountId: null },
          `non-private keyless URL ${nonPrivateUrl} must not be classified as usable local account`,
        );
        const del = await send(base, `/api/providers/accounts/${encodeURIComponent(created.json.account.id as string)}`, undefined, "DELETE");
        assert.equal(del.status, 200);
      }

      // Every private LAN / mDNS class recognized by isLocalApiAccount must be picked as usable without an API key,
      // report ready auth status via /api/providers, and remain excluded from strict Tailscale-only checks.
      const lanEndpoints = [
        "http://192.168.1.50:11434/v1",
        "http://10.0.0.5:8000/v1",
        "http://172.16.0.10:11434/v1",
        "http://172.31.255.1:11434/v1",
        "http://workstation.local:11434/v1",
      ];
      for (const lanUrl of lanEndpoints) {
        assert.equal(isLocalOrPrivateNetworkUrl(lanUrl), true, `expected ${lanUrl} to be private`);
        assert.equal(isLocalOrTailscaleUrl(lanUrl), false, `strict Tailscale peer check must keep excluding LAN URL ${lanUrl}`);
        const created = await send(base, "/api/providers/accounts", {
          name: `LAN ${lanUrl}`,
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: lanUrl,
          defaultModelId: "qwen-lan",
        });
        assert.equal(created.status, 200, JSON.stringify(created.json));
        const lanId = created.json.account.id as string;

        const resolved = await get(base, "/api/settings/thread-provider");
        assert.deepEqual(
          resolved,
          { providerId: "api", accountId: lanId },
          `expected keyless LAN endpoint ${lanUrl} to be selected as usable default provider`,
        );

        const providersPayload = await get(base, "/api/providers") as {
          providers: Array<{ id: string; accounts: Array<{ id: string; auth?: { state: string; authMethod: string | null } }> }>;
        };
        const apiEntry = providersPayload.providers.find((p) => p.id === "api");
        const lanAccount = apiEntry?.accounts.find((a) => a.id === lanId);
        assert.equal(lanAccount?.auth?.state, "ready", `expected /api/providers auth.state=ready for keyless LAN endpoint ${lanUrl}`);
        assert.equal(lanAccount?.auth?.authMethod, "local");

        const del = await send(base, `/api/providers/accounts/${encodeURIComponent(lanId)}`, undefined, "DELETE");
        assert.equal(del.status, 200);
      }

      // End-to-end keyless private LAN parity across ApiAgentHost (model discovery + turn execution),
      // directEndpointFromAccount (orchestrator), and voiceWorkers (voice routing).
      let remoteModelsFetched = false;
      let chatCompletionCalled = false;
      const lanHost = new ApiAgentHost({
        accountName: "LAN Ollama",
        apiKind: "openai",
        baseUrl: "http://192.168.1.50:11434/v1",
        resolveApiKey: () => null,
        defaultModelId: "qwen-lan",
        customModels: [],
        fetchImpl: async (input) => {
          const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (reqUrl.endsWith("/models")) {
            remoteModelsFetched = true;
            return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen-lan" }, { id: "llama3-lan" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          chatCompletionCalled = true;
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: "LAN reply ok." }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      });
      try {
        await lanHost.start("test");
        const listed = (await lanHost.connection.command("model/list", {})) as { models: Array<{ modelId: string }> };
        assert.equal(remoteModelsFetched, true, "ApiAgentHost must fetch remote /models for keyless private LAN endpoints");
        assert.ok(listed.models.some((m) => m.modelId === "llama3-lan"));

        const started = (await lanHost.connection.command("session/start", { workspaceRoot: "" })) as { session: { sessionId: string } };
        const turnDone = new Promise<Record<string, unknown>>((resolve) => {
          lanHost.connection.onNotification((n) => {
            if (n.method === "turn/completed") resolve(n.params as Record<string, unknown>);
          });
        });
        await lanHost.connection.command("turn/start", { sessionId: started.session.sessionId, prompt: "ping" });
        const completed = await turnDone;
        assert.equal(chatCompletionCalled, true, "ApiAgentHost must execute keyless private LAN chat turns");
        assert.equal(completed["terminal"], "completed", JSON.stringify(completed));
      } finally {
        await lanHost.close();
      }

      const lanRecord: ProviderAccountRecord = {
        id: "api-lan-test",
        providerId: "api",
        name: "LAN Ollama",
        apiBaseUrl: "http://192.168.1.50:11434/v1",
        apiKind: "openai",
        defaultModelId: "qwen-lan",
        customModels: [],
        customArgs: [],
        binaryPath: null,
        runtimeOverride: null,
        secretKeyId: null,
        stripAmbientKeys: true,
        createdAt: "2026-10-01T00:00:00.000Z",
        lastUsedAt: null,
      };
      assert.equal(directEndpointFromAccount(lanRecord, null)?.local, true);
      assert.equal(voiceWorkers([lanRecord])[0]?.local, true);

      const orchCatalog = await buildOrchestratorCatalog({
        listProviders: async () => ({
          providers: [
            {
              id: "api",
              displayName: "Direct API & Local",
              accounts: [
                {
                  id: "api-lan-test",
                  name: "LAN Ollama",
                  apiBaseUrl: "http://192.168.1.50:11434/v1",
                  hasApiKey: false,
                  defaultModelId: "qwen-lan",
                  customModels: [],
                },
                {
                  id: "api-spoof",
                  name: "Spoof Domain",
                  apiBaseUrl: "https://10.evil.com/v1",
                  hasApiKey: false,
                  defaultModelId: "gpt-spoof",
                  customModels: [],
                },
              ],
            },
          ],
        }),
        resolveModelsForScope: async () => ({ models: [] }),
      });
      const lanModel = orchCatalog.models.find((m) => m.accountId === "api-lan-test");
      const spoofModel = orchCatalog.models.find((m) => m.accountId === "api-spoof");
      assert.equal(lanModel?.available, true);
      assert.equal(lanModel?.locality, "local");
      assert.equal(spoofModel?.available, false);
      assert.equal(spoofModel?.locality, "cloud");
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("provider-agnostic voice thread brain messages", () => {
  async function collect(gen: AsyncGenerator<BrainEvent>): Promise<BrainEvent[]> {
    const out: BrainEvent[] = [];
    for await (const ev of gen) out.push(ev);
    return out;
  }

  function makeHost(overrides: Partial<MuseBrainHost> = {}): MuseBrainHost {
    return {
      startSession: async () => ({ sessionId: "s-claude" }),
      openSession: async () => true,
      startTurn: async () => ({ turnId: "t1" }),
      interruptTurn: async () => {},
      needsUser: () => false,
      watch: () => () => {},
      log: () => {},
      ...overrides,
    };
  }

  it("attributes all voice brain errors to the active provider label instead of Muse", async () => {
    const baseOpts = {
      cwd: "/work/app",
      title: "Voice call",
      providerId: "claude" as const,
      providerLabel: "Claude Code",
      idleMs: 60,
      earlySettleGraceMs: 10,
    };
    const req = (messages: ChatMessage[]) => ({ messages, tools: [], signal: new AbortController().signal });

    // 1. Empty user message
    const emptyBrain = new MuseThreadBrain({ ...baseOpts, host: makeHost() });
    const emptyEvents = await collect(emptyBrain.stream(req([])));
    assert.equal(emptyEvents[0]?.type, "error");
    assert.equal((emptyEvents[0] as { message: string }).message, "There was nothing to say to Claude Code.");

    // 2. Host unreachable on session start
    const unreachableBrain = new MuseThreadBrain({
      ...baseOpts,
      host: makeHost({ startSession: async () => { throw new Error("spawn ENOENT"); } }),
    });
    const unreachableEvents = await collect(unreachableBrain.stream(req([{ role: "user", content: "hello" }])));
    assert.equal(unreachableEvents[0]?.type, "error");
    assert.match((unreachableEvents[0] as { message: string }).message, /^Claude Code could not be reached:/);
    assert.doesNotMatch((unreachableEvents[0] as { message: string }).message, /\bmuse\b/i);

    // 3. startTurn rejected
    const rejectTurnBrain = new MuseThreadBrain({
      ...baseOpts,
      host: makeHost({ startTurn: async () => { throw new Error("rate limited"); } }),
    });
    const rejectEvents = await collect(rejectTurnBrain.stream(req([{ role: "user", content: "hello" }])));
    assert.equal(rejectEvents[0]?.type, "error");
    assert.match((rejectEvents[0] as { message: string }).message, /^Claude Code did not take that:/);
    assert.doesNotMatch((rejectEvents[0] as { message: string }).message, /\bmuse\b/i);

    // 4. Turn ended after only echoing a harness system marker (no spoken answer)
    let handler: ((method: string, params: Record<string, unknown>) => void) | null = null;
    const silentBrain = new MuseThreadBrain({
      ...baseOpts,
      host: makeHost({
        watch: (_sid, fn) => {
          handler = fn;
          return () => { handler = null; };
        },
        startTurn: async () => {
          setTimeout(() => {
            handler?.("item/completed", {
              sessionId: "s-claude",
              turnId: "t1",
              item: { itemId: "m1", kind: "agentMessage", turnId: "t1", text: "[Previous turn ended without an assistant reply.]", status: "completed" },
            });
            handler?.("turn/completed", { sessionId: "s-claude", turnId: "t1", terminal: "completed" });
          }, 5);
          return { turnId: "t1" };
        },
      }),
    });
    const silentEvents = await collect(silentBrain.stream(req([{ role: "user", content: "hello" }])));
    assert.equal(silentEvents[0]?.type, "error");
    assert.equal((silentEvents[0] as { message: string }).message, "Claude Code ended its turn without an answer.");

    // 5. Idle timeout
    const slowBrain = new MuseThreadBrain({
      ...baseOpts,
      host: makeHost({ watch: () => () => {} }),
    });
    const slowEvents = await collect(slowBrain.stream(req([{ role: "user", content: "hello" }])));
    assert.equal(slowEvents[0]?.type, "error");
    assert.equal((slowEvents[0] as { message: string }).message, "Claude Code took too long to answer.");

    // 6. Without explicit providerLabel, switchModel / syncExternalModel / resolveSession / promptFor still attribute to providerId, never "Muse".
    const loggedLines: string[] = [];
    const sentPrompts: string[] = [];
    let noLabelHandler: ((method: string, params: Record<string, unknown>) => void) | null = null;
    const noLabelBrain = new MuseThreadBrain({
      cwd: "/work/app",
      title: "Voice call",
      providerId: "claude",
      model: "claude-sonnet-4",
      sessionId: "stale-sid",
      idleMs: 60,
      earlySettleGraceMs: 10,
      host: makeHost({
        openSession: async () => false,
        setModel: async () => { throw new Error("unsupported"); },
        watch: (_sid, fn) => {
          noLabelHandler = fn;
          return () => { noLabelHandler = null; };
        },
        startTurn: async ({ text }) => {
          sentPrompts.push(text);
          setTimeout(() => {
            noLabelHandler?.("item/completed", {
              sessionId: "s-claude",
              turnId: "t1",
              item: { itemId: "m1", kind: "agentMessage", turnId: "t1", text: "Ready.", status: "completed" },
            });
            noLabelHandler?.("turn/completed", { sessionId: "s-claude", turnId: "t1", terminal: "completed" });
          }, 5);
          return { turnId: "t1" };
        },
        log: (line) => loggedLines.push(line),
      }),
    });
    noLabelBrain.switchModel("claude-opus-4");
    const switchedEvents = await collect(noLabelBrain.stream(req([{ role: "user", content: "hi" }])));
    assert.ok(switchedEvents.some((e) => e.type === "done"));
    assert.ok(loggedLines.some((l) => /conversation's claude thread/.test(l)), `expected claude log, got ${JSON.stringify(loggedLines)}`);
    for (const line of loggedLines) {
      assert.doesNotMatch(line, /\bmuse\b/i);
    }
    for (const p of sentPrompts) {
      assert.doesNotMatch(p, /\bMuse \(/i);
      assert.match(p, /claude \(claude-opus-4\)/);
    }
    noLabelBrain.switchModel(null);
    assert.equal(noLabelBrain["switchedToModel"], "claude's default model");
  });
});

describe("provider-agnostic executive host failure messages", () => {
  function setupExecutive(label: string | undefined) {
    const clock = { t: Date.UTC(2026, 9, 1, 12, 0, 0) };
    const mem = MemoryStore.open(":memory:", { now: () => clock.t });
    mem.saveProfile({ enabled: true, policy: { allowProjectWrites: true } });
    const tasks = new TaskStore(mem, () => clock.t);
    const rawHost = new FakeHost(clock);
    const host: ExecutiveHost =
      label === undefined
        ? {
            now: () => rawHost.now(),
            projectKey: (c) => rawHost.projectKey(c),
            hostAvailable: () => rawHost.hostAvailable(),
            startSession: (i) => rawHost.startSession(i),
            startTurn: (i) => rawHost.startTurn(i),
            interruptTurn: (s, t) => rawHost.interruptTurn(s, t),
            turnState: (s, t) => rawHost.turnState(s, t),
            readProjectFile: (c, p) => rawHost.readProjectFile(c, p),
            needsUser: (s) => rawHost.needsUser(s),
            watch: (s, fn) => rawHost.watch(s, fn),
            log: (l) => rawHost.log(l),
          }
        : Object.assign(rawHost, { label });
    const exec = new Executive(tasks, host, {
      profile: () => mem.getProfile(),
      memory: () => null,
      changed: () => {},
    });
    const newTask = (goal: string, extra: Record<string, unknown> = {}) =>
      parseTaskSpec({ goal, cwd: "/work/project", ...extra }, mem.getProfile(), (c) => c);
    return { clock, mem, tasks, rawHost, exec, newTask };
  }

  it("uses the configured provider label in unreachable and ambiguous start messages", async () => {
    const r = setupExecutive("OpenAI Codex");
    r.rawHost.reachable = { ok: false, reason: "connection refused" };
    const t1 = r.exec.create(r.newTask("Check codex unreachable"));
    await flush();
    const blocked1 = r.tasks.require(t1.id);
    assert.match(blocked1.reason ?? "", /^OpenAI Codex is not reachable:/);
    assert.doesNotMatch(blocked1.reason ?? "", /\bmuse\b/i);

    r.rawHost.reachable = { ok: true };
    r.rawHost.startError = new AmbiguousStartError("timed out after sending startTurn");
    const t2 = r.exec.create(r.newTask("Check codex ambiguous", { allowWrites: true }));
    await flush();
    const blocked2 = r.tasks.require(t2.id);
    const step2 = r.tasks.steps(t2.id)[0];
    assert.match(step2?.evidence ?? "", /^OpenAI Codex may have started it:/);
    assert.doesNotMatch(step2?.evidence ?? "", /\bmuse\b/i);
    assert.doesNotMatch(blocked2.reason ?? "", /\bmuse\b/i);
  });

  it("defaults to 'The agent host' when ExecutiveHost omits providerLabel", async () => {
    const r = setupExecutive(undefined);
    r.rawHost.reachable = { ok: false, reason: "offline" };
    const t1 = r.exec.create(r.newTask("Check default label"));
    await flush();
    const blocked = r.tasks.require(t1.id);
    assert.match(blocked.reason ?? "", /^The agent host is not reachable:/);
    assert.doesNotMatch(blocked.reason ?? "", /\bmuse\b/i);
  });
});
