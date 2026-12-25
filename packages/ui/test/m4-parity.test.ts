import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ControllerProvider } from "../src/app/context.js";
import { AncillaError, parseModelList, type AncillaClient } from "../src/client.js";
import {
  Composer,
  EffortPicker,
  isImeComposingKeyEvent,
  shouldEscapeStopTurn,
} from "../src/components/composer/Composer.js";
import { ContextMeter, ContextPanel } from "../src/components/composer/ContextPanel.js";
import { FileView } from "../src/components/files/FilesPanel.js";
import { API_PRESETS, endpointKeyGuidance } from "../src/components/settings/ProvidersSettings.js";
import { ToolRow, ReasoningRow } from "../src/components/thread/items.js";
import { ThreadView } from "../src/components/thread/ThreadView.js";
import { Transcript } from "../src/components/thread/Transcript.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { stuckThread } from "../src/model/errors.js";
import { applyEvents, emptyFold } from "../src/model/fold.js";
import { describeApproval, extractDiff, withoutEmbeddedUnifiedDiff } from "../src/model/format.js";
import { fileKey } from "../src/model/files.js";
import { choiceDetail, effectiveEffort, effortLevelsFor } from "../src/model/models.js";
import { defaultPrefs, initialState, Store, type AppState, type ThreadState } from "../src/model/store.js";
import { contextUsageOf } from "../src/model/usage.js";
import { CallSession, type CallIO, type MicHandle, type SocketLike } from "../src/model/voice/session.js";
import type { ModelOption, MspItem, ProviderCapabilities, ProviderView, SessionSummary, TranscriptLoad } from "../src/types.js";
import { MockAncillaRpcClient } from "./controller.test.js";

function testPlatform(): Platform {
  let hash = "";
  return {
    loadPrefs: () => null,
    savePrefs: () => {},
    readHash: () => hash,
    writeHash: (next: string) => {
      hash = next;
    },
    onHashChange: () => () => {},
    now: () => 1_700_000_000_000,
    schedule: () => 0,
    cancel: () => {},
    focused: () => false,
  };
}

const API_CAPS: ProviderCapabilities = {
  transport: "http-api",
  authKind: "none",
  supportsResume: true,
  supportsFork: true,
  supportsCompact: true,
  supportsSteer: false,
  supportsReasoningEffort: true,
  supportsApprovalModes: ["onRequest", "allowAll"],
  supportsInteractiveQuestions: false,
  supportsSkills: false,
  supportsGoals: false,
  supportsSubagents: false,
  supportsOutputPaging: false,
  supportsImageAttachments: true,
  supportsNativeWebSearch: false,
  supportsBackgroundTasks: false,
  quotaSupport: "none",
};

const MUSE_CAPS: ProviderCapabilities = {
  ...API_CAPS,
  transport: "msp",
  supportsSteer: true,
  supportsBackgroundTasks: true,
};

function renderWithState(node: React.ReactElement, statePatch: Partial<AppState> = {}): string {
  const store = new Store<AppState>({
    ...initialState(defaultPrefs("2026-12-08T00:00:00.000Z")),
    connection: "open",
    ...statePatch,
  });
  const controller = {
    store,
    client: {},
    setPicker: () => {},
    closePicker: () => {},
    compact: async () => true,
    reloadFile: () => {},
    readFile: async () => ({ path: "a.ts", content: "const x = 1;", mtimeMs: 100, size: 12, kind: "text", truncated: false }),
    saveFile: async () => 101,
    setFileDraft: () => {},
    openFile: () => {},
    fileUrl: () => "/raw",
    setEffort: () => {},
    stop: async () => {},
    loadSkills: async () => {},
    refreshModels: async () => {},
    takeDraftHandoff: () => null,
    loadThread: async () => {},
    compactAndRetry: async () => {},
    freshThread: async () => true,
    dismissTurnError: () => {},
    retryTurn: async () => true,
    taskAction: async () => true,
    askToRun: async () => true,
  } as unknown as AncillaController;
  return renderToStaticMarkup(
    createElement(ControllerProvider, {
      controller,
      children: createElement(TooltipProvider, { children: node }),
    }),
  );
}

describe("M4 model metadata, tri-state effort, and capability gating", () => {
  it("parses cellgemma and qwen4-uncensored metadata accurately and gates EffortPicker", () => {
    const parsed = parseModelList({
      models: [
        {
          modelId: "google/cellgemma-e4b",
          displayLabel: "cellgemma",
          contextWindowTokens: 16384,
          supportedReasoningEfforts: [],
          defaultReasoningEffort: null,
          supportsTools: false,
          isConversational: false,
          modelFamily: "cellgemma",
        },
        {
          modelId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
          displayLabel: "qwen4-uncensored",
          contextWindowTokens: 65536,
          supportedReasoningEfforts: ["low", "high", "xhigh"],
          defaultReasoningEffort: null,
          supportsTools: true,
          isConversational: true,
          modelFamily: "qwen",
        },
      ],
    });
    const cellgemma = parsed[0]!;
    const qwen4Unc = parsed[1]!;

    assert.equal(cellgemma.contextLimit, 16384);
    assert.equal(cellgemma.contextWindowTokens, 16384);
    assert.equal(cellgemma.supportsTools, false);
    assert.equal(cellgemma.isConversational, false);
    assert.equal(cellgemma.supportsReasoning, false);
    assert.equal(cellgemma.efforts, null);

    const detail = choiceDetail({
      kind: "model",
      id: cellgemma.modelId,
      label: "cellgemma",
      displayLabel: null,
      description: null,
      contextLimit: cellgemma.contextLimit,
      isDefault: false,
      contributor: false,
      selected: false,
      note: null,
      unlisted: null,
      supportsTools: cellgemma.supportsTools,
      isConversational: cellgemma.isConversational,
    });
    assert.equal(detail, "16k token context · No tools · Non-conversational");

    assert.deepEqual(qwen4Unc.efforts, ["low", "high", "xhigh"]);
    const stops = effortLevelsFor(qwen4Unc, [
      { value: "none", label: "Off" },
      { value: "minimal", label: "Minimal" },
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
      { value: "xhigh", label: "Extra high" },
      { value: "max", label: "Max" },
    ]);
    assert.deepEqual(stops.map((s) => s.value), ["low", "high", "xhigh"]);
    assert.equal(effectiveEffort("medium", qwen4Unc), "low");
    assert.equal(effectiveEffort("max", qwen4Unc), "xhigh");
    assert.equal(effectiveEffort(null, qwen4Unc), null);

    const apiSession: SessionSummary = {
      sessionId: "s-cell",
      cwd: "/work/app",
      title: "CellGemma",
      titleSource: "auto",
      turnCount: 0,
      modelId: cellgemma.modelId,
      origin: "ancilla",
      archived: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      activityAt: "2026-12-08T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      providerId: "api",
      capabilities: API_CAPS,
      accountId: "mesh",
      live: null,
    };
    const hiddenPicker = renderWithState(
      createElement(EffortPicker, { sessionId: "s-cell", cwd: "/work/app", side: "top" }),
      { sessions: { "s-cell": apiSession }, models: [cellgemma], accountModels: { "thread:s-cell": [cellgemma] } },
    );
    assert.equal(hiddenPicker, "", "EffortPicker hides when model has supportsReasoning: false");

    const qwenSession: SessionSummary = { ...apiSession, sessionId: "s-qwen", modelId: qwen4Unc.modelId };
    const shownPicker = renderWithState(
      createElement(EffortPicker, { sessionId: "s-qwen", cwd: "/work/app", side: "top" }),
      { sessions: { "s-qwen": qwenSession }, models: [qwen4Unc], accountModels: { "thread:s-qwen": [qwen4Unc] } },
    );
    assert.match(shownPicker, /Reasoning effort: Auto/);
  });

  it("sends explicit null effort on non-Muse providers while preserving Muse invariants", async () => {
    const client = new MockAncillaRpcClient();
    const apiSession: SessionSummary = {
      sessionId: "s-api",
      cwd: "/work/app",
      title: "API",
      titleSource: "auto",
      turnCount: 1,
      modelId: "qwen4",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      activityAt: "2026-12-08T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      providerId: "api",
      capabilities: API_CAPS,
      accountId: "mesh",
      live: null,
    };
    client.listSessions = async () => [apiSession];
    client.transcript = async () => ({
      session: apiSession,
      events: [],
      truncated: false,
      readOnly: false,
      readOnlyReason: null,
      pending: { approvals: [], userInputs: [] },
      msp: { status: "idle", activeTurnId: null, modelId: "qwen4", approvalMode: "onRequest", workspaceRoot: "/work/app", turnCount: 1 },
    });
    const controller = new AncillaController(client, { ...testPlatform(), readHash: () => "#/t/s-api" });
    const stop = controller.start();
    await new Promise((r) => setTimeout(r, 20));

    controller.setEffort("high");
    controller.setEffort(null);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(client.efforts, ["s-api:high", "s-api:null"]);

    await controller.send("hello");
    assert.strictEqual(client.turnEfforts.at(-1), null);
    stop();
  });

  it("handles failed, noop, and compacted results cleanly and gates supportsCompact and supportsBackgroundTasks", async () => {
    const client = new MockAncillaRpcClient();
    let compactReply: Awaited<ReturnType<AncillaClient["compact"]>> = {
      ok: false,
      outcome: "failed",
      status: "failed",
      noop: false,
      reason: "Summarizer timed out",
      tokensBefore: 20_000,
      tokensAfter: 20_000,
    };
    client.compact = async () => {
      client.actions.push("compact");
      return compactReply;
    };

    const controller = new AncillaController(client, { ...testPlatform(), readHash: () => "#/t/s1" });
    const stop = controller.start();
    await new Promise((r) => setTimeout(r, 20));

    await controller.compactAndRetry("s1", "retry prompt");
    assert.equal(client.sent.length, 0, "failed compaction must not retry turn");
    assert.equal(controller.store.get().toasts.at(-1)?.tone, "error");
    assert.equal(controller.store.get().toasts.at(-1)?.detail, "Summarizer timed out");

    compactReply = {
      ok: true,
      outcome: "noop",
      status: "noop",
      noop: true,
      reason: "Not enough conversation history to compact yet.",
    };
    assert.equal(await controller.compact("s1"), false);
    assert.equal(controller.store.get().toasts.at(-1)?.detail, "Not enough conversation history to compact yet.");

    compactReply = {
      ok: true,
      outcome: "compacted",
      status: "compacted",
      noop: false,
      reason: null,
      tokensBefore: 32_000,
      tokensAfter: 6_000,
    };
    assert.equal(await controller.compact("s1"), true);
    assert.equal(controller.store.get().toasts.at(-1)?.tone, "success");
    assert.match(controller.store.get().toasts.at(-1)?.detail ?? "", /32k to 6k tokens/);

    // Non-compactable session gating
    const noCompactCaps: ProviderCapabilities = { ...API_CAPS, supportsCompact: false };
    const noCompactSess: SessionSummary = {
      sessionId: "s-nc",
      cwd: "/work/app",
      title: "ACP",
      titleSource: "auto",
      turnCount: 1,
      modelId: "qwen4",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      activityAt: "2026-12-08T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      providerId: "acp-custom",
      capabilities: noCompactCaps,
      accountId: null,
      live: null,
    };
    const fold = applyEvents(emptyFold(), [
      { method: "item/completed", params: { item: { itemId: "u1", kind: "userMessage", status: "completed", revision: 1, turnId: "t1", text: "hello" } } },
    ]);
    const thread: ThreadState = {
      load: "ready",
      error: null,
      readOnly: false,
      readOnlyReason: null,
      truncated: false,
      fold,
      attachments: [],
      shellRuns: [],
      researchRuns: [],
      stalled: false,
    };
    const panelHtml = renderWithState(createElement(ContextPanel, { sessionId: "s-nc" }), {
      sessions: { "s-nc": noCompactSess },
      threads: { "s-nc": thread },
    });
    assert.doesNotMatch(panelHtml, /Compact session/);

    const menuHtml = renderWithState(createElement(ThreadView, { sessionId: "s-nc" }), {
      sessions: { "s-nc": noCompactSess },
      threads: { "s-nc": thread },
    });
    assert.doesNotMatch(menuHtml, /Compact context/);

    const item: MspItem = {
      itemId: "tc-1",
      kind: "toolCall",
      status: "inProgress",
      revision: 1,
      tool: "shell",
      args: JSON.stringify({ command: "sleep 10" }),
    };
    const apiRowHtml = renderWithState(createElement(ToolRow, { item, sessionId: "s-nc" }), {
      sessions: { "s-nc": noCompactSess },
      threads: { "s-nc": thread },
    });
    assert.doesNotMatch(apiRowHtml, /Background/);

    const museRowHtml = renderWithState(createElement(ToolRow, { item, sessionId: "s-muse" }), {
      sessions: { "s-muse": { ...noCompactSess, sessionId: "s-muse", providerId: "muse", capabilities: MUSE_CAPS } },
      threads: { "s-muse": thread },
    });
    assert.match(museRowHtml, /Background/);
    stop();
  });

  it("estimates ContextMeter fallback when usage is omitted on non-empty turns", () => {
    const model: ModelOption = {
      modelId: "google/cellgemma-e4b",
      displayLabel: "cellgemma",
      description: null,
      isDefault: false,
      isActive: false,
      contextLimit: null,
      contextWindowTokens: 16384,
      outputLimit: null,
      cost: null,
      contributor: false,
    };
    assert.equal(contextUsageOf(emptyFold(), [model]), null);

    const fold = applyEvents(emptyFold(), [
      { method: "session/modelChanged", params: { modelId: "google/cellgemma-e4b" } },
      { method: "item/completed", params: { item: { itemId: "u1", kind: "userMessage", status: "completed", revision: 1, turnId: "t1", text: "a".repeat(400) } } },
      { method: "item/completed", params: { item: { itemId: "a1", kind: "agentMessage", status: "completed", revision: 1, turnId: "t1", text: "b".repeat(400) } } },
    ]);
    const usage = contextUsageOf(fold, [model]);
    assert.ok(usage);
    assert.equal(usage.usedTokens, 200);
    assert.equal(usage.windowTokens, 16384);
    assert.equal(usage.pressure, "unknown");

    const meterHtml = renderWithState(createElement(ContextMeter, { sessionId: "s1" }), {
      models: [model],
      threads: {
        s1: {
          load: "ready",
          error: null,
          readOnly: false,
          readOnlyReason: null,
          truncated: false,
          fold,
          attachments: [],
          shellRuns: [],
          researchRuns: [],
          stalled: false,
        },
      },
    });
    assert.match(meterHtml, /Context window/);
  });
});

describe("M4 error recovery, format parity, streaming perf, and UI fixes", () => {
  it("classifies context overflow in stuckThread and offers compact or fresh thread fallback", () => {
    const diag = stuckThread("API error 400: This model's maximum context length is 16384 tokens.");
    assert.equal(diag?.kind, "context");
    assert.equal(diag?.remedy, "compact");
    assert.ok(stuckThread("requested 70,000 tokens in the messages exceed the context window"));
    assert.equal(stuckThread("input length and max_tokens exceed context limit: 195000 + 8192 > 200000")?.kind, "context");
    assert.equal(stuckThread("n_ctx_seq (16384) < n_tokens (18000)")?.kind, "context");

    const fold = applyEvents(emptyFold(), [
      { method: "item/completed", params: { item: { itemId: "u1", kind: "userMessage", status: "completed", revision: 1, turnId: "t1", text: "hi" } } },
      { method: "turn/completed", params: { turnId: "t1", terminal: "failed", error: { message: "maximum context length exceeded", retryable: true } } },
    ]);
    const thread: ThreadState = {
      load: "ready",
      error: null,
      readOnly: false,
      readOnlyReason: null,
      truncated: false,
      fold,
      attachments: [],
      shellRuns: [],
      researchRuns: [],
      stalled: false,
    };
    const compactHtml = renderWithState(createElement(Transcript, { sessionId: "s1", thread }), {
      sessions: { s1: { sessionId: "s1", cwd: "/w", title: "T", titleSource: "auto", turnCount: 1, modelId: "qwen4", origin: "ancilla", archived: false, createdAt: "", activityAt: "", settled: false, settledAt: null, unsettledAt: null, sandboxDisabled: false, providerId: "api", capabilities: API_CAPS, accountId: null, live: null } },
      threads: { s1: thread },
    });
    assert.match(compactHtml, /Compact and retry/);

    const freshHtml = renderWithState(createElement(Transcript, { sessionId: "s1", thread }), {
      sessions: { s1: { sessionId: "s1", cwd: "/w", title: "T", titleSource: "auto", turnCount: 1, modelId: "qwen4", origin: "ancilla", archived: false, createdAt: "", activityAt: "", settled: false, settledAt: null, unsettledAt: null, sandboxDisabled: false, providerId: "acp-custom", capabilities: { ...API_CAPS, supportsCompact: false }, accountId: null, live: null } },
      threads: { s1: thread },
    });
    assert.match(freshHtml, /Start a fresh thread/);
  });

  it("extracts diffs for old_text/new_text, edits[], changes[], unified diffs, and normalizes approvals", () => {
    const singleEdit = extractDiff({
      itemId: "i1",
      kind: "toolCall",
      status: "completed",
      revision: 1,
      tool: "edit_file",
      args: JSON.stringify({ path: "a.ts", old_text: "const a = 1;", new_text: "const a = 2;" }),
    });
    assert.ok(singleEdit && "hunks" in singleEdit);
    assert.equal(singleEdit.path, "a.ts");

    const batched = extractDiff({
      itemId: "i2",
      kind: "toolCall",
      status: "completed",
      revision: 1,
      tool: "edit_file",
      args: JSON.stringify({ path: "b.ts", edits: [{ oldText: "x", newText: "y" }, { old_text: "p", new_text: "q" }] }),
    });
    assert.ok(batched && "hunks" in batched);
    assert.equal(batched.hunks.length, 2);

    const codexChanges = extractDiff({
      itemId: "i3",
      kind: "toolCall",
      status: "completed",
      revision: 1,
      tool: "fileChange",
      args: JSON.stringify({ changes: [{ path: "c.ts", kind: "update", diff: "--- a/c.ts\n+++ b/c.ts\n@@ -1 +1 @@\n-old\n+new" }] }),
    });
    assert.ok(codexChanges && "patch" in codexChanges);
    assert.equal(codexChanges.path, "c.ts");

    const out = "Edited d.ts (1 hunk).\n\n--- a/d.ts\n+++ b/d.ts\n@@ -1 +1 @@\n-1\n+2";
    const fromOutput = extractDiff({
      itemId: "i4",
      kind: "toolCall",
      status: "completed",
      revision: 1,
      tool: "edit_file",
      args: JSON.stringify({ path: "d.ts" }),
      visibleOutput: out,
    });
    assert.ok(fromOutput && "patch" in fromOutput);
    assert.equal(withoutEmbeddedUnifiedDiff(out), "Edited d.ts (1 hunk).");

    const cmdApproval = describeApproval({
      approvalId: "a1",
      sessionId: "s1",
      availableChoices: [],
      currentRequirementId: null,
      subject: { kind: "command", command: "npm test" },
    });
    assert.equal(cmdApproval.title, "Run a shell command");
    assert.equal(cmdApproval.detail, "npm test");

    const writeApproval = describeApproval({
      approvalId: "a2",
      sessionId: "s1",
      availableChoices: [],
      currentRequirementId: null,
      subject: { kind: "fileWrite", path: "src/app.ts" },
    });
    assert.equal(writeApproval.title, "Write to a file");
    assert.equal(writeApproval.detail, "src/app.ts");
  });

  it("passes stream={inProgress} in ReasoningRow for large in-progress thinking traces", () => {
    const bigThought = "word ".repeat(700);
    const renderRaw = (ReasoningRow as unknown as { type: (p: { item: MspItem }) => React.ReactElement }).type;
    const liveRow = renderRaw({
      item: { itemId: "r1", kind: "reasoning", status: "inProgress", revision: 1, text: bigThought },
    });
    assert.equal(liveRow.props.body.props.stream, true);

    const doneRow = renderRaw({
      item: { itemId: "r1", kind: "reasoning", status: "completed", revision: 2, text: bigThought },
    });
    assert.equal(doneRow.props.body.props.stream, false);
  });

  it("triggers resyncAfterLost on hello with new instanceId or replayGap and surfaces unauthorized connection", async () => {
    let clockNow = 1_700_000_000_000;
    const client = new MockAncillaRpcClient();
    const controller = new AncillaController(client, {
      ...testPlatform(),
      now: () => clockNow,
      readHash: () => "#/t/s1",
    });
    const stop = controller.start();
    await new Promise((r) => setTimeout(r, 20));

    const readsBefore = client.transcriptOptions.length;
    client.handler?.({ type: "hello", version: "0.38.2", instanceId: "inst-1", replayGap: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(client.transcriptOptions.length, readsBefore, "first hello with open connection does not resync");

    client.handler?.({ type: "hello", version: "0.38.2", instanceId: "inst-2", replayGap: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(client.transcriptOptions.length > readsBefore, "changed instanceId triggers resync");

    clockNow += 35_000;
    const readsBeforeGap = client.transcriptOptions.length;
    client.handler?.({ type: "hello", version: "0.38.2", instanceId: "inst-2", replayGap: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(client.transcriptOptions.length > readsBeforeGap, "replayGap triggers resync");

    client.handler?.({ type: "connection", state: "lost", reason: "unauthorized" });
    assert.equal(controller.store.get().connectionReason, "unauthorized");
    assert.equal(controller.store.get().toasts.at(-1)?.title, "Authentication required");
    stop();
  });

  it("calls CallIO.prepareSocket before opening voice socket while keeping startMic synchronous", async () => {
    const events: string[] = [];
    const io: CallIO = {
      socketUrl: () => "ws://127.0.0.1:8787/api/voice/ws",
      prepareSocket: async () => {
        events.push("prepareSocket:start");
        await Promise.resolve();
        events.push("prepareSocket:done");
      },
      openSocket: () => {
        events.push("openSocket");
        return {
          binaryType: "arraybuffer",
          readyState: 1,
          bufferedAmount: 0,
          send: () => {},
          close: () => {},
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        } satisfies SocketLike;
      },
      startMic: () => {
        events.push("startMic:sync");
        return Promise.resolve({ echoCancelled: true, stop: () => {} } satisfies MicHandle);
      },
      createPlayer: () => ({
        enqueue: () => {},
        stop: () => ({ utterance: 0, played: 0 }),
        duck: () => {},
        current: () => 0,
        played: () => 0,
        level: () => 0,
        close: () => {},
      }),
    };
    const session = new CallSession(io, { mode: "hands-free", lang: null, project: null });
    await session.start();
    assert.equal(events[0], "startMic:sync");
    assert.ok(events.indexOf("prepareSocket:done") < events.indexOf("openSocket"));
    session.end();
  });

  it("handles IME keyCode 229, Escape stop with non-empty draft, Reload file recovery, and Unsloth preset auth", async () => {
    assert.equal(isImeComposingKeyEvent({ nativeEvent: { isComposing: false, keyCode: 229 }, key: "Enter" }), true);
    assert.equal(isImeComposingKeyEvent({ nativeEvent: { isComposing: false, keyCode: 13 }, key: "Enter" }), false);
    assert.equal(shouldEscapeStopTurn({ key: "Escape", running: true, sessionId: "s1", menuOpen: false }), true);
    assert.equal(shouldEscapeStopTurn({ key: "Escape", running: true, sessionId: "s1", menuOpen: true }), false);
    assert.equal(shouldEscapeStopTurn({ key: "Escape", repeat: true, running: true, sessionId: "s1", menuOpen: false }), false, "held down since it closed a dialog");

    // Reload file clears draft & conflict and bumps fileVersions
    const key = fileKey("/work/app", "src/a.ts");
    const client = new MockAncillaRpcClient();
    const controller = new AncillaController(client, testPlatform());
    controller.setFileDraft("/work/app", "src/a.ts", "edited", 100);
    client.writeError = new AncillaError("Conflict", 409, "fileChanged");
    await controller.saveFile("/work/app", "src/a.ts");
    assert.equal(controller.store.get().fileConflicts?.[key], true);

    const fileHtml = renderWithState(
      createElement(FileView, { sessionId: "s1", cwd: "/work/app", path: "src/a.ts", line: null }),
      {
        fileDrafts: { [key]: { content: "edited", baseMtimeMs: 100 } },
        fileConflicts: { [key]: true },
      },
    );
    assert.match(fileHtml, /aria-label="Reload file"/);
    assert.match(fileHtml, /Reload from disk/);

    controller.reloadFile("/work/app", "src/a.ts");
    assert.equal(controller.store.get().fileDrafts[key], undefined);
    assert.equal(controller.store.get().fileConflicts?.[key], undefined);
    assert.equal(controller.store.get().fileVersions[key], 1);

    // Unsloth preset requires Bearer key and endpointKeyGuidance surfaces Unsloth guidance
    const unsloth = API_PRESETS.find((p) => p.id === "unsloth");
    assert.equal(unsloth?.needsKey, true);
    assert.equal(unsloth?.baseUrl, "http://127.0.0.1:8888/v1");
    const unslothGuide = endpointKeyGuidance(unsloth!.baseUrl, unsloth!.needsKey, false);
    assert.equal(unslothGuide.isUnsloth, true);
    assert.equal(unslothGuide.requiresKey, true);
    assert.equal(unslothGuide.labelHint, "(required for Unsloth Studio)");
    const ollamaGuide = endpointKeyGuidance("http://127.0.0.1:11434/v1", false, false);
    assert.equal(ollamaGuide.isUnsloth, false);
    assert.equal(ollamaGuide.requiresKey, false);
    assert.equal(ollamaGuide.labelHint, "(optional for local servers)");

    // Composer renders without Muse-hardcoded Message Muse on API sessions
    const composerHtml = renderWithState(
      createElement(Composer, { sessionId: "s-api", cwd: "/work/app", running: false, readOnly: false, variant: "thread" }),
      {
        sessions: {
          "s-api": {
            sessionId: "s-api",
            cwd: "/work/app",
            title: "API",
            titleSource: "auto",
            turnCount: 0,
            modelId: "qwen4",
            origin: "ancilla",
            archived: false,
            createdAt: "",
            activityAt: "",
            settled: false,
            settledAt: null,
            unsettledAt: null,
            sandboxDisabled: false,
            providerId: "api",
            capabilities: API_CAPS,
            accountId: "mesh",
            live: null,
          },
        },
        providers: [
          {
            id: "api",
            displayName: "Direct API & Local",
            vendorName: "Custom",
            subscriptionSummary: "",
            binaryName: null,
            serveArgs: [],
            loginArgs: null,
            installDocsUrl: null,
            usageDashboardUrl: null,
            capabilities: API_CAPS,
            binary: { providerId: "api", available: true, runtime: "builtin", binaryPath: null, distro: null, version: null },
            ambientKeyOverrides: [],
            defaultAuth: { state: "ready", summary: null, email: null, planTier: null, authMethod: null },
            accounts: [],
          } satisfies ProviderView,
        ],
      },
    );
    assert.match(composerHtml, /Message Direct API &amp; Local/);
  });
});
