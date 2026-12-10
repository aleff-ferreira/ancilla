import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import { ModelIdForm } from "../src/components/composer/Composer.js";
import { PersonaPanel } from "../src/components/assistant/PersonaPanel.js";
import { ActivityDrawer } from "../src/components/crew/ActivityDrawer.js";
import { CompletionReport } from "../src/components/crew/CompletionReport.js";
import { CrewCard } from "../src/components/crew/CrewCard.js";
import { Onboarding, NewThread, Welcome } from "../src/components/home/Home.js";
import { ApprovalPanel, QuestionPanel, StalledNotice } from "../src/components/requests/Requests.js";
import { SettingsPage } from "../src/components/settings/SettingsPage.js";
import { buildProviderAccountOptions } from "../src/components/settings/layout.js";
import { Sidebar } from "../src/components/sidebar/Sidebar.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { UsagePage } from "../src/components/usage/UsagePage.js";
import { VoicePanel } from "../src/components/voice/VoicePanel.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import type { AncillaClient } from "../src/client.js";
import {
  classifyEndpointLocality,
  isLocalOrPrivateEndpointUrl,
  scopeProviderLabel,
  sessionProviderDisplayName,
} from "../src/model/actor.js";
import { choiceDetail, modelMenu, modelsShown } from "../src/model/models.js";
import { activityView, completionView, crewView } from "../src/model/crew.js";
import { applyEvents, emptyFold } from "../src/model/fold.js";
import { NotificationManager, type Notifier } from "../src/model/notify.js";
import { contextualProviderSelection } from "../src/model/plan.js";
import { SKILL_PREAMBLE, slashCommands } from "../src/model/slash.js";
import { defaultModelForScope, defaultPrefs, initialState, patchDefaultModelForScope, Store, type AppState } from "../src/model/store.js";
import { taskPlanView } from "../src/model/taskPlan.js";
import type {
  AssistantProfileView,
  EnvironmentStatus,
  ProviderAccountView,
  ProviderCapabilities,
  ProviderQuotaView,
  ProviderView,
  SessionSummary,
  ViewEvent,
  VoiceStatusView,
} from "../src/types.js";

const BASE_CAPS: ProviderCapabilities = {
  transport: "claude-stream-json",
  authKind: "cli-oauth",
  supportsResume: true,
  supportsFork: false,
  supportsCompact: false,
  supportsSteer: false,
  supportsReasoningEffort: true,
  supportsApprovalModes: ["allowAll", "onRequest"],
  supportsInteractiveQuestions: true,
  supportsSkills: false,
  supportsGoals: false,
  supportsSubagents: false,
  supportsOutputPaging: false,
  supportsImageAttachments: true,
  supportsNativeWebSearch: true,
  quotaSupport: "windows",
};

const MUSE_UNAVAILABLE: ProviderView = {
  id: "muse",
  displayName: "Meta Muse",
  vendorName: "Meta",
  subscriptionSummary: "Muse subscription",
  binaryName: "muse",
  serveArgs: ["serve"],
  loginArgs: ["auth", "login"],
  installDocsUrl: null,
  usageDashboardUrl: null,
  capabilities: { ...BASE_CAPS, transport: "msp" },
  binary: { providerId: "muse", available: false, runtime: "posix", binaryPath: null, distro: null, version: null },
  ambientKeyOverrides: [],
  defaultAuth: { state: "unauthenticated", summary: null, email: null, planTier: null, authMethod: null },
  accounts: [],
};

const CLAUDE_READY: ProviderView = {
  id: "claude",
  displayName: "Claude Code",
  vendorName: "Anthropic",
  subscriptionSummary: "Claude subscription",
  binaryName: "claude",
  serveArgs: [],
  loginArgs: null,
  installDocsUrl: null,
  usageDashboardUrl: null,
  capabilities: BASE_CAPS,
  binary: { providerId: "claude", available: true, runtime: "posix", binaryPath: "/usr/local/bin/claude", distro: null, version: "1.2.3" },
  ambientKeyOverrides: [],
  defaultAuth: { state: "authenticated", summary: "Signed in", email: null, planTier: "Pro", authMethod: "oauth" },
  accounts: [],
};

const CODEX_READY: ProviderView = {
  id: "codex",
  displayName: "OpenAI Codex",
  vendorName: "OpenAI",
  subscriptionSummary: "ChatGPT subscription",
  binaryName: "codex",
  serveArgs: [],
  loginArgs: null,
  installDocsUrl: null,
  usageDashboardUrl: null,
  capabilities: { ...BASE_CAPS, transport: "codex-app-server" },
  binary: { providerId: "codex", available: true, runtime: "posix", binaryPath: "/usr/local/bin/codex", distro: null, version: "0.9.0" },
  ambientKeyOverrides: [],
  defaultAuth: { state: "authenticated", summary: "Signed in", email: null, planTier: "Plus", authMethod: "oauth" },
  accounts: [],
};

const API_ACCOUNT: ProviderAccountView = {
  id: "api-1",
  providerId: "api",
  name: "Ollama Local",
  runtimeOverride: null,
  binaryPath: null,
  customArgs: [],
  apiKind: "openai",
  apiBaseUrl: "http://127.0.0.1:11434/v1",
  hasApiKey: false,
  stripAmbientKeys: false,
  defaultModelId: "qwen",
  customModels: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  lastUsedAt: null,
};

const API_PROVIDER: ProviderView = {
  id: "api",
  displayName: "Direct API & Local",
  vendorName: "Custom",
  subscriptionSummary: "Direct API & Local",
  binaryName: null,
  serveArgs: [],
  loginArgs: null,
  installDocsUrl: null,
  usageDashboardUrl: null,
  capabilities: { ...BASE_CAPS, transport: "http-api", authKind: "api-key", quotaSupport: "none" },
  binary: { providerId: "api", available: true, runtime: "builtin", binaryPath: null, distro: null, version: null },
  ambientKeyOverrides: [],
  defaultAuth: { state: "ready", summary: "1 endpoint", email: null, planTier: null, authMethod: "api-key" },
  accounts: [API_ACCOUNT],
};

const LINUX_NO_MUSE_ENV: EnvironmentStatus = {
  platform: "linux",
  runtime: "posix",
  wslAvailable: false,
  defaultDistro: null,
  museFound: false,
  musePath: null,
  version: "0.42.0",
  persistent: true,
};

function renderInApp(element: ReactElement, extra: Partial<AppState> = {}): string {
  const store = new Store<AppState>({
    ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
    connection: "open",
    boot: "ready",
    env: LINUX_NO_MUSE_ENV,
    providers: [MUSE_UNAVAILABLE, CLAUDE_READY, CODEX_READY, API_PROVIDER],
    providerAccounts: [API_ACCOUNT],
    threadProvider: { providerId: "claude", accountId: null },
    ...extra,
  });
  const controller = {
    store,
    loadProviders: async () => {},
    loadAccounts: async () => {},
    loadTitleSettings: async () => {},
    loadResearchSettings: async () => {},
    loadYoloSettings: async () => {},
    loadSandboxSettings: async () => {},
    loadUpdates: async () => {},
    loadPlanUsage: async () => {},
    loadProviderUsage: async () => {},
    refreshModels: async () => {},
    refreshLinuxSetup: async () => {},
    refreshLinuxDesktop: async () => {},
    navigate: () => {},
    openThread: () => {},
    openNew: () => {},
    openAddProject: () => {},
    discoverAll: async () => {},
    setPrefs: () => {},
    setThreadProvider: async () => {},
    restartHosts: async () => {},
  } as unknown as AncillaController;
  return renderToStaticMarkup(
    createElement(ControllerProvider, {
      controller,
      children: createElement(TooltipProvider, { children: element }),
    }),
  );
}

function visibleText(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&apos;|&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

describe("provider-agnostic UI copy and gating", () => {
  it("renders SettingsPage without legacy Muse copy, hides Muse-only sections when Muse is absent, and fixes Approvals wording", () => {
    const html = renderInApp(createElement(SettingsPage), {
      route: { kind: "settings" },
      yoloSettings: { enabled: false },
      sandboxSettings: { disabled: false },
      titleSettings: { enabled: true, modelId: null },
      linuxDesktop: {
        kind: "appimage",
        menuInstalled: true,
        desktopShortcutInstalled: false,
        desktopShortcutSupported: true,
        canInstall: true,
        restartRequired: false,
        installedPath: "/home/user/.local/share/applications/ancilla.desktop",
      },
    });
    const text = visibleText(html);

    assert.match(text, /The active provider asks whenever it cannot resolve a command, whatever its permission mode\. This answers those for you, until Ancilla closes\./);
    assert.doesNotMatch(text, /Muse asks whenever it cannot resolve/i);
    assert.doesNotMatch(text, /Like muse --yolo/i);
    assert.doesNotMatch(text, /Disable Muse's sandbox/i);
    assert.doesNotMatch(text, /Muse environment/i);
    assert.doesNotMatch(text, /Install Muse Code/i);
    assert.match(text, /the sandbox and YOLO switches restart running provider hosts at once\./);
    assert.match(text, /Providers Claude Code, OpenAI Codex, Direct API & Local/);
  });

  it("omits Muse from buildProviderAccountOptions when Muse CLI is absent and other providers exist, while keeping it if already selected", () => {
    const optsWithoutMuse = buildProviderAccountOptions(
      [],
      [MUSE_UNAVAILABLE, CLAUDE_READY, API_PROVIDER],
      { currentValue: "claude::" },
    );
    assert.equal(optsWithoutMuse.some((o) => o.value === "muse::"), false);
    assert.equal(optsWithoutMuse.some((o) => o.value === "claude::"), true);
    assert.equal(optsWithoutMuse.some((o) => o.value === "api::api-1"), true);

    const optsLegacySelected = buildProviderAccountOptions(
      [],
      [MUSE_UNAVAILABLE, CLAUDE_READY],
      { currentValue: "muse::" },
    );
    assert.equal(optsLegacySelected.some((o) => o.value === "muse::"), true, "preserves legacy selected value");
  });

  it("leads Onboarding with provider-agnostic setup on Linux, macOS, and Windows and removes Muse cards from Welcome when non-Muse", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const html = renderInApp(createElement(Onboarding), {
        env: { ...LINUX_NO_MUSE_ENV, platform, runtime: platform === "win32" ? "wsl" : "posix" },
      });
      const text = visibleText(html);
      assert.match(text, /Set up Ancilla/, `platform ${platform} should lead with Set up Ancilla`);
      assert.match(text, /Configure AI providers & API keys/, `platform ${platform} should offer provider setup first`);
      assert.doesNotMatch(text, /Connect Ancilla to Muse Code/i);
    }

    const welcomeHtml = renderInApp(createElement(Welcome), {
      threadProvider: { providerId: "codex", accountId: null },
    });
    const welcomeText = visibleText(welcomeHtml);
    assert.match(welcomeText, /Threads started from supported CLIs appear here automatically\./);
    assert.doesNotMatch(welcomeText, /\bMuse\b/);
  });

  it("shows active provider status and real non-Muse host errors in SidebarBottomBar without blaming Muse", () => {
    const readyHtml = renderInApp(createElement(Sidebar), {
      threadProvider: { providerId: "claude", accountId: null },
      hostError: null,
      hostErrorProviderId: null,
    });
    const readyText = visibleText(readyHtml);
    assert.match(readyText, /Claude Code ready/);
    assert.doesNotMatch(readyText, /Muse ready|Refresh threads from Muse|Looking for Muse threads/i);

    // An actual Claude host error must surface as "Claude Code needs attention", NOT hidden behind green ready!
    const claudeErrorHtml = renderInApp(createElement(Sidebar), {
      threadProvider: { providerId: "claude", accountId: null },
      hostError: "claude CLI exited with code 1",
      hostErrorProviderId: "claude",
    });
    assert.match(visibleText(claudeErrorHtml), /Claude Code needs attention/);
    assert.doesNotMatch(visibleText(claudeErrorHtml), /Muse needs attention/);

    // A stale Muse error while Claude is active should not turn the footer red.
    const museErrorIgnoredHtml = renderInApp(createElement(Sidebar), {
      threadProvider: { providerId: "claude", accountId: null },
      hostError: "muse not found",
      hostErrorProviderId: "muse",
    });
    assert.match(visibleText(museErrorIgnoredHtml), /Claude Code ready/);
    assert.doesNotMatch(visibleText(museErrorIgnoredHtml), /needs attention/);
  });

  it("hides empty Muse subscription card on UsagePage when Muse is absent and honors active provider on usage/settings routes", () => {
    const claudeQuota: ProviderQuotaView = {
      providerId: "claude",
      displayName: "Claude Code",
      accountId: null,
      accountName: null,
      quotaSupport: "windows",
      usageDashboardUrl: null,
      local: false,
      usage: {
        tier: "Pro",
        observedAtMs: Date.UTC(2026, 9, 1, 12, 0, 0),
        window: { usedPercent: 25, resetsAtMs: Date.UTC(2026, 9, 1, 17, 0, 0), windowDurationMins: 300 },
        weekly: { usedPercent: 10, resetsAtMs: Date.UTC(2026, 9, 8, 0, 0, 0), windowDurationMins: 10080 },
      },
    };

    const usageHtml = renderInApp(createElement(UsagePage), {
      route: { kind: "usage" },
      providerQuotas: [claudeQuota],
      planUsage: null,
      planUsageStatus: "unobserved",
      accounts: [],
    });
    const usageText = visibleText(usageHtml);
    assert.match(usageText, /Claude Code/);
    assert.doesNotMatch(usageText, /Muse subscription/i);

    const state = {
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      route: { kind: "usage" as const },
      threadProvider: { providerId: "claude" as const, accountId: null },
      providerQuotas: [claudeQuota],
    };
    assert.deepEqual(contextualProviderSelection(state), { providerId: "claude", accountId: null });
    assert.deepEqual(contextualProviderSelection({ ...state, route: { kind: "settings" } }), { providerId: "claude", accountId: null });
  });

  it("renders Crew, Activity, TaskPlan, Notifications, Slash commands, and PersonaPanel without Muse leakage for non-Muse providers", async () => {
    const now = Date.UTC(2026, 9, 1, 12, 0, 10);
    const events: ViewEvent[] = [
      { method: "turn/started", at: now - 5_000, params: { turnId: "t1" } },
      {
        method: "item/updated",
        at: now - 3_000,
        params: {
          item: {
            itemId: "tool-1",
            kind: "toolCall",
            tool: "bash",
            args: '{"command":"npm test"}',
            turnId: "t1",
            revision: 1,
            status: "inProgress",
          },
        },
      },
      {
        method: "userInput/requested",
        at: now - 1_000,
        params: {
          userInputId: "q1",
          turnId: "t1",
          questions: [{ id: "k1", question: "Proceed with deploy?" }],
        },
      },
    ];
    const fold = applyEvents(emptyFold(), events);
    const claudeSession: SessionSummary = {
      sessionId: "s-claude",
      cwd: "/work/app",
      title: "Deploy check",
      titleSource: "user",
      turnCount: 1,
      modelId: "claude-sonnet-4",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-10-01T12:00:00.000Z",
      activityAt: "2026-10-01T12:00:10.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: null,
      providerId: "claude",
      accountId: null,
      live: null,
    };

    const crew = crewView(fold, claudeSession, now, {
      providerId: "claude",
      providers: [MUSE_UNAVAILABLE, CLAUDE_READY],
    });
    const turnRun = crew.runs.find((r) => r.kind === "turn");
    assert.ok(turnRun);
    assert.equal(turnRun.actor, "Claude");
    assert.equal(turnRun.agents[0]?.name, "Claude");

    const crewCardText = visibleText(
      renderInApp(
        createElement(CrewCard, {
          sessionId: claudeSession.sessionId,
          expanded: true,
          readOnly: false,
          run: turnRun,
          completion: null,
          sinceYouLeft: null,
          tasks: [],
          openPhase: null,
          selectedId: null,
          onToggle: () => {},
          onOpenPhase: () => {},
          onInspect: () => {},
          onOpenPanel: () => {},
          onAction: () => {},
          onStopRun: () => {},
          onDismissReport: () => {},
          onDismissRecap: () => {},
          onReview: () => {},
        }),
      ),
    );
    assert.match(crewCardText, /Claude/);
    assert.doesNotMatch(crewCardText, /\bmuse\b/i);

    const stoppedRun = {
      ...turnRun,
      status: "stopped" as const,
      endedAt: now,
      report: { summary: null, failure: null, handoffs: [] },
    };
    const stoppedCompletion = completionView(stoppedRun);
    assert.ok(stoppedCompletion);
    const reportText = visibleText(
      renderInApp(
        createElement(CompletionReport, {
          run: stoppedRun,
          completion: stoppedCompletion,
          expanded: true,
          onToggle: () => {},
          onOpenPanel: () => {},
          onDismiss: () => {},
        }),
      ),
    );
    assert.doesNotMatch(reportText, /\bmuse\b/i);

    const fullState: AppState = {
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      connection: "open",
      route: { kind: "thread", sessionId: claudeSession.sessionId },
      env: LINUX_NO_MUSE_ENV,
      providers: [MUSE_UNAVAILABLE, CLAUDE_READY],
      threadProvider: { providerId: "claude", accountId: null },
      sessions: { [claudeSession.sessionId]: claudeSession },
      threads: {
        [claudeSession.sessionId]: {
          fold,
          load: "ready",
          error: null,
          truncated: false,
          readOnly: false,
          readOnlyReason: null,
          attachments: [],
          shellRuns: [],
          researchRuns: [],
          stalled: false,
        },
      },
    };
    const activity = activityView(fullState, now);
    const questionItem = activity.needsYou.find((it) => it.kind === "request");
    assert.ok(questionItem);
    assert.equal(questionItem.text, "Claude asked a question");
    assert.doesNotMatch(questionItem.text, /\bmuse\b/i);

    const drawerText = visibleText(
      renderToStaticMarkup(
        createElement(ActivityDrawer, {
          open: true,
          view: activity,
          filter: "all",
          now,
          onFilter: () => {},
          onOpen: () => {},
          onStop: () => {},
          onStopAll: () => {},
          onClose: () => {},
        }),
      ),
    );
    assert.match(drawerText, /Claude asks/);
    assert.doesNotMatch(drawerText, /\bmuse\b/i);

    // TaskPlanView with non-Muse actor & default actor (turn ended while step still pending)
    const planFold = applyEvents(emptyFold(), [
      { method: "turn/started", at: now - 5_000, params: { turnId: "t1" } },
      {
        method: "session/todoListChanged",
        at: now - 4_000,
        params: { items: [{ text: "Audit server", status: "in_progress" }], viewCursor: "v:s:1" },
      },
      { method: "turn/completed", at: now - 2_000, params: { turnId: "t1", terminal: "completed" } },
    ]);
    const codexPlan = taskPlanView(planFold, { actor: "OpenAI Codex" });
    assert.ok(codexPlan);
    assert.match(codexPlan.detail, /OpenAI Codex/);
    assert.doesNotMatch(`${codexPlan.label} ${codexPlan.detail}`, /\bmuse\b/i);
    const defaultPlan = taskPlanView(planFold);
    assert.ok(defaultPlan);
    assert.match(defaultPlan.detail, /The agent|the agent/i);
    assert.doesNotMatch(`${defaultPlan.label} ${defaultPlan.detail}`, /\bmuse\b/i);

    // Notifications
    const notes: Array<{ title: string; body: string }> = [];
    const sink: Notifier = {
      permission: async () => "granted",
      request: async () => "granted",
      show: async (n) => { notes.push({ title: n.title, body: n.body }); },
    };
    const nm = new NotificationManager(sink, () => ({ enabled: true, focused: false }));
    await nm.announce({ kind: "approval", sessionId: "s1", thread: "Deploy check", actor: "Claude Code" });
    await nm.announce({ kind: "finished", sessionId: "s2", thread: "Build", failed: false, actor: "OpenAI Codex" });
    await nm.announce({ kind: "approval", sessionId: "s3", thread: "Default" });
    assert.equal(notes[0]?.title, "Claude Code is waiting on you");
    assert.equal(notes[1]?.title, "OpenAI Codex finished");
    assert.equal(notes[2]?.title, "The agent is waiting on you");
    for (const note of notes) {
      assert.doesNotMatch(`${note.title} ${note.body}`, /\bmuse\b/i);
    }

    // Slash commands & skill preamble
    const cmds = slashCommands([], { inThread: true });
    for (const cmd of cmds) {
      assert.doesNotMatch(cmd.description, /\bmuse\b/i, `slash command /${cmd.name} should be provider-agnostic`);
    }
    assert.doesNotMatch(SKILL_PREAMBLE, /\bmuse\b/i);

    // PersonaPanel
    const profile: AssistantProfileView = {
      id: "default",
      enabled: true,
      name: "Ancilla",
      persona: "Helpful companion",
      character: {
        avatar: { form: "halo", hue: 210, glow: 50, detail: 50, seed: 1 },
        voice: { archetype: "steady", warmth: 50, humor: 50, directness: 50, curiosity: 50, formality: 50 },
        callsUser: "",
        quirks: [],
        presence: "full",
        showBond: false,
        setupAt: now,
      },
      communication: { verbosity: "balanced", tone: "plain", language: "", notes: "" },
      autonomy: "ask",
      policy: { allowReadOnly: true, allowProjectWrites: false, maxConcurrent: 1, maxTurnsPerTask: 10, maxMinutesPerTask: 15, maxTasksPerDay: 10 },
      capturePaused: false,
      contextBudgetTokens: 8000,
      updatedAt: now,
    };
    const personaText = visibleText(renderInApp(createElement(PersonaPanel, { profile, changed: () => {} })));
    assert.match(personaText, /in your provider's approvals/);
    assert.doesNotMatch(personaText, /Muse's approvals/i);
  });

  it("handles VoicePanel default-assistant brain, UsagePage empty quotas, NewThread nearCapHint, SettingsPage API/no-Muse copy, and Requests actor labels without Muse leakage", () => {
    // 1. VoicePanel with untouched server default { kind: "muse", model: null } following Claude Code
    const voiceStatusClaude: VoiceStatusView = {
      available: true,
      pack: { ready: true, streaming: true, tts: true, vad: true, refine: true, runtime: true, missing: [] },
      layout: { runtimeDir: null, modelsDir: "/tmp/models" },
      engines: { loaded: false, asr: null, tts: null, sampleRate: null },
      call: { active: false, id: null, conversation: null, since: null },
      settings: {
        mode: "hands-free",
        voice: null,
        speed: 1,
        refine: true,
        ttsSteps: 4,
        brain: { kind: "muse", model: null },
        speech: { kind: "local" },
        proactive: false,
        interruptPilot: false,
        keepDays: null,
        runtimeDir: null,
        modelsDir: null,
        defaultProject: null,
        hasKey: false,
        hasSpeechKey: false,
      },
      brain: { label: "Claude Code", local: false, problem: null },
      voices: [],
      latency: { turns: 0, firstAudio: { n: 0, p50: null, p95: null }, endpoint: { n: 0, p50: null, p95: null } },
    };
    const voiceClaudeText = visibleText(
      renderInApp(createElement(VoicePanel, { status: voiceStatusClaude }), {
        threadProvider: { providerId: "claude", accountId: null },
      }),
    );
    assert.match(voiceClaudeText, /Claude Code is tried by starting a call\./);
    assert.doesNotMatch(voiceClaudeText, /Muse is tried by starting a call/i);

    // VoicePanel following Direct API / local assistant exposes Test button instead of saying Muse/CLI is call-only
    const voiceApiText = visibleText(
      renderInApp(
        createElement(VoicePanel, {
          status: { ...voiceStatusClaude, brain: { label: "Ollama Local", local: true, problem: null } },
        }),
        { threadProvider: { providerId: "api", accountId: "api-1" } },
      ),
    );
    assert.match(voiceApiText, /Sends one short message and times the answer\./);
    assert.match(voiceApiText, /\bTest\b/);
    assert.doesNotMatch(voiceApiText, /Muse is tried by starting a call/i);

    // 2. UsagePage hides Muse subscription card even when providerQuotas is empty on a Muse-less Direct API install
    const usageEmptyQuotasText = visibleText(
      renderInApp(createElement(UsagePage), {
        route: { kind: "usage" },
        threadProvider: { providerId: "api", accountId: "api-1" },
        providerQuotas: [],
        planUsage: null,
        planUsageAccounts: [],
        accounts: [],
      }),
    );
    assert.doesNotMatch(usageEmptyQuotasText, /Muse subscription/i);

    // 3. NewThread does not show Muse nearCapHint on a non-Muse project even when 2 Muse accounts have high usage
    const now = Date.UTC(2026, 9, 1, 12, 0, 0);
    const newThreadHtml = renderInApp(createElement(NewThread, { cwd: "/work/app" }), {
      projects: [
        {
          cwd: "/work/app",
          displayName: "App",
          customName: false,
          pinned: false,
          activityAt: "2026-10-01T12:00:00.000Z",
          inheritsThreadProvider: false,
          defaultProviderId: "claude",
          defaultAccountId: null,
          folders: [{ cwd: "/work/app", displayName: "App", customName: false }],
        },
      ],
      accounts: [{ id: "work", name: "Work", hasLogin: true, email: "w@example.com", lastUsedAt: null }],
      planUsageAccounts: [
        {
          accountId: null,
          status: "ready",
          source: "meta",
          planName: "Pro",
          checkedAtMs: now,
          usage: {
            tier: "Pro",
            observedAtMs: now,
            window: { usedPercent: 95, resetsAtMs: now + 3600_000, windowDurationMins: 300 },
            weekly: { usedPercent: 95, resetsAtMs: now + 86400_000, windowDurationMins: 10080 },
          },
        },
        {
          accountId: "work",
          status: "ready",
          source: "meta",
          planName: "Pro",
          checkedAtMs: now,
          usage: {
            tier: "Pro",
            observedAtMs: now,
            window: { usedPercent: 10, resetsAtMs: now + 3600_000, windowDurationMins: 300 },
            weekly: { usedPercent: 10, resetsAtMs: now + 86400_000, windowDurationMins: 10080 },
          },
        },
      ],
    });
    assert.doesNotMatch(visibleText(newThreadHtml), /Last reported: Default login at 95%/);

    // 4. SettingsPage NewThreadsSection with Direct API uses endpoint name, and with no Muse avoids Muse prose
    const settingsApiText = visibleText(
      renderInApp(createElement(SettingsPage), {
        route: { kind: "settings" },
        threadProvider: { providerId: "api", accountId: "api-1" },
      }),
    );
    assert.match(settingsApiText, /What Ollama Local may do before asking you\./);
    assert.doesNotMatch(settingsApiText, /API default follows whatever API picks/);

    const settingsNoMuseText = visibleText(
      renderInApp(createElement(SettingsPage), {
        route: { kind: "settings" },
        threadProvider: { providerId: "muse", accountId: null },
        providers: [MUSE_UNAVAILABLE],
        providerAccounts: [],
      }),
    );
    assert.match(settingsNoMuseText, /What the active provider may do before asking you\./);
    assert.doesNotMatch(settingsNoMuseText, /What Muse may do before asking you\./);

    // 5. ApprovalPanel, QuestionPanel, and StalledNotice resolve Direct API account names & threadProvider fallback cleanly
    const apiSession: SessionSummary = {
      sessionId: "s-api",
      cwd: "/work/app",
      title: "API thread",
      titleSource: "user",
      turnCount: 1,
      modelId: "qwen",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-10-01T12:00:00.000Z",
      activityAt: "2026-10-01T12:00:10.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: null,
      providerId: "api",
      accountId: "api-1",
      live: null,
    };
    assert.equal(sessionProviderDisplayName(apiSession, "claude", [API_PROVIDER], [API_ACCOUNT]), "Ollama Local");
    assert.equal(sessionProviderDisplayName({ providerId: "api", accountId: null, modelId: null }, "claude", null, []), "Direct API");
    assert.equal(sessionProviderDisplayName(null, "claude", [CLAUDE_READY], []), "Claude Code");

    const approvalText = visibleText(
      renderInApp(
        createElement(ApprovalPanel, {
          primary: true,
          request: {
            approvalId: "a1",
            sessionId: "s-api",
            turnId: "t1",
            subject: { kind: "command", command: "npm test" },
            availableChoices: [{ choiceId: "allow_once", label: "Allow", decision: "approved", scope: "once" }],
            currentRequirementId: null,
          },
        }),
        { sessions: { "s-api": apiSession } },
      ),
    );
    assert.match(approvalText, /Ollama Local wants to/);
    assert.doesNotMatch(approvalText, /\bMuse\b|\bapi wants to/i);

    const questionText = visibleText(
      renderInApp(
        createElement(QuestionPanel, {
          keyboard: false,
          request: {
            userInputId: "q1",
            sessionId: "s-api",
            turnId: "t1",
            questions: [{ id: "k1", header: "Target", question: "Which env?", options: [], selection: { mode: "single" } }],
          },
        }),
        { sessions: { "s-api": apiSession } },
      ),
    );
    assert.doesNotMatch(questionText, /\bMuse\b/i);

    const stalledText = visibleText(
      renderInApp(
        createElement(StalledNotice, {
          busy: false,
          onRetry: () => {},
        }),
        { route: { kind: "thread", sessionId: "s-api" }, sessions: { "s-api": apiSession } },
      ),
    );
    assert.match(stalledText, /Ollama Local may still be working/);
    assert.doesNotMatch(stalledText, /\bMuse\b/i);
  });

  it("attributes controller.restartMuse() errors to active non-Muse provider and refreshes models on setThreadProvider", async () => {
    const modelCalls: Array<{ sessionId?: string; accountId?: string; providerId?: string }> = [];
    let currentThreadProvider: { providerId: "claude" | "codex"; accountId: string | null } = {
      providerId: "claude",
      accountId: null,
    };
    const client = {
      env: async () => LINUX_NO_MUSE_ENV,
      listProjects: async () => [],
      listSessions: async () => [],
      listModels: async (sessionId?: string, accountId?: string, providerId?: string) => {
        modelCalls.push({ sessionId, accountId, providerId });
        return [];
      },
      getThreadProvider: async () => currentThreadProvider,
      setThreadProvider: async (req: { providerId: "claude" | "codex"; accountId: string | null }) => {
        currentThreadProvider = req;
        return req;
      },
      restartHosts: async () => {
        throw new Error("host busy");
      },
      subscribe: () => () => {},
    } as unknown as AncillaClient;
    const platform: Platform = {
      loadPrefs: () => null,
      savePrefs: () => {},
      readHash: () => "#/settings",
      writeHash: () => {},
      onHashChange: () => () => {},
      now: () => Date.UTC(2026, 9, 1, 12, 0, 0),
      schedule: () => 0,
      cancel: () => {},
      focused: () => true,
    };
    const ctrl = new AncillaController(client, platform);
    try {
      ctrl.store.set((st) => ({
        ...st,
        env: LINUX_NO_MUSE_ENV,
        providers: [MUSE_UNAVAILABLE, CLAUDE_READY, CODEX_READY],
        threadProvider: { providerId: "claude", accountId: null },
        route: { kind: "settings" },
      }));
      const restarted = await ctrl.restartMuse();
      assert.equal(restarted, false);
      const lastToast = ctrl.store.get().toasts.at(-1);
      assert.equal(lastToast?.title, "Could not restart Claude Code");
      assert.doesNotMatch(`${lastToast?.title ?? ""} ${lastToast?.detail ?? ""}`, /\bmuse\b/i);

      await ctrl.setThreadProvider("codex", null);
      assert.ok(
        modelCalls.some((c) => c.providerId === "codex"),
        `expected setThreadProvider("codex", null) to trigger model refresh for codex, saw ${JSON.stringify(modelCalls)}`,
      );
      assert.equal(
        modelCalls.some((c) => !c.providerId || c.providerId === "muse"),
        false,
        `must not trigger a Muse default model fetch when museFound === false: ${JSON.stringify(modelCalls)}`,
      );
    } finally {
      ctrl.dispose();
    }
  });

  it("uses the configured endpoint name (or 'the active endpoint') instead of 'API' in settleModel and clearModelPref toasts", async () => {
    const client = {
      setSessionModel: async () => {},
      subscribe: () => () => {},
    } as unknown as AncillaClient;
    const platform: Platform = {
      loadPrefs: () => null,
      savePrefs: () => {},
      readHash: () => "#/t/s-api",
      writeHash: () => {},
      onHashChange: () => () => {},
      now: () => Date.UTC(2026, 9, 1, 12, 0, 0),
      schedule: () => 0,
      cancel: () => {},
      focused: () => true,
    };

    const apiSession: SessionSummary = {
      sessionId: "s-api",
      cwd: "/work/app",
      title: "API thread",
      titleSource: "user",
      turnCount: 1,
      modelId: "qwen",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-10-01T12:00:00.000Z",
      activityAt: "2026-10-01T12:00:10.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: null,
      providerId: "api",
      accountId: "api-1",
      live: null,
    };
    const qwenModel = {
      modelId: "qwen",
      displayLabel: "Qwen",
      description: null,
      isDefault: true,
      isActive: true,
      contextLimit: 32_768,
      outputLimit: 4_096,
      cost: null,
      contributor: false,
      supportsReasoning: false,
      efforts: null,
    };

    const ctrl = new AncillaController(client, platform);
    try {
      const apiNewThreadScope = { providerId: "api" as const, accountId: "api-1" };
      const apiThreadScope = { sessionId: "s-api", providerId: "api" as const, accountId: "api-1" };
      const unlinkedApiScope = { providerId: "api" as const };
      const initialFold = { ...emptyFold(), meta: { ...emptyFold().meta, modelId: "qwen" } };
      const museLeakModel = {
        ...qwenModel,
        modelId: "muse-spark-1.3",
        displayLabel: "Muse Spark 1.3",
      };

      ctrl.store.set((st) => {
        // Seed the default model under the REAL account-scoped key ("api:api-1"), just as New Thread / Settings does.
        const prefsWithNamed = { ...st.prefs, ...patchDefaultModelForScope(st.prefs, apiNewThreadScope, "qwen", false) };
        return {
          ...st,
          env: LINUX_NO_MUSE_ENV,
          providers: [MUSE_UNAVAILABLE, API_PROVIDER],
          providerAccounts: [API_ACCOUNT],
          threadProvider: { providerId: "api", accountId: "api-1" },
          route: { kind: "thread", sessionId: "s-api" },
          sessions: { "s-api": apiSession },
          threads: {
            "s-api": {
              fold: initialFold,
              load: "ready",
              error: null,
              truncated: false,
              readOnly: false,
              readOnlyReason: null,
              attachments: [],
              shellRuns: [],
              researchRuns: [],
              stalled: false,
            },
          },
          accountModels: { "thread:s-api": [qwenModel] },
          modelsStatus: { "thread:s-api": { status: "ready", error: null, loadedAt: Date.UTC(2026, 9, 1, 12, 0, 0), catalog: null } },
          prefs: prefsWithNamed,
        };
      });

      // 0. modelsScope() on a Direct API thread preserves accountId so prefs align with New Thread / Settings.
      assert.deepEqual(ctrl.modelsScope(), apiThreadScope);

      // 1. Unlisted model on a configured Direct API endpoint uses the endpoint name, never "API" or "Muse".
      assert.equal(await ctrl.setModel("qwen-custom-unlisted", { typed: true }), true);
      const unlistedToast = ctrl.store.get().toasts.at(-1);
      assert.equal(unlistedToast?.title, "Using qwen-custom-unlisted, which Ollama Local did not list");
      assert.equal(unlistedToast?.detail, "Ollama Local checks access when you send a prompt.");

      // Switching to a listed model on the API thread persists under "api:api-1" (not "api:default").
      assert.equal(await ctrl.setModel("qwen"), true);
      assert.equal(defaultModelForScope(ctrl.store.get().prefs, apiNewThreadScope).modelId, "qwen");
      assert.equal(defaultModelForScope(ctrl.store.get().prefs, unlinkedApiScope).modelId, null);

      // 2. clearModelPref on a configured Direct API thread clears the real "api:api-1" pref and names the endpoint.
      ctrl.clearModelPref();
      assert.equal(defaultModelForScope(ctrl.store.get().prefs, apiNewThreadScope).modelId, null);
      const clearNamedToast = ctrl.store.get().toasts.at(-1);
      assert.equal(clearNamedToast?.title, "New threads will use Ollama Local's default");
      assert.equal(clearNamedToast?.detail, "This thread stays on qwen.");

      // 3. A failed Direct API thread MUST NOT leak Muse's "default" model list; it only stands in with its own
      // provider/account cached list (`prov:api:api-1`) and attributes to the endpoint name even if providerAccounts is empty.
      ctrl.store.set((st) => ({
        ...st,
        providerAccounts: [],
        models: [museLeakModel],
        accountModels: { default: [museLeakModel] },
        modelsStatus: { "thread:s-api": { status: "error", error: "connection refused", loadedAt: null, catalog: null } },
      }));
      assert.deepEqual(
        modelsShown(ctrl.store.get(), apiThreadScope),
        { models: [], fallback: false },
        "failed non-Muse thread must never fall back to Muse's default model list",
      );

      ctrl.store.set((st) => ({
        ...st,
        accountModels: { default: [museLeakModel], "prov:api:api-1": [qwenModel] },
      }));
      assert.equal(await ctrl.setModel("qwen", { scope: { sessionId: "s-api", providerId: "api" } }), true);
      const standInToast = ctrl.store.get().toasts.at(-1);
      assert.equal(standInToast?.title, "Using qwen; Ollama Local has not confirmed it");
      assert.equal(standInToast?.detail, "Its model list did not load. Ollama Local checks access when you send a prompt.");

      // 4. Unlinked Direct API scope (no configured endpoint account) falls back to "the active endpoint" with proper casing.
      assert.equal(await ctrl.setModel("unlisted-no-account", { typed: true, scope: unlinkedApiScope }), true);
      const unlinkedUnlistedToast = ctrl.store.get().toasts.at(-1);
      assert.equal(unlinkedUnlistedToast?.title, "Using unlisted-no-account, which the active endpoint did not list");
      assert.equal(unlinkedUnlistedToast?.detail, "The active endpoint checks access when you send a prompt.");

      ctrl.store.set((st) => ({
        ...st,
        prefs: { ...st.prefs, ...patchDefaultModelForScope(st.prefs, unlinkedApiScope, "qwen", false) },
      }));
      ctrl.clearModelPref(unlinkedApiScope);
      const unlinkedClearToast = ctrl.store.get().toasts.at(-1);
      assert.equal(unlinkedClearToast?.title, "New threads will use the active endpoint's default");

      for (const t of ctrl.store.get().toasts) {
        assert.doesNotMatch(`${t.title} ${t.detail ?? ""}`, /\bAPI's default\b|\bwhich API did not list\b|\bAPI checks access\b|\bMuse\b/);
      }
    } finally {
      ctrl.dispose();
    }
  });

  it("uses endpoint names and non-Muse copy across modelMenu, scopeProviderLabel, ModelIdForm, and LAN locality checks", () => {
    const emptyNamedMenu = modelMenu(
      {
        models: [],
        accountModels: { "prov:api:api-1": [] },
        modelsStatus: { "prov:api:api-1": { status: "ready", error: null, loadedAt: 1, catalog: null } },
        accounts: null,
        providers: [API_PROVIDER],
        providerAccounts: [API_ACCOUNT],
      },
      { scope: { providerId: "api", accountId: "api-1" }, accountId: "api-1", current: null, pref: "custom-lan-model", plan: null, tried: true },
    );
    assert.equal(emptyNamedMenu.message, "Ollama Local listed no models. Refresh to ask again.");
    assert.equal(emptyNamedMenu.rows[0]?.label, "Ollama Local default");
    assert.equal(emptyNamedMenu.rows[0]?.description, "Ollama Local chooses the model");
    assert.equal(
      choiceDetail(emptyNamedMenu.rows[1]!),
      "Not in Ollama Local's list. Ollama Local checks access when you send a prompt.",
    );

    const unlinkedMenu = modelMenu(
      {
        models: [],
        accountModels: { "prov:api:default": [] },
        modelsStatus: { "prov:api:default": { status: "ready", error: null, loadedAt: 1, catalog: null } },
        accounts: null,
        providers: [API_PROVIDER],
      },
      { scope: { providerId: "api", accountId: null }, accountId: null, current: null, pref: "custom-model", plan: null, tried: true },
    );
    assert.equal(unlinkedMenu.message, "The active endpoint listed no models. Refresh to ask again.");
    assert.equal(unlinkedMenu.rows[0]?.label, "Endpoint default");
    assert.equal(unlinkedMenu.rows[0]?.description, "The active endpoint chooses the model");
    assert.equal(
      choiceDetail(unlinkedMenu.rows[1]!),
      "Not in the active endpoint's list. The active endpoint checks access when you send a prompt.",
    );

    // Failed API thread menu must not show Muse's default models or Muse fallback note.
    const museModel = {
      modelId: "muse-spark-1.3",
      displayLabel: "Muse Spark",
      description: null,
      isDefault: true,
      isActive: true,
      contextLimit: 100_000,
      outputLimit: 4_096,
      cost: null,
      contributor: false,
      supportsReasoning: true,
      efforts: null,
    };
    const failedApiThreadMenu = modelMenu(
      {
        models: [museModel],
        accountModels: { default: [museModel] },
        modelsStatus: { "thread:s-api": { status: "error", error: "connection refused", loadedAt: null, catalog: null } },
        accounts: null,
        providers: [API_PROVIDER],
      },
      { scope: { sessionId: "s-api", providerId: "api" }, accountId: "api-1", current: "qwen", pref: null, plan: null },
    );
    assert.equal(failedApiThreadMenu.fallback, false);
    assert.deepEqual(failedApiThreadMenu.models, []);

    // Shared EffortPicker / Composer label helper resolves named endpoints instead of "API".
    assert.equal(scopeProviderLabel("api", "api-1", [API_PROVIDER], []), "Ollama Local");
    assert.equal(scopeProviderLabel("api", "api-1", null, [API_ACCOUNT]), "Ollama Local");
    assert.equal(scopeProviderLabel("api", null, [API_PROVIDER], [API_ACCOUNT]), "the active endpoint");
    assert.equal(scopeProviderLabel("claude", null, null, null), "Claude");

    // ModelIdForm default placeholder must not leak a Meta Muse model id.
    const formHtml = renderToStaticMarkup(createElement(ModelIdForm, { onUse: async () => true }));
    assert.doesNotMatch(formHtml, /muse-/i);

    // UI endpoint locality classifier recognizes private LAN / .local while rejecting public domain spoofs.
    assert.equal(classifyEndpointLocality("http://127.0.0.1:11434/v1"), "local");
    assert.equal(classifyEndpointLocality("https://box.tail123.ts.net/api/mesh/v1"), "tailnet");
    assert.equal(classifyEndpointLocality("http://192.168.1.50:11434/v1"), "lan");
    assert.equal(classifyEndpointLocality("http://10.0.0.5:8000/v1"), "lan");
    assert.equal(classifyEndpointLocality("http://172.16.0.10:11434/v1"), "lan");
    assert.equal(classifyEndpointLocality("http://workstation.local:11434/v1"), "lan");
    assert.equal(isLocalOrPrivateEndpointUrl("http://192.168.1.50:11434/v1"), true);
    for (const cloudUrl of [
      "https://api.openai.com/v1",
      "http://172.15.0.1:11434/v1",
      "http://172.32.0.1:11434/v1",
      "https://10.evil.com/v1",
      "https://192.168.evil.com/v1",
      "https://172.16.evil.com/v1",
      "https://10.0.0.1.nip.io/v1",
      "http://.local:11434/v1",
    ]) {
      assert.equal(classifyEndpointLocality(cloudUrl), "cloud", cloudUrl);
      assert.equal(isLocalOrPrivateEndpointUrl(cloudUrl), false, cloudUrl);
    }
  });
});
