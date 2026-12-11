import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { WebSocket } from "ws";
import type { AncillaStore } from "@ancilla/daemon";
import type { AssistantService } from "../src/assistant/service.js";
import { handleCompanion, type CompanionRouteHost } from "../src/companion/routes.js";
import { AncillaServer } from "../src/server.js";
import { AssistantVoiceHost, TaskHub } from "../src/voice/assistant-host.js";
import { ComputerTools, TerminalSessionManager, type AncillaAppControlBridge } from "../src/voice/computer-tools.js";
import { ConversationStore } from "../src/voice/conversations.js";
import { groundUtterance, phoneticSimilarity } from "../src/voice/grounding.js";
import { ambientDigest, resolveThreadReference, type HarnessReader, type HarnessThread } from "../src/voice/harness.js";
import { routeUtterance } from "../src/voice/pre-router.js";
import { buildSystemPrompt } from "../src/voice/prompt.js";
import { parseClientMessage, PROTOCOL_VERSION, type ClientMessage } from "../src/voice/protocol.js";
import { DEFAULT_VOICE_SETTINGS } from "../src/voice/settings.js";
import { TalkerTurn } from "../src/voice/talker.js";
import { VoiceSocketServer } from "../src/voice/ws.js";

const dirsToClean: string[] = [];
after(() => {
  for (const d of dirsToClean) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

interface ServerInternals {
  store: AncillaStore;
  harnessReader(): HarnessReader;
  ancillaControlBridge(): AncillaAppControlBridge;
  assistantFor(create?: boolean): AssistantService | null;
  track(
    sessionIdentifier: string,
    eventName: string,
    payload: Record<string, unknown>,
    hostIdentifier?: string | null,
    isRetiredHost?: boolean,
  ): void;
  setFocusedUiContext(update: { sessionId: string | null; project?: string | null; route?: string | null }): void;
}

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ancilla-thread-aware-"));
  dirsToClean.push(dir);
  return dir;
}

describe("System-wide thread discovery, live inspection, reference resolution, and cross-thread isolation", () => {
  it("reproduces the active router thread vs duplicate idle thread vs blocked background task scenario without misidentification or silent task mutation", async () => {
    const server = new AncillaServer({
      port: 0,
      dataDir: ":memory:",
      home: makeTempHome(),
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      localRuntime: null,
    });
    await server.listen();
    try {
      const srv = server as unknown as ServerInternals;
      const asst = srv.assistantFor(true)!;
      asst.store.saveProfile({ enabled: true });

      // 1. Seed projects and sessions matching the exact reported layout:
      //    - Active running thread in project "C:" using qwen4-uncensored
      //    - Older idle duplicate-title thread in "General"
      const projC = srv.store.upsertProject("/work/C");
      srv.store.renameProject("/work/C", "C:");
      const projGen = srv.store.upsertProject("");
      const routerTitle = "My GL.iNet Shadow router is powered on, and both its standard and VPN networks work";

      srv.store.recordSession({
        id: "sess-router-active-1111",
        projectId: projC.id,
        title: routerTitle,
        providerId: "api",
        modelId: "qwen4-uncensored",
        activityAt: "2026-12-10T22:10:00.000Z",
      });
      srv.store.recordSession({
        id: "sess-router-idle-2222",
        projectId: projGen.id,
        title: routerTitle,
        providerId: "api",
        modelId: "qwen4-uncensored",
        activityAt: "2026-12-10T21:30:00.000Z",
      });

      // 2. Stream realistic live activity on sess-router-active-1111:
      //    - 1 user prompt, 41 completed tool calls, 1 in-progress shell tool call,
      //    - live reasoning deltas, ZERO final assistant message yet!
      srv.track("sess-router-active-1111", "turn/started", { turnId: "turn-router-1" });
      srv.track("sess-router-active-1111", "item/completed", {
        item: {
          itemId: "u-1",
          turnId: "turn-router-1",
          kind: "userMessage",
          status: "completed",
          text: routerTitle,
        },
      });
      for (let i = 1; i <= 41; i += 1) {
        srv.track("sess-router-active-1111", "item/started", {
          item: {
            itemId: `tc-${i}`,
            turnId: "turn-router-1",
            kind: "toolCall",
            status: "inProgress",
            tool: "run_shell",
            commandText: `ssh root@192.168.8.1 "uci show network | head -n ${i}"`,
          },
        });
        srv.track("sess-router-active-1111", "item/completed", {
          item: {
            itemId: `tc-${i}`,
            turnId: "turn-router-1",
            kind: "toolCall",
            status: "completed",
            tool: "run_shell",
            commandText: `ssh root@192.168.8.1 "uci show network | head -n ${i}"`,
            visibleOutput: `network.lan.ipaddr='192.168.8.1' (step ${i})`,
            exitCode: 0,
          },
        });
      }
      srv.track("sess-router-active-1111", "item/started", {
        item: {
          itemId: "tc-42",
          turnId: "turn-router-1",
          kind: "toolCall",
          status: "inProgress",
          tool: "run_shell",
          commandText: "ip route show table 51820",
        },
      });
      srv.track("sess-router-active-1111", "item/delta", {
        turnId: "turn-router-1",
        itemId: "tc-42",
        field: "output",
        delta: "default dev wgclient scope link\n",
      });
      srv.track("sess-router-active-1111", "item/started", {
        item: {
          itemId: "rs-1",
          turnId: "turn-router-1",
          kind: "reasoning",
          status: "inProgress",
          summary: [""],
        },
      });
      srv.track("sess-router-active-1111", "item/delta", {
        turnId: "turn-router-1",
        itemId: "rs-1",
        field: "summary.0",
        delta: "Checking whether the WireGuard policy routing table conflicts with the LAN subnet on the Shadow router.",
      });

      // 3. Seed two blocked background tasks in assistant.db (exact distractor from screenshot).
      const bridge = srv.ancillaControlBridge();
      await bridge.execute(
        "create_task",
        { title: "Amazonian species Blender scene", goal: "Analyze tree biodiversity for Blender", allowWrites: false },
        { turn: 1, isPreAuthorized: true },
      );
      await bridge.execute(
        "create_task",
        { title: "Tree biodiversity dataset", goal: "Compile species table", allowWrites: false },
        { turn: 1, isPreAuthorized: true },
      );
      const tasksBefore = asst.tasks.list("all", 10);
      for (const t of tasksBefore) {
        asst.tasks.setStatus(t.id, "blocked", "The time budget is used up.", { retryAt: null });
      }
      const initialBudgets = new Map(asst.tasks.list("all", 10).map((t) => [t.id, { turns: t.maxTurns, mins: t.maxMinutes }]));

      // 4. Attach AssistantVoiceHost focused on the open router thread (as the UI now reports in hello).
      const convStore = new ConversationStore(asst.store);
      const convId = convStore.create("/work/C");
      const host = new AssistantVoiceHost({
        assistant: asst,
        conversations: convStore,
        conversationId: convId,
        settings: () => DEFAULT_VOICE_SETTINGS,
        hub: new TaskHub(),
        project: () => "/work/C",
        activeSessionId: () => "sess-router-active-1111",
        harness: srv.harnessReader(),
        knownModels: () => ["qwen4-uncensored"],
        log: () => undefined,
      });

      // 5. Verify live prompt state + static system prompt invariance!
      const liveState = host.liveState();
      assert.equal(liveState.focusedThread?.id, "sess-router-active-1111");
      assert.equal(liveState.focusedThread?.modelId, "qwen4-uncensored");
      assert.equal(liveState.focusedThread?.state, "running");
      assert.match(liveState.focusedThread?.summary ?? "", /41 tools done/);

      const promptA = buildSystemPrompt(host.persona(), new Date(0), "en", { compact: true, liveControls: true });
      const promptB = buildSystemPrompt(host.persona(), new Date(60_000), "en", {
        compact: true,
        liveControls: true,
        liveState,
      });
      assert.equal(promptA.system, promptB.system, "static talker prefix must remain invariant for KV cache");
      assert.match(promptB.context, /Open Thread=.*sess-rou.*qwen4-uncensored/);
      assert.match(promptB.context, /Open Thread Live Activity:.*41 tools done/);

      // 6. Test the exact clipped ASR utterance from the screenshot: "... this thread is doing."
      const routeClipped = routeUtterance("this thread is doing");
      assert.deepEqual(routeClipped, { kind: "run", tool: "control_app", args: { action: "read_thread", value: "current" } });

      const talker = new TalkerTurn();
      const prepared = await talker.prepare("this thread is doing", host, "en", {
        turn: 1,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(prepared.say, null);
      assert.equal(prepared.rounds.length, 2);
      const toolOutput = prepared.rounds[1]?.content ?? "";
      assert.match(toolOutput, /sess-rou/);
      assert.match(toolOutput, /C:/);
      assert.match(toolOutput, /qwen4-uncensored/);
      assert.match(toolOutput, /open on screen/);
      assert.match(toolOutput, /41 tool calls completed/);
      assert.match(toolOutput, /ip route show table 51820/);
      assert.match(toolOutput, /WireGuard policy routing table/);
      assert.match(toolOutput, /no final assistant reply yet/i);
      assert.doesNotMatch(toolOutput, /Amazonian|Blender|biodiversity/i, "must NEVER confuse open router thread with background tasks");

      // 7. Test phonetic ASR mishearing: "what is this thread using the Queen four model doing"
      const vocab = host.vocabulary();
      assert.ok(vocab.includes("qwen4-uncensored"), "active thread model must be included in ASR vocabulary");
      assert.ok(phoneticSimilarity("qwen4", "queen four") >= 0.85, "spoken digit + qw->k phonetic match must score high");
      const grounded = groundUtterance({ text: "what is this thread using the Queen four model doing", vocabulary: vocab });
      assert.match(grounded.text, /qwen4/i, `expected Queen four to ground to qwen4, got: ${grounded.text}`);

      // Even WITHOUT ASR grounding (raw "Queen four"), pre-router + resolveThreadReference resolves accurately!
      const rawPrepared = await talker.prepare("what is this thread using the Queen four model doing", host, "en", {
        turn: 2,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(rawPrepared.rounds.length, 2);
      assert.match(rawPrepared.rounds[1]?.content ?? "", /sess-rou.*C:.*qwen4-uncensored|qwen4-uncensored/);
      assert.match(rawPrepared.rounds[1]?.content ?? "", /ip route show table 51820/);

      // 8. Verify NO background task was mutated or extended!
      for (const t of asst.tasks.list("all", 10)) {
        assert.equal(t.status, "blocked");
        assert.deepEqual({ turns: t.maxTurns, mins: t.maxMinutes }, initialBudgets.get(t.id));
      }

      // 9. Even if a confused model calls extend_task with empty id in YOLO mode, bridge MUST refuse to guess!
      const refusedExtend = await bridge.execute("extend_task", {}, { turn: 3, isPreAuthorized: true });
      assert.equal(refusedExtend.ok, false);
      assert.match(refusedExtend.text, /refusing to guess/i);
      for (const t of asst.tasks.list("all", 10)) {
        assert.equal(t.status, "blocked");
        assert.deepEqual({ turns: t.maxTurns, mins: t.maxMinutes }, initialBudgets.get(t.id));
      }

      // 10. If a model calls task_status with a thread/model reference, both bridge and voice host cross-hint to read_thread!
      const wrongBridgeTask = await bridge.execute("task_status", { id: "qwen4" }, { turn: 3, isPreAuthorized: true });
      assert.equal(wrongBridgeTask.ok, false);
      assert.match(wrongBridgeTask.text, /chat thread.*read_thread/i);

      const wrongVoiceTask = await host.runTool(
        { id: "c-wrong", name: "task_status", arguments: JSON.stringify({ id: "qwen4" }) },
        { turn: 3, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(wrongVoiceTask.ok, false);
      assert.match(wrongVoiceTask.text, /chat thread.*read_thread/i);
    } finally {
      await server.close();
    }
  });

  it("handles concurrent execution across multiple running threads, dynamic UI focus switching, and genuine ambiguity without guessing", async () => {
    const server = new AncillaServer({
      port: 0,
      dataDir: ":memory:",
      home: makeTempHome(),
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      localRuntime: null,
    });
    await server.listen();
    try {
      const srv = server as unknown as ServerInternals;
      const asst = srv.assistantFor(true)!;
      asst.store.saveProfile({ enabled: true });

      const projAlpha = srv.store.upsertProject("/work/Alpha");
      const projBeta = srv.store.upsertProject("/work/Beta");
      const projGamma = srv.store.upsertProject("/work/Gamma");

      srv.store.recordSession({
        id: "sess-alpha-1111",
        projectId: projAlpha.id,
        title: "Fix router DNS leak",
        providerId: "api",
        modelId: "qwen4-uncensored",
        activityAt: "2026-12-10T22:00:00.000Z",
      });
      srv.store.recordSession({
        id: "sess-beta-2222",
        projectId: projBeta.id,
        title: "Fix router firewall rules",
        providerId: "api",
        modelId: "medgemma-27b",
        activityAt: "2026-12-10T22:01:00.000Z",
      });
      srv.store.recordSession({
        id: "sess-gamma-3333",
        projectId: projGamma.id,
        title: "Clean temp artifacts",
        providerId: "api",
        modelId: "qwen3-4b",
        activityAt: "2026-12-10T21:59:00.000Z",
      });

      // Concurrent active turns on alpha and beta, plus pending approval on gamma.
      srv.track("sess-alpha-1111", "turn/started", { turnId: "t-a" });
      srv.track("sess-alpha-1111", "item/started", {
        item: { itemId: "tc-a", turnId: "t-a", kind: "toolCall", status: "inProgress", tool: "shell", commandText: "pytest tests/dns_test.py" },
      });

      srv.track("sess-beta-2222", "turn/started", { turnId: "t-b" });
      srv.track("sess-beta-2222", "item/started", {
        item: { itemId: "tc-b", turnId: "t-b", kind: "toolCall", status: "inProgress", tool: "shell", commandText: "cargo check --workspace" },
      });

      srv.track("sess-gamma-3333", "turn/started", { turnId: "t-g" });
      srv.track("sess-gamma-3333", "approval/requested", {
        approvalId: "appr-1",
        toolName: "shell",
        commandText: "rm -rf /tmp/staging",
      });

      const convStore = new ConversationStore(asst.store);
      const convId = convStore.create("/work/Alpha");

      // Create TWO independent hosts simultaneously to verify per-call focus isolation!
      const desktopHost = new AssistantVoiceHost({
        assistant: asst,
        conversations: convStore,
        conversationId: convId,
        settings: () => DEFAULT_VOICE_SETTINGS,
        hub: new TaskHub(),
        project: () => "/work/Alpha",
        activeSessionId: () => "sess-alpha-1111",
        harness: srv.harnessReader(),
        log: () => undefined,
      });
      const companionHost = new AssistantVoiceHost({
        assistant: asst,
        conversations: convStore,
        conversationId: convId,
        settings: () => DEFAULT_VOICE_SETTINGS,
        hub: new TaskHub(),
        project: () => "/work/Beta",
        activeSessionId: () => "sess-beta-2222",
        harness: srv.harnessReader(),
        log: () => undefined,
      });

      // 1. Concurrent inspection from both hosts resolves each to its OWN focused thread without interference!
      const [alphaRes, betaRes] = await Promise.all([
        desktopHost.runTool(
          { id: "r1", name: "control_app", arguments: JSON.stringify({ action: "read_thread", value: "current" }) },
          { turn: 1, signal: AbortSignal.timeout(5000) },
        ),
        companionHost.runTool(
          { id: "r2", name: "control_app", arguments: JSON.stringify({ action: "read_thread", value: "current" }) },
          { turn: 1, signal: AbortSignal.timeout(5000) },
        ),
      ]);
      assert.equal(alphaRes.ok, true);
      assert.match(alphaRes.text, /pytest tests\/dns_test\.py/);
      assert.doesNotMatch(alphaRes.text, /cargo check/);
      assert.equal(betaRes.ok, true);
      assert.match(betaRes.text, /cargo check --workspace/);
      assert.doesNotMatch(betaRes.text, /pytest/);

      // 2. Dynamic UI context switch while the call stays open!
      const parsedCtx = parseClientMessage(
        JSON.stringify({ type: "context", sessionId: "sess-beta-2222", project: "/work/Beta", route: "thread" }),
      );
      assert.deepEqual(parsedCtx, { type: "context", sessionId: "sess-beta-2222", project: "/work/Beta", route: "thread" });
      desktopHost.setUiContext({ sessionId: "sess-beta-2222", project: "/work/Beta", route: "thread" });

      const afterSwitch = await desktopHost.runTool(
        { id: "r3", name: "control_app", arguments: JSON.stringify({ action: "read_thread", value: "this thread" }) },
        { turn: 2, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(afterSwitch.ok, true);
      assert.match(afterSwitch.text, /Fix router firewall rules/);
      assert.match(afterSwitch.text, /cargo check --workspace/);

      // 3. User navigates away to Home (no focused thread) -> "this thread" refuses to guess across 2 running threads!
      desktopHost.setUiContext({ sessionId: null, project: null, route: "home" });
      const ambiguousThis = await desktopHost.runTool(
        { id: "r4", name: "control_app", arguments: JSON.stringify({ action: "read_thread", value: "current" }) },
        { turn: 3, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(ambiguousThis.ok, false, "must refuse to guess when no thread is focused and 2 threads are running");
      assert.match(ambiguousThis.text, /Fix router DNS leak/);
      assert.match(ambiguousThis.text, /Fix router firewall rules/);

      // 4. Unambiguous model query from Home resolves cleanly to beta!
      const byModel = await desktopHost.runTool(
        { id: "r5", name: "control_app", arguments: JSON.stringify({ action: "read_thread", value: "medgemma" }) },
        { turn: 4, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(byModel.ok, true);
      assert.match(byModel.text, /Fix router firewall rules/);
      assert.match(byModel.text, /medgemma-27b/);

      // 5. Ambiguous title substring ("Fix router") refuses to silently pick first match, while project-scoped resolves cleanly!
      const ambiguousTitle = await desktopHost.runTool(
        { id: "r6", name: "read_thread", arguments: JSON.stringify({ thread: "Fix router" }) },
        { turn: 5, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(ambiguousTitle.ok, false);
      assert.match(ambiguousTitle.text, /More than one/i);
      assert.match(ambiguousTitle.text, /Alpha/);
      assert.match(ambiguousTitle.text, /Beta/);

      const scopedTitle = await desktopHost.runTool(
        { id: "r7", name: "read_thread", arguments: JSON.stringify({ thread: "Fix router", project: "Beta" }) },
        { turn: 6, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(scopedTitle.ok, true);
      assert.match(scopedTitle.text, /Fix router firewall rules/);

      // 6. Listing running vs waiting threads via control_app isolates filter vs project!
      const runningList = await desktopHost.runTool(
        { id: "r8", name: "control_app", arguments: JSON.stringify({ action: "list_threads", value: "running" }) },
        { turn: 7, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(runningList.ok, true);
      assert.match(runningList.text, /Fix router DNS leak/);
      assert.match(runningList.text, /Fix router firewall rules/);
      assert.doesNotMatch(runningList.text, /Clean temp artifacts/);

      const waitingList = await desktopHost.runTool(
        { id: "r9", name: "control_app", arguments: JSON.stringify({ action: "list_threads", value: "waiting" }) },
        { turn: 8, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(waitingList.ok, true);
      assert.match(waitingList.text, /Clean temp artifacts/);

      // 7. Ambient digest surfaces waiting + running threads accurately.
      const digest = ambientDigest(srv.harnessReader(), { active: 0, waiting: 0 }, Date.now());
      assert.ok(digest);
      assert.match(digest, /Running now:.*qwen4-uncensored/);
      assert.match(digest, /Waiting on the user:.*Clean temp artifacts/);

      // 8. Verify ComputerTools.runControlAppExtension argument isolation directly!
      const captured: Array<{ action: string; params: Record<string, unknown> }> = [];
      const ct = new ComputerTools({
        terminal: new TerminalSessionManager(),
        ancilla: {
          execute: async (action, params) => {
            captured.push({ action, params });
            return { ok: true, text: "ok" };
          },
          resolveProjectPath: async () => null,
          currentProjectPath: async () => null,
        },
        authorizations: { request: () => { throw new Error("unexpected"); } } as never,
        isPreAuthorized: () => true,
        log: () => undefined,
      });
      await ct.runControlAppExtension({ action: "list_threads", value: "running" }, { turn: 1 });
      await ct.runControlAppExtension({ action: "read_thread", value: "router" }, { turn: 1 });
      assert.deepEqual(captured[0], { action: "list_threads", params: { filter: "running" } });
      assert.deepEqual(captured[1], { action: "read_thread", params: { thread: "router" } });

      // 9. Failed turn error reporting + completion transition clears active turn while preserving failure context.
      srv.track("sess-alpha-1111", "turn/completed", {
        turnId: "t-a",
        terminal: "failed",
        error: { message: "Router SSH connection refused on port 22." },
      });
      const failedDetail = await desktopHost.runTool(
        { id: "r10", name: "read_thread", arguments: JSON.stringify({ thread: "sess-alpha-1111" }) },
        { turn: 9, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(failedDetail.ok, true);
      assert.match(failedDetail.text, /state=idle/);
      assert.match(failedDetail.text, /Last turn failed: Router SSH connection refused on port 22\./);
    } finally {
      await server.close();
    }
  });

  it("accurately routes singular/deictic/qualified/project thread queries, resolves natural deictic and 'other' refs, and prevents grounding false positives", () => {
    // 1. Pre-router: singular deictic / qualified questions MUST route to read_thread (never hijacked by list_threads).
    assert.deepEqual(routeUtterance("what is this thread working on?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("what is this thread running?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("what is this thread running on?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("what is the qwen4 thread working on?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "qwen4" },
    });
    assert.deepEqual(routeUtterance("tell me what the running thread is doing"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "running" },
    });
    assert.deepEqual(routeUtterance("check if this thread is waiting for approval"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("what is this conversation doing?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("what is this session doing?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("what is the router thread in General doing?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router", project: "general" },
    });
    assert.deepEqual(routeUtterance("what is the thread in General doing?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current", project: "general" },
    });
    assert.deepEqual(routeUtterance("what happened in the other router thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "other router" },
    });
    // Plural inventory queries STILL route to list_threads (with optional project).
    assert.deepEqual(routeUtterance("which threads are running?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "list_threads", value: "running" },
    });
    assert.deepEqual(routeUtterance("list threads in General"), {
      kind: "run",
      tool: "control_app",
      args: { action: "list_threads", value: "all", project: "general" },
    });
    // Recall about "our conversation" is NOT hijacked by thread routes.
    assert.equal(routeUtterance("what did we discuss in our conversation").kind, "run");
    assert.equal((routeUtterance("what did we discuss in our conversation") as { tool?: string }).tool, "recall");

    // 2. Reference resolver: natural deictic phrasings, "other" exclusion, and inline project scoping.
    const threads: HarnessThread[] = [
      { id: "sess-c-1111", title: "My GL.iNet Shadow router is powered on", project: "C:", state: "running", activityAt: 2000, modelId: "qwen4-uncensored", isFocused: true },
      { id: "sess-g-2222", title: "My GL.iNet Shadow router is powered on", project: "General", state: "idle", activityAt: 1000, modelId: "qwen4-uncensored", isFocused: false },
      { id: "sess-g-3333", title: "what can you do?", project: "General", state: "idle", activityAt: 500, modelId: "qwen4-uncensored", isFocused: false },
    ];
    for (const deictic of ["the current thread", "the open thread", "the active thread", "this running thread", "this thread right now", "this thread on"]) {
      const res = resolveThreadReference(threads, deictic, { focusedThreadId: "sess-c-1111" });
      assert.equal(res.kind, "resolved", `expected ${JSON.stringify(deictic)} to resolve`);
      assert.equal(res.thread.id, "sess-c-1111");
    }
    const otherRes = resolveThreadReference(threads, "the other router thread", { focusedThreadId: "sess-c-1111" });
    assert.equal(otherRes.kind, "resolved");
    assert.equal(otherRes.thread.id, "sess-g-2222", "'the other router thread' must exclude focused C: thread and select General");

    const inlineProjRes = resolveThreadReference(threads, "router thread in General", { focusedThreadId: "sess-c-1111" });
    assert.equal(inlineProjRes.kind, "resolved");
    assert.equal(inlineProjRes.thread.id, "sess-g-2222");

    const pureProjRes = resolveThreadReference(threads, "General", { focusedThreadId: "sess-c-1111" });
    assert.equal(pureProjRes.kind, "ambiguous", "pure project with 2 idle threads must report ambiguity rather than guessing a short title");

    // 3. Grounding: no false positives on normal English phrases with "four", while keeping "Queen four" -> qwen4!
    const vocab = ["qwen4-uncensored", "medgemma-2-26B-A4B-it-GGUF", "gpt-4o"];
    assert.equal(groundUtterance({ text: "can four people join", vocabulary: vocab }).text, "can four people join");
    assert.equal(groundUtterance({ text: "give me four options", vocabulary: vocab }).text, "give me four options");
    assert.equal(groundUtterance({ text: "ten four", vocabulary: vocab }).text, "ten four");
    assert.match(groundUtterance({ text: "what is this thread using the Queen four model doing", vocabulary: vocab }).text, /qwen4-uncensored/);
    assert.match(groundUtterance({ text: "check the qwen 4 thread", vocabulary: vocab }).text, /qwen4-uncensored/);
  });

  it("preserves user prompt across 45+ reasoning/tool items, handles omitted-field item/delta, isolates ancilla_control focus across concurrent calls, and buffers early WS context frames", async () => {
    const server = new AncillaServer({
      port: 0,
      dataDir: ":memory:",
      home: makeTempHome(),
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      localRuntime: null,
    });
    await server.listen();
    try {
      const srv = server as unknown as ServerInternals;
      const asst = srv.assistantFor(true)!;
      asst.store.saveProfile({ enabled: true });

      const projA = srv.store.upsertProject("/work/Alpha");
      const projB = srv.store.upsertProject("/work/Beta");
      srv.store.recordSession({
        id: "sess-alpha-live-1",
        projectId: projA.id,
        title: "Investigate VPN routing",
        providerId: "api",
        modelId: "qwen4-uncensored",
        activityAt: "2026-12-10T22:10:00.000Z",
      });
      srv.store.recordSession({
        id: "sess-beta-live-2",
        projectId: projB.id,
        title: "Refactor shader pipeline",
        providerId: "api",
        modelId: "medgemma-27b",
        activityAt: "2026-12-10T22:11:00.000Z",
      });

      // 1. Stream 1 userMessage + 45 rounds * (reasoning + toolCall) = 91 items + omitted-field agentMessage delta.
      srv.track("sess-alpha-live-1", "turn/started", { turnId: "t-long" });
      srv.track("sess-alpha-live-1", "item/completed", {
        item: { itemId: "u-orig", turnId: "t-long", kind: "userMessage", status: "completed", text: "Original user VPN question that must never be evicted" },
      });
      for (let i = 1; i <= 45; i += 1) {
        srv.track("sess-alpha-live-1", "item/completed", {
          item: { itemId: `rs-${i}`, turnId: "t-long", kind: "reasoning", status: "completed", summary: [`Thought round ${i}`] },
        });
        srv.track("sess-alpha-live-1", "item/completed", {
          item: { itemId: `tc-${i}`, turnId: "t-long", kind: "toolCall", status: "completed", tool: "shell", commandText: `cmd-${i}`, exitCode: 0 },
        });
      }
      // Omitted `field` in item/delta MUST default to "text" (canonical fold.ts behavior), and late deltas after completion must be ignored.
      srv.track("sess-alpha-live-1", "item/started", {
        item: { itemId: "am-live", turnId: "t-long", kind: "agentMessage", status: "inProgress", text: "" },
      });
      srv.track("sess-alpha-live-1", "item/delta", { turnId: "t-long", itemId: "am-live", delta: "Streaming reply without explicit field" });
      const detail = await srv.harnessReader().inspectThread!("sess-alpha-live-1", 6);
      assert.ok(detail);
      assert.equal(detail.completedToolCount, 45);
      assert.equal(detail.messages.some((m) => m.role === "user" && m.text.includes("Original user VPN question")), true, "userMessage must survive trimLiveItems across 90+ items");
      assert.equal(detail.inProgressText, "Streaming reply without explicit field");

      // Complete am-live, then emit a late stale delta -> must be ignored!
      srv.track("sess-alpha-live-1", "item/completed", {
        item: { itemId: "am-live", turnId: "t-long", kind: "agentMessage", status: "completed", text: "Final clean reply" },
      });
      srv.track("sess-alpha-live-1", "item/delta", { turnId: "t-long", itemId: "am-live", delta: " STALE_TAIL" });
      const detailAfter = await srv.harnessReader().inspectThread!("sess-alpha-live-1", 6);
      assert.equal(detailAfter?.messages.at(-1)?.text, "Final clean reply");

      // 2. Concurrent call isolation across ancilla_control AND control_app(action="ancilla") even when global focus is clobbered!
      srv.setFocusedUiContext({ sessionId: "sess-beta-live-2", project: "/work/Beta", route: "thread" });
      const convStore = new ConversationStore(asst.store);
      const convId = convStore.create("/work/Alpha");
      const bridge = srv.ancillaControlBridge();
      const hostAlpha = new AssistantVoiceHost({
        assistant: asst,
        conversations: convStore,
        conversationId: convId,
        settings: () => DEFAULT_VOICE_SETTINGS,
        hub: new TaskHub(),
        project: () => "/work/Alpha",
        activeSessionId: () => "sess-alpha-live-1",
        harness: srv.harnessReader(),
        computer: {
          terminal: new TerminalSessionManager(),
          ancilla: bridge,
          isPreAuthorized: () => true,
        },
        log: () => undefined,
      });

      // Even though server global focusedUiContext is sess-beta-live-2, hostAlpha's ancilla_control + control_app(ancilla) resolve "current" to sess-alpha-live-1!
      const viaAncillaTool = await hostAlpha.runTool(
        { id: "ac-1", name: "ancilla_control", arguments: JSON.stringify({ action: "read_thread", params: { thread: "current" } }) },
        { turn: 1, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(viaAncillaTool.ok, true);
      assert.match(viaAncillaTool.text, /Investigate VPN routing/);
      assert.doesNotMatch(viaAncillaTool.text, /Refactor shader pipeline/);

      const viaSubGateway = await hostAlpha.runTool(
        { id: "ac-2", name: "control_app", arguments: JSON.stringify({ action: "ancilla", label: "read_thread", value: "current" }) },
        { turn: 2, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(viaSubGateway.ok, true);
      assert.match(viaSubGateway.text, /Investigate VPN routing/);

      // Mutating thread action via ancilla_control also uses hostAlpha's focus (renames Alpha, NEVER Beta!).
      const renameAlpha = await hostAlpha.runTool(
        { id: "ac-3", name: "ancilla_control", arguments: JSON.stringify({ action: "rename_thread", params: { thread: "current", title: "VPN routing renamed" } }) },
        { turn: 3, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(renameAlpha.ok, true);
      assert.equal(srv.store.findSession("sess-alpha-live-1")?.session.title, "VPN routing renamed");
      assert.equal(srv.store.findSession("sess-beta-live-2")?.session.title, "Refactor shader pipeline");

      // 3. list_tasks surfaces active chat threads when running threads exist so "what's running?" never misses live threads.
      const listTasksOut = await hostAlpha.runTool(
        { id: "lt-1", name: "list_tasks", arguments: JSON.stringify({ filter: "active" }) },
        { turn: 4, signal: AbortSignal.timeout(5000) },
      );
      assert.equal(listTasksOut.ok, true);
      assert.match(listTasksOut.text, /Active chat threads.*VPN routing renamed/s);

      // 4. POST /api/companion/conversations/:id/turns forwards activeSessionId cleanly.
      const capturedInputs: Array<Record<string, unknown>> = [];
      const fakeHost = {
        auth: { kind: "server" as const },
        isServerAuthorized: true,
        assistant: () => asst,
        daemonStore: srv.store,
        companionStore: {} as never,
        voiceService: () =>
          ({
            runConnectedTurn: async (inp: Record<string, unknown>) => {
              capturedInputs.push(inp);
              return { conversationId: "cv_1", turn: 1, userUtterance: { id: "u1" }, assistantUtterance: { id: "a1", text: "ok" } };
            },
          }) as never,
        authorizations: () => ({}) as never,
        ensureTls: async () => ({}),
        connectivity: async () => ({ lanUrls: [], tunnelStatus: "inactive" as const }),
        controlTunnel: async () => ({ lanUrls: [], tunnelStatus: "inactive" as const }),
        sessionSummary: () => ({}),
        sessionApprovals: () => [],
        offsetMinutes: () => 0,
        emit: () => undefined,
        notifySessionsChange: () => undefined,
      } satisfies CompanionRouteHost;
      const compRes = await handleCompanion(fakeHost, {
        method: "POST",
        path: "/api/companion/conversations/cv_1/turns",
        query: new URLSearchParams(),
        body: async () => ({ text: "what is this thread doing?", activeSessionId: "sess-beta-live-2", project: "/work/Beta" }),
      });
      assert.equal(compRes?.status, 200);
      assert.equal(capturedInputs[0]?.["activeSessionId"], "sess-beta-live-2");

      // 5. VoiceSocketServer buffers { type: "context" } arriving while attach() is still starting!
      let releaseAttach!: () => void;
      const attachGate = new Promise<void>((r) => {
        releaseAttach = r;
      });
      const receivedMsgs: ClientMessage[] = [];
      const wsServer = new VoiceSocketServer(
        () =>
          ({
            warm: async () => undefined,
            attach: async () => {
              await attachGate;
              return {
                id: "call-early",
                onAudio: () => undefined,
                onMessage: (m: ClientMessage) => receivedMsgs.push(m),
                close: async () => undefined,
              };
            },
          }) as never,
        () => undefined,
      );
      const httpSrv = http.createServer((_req, res) => res.writeHead(404).end());
      httpSrv.on("upgrade", (req, sock, head) => wsServer.handleUpgrade(req, sock, head));
      await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
      const wsPort = (httpSrv.address() as { port: number }).port;
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/api/voice/ws`);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        ws.send(JSON.stringify({ type: "hello", v: PROTOCOL_VERSION, mode: "hands-free", lang: null, echoCancelled: true, resume: null, thread: null, activeSessionId: "sess-alpha-live-1" }));
        // Send two context updates BEFORE attach() resolves — server must keep the latest and replay it!
        ws.send(JSON.stringify({ type: "context", sessionId: "sess-mid", project: "/work/Mid", route: "thread" }));
        ws.send(JSON.stringify({ type: "context", sessionId: "sess-beta-live-2", project: "/work/Beta", route: "thread" }));
        await new Promise((r) => setTimeout(r, 40));
        releaseAttach();
        await new Promise((r) => setTimeout(r, 60));
        assert.deepEqual(receivedMsgs, [
          { type: "context", sessionId: "sess-beta-live-2", project: "/work/Beta", route: "thread" },
        ]);
        ws.close();
      } finally {
        wsServer.close();
        httpSrv.closeAllConnections?.();
        await new Promise<void>((r) => httpSrv.close(() => r()));
      }
    } finally {
      await server.close();
    }
  });

  it("handles natural phrasing ('what is happening', 'what's going on', yes/no status questions) and avoids spawning missing muse serve in inspectHarnessThread", async () => {
    // 1. Natural phrasing in routeUtterance
    assert.deepEqual(routeUtterance("what is happening in the router thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("what's going on in the router thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("what's going on with the router thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("what is happening in this thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("what's going on in this thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("is the qwen4 thread stuck?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "qwen4" },
    });
    assert.deepEqual(routeUtterance("did the router thread finish?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("has the router thread finished?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("is the qwen4 thread waiting for approval?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "qwen4" },
    });
    assert.deepEqual(routeUtterance("did the router thread in General finish?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router", project: "general" },
    });
    assert.deepEqual(routeUtterance("is the router thread in General finished?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router", project: "general" },
    });
    // Inventory yes/no ("is any thread running/waiting?") must map to list_threads, never a thread named "any"!
    assert.deepEqual(routeUtterance("is any thread running?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "list_threads", value: "running" },
    });
    assert.deepEqual(routeUtterance("is any thread waiting for approval?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "list_threads", value: "waiting" },
    });

    // 2. Direct resolveThreadReference with raw natural phrasing (e.g. if an LLM passes verbose phrases to read_thread)
    const threads: HarnessThread[] = [
      { id: "sess-r-1", title: "My GL.iNet Shadow router is powered on", project: "C:", state: "running", activityAt: 3000, modelId: "qwen4-uncensored", isFocused: true },
      { id: "sess-g-2", title: "My GL.iNet Shadow router is powered on", project: "General", state: "idle", activityAt: 1000, modelId: "qwen4-uncensored", isFocused: false },
    ];
    for (const ref of [
      "what is happening in the router thread",
      "what's going on in the router thread",
      "is the qwen4 thread stuck",
      "did the router thread finish",
      "is the qwen4 thread waiting for approval",
    ]) {
      const resolved = resolveThreadReference(threads, ref, { focusedThreadId: "sess-r-1" });
      assert.equal(resolved.kind, "resolved", `expected ${JSON.stringify(ref)} to resolve cleanly`);
      assert.equal(resolved.thread.id, "sess-r-1");
    }

    // 3. inspectHarnessThread fast path when providerId === "muse" and muse binary is absent:
    //    must NOT attempt to spawn `muse serve` or stall 4s.
    const execCalls: Array<{ file: string; args: string[] }> = [];
    const server = new AncillaServer({
      port: 0,
      dataDir: ":memory:",
      home: makeTempHome(),
      musePath: "muse",
      exec: async (file, args) => {
        execCalls.push({ file, args });
        return { stdout: "", exitCode: 127 };
      },
      localRuntime: null,
    });
    await server.listen();
    try {
      const srv = server as unknown as ServerInternals & { hostFor: (...args: unknown[]) => Promise<unknown> };
      const proj = srv.store.upsertProject("/work/MuseIdle");
      srv.store.recordSession({
        id: "sess-muse-idle-1",
        projectId: proj.id,
        title: "Legacy Muse thread",
        providerId: "muse",
        modelId: "muse-spark",
        activityAt: "2026-12-10T22:00:00.000Z",
      });
      let hostForCalls = 0;
      const origHostFor = srv.hostFor.bind(srv);
      srv.hostFor = async (...args: unknown[]) => {
        hostForCalls += 1;
        return origHostFor(...args);
      };

      const t0 = Date.now();
      const detail = await srv.harnessReader().inspectThread!("sess-muse-idle-1", 6);
      const elapsedMs = Date.now() - t0;

      assert.ok(detail, "idle Muse thread must still return persisted metadata when muse is not installed");
      assert.equal(detail.thread.id, "sess-muse-idle-1");
      assert.equal(detail.thread.providerId, "muse");
      assert.equal(detail.thread.modelId, "muse-spark");
      assert.equal(detail.source, "persisted");
      assert.equal(hostForCalls, 0, "inspectHarnessThread must NOT call hostFor for missing muse binary");
      assert.equal(execCalls.some((c) => c.args.includes("serve")), false, "must never try to spawn muse serve");
      assert.ok(elapsedMs < 1000, `missing-muse inspection must return promptly without 4s timeout (took ${elapsedMs}ms)`);
    } finally {
      await server.close();
    }
  });

  it("handles status/update/latest/double-qualified/multi-word-project thread questions and combined model+title narrowing", () => {
    // 1. Pre-router: status/progress/update/latest/you/tell-me-about/bare-singular/double-qualified/multi-word project
    assert.deepEqual(routeUtterance("what is the status of the running thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "running" },
    });
    assert.deepEqual(routeUtterance("what is the status of the router thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("what is the status of this thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("what is the progress of the qwen4 thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "qwen4" },
    });
    assert.deepEqual(routeUtterance("what is the update on the router thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("what are you doing in the router thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("what's the latest in the router thread?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("tell me about the router thread"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("what is the thread stuck on?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current" },
    });
    assert.deepEqual(routeUtterance("is the router thread stuck in a loop?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router" },
    });
    assert.deepEqual(routeUtterance("what is happening in the router thread in General?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router", project: "general" },
    });
    assert.deepEqual(routeUtterance("what is the thread in amazonia works doing?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "current", project: "amazonia works" },
    });
    assert.deepEqual(routeUtterance("is the router thread using qwen4 stuck?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router qwen4" },
    });
    assert.deepEqual(routeUtterance("did the router thread using qwen4 finish?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router qwen4" },
    });
    assert.deepEqual(routeUtterance("what is the router thread using qwen4 doing?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "read_thread", value: "router qwen4" },
    });

    // 2. Combined model + title narrowing across concurrent multi-model threads (no false ambiguity!)
    const multi: HarnessThread[] = [
      { id: "sess-1", title: "Fix router DNS", project: "Alpha", state: "running", activityAt: 3000, modelId: "qwen4-uncensored", isFocused: false },
      { id: "sess-2", title: "Fix router firewall", project: "Beta", state: "running", activityAt: 3000, modelId: "medgemma-27b", isFocused: false },
      { id: "sess-3", title: "Analyze biodiversity", project: "Gamma", state: "running", activityAt: 3000, modelId: "qwen4-uncensored", isFocused: false },
    ];
    const rQwen = resolveThreadReference(multi, "router qwen4");
    assert.equal(rQwen.kind, "resolved");
    assert.equal(rQwen.thread.id, "sess-1");

    const rQwenFull = resolveThreadReference(multi, "the router thread using qwen4");
    assert.equal(rQwenFull.kind, "resolved");
    assert.equal(rQwenFull.thread.id, "sess-1");

    const rQueenFour = resolveThreadReference(multi, "the router thread using Queen four");
    assert.equal(rQueenFour.kind, "resolved");
    assert.equal(rQueenFour.thread.id, "sess-1");

    const rMed = resolveThreadReference(multi, "the router thread using medgemma");
    assert.equal(rMed.kind, "resolved");
    assert.equal(rMed.thread.id, "sess-2");

    const rBioQwen = resolveThreadReference(multi, "the biodiversity thread using qwen4");
    assert.equal(rBioQwen.kind, "resolved");
    assert.equal(rBioQwen.thread.id, "sess-3");

    // Bare "qwen4" and bare "router" remain genuinely ambiguous when multiple running threads match and none is focused.
    assert.equal(resolveThreadReference(multi, "qwen4").kind, "ambiguous");
    assert.equal(resolveThreadReference(multi, "router").kind, "ambiguous");
  });
});
