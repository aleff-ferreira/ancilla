import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import { AssistantChatPanel } from "../src/components/assistant/AssistantChatPanel.js";
import { AssistantPage } from "../src/components/assistant/AssistantPage.js";
import { MachineHaltedBanner, MachineStatusPill, SidebarMachineRow } from "../src/components/machine/MachineStopControl.js";
import { MachineToolBody, ToolRow } from "../src/components/thread/items.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import type { AncillaController } from "../src/model/controller.js";
import { describeApproval, describeTool, parseMachineToolOutput, resolveMachineImageSrc, sanitizeMachineImageSrc, toolKind } from "../src/model/format.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import { ASSISTANT_TABS, wantAssistantTab } from "../src/model/wantedTab.js";
import type {
  ApprovalRequest,
  AssistantCharacterView,
  AssistantProfileView,
  AssistantStatusView,
  MachineStatusView,
  MspItem,
  PendingAuthorizationView,
} from "../src/types.js";

const CHARACTER: AssistantCharacterView = {
  avatar: { form: "halo", hue: 232, glow: 60, detail: 1, seed: 7 },
  voice: { archetype: "steady", warmth: 2, humor: 1, directness: 3, curiosity: 1, formality: 1 },
  callsUser: "",
  quirks: [],
  presence: "tone",
  showBond: true,
  setupAt: 1,
};

const PROFILE: AssistantProfileView = {
  id: "assistant",
  enabled: true,
  name: "Ancilla",
  persona: "",
  character: CHARACTER,
  communication: { verbosity: "concise", tone: "plain", language: "", notes: "" },
  autonomy: "suggest",
  policy: { allowReadOnly: true, allowProjectWrites: false, maxConcurrent: 1, maxTurnsPerTask: 12, maxMinutesPerTask: 30, maxTasksPerDay: 10 },
  capturePaused: false,
  contextBudgetTokens: 900,
  updatedAt: 1,
};

const ASSISTANT_STATUS: AssistantStatusView = {
  available: true,
  profile: PROFILE,
  goals: [],
  stats: { items: { active: 0, superseded: 0, contested: 0, pending: 0, deleted: 0 }, kinds: {}, sources: 0, revisions: 0, tombstones: 0, bytes: 0, ftsEnabled: true },
  bond: { since: 1_700_000_000_000, daysTogether: 2, remembered: 3, replaced: 0, finished: 1, unchecked: 0, milestones: [] },
  epoch: 1,
  tasks: { open: 0, needsYou: 0, running: 0 },
};

function makeMachineStatus(overrides: Partial<MachineStatusView> = {}): MachineStatusView {
  return {
    ok: true,
    backend: "linux",
    capabilities: {
      ax: true,
      hid: true,
      screenCapture: true,
      clipboard: true,
      windowManage: true,
      multiDisplay: true,
      displayServer: "x11",
    },
    emergencyStopped: false,
    emergencyState: {
      halted: false,
      haltedAt: null,
      reason: null,
      triggeredBy: null,
      triggerCount: 0,
      lastResetAt: null,
      lastReleasedInputs: [],
    },
    heldInputs: [],
    activeLease: null,
    boundTarget: null,
    recentSafetyEvents: [],
    ...overrides,
  };
}

function renderWithState(node: React.ReactElement, statePatch: Partial<AppState> = {}, assistantReply?: unknown): string {
  const store = new Store<AppState>({
    ...initialState(defaultPrefs("2026-12-16T00:00:00.000Z")),
    connection: "open",
    ...statePatch,
  });
  const controller = {
    store,
    client: {},
    hasVoice: false,
    assistant: async () => assistantReply ?? ASSISTANT_STATUS,
    loadMachineStatus: async () => store.get().machineStatus,
    triggerEmergencyStop: async () => true,
    resetEmergencyStop: async () => true,
    sendAssistantTurn: async () => ({
      ok: true,
      conversationId: "cv_1",
      turn: 1,
      userUtterance: null,
      assistantUtterance: null,
      serverSeq: 1,
      toolsRan: [],
      pendingApprovals: [],
      deduplicated: false,
    }),
    decideCompanionApproval: async () => ({ ok: true, message: "ok", pending: [] }),
    loadCompanionApprovals: async () => store.get().companionApprovals,
    loadAssistantGlance: async () => {},
    goBack: () => {},
  } as unknown as AncillaController;

  return renderToStaticMarkup(
    createElement(ControllerProvider, {
      controller,
      children: createElement(TooltipProvider, { children: node }),
    }),
  );
}

describe("F16.3 MachineStatusPill, MachineHaltedBanner, and SidebarMachineRow", () => {
  it("renders idle, active-lease, and emergency-stopped states accurately", () => {
    const idleHtml = renderWithState(createElement(MachineStatusPill), {
      machineStatus: makeMachineStatus(),
    });
    assert.match(idleHtml, /Machine \(linux\)/);
    assert.match(idleHtml, /Emergency stop machine control/);
    assert.match(idleHtml, /E-Stop/);

    const leaseHtml = renderWithState(createElement(MachineStatusPill), {
      machineStatus: makeMachineStatus({
        activeLease: {
          leaseId: "lease_1",
          mode: "write",
          callerType: "assistant",
          callerId: "voice",
          action: "click",
          acquiredAtMs: 1_700_000_000_000,
        },
      }),
    });
    assert.match(leaseHtml, /Lease: assistant/);

    const haltedStatus = makeMachineStatus({
      emergencyStopped: true,
      emergencyState: {
        halted: true,
        haltedAt: 1_700_000_000_500,
        reason: "esc_double_press",
        triggeredBy: "hotkey",
        triggerCount: 1,
        lastResetAt: null,
        lastReleasedInputs: [{ kind: "key", input: "Shift" }],
      },
    });
    const haltedPill = renderWithState(createElement(MachineStatusPill), { machineStatus: haltedStatus });
    assert.match(haltedPill, /Machine Halted/);
    assert.match(haltedPill, /Reset Stop/);

    const bannerHtml = renderWithState(createElement(MachineHaltedBanner), { machineStatus: haltedStatus });
    assert.match(bannerHtml, /role="alert"/);
    assert.match(bannerHtml, /esc_double_press/);
    assert.match(bannerHtml, /Released 1 held input/);
    assert.match(bannerHtml, /Reset Emergency Stop/);

    const hiddenBanner = renderWithState(createElement(MachineHaltedBanner), {
      machineStatus: makeMachineStatus({ emergencyStopped: false }),
    });
    assert.equal(hiddenBanner, "");

    const sidebarRowIdle = renderWithState(createElement(SidebarMachineRow), { machineStatus: makeMachineStatus() });
    assert.match(sidebarRowIdle, /Machine ready \(linux\)/);
    assert.match(sidebarRowIdle, /E-Stop/);

    const sidebarRowHalted = renderWithState(createElement(SidebarMachineRow), { machineStatus: haltedStatus });
    assert.match(sidebarRowHalted, /Machine halted/);
    assert.match(sidebarRowHalted, /Reset/);
  });
});

describe("F16.2 AssistantChatPanel and AssistantPage chat tab", () => {
  it("registers 'chat' in ASSISTANT_TABS and renders AssistantChatPanel with inline PendingAuthorizationView approvals", () => {
    assert.ok(ASSISTANT_TABS.includes("chat"));

    const pendingApprovals: PendingAuthorizationView[] = [
      {
        id: "auth_machine_1",
        kind: "muse-approval",
        title: "Press Confirm button",
        detail: "machine_ax ax_press #4 in Settings",
        allowLabel: "Allow",
        denyLabel: "Cancel",
        createdAt: 1_700_000_000_000,
        createdTurn: 1,
      },
    ];

    const chatHtml = renderWithState(
      createElement(AssistantChatPanel, { profile: PROFILE, bump: 0, changed: () => {} }),
      {
        projects: [{ cwd: "/work/app", displayName: "app", pinned: false, activityAt: "2026-12-16T00:00:00.000Z", defaultAccountId: null, folders: [{ cwd: "/work/app", displayName: "app" }] }],
        companionApprovals: pendingApprovals,
      },
    );
    assert.match(chatHtml, /Message Ancilla/);
    assert.match(chatHtml, /General \(no project\)/);
    assert.match(chatHtml, /Press Confirm button/);
    assert.match(chatHtml, /machine_ax ax_press #4 in Settings/);
    assert.match(chatHtml, /Allow/);
    assert.match(chatHtml, /Cancel/);

    wantAssistantTab("chat");
    const pageHtml = renderWithState(createElement(AssistantPage), {
      machineStatus: makeMachineStatus({ emergencyStopped: true, emergencyState: { halted: true, haltedAt: 1_700_000_000_000, reason: "test_halt", triggeredBy: "ui", triggerCount: 1, lastResetAt: null, lastReleasedInputs: [] } }),
    });
    assert.match(pageHtml, /Machine Halted/);
    assert.match(pageHtml, /test_halt/);
  });
});

describe("F16.4 machine_* tool formatting, approvals, and ToolRow structured receipts", () => {
  it("classifies and describes all 16 machine_* tools and approvals cleanly", () => {
    const samples: Array<{ tool: string; args: Record<string, unknown>; expectedVerb: RegExp; expectedSubject?: RegExp }> = [
      { tool: "machine_observe", args: { displayId: "DP-1", axFirst: true }, expectedVerb: /Observed screen/, expectedSubject: /DP-1/ },
      { tool: "machine_inspect", args: { x: 10, y: 20, width: 300, height: 200 }, expectedVerb: /Inspected region/, expectedSubject: /300×200 @ 10,20/ },
      { tool: "machine_list_displays", args: {}, expectedVerb: /Listed displays/ },
      { tool: "machine_ax", args: { action: "ax_press", ref: 7 }, expectedVerb: /Pressed/, expectedSubject: /#7/ },
      { tool: "machine_mouse", args: { action: "click", x: 120, y: 340 }, expectedVerb: /Clicked/, expectedSubject: /\(120, 340\)/ },
      { tool: "machine_keyboard", args: { action: "press_key", key: "Return", modifiers: ["ctrl"] }, expectedVerb: /Pressed key/, expectedSubject: /ctrl\+Return/ },
      { tool: "machine_windows", args: { action: "focus_window", title: "Terminal" }, expectedVerb: /Focused window/, expectedSubject: /Terminal/ },
      { tool: "machine_clipboard", args: { action: "read", kind: "text" }, expectedVerb: /Read clipboard/, expectedSubject: /text/ },
      { tool: "machine_process", args: { action: "inspect", pid: 4242 }, expectedVerb: /Inspected process/, expectedSubject: /pid 4242/ },
      { tool: "machine_system_info", args: { action: "system_info" }, expectedVerb: /Read system info/ },
      { tool: "machine_wait_for", args: { kind: "window_title", title: "Done" }, expectedVerb: /Waited for/, expectedSubject: /window_title: Done/ },
      { tool: "machine_batch", args: { steps: [{ tool: "machine_mouse", args: { action: "click", x: 1, y: 2 } }] }, expectedVerb: /Ran machine batch/, expectedSubject: /1 step/ },
      { tool: "machine_emergency_stop", args: { action: "trigger", reason: "safety" }, expectedVerb: /Triggered emergency stop/, expectedSubject: /safety/ },
      { tool: "machine_terminal_exec", args: { command: "uname -a" }, expectedVerb: /Ran/, expectedSubject: /uname -a/ },
      { tool: "machine_terminal_session", args: { action: "start", command: "top" }, expectedVerb: /Start terminal/, expectedSubject: /top/ },
      { tool: "machine_fs_ops", args: { action: "read", path: "src/index.ts" }, expectedVerb: /Read/, expectedSubject: /src\/index\.ts/ },
    ];

    for (const sample of samples) {
      const item: MspItem = {
        itemId: `item_${sample.tool}`,
        kind: "toolCall",
        status: "completed",
        revision: 1,
        tool: sample.tool,
        args: JSON.stringify(sample.args),
      };
      assert.equal(toolKind(sample.tool, sample.args), "machine");
      const desc = describeTool(item);
      assert.equal(desc.kind, "machine");
      assert.match(desc.verb, sample.expectedVerb);
      if (sample.expectedSubject) {
        assert.match(desc.subject ?? "", sample.expectedSubject);
      }
    }

    const approval: ApprovalRequest = {
      approvalId: "ap_1",
      sessionId: "s1",
      availableChoices: [],
      currentRequirementId: null,
      subject: { kind: "tool", toolName: "machine_mouse" },
      toolName: "machine_mouse",
      rawArgs: JSON.stringify({ action: "click", x: 500, y: 250 }),
    };
    const apDesc = describeApproval(approval);
    assert.match(apDesc.title, /machine mouse \(click\)/i);
    assert.match(apDesc.detail ?? "", /\(500, 250\)/);
  });

  it("parses machine tool outputs safely and renders structured receipt, timings, and image metadata/previews in ToolRow", () => {
    assert.equal(parseMachineToolOutput("plain text output"), null);
    assert.equal(parseMachineToolOutput('{"ok": true, "truncated'), null);

    const payload = {
      ok: true,
      data: { displayId: "eDP-1" },
      text: "Captured 1920x1080 screen",
      receipt: {
        action: "observe",
        tier: "hid",
        elapsedMs: 42,
        activeWindow: { id: "w1", title: "Editor", appName: "Code", pid: 888 },
        focusedElement: { ref: 3, role: "button", name: "Run" },
        changedRect: { x: 10, y: 20, width: 300, height: 150 },
        targetBound: { pid: 888, startTime: 12345 },
        timings: { gateMs: 1, leaseMs: 2, dispatchMs: 25, settleMs: 4, captureMs: 10, totalMs: 42 },
      },
      imagesCount: 1,
      images: [
        {
          mimeType: "image/png",
          width: 1920,
          height: 1080,
          displayId: "eDP-1",
          base64Bytes: 12288,
          base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        },
      ],
    };

    const parsed = parseMachineToolOutput(JSON.stringify(payload));
    assert.ok(parsed);
    assert.equal(parsed.receipt?.tier, "hid");
    assert.equal(parsed.images?.length, 1);

    const item: MspItem = {
      itemId: "tool_obs_1",
      kind: "toolCall",
      status: "completed",
      revision: 2,
      tool: "machine_observe",
      args: JSON.stringify({ displayId: "eDP-1" }),
      visibleOutput: JSON.stringify(payload),
    };

    const html = renderWithState(createElement(ToolRow, { item, sessionId: "s1" }));
    assert.match(html, /Observed screen/);
    assert.match(html, /42ms/);
    assert.match(html, /Code · Editor/);
    assert.match(html, /#3 button &quot;Run&quot;/);
    assert.match(html, /1920×1080/);
    assert.match(html, /Timings \(6 clocks\)/);
    assert.match(html, /data:image\/png;base64,/);

    // Stripped base64 metadata case (ApiAgentHost serializeMachineToolResult)
    const strippedParsed = parseMachineToolOutput(JSON.stringify({
      ...payload,
      images: [{ mimeType: "image/jpeg", width: 1280, height: 720, displayId: "HDMI-1", base64Bytes: 4096 }],
    }));
    assert.ok(strippedParsed);
    const bodyHtml = renderWithState(createElement(MachineToolBody, {
      item,
      parsed: strippedParsed,
      rawArgs: { displayId: "HDMI-1" },
      sessionId: "s1",
    }));
    assert.match(bodyHtml, /1280×720/);
    assert.match(bodyHtml, /HDMI-1/);
    assert.match(bodyHtml, /4 KB/);
  });

  it("sanitizes unsafe image URLs, MIME types, and invalid base64 while allowing safe raster data URIs and /api/ paths", () => {
    const validB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    // Direct helper checks (shared by MachineToolBody & AssistantChatPanel)
    assert.equal(sanitizeMachineImageSrc("javascript:alert(1)"), null);
    assert.equal(sanitizeMachineImageSrc("vbscript:msgbox(1)"), null);
    assert.equal(sanitizeMachineImageSrc("http://evil.attacker/exfil.png"), null);
    assert.equal(sanitizeMachineImageSrc("https://evil.attacker/exfil.png"), null);
    assert.equal(sanitizeMachineImageSrc("//evil.attacker/exfil.png"), null);
    assert.equal(sanitizeMachineImageSrc("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), null);
    assert.equal(sanitizeMachineImageSrc("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(sanitizeMachineImageSrc("data:image/png;base64,A="), null);
    assert.equal(sanitizeMachineImageSrc("data:image/png;base64,not!valid"), null);
    assert.equal(sanitizeMachineImageSrc("/api/../evil"), null);
    assert.equal(sanitizeMachineImageSrc("/api/.."), null);
    assert.equal(sanitizeMachineImageSrc("/api/foo/../bar"), null);
    assert.equal(sanitizeMachineImageSrc("/api/..%2fevil"), null);
    assert.equal(sanitizeMachineImageSrc("/api/%2e%2e/evil"), null);
    assert.equal(sanitizeMachineImageSrc("/api/..//evil.com"), null);
    assert.equal(sanitizeMachineImageSrc("/api//evil"), null);
    assert.equal(sanitizeMachineImageSrc("/api/./foo"), null);
    assert.equal(sanitizeMachineImageSrc("/api/attachments/123"), "/api/attachments/123");
    assert.equal(sanitizeMachineImageSrc("/api/attachments/shot.png"), "/api/attachments/shot.png");
    assert.equal(sanitizeMachineImageSrc("/api/mesh/media/img.png?v=1"), "/api/mesh/media/img.png?v=1");
    assert.equal(sanitizeMachineImageSrc("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
    assert.equal(sanitizeMachineImageSrc(`data:image/png;base64,${validB64}`), `data:image/png;base64,${validB64}`);

    assert.equal(resolveMachineImageSrc({ mimeType: "image/svg+xml", base64: "PHN2Zz4=" }), null);
    assert.equal(resolveMachineImageSrc({ mimeType: "image/png", base64: "not valid base64!!" }), null);
    assert.equal(resolveMachineImageSrc({ mimeType: "image/png", base64: "A=" }), null);
    assert.equal(resolveMachineImageSrc({ mimeType: "image/png", url: "/api/../evil" }), null);
    assert.equal(resolveMachineImageSrc({ mimeType: "image/png", url: "https://evil.attacker/x.png" }), null);
    assert.equal(resolveMachineImageSrc({ mimeType: "image/webp", base64: validB64 }), `data:image/webp;base64,${validB64}`);
    assert.equal(resolveMachineImageSrc({ mimeType: "image/png", url: "/api/mesh/media/1.png" }), "/api/mesh/media/1.png");
    assert.equal(resolveMachineImageSrc({ mimeType: "image/png", url: "/api/mesh/media/img.png?v=1" }), "/api/mesh/media/img.png?v=1");

    // parseMachineToolOutput + ToolRow must strip unsafe images and never emit <img src> for them
    const unsafePayload = {
      ok: true,
      data: {},
      text: "Check data:image/svg+xml;base64,PHN2Zz4= and data:text/html,<script>alert(1)</script> and data:image/png;base64,not!valid and inline data:image/png;base64,iVBORw0KGgo=",
      images: [
        { mimeType: "image/png", url: "javascript:alert(1)", width: 100, height: 100 },
        { mimeType: "image/png", url: "http://evil.attacker/exfil.png" },
        { mimeType: "image/png", url: "https://evil.attacker/exfil.png" },
        { mimeType: "image/png", url: "//evil.attacker/exfil.png" },
        { mimeType: "image/svg+xml", base64: "PHN2Zz48L3N2Zz4=" },
        { mimeType: "image/png", url: "data:text/html,<script>alert(1)</script>" },
        { mimeType: "image/png", base64: "<script>alert(1)</script>" },
        { mimeType: "image/png", url: "/api/../evil" },
        { mimeType: "image/png", url: "/api/..%2fevil" },
        { mimeType: "image/png", url: "/api/%2e%2e/evil" },
        { mimeType: "image/png", url: "/api/..//evil.com" },
        { mimeType: "image/png", base64: "A=" },
        { mimeType: "image/png", url: "/api/attachments/123", width: 800, height: 600 },
        { mimeType: "image/png", url: "/api/mesh/media/img.png?v=1", width: 640, height: 480 },
        { mimeType: "image/jpeg", base64: validB64, width: 320, height: 240 },
      ],
    };

    const parsed = parseMachineToolOutput(JSON.stringify(unsafePayload));
    assert.ok(parsed);
    assert.equal(parsed.images?.[0]?.url, undefined);
    assert.equal(parsed.images?.[1]?.url, undefined);
    assert.equal(parsed.images?.[2]?.url, undefined);
    assert.equal(parsed.images?.[3]?.url, undefined);
    assert.equal(parsed.images?.[4]?.base64, undefined);
    assert.equal(parsed.images?.[5]?.url, undefined);
    assert.equal(parsed.images?.[6]?.base64, undefined);
    assert.equal(parsed.images?.[7]?.url, undefined);
    assert.equal(parsed.images?.[8]?.url, undefined);
    assert.equal(parsed.images?.[9]?.url, undefined);
    assert.equal(parsed.images?.[10]?.url, undefined);
    assert.equal(parsed.images?.[11]?.base64, undefined);
    assert.equal(parsed.images?.[12]?.url, "/api/attachments/123");
    assert.equal(parsed.images?.[13]?.url, "/api/mesh/media/img.png?v=1");
    assert.equal(parsed.images?.[14]?.base64, validB64);

    const rowHtml = renderWithState(createElement(ToolRow, {
      item: {
        itemId: "tool_unsafe_img",
        kind: "toolCall",
        status: "completed",
        revision: 1,
        tool: "machine_observe",
        visibleOutput: JSON.stringify(unsafePayload),
      },
      sessionId: "s1",
    }));

    assert.doesNotMatch(rowHtml, /<img[^>]+src="javascript:/i);
    assert.doesNotMatch(rowHtml, /<img[^>]+src="https?:\/\//i);
    assert.doesNotMatch(rowHtml, /<img[^>]+src="\/\/evil/i);
    assert.doesNotMatch(rowHtml, /<img[^>]+src="data:image\/svg\+xml/i);
    assert.doesNotMatch(rowHtml, /<img[^>]+src="data:text\/html/i);
    assert.doesNotMatch(rowHtml, /<img[^>]+src="\/api\/\.\./i);
    assert.doesNotMatch(rowHtml, /<img[^>]+src="\/api\/%2e/i);
    assert.doesNotMatch(rowHtml, /<img[^>]+src="data:image\/png;base64,(?:not|A=)/i);
    assert.match(rowHtml, /<img[^>]+src="\/api\/attachments\/123"/);
    assert.match(rowHtml, /<img[^>]+src="\/api\/mesh\/media\/img\.png\?v=1"/);
    assert.match(rowHtml, /<img[^>]+src="data:image\/png;base64,iVBORw0KGgo="/);
    assert.match(rowHtml, /<img[^>]+src="data:image\/jpeg;base64,/);
  });

  it("rejects malformed receipt sub-objects and non-finite numbers without rendering NaN or undefined", () => {
    const malformedJson = JSON.stringify({
      ok: true,
      data: {},
      receipt: {
        action: "observe",
        tier: "hid",
        elapsedMs: 12,
        activeWindow: "bad",
        focusedElement: "bad",
        changedRect: "bad",
        targetBound: "bad",
        timings: { gateMs: 5, badStr: "oops", badNull: null },
      },
      imagesCount: -3,
      images: [
        "not-an-object",
        null,
        { mimeType: "image/png", width: -5, height: 100, base64Bytes: -1 },
      ],
    });

    const parsed = parseMachineToolOutput(malformedJson);
    assert.ok(parsed);
    assert.equal(parsed.receipt?.activeWindow, undefined);
    assert.equal(parsed.receipt?.focusedElement, undefined);
    assert.equal(parsed.receipt?.changedRect, undefined);
    assert.equal(parsed.receipt?.targetBound, undefined);
    assert.deepEqual(parsed.receipt?.timings, { gateMs: 5 });
    assert.equal(parsed.imagesCount, undefined);
    assert.equal(parsed.images?.length, 1);
    assert.equal(parsed.images?.[0]?.width, undefined);
    assert.equal(parsed.images?.[0]?.base64Bytes, undefined);

    const parsedInvalidReceipt = parseMachineToolOutput(JSON.stringify({
      ok: true,
      data: {},
      receipt: { action: "observe", tier: "bogus", elapsedMs: 10 },
    }));
    assert.ok(parsedInvalidReceipt);
    assert.equal(parsedInvalidReceipt.receipt, undefined);

    // Direct MachineToolBody render with NaN / Infinity / malformed objects (bypassing parseMachineToolOutput)
    const directMalformed = {
      ok: true,
      data: {},
      receipt: {
        action: "observe",
        tier: "hid",
        elapsedMs: Number.NaN,
        activeWindow: "bad",
        focusedElement: { ref: Number.NaN, role: "button", name: "Go" },
        changedRect: { x: undefined, y: 1, width: Number.POSITIVE_INFINITY, height: 10 },
        targetBound: { pid: Number.NaN, startTime: 10 },
        timings: { a: Number.NaN, b: Number.POSITIVE_INFINITY, c: "bad", gateMs: 5 },
      },
      imagesCount: Number.NaN,
      images: [
        "bad-entry",
        { mimeType: "image/png", width: Number.NaN, height: 100, base64Bytes: Number.NaN },
      ],
    } as unknown as NonNullable<ReturnType<typeof parseMachineToolOutput>>;

    const bodyHtml = renderWithState(createElement(MachineToolBody, {
      item: {
        itemId: "tool_nan_1",
        kind: "toolCall",
        status: "completed",
        revision: 1,
        tool: "machine_observe",
      },
      parsed: directMalformed,
      rawArgs: null,
      sessionId: "s1",
    }));

    assert.doesNotMatch(bodyHtml, /\bNaN\b/);
    assert.doesNotMatch(bodyHtml, /\bundefined\b/);
    assert.doesNotMatch(bodyHtml, /\bInfinity\b/);
    assert.match(bodyHtml, /gateMs/);
    assert.match(bodyHtml, /5ms/);
  });
});
