import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ControllerProvider } from "../src/app/context.js";
import { FrameProvider, type WindowFrame } from "../src/app/frame.js";
import type { AncillaClient } from "../src/client.js";
import { BrowserPanel } from "../src/components/browser/BrowserPanel.js";
import { compactAccountTriggerLabel, Composer } from "../src/components/composer/Composer.js";
import { ActivityDrawer, type ActivityDrawerProps } from "../src/components/crew/ActivityDrawer.js";
import { ThreadView } from "../src/components/thread/ThreadView.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { emptyFold } from "../src/model/fold.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import type { ProjectView, ProviderAccountView, ProviderView, SessionSummary } from "../src/types.js";

const MOCK_FRAME: WindowFrame = {
  minimize: () => {},
  toggleMaximize: () => {},
  close: () => {},
  startDragging: () => {},
  isMaximized: async () => false,
  onResized: () => () => {},
};

const API_ACCOUNT: ProviderAccountView = {
  id: "api-openai-main",
  providerId: "api",
  name: "OpenAI Key",
  runtimeOverride: null,
  binaryPath: null,
  customArgs: [],
  apiKind: "openai",
  apiBaseUrl: "https://api.openai.com/v1",
  hasApiKey: true,
  stripAmbientKeys: true,
  defaultModelId: "gpt-5.4",
  customModels: ["gpt-5.3-codex", "o3"],
  lastUsedAt: null,
  createdAt: "2026-11-25T00:00:00.000Z",
};

const API_PROVIDER: ProviderView = {
  id: "api",
  displayName: "Direct API & Local",
  vendorName: "Custom",
  subscriptionSummary: "Bring your own API key",
  binaryName: null,
  serveArgs: [],
  loginArgs: [],
  installDocsUrl: null,
  usageDashboardUrl: null,
  capabilities: {
    transport: "http-api",
    authKind: "api-key",
    supportsResume: true,
    supportsFork: true,
    supportsCompact: true,
    supportsSteer: false,
    supportsReasoningEffort: false,
    supportsApprovalModes: ["onRequest", "allowAll"],
    supportsInteractiveQuestions: false,
    supportsSkills: false,
    supportsGoals: false,
    supportsSubagents: false,
    supportsOutputPaging: false,
    supportsImageAttachments: true,
    supportsNativeWebSearch: false,
    quotaSupport: "none",
  },
  binary: {
    providerId: "api",
    available: true,
    runtime: "builtin",
    binaryPath: null,
    distro: null,
    version: "built-in",
  },
  ambientKeyOverrides: [],
  defaultAuth: { state: "ready", summary: "API key configured", email: null, planTier: null, authMethod: "api-key" },
  accounts: [API_ACCOUNT],
};

function makePlatform(): Platform {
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

describe("post-0.33.0 UI regressions: BrowserPanel caption safety, ActivityDrawer spacer, and thread API key switching", () => {
  it("contains BrowserPanel strictly inside ThreadView body and wraps narrow overlay mode with a backdrop scrim", () => {
    const session: SessionSummary = {
      sessionId: "s-browser",
      cwd: "/work/amazonia_river",
      title: "Task: Realistic trees",
      titleSource: "user",
      turnCount: 2,
      modelId: "muse-spark-1.3",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-11-25T00:00:00.000Z",
      activityAt: "2026-11-25T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      accountId: null,
      live: null,
    };

    const dockedPrefs = {
      ...defaultPrefs("2026-11-25T00:00:00.000Z"),
      sidePanel: "browser" as const,
      sidebarWidth: 655,
      crewWidth: 420,
    };
    const dockedStore = new Store<AppState>({
      ...initialState(dockedPrefs),
      connection: "open",
      sessions: { "s-browser": session },
      threads: {
        "s-browser": {
          load: "ready",
          error: null,
          readOnly: false,
          readOnlyReason: null,
          truncated: false,
          fold: emptyFold(),
          attachments: [],
          shellRuns: [],
          researchRuns: [],
          stalled: false,
        },
      },
    });
    const fakeCtrl = ({
      store: dockedStore,
      browserSocketUrl: () => null,
      prepareBrowserSocket: () => {},
      hasBrowserHttp: false,
      toggleBrowserPanel: () => {},
      setPicker: () => {},
      closePicker: () => {},
      refreshModels: async () => {},
      listSkills: async () => {},
    } as unknown) as AncillaController;

    const dockedMarkup = renderToStaticMarkup(
      createElement(FrameProvider, {
        frame: MOCK_FRAME,
        children: createElement(ControllerProvider, {
          controller: fakeCtrl,
          children: createElement(TooltipProvider, {
            children: createElement(ThreadView, { sessionId: "s-browser" }),
          }),
        }),
      }),
    );
    assert.match(dockedMarkup, /class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"/);
    assert.equal(dockedMarkup.includes("data-overlay="), false, "785px room should dock BrowserPanel side-by-side without overlaying transcript");
    assert.match(dockedMarkup, /id="browser-panel"[^>]*style="width:385px"/);

    const narrowPrefs = { ...dockedPrefs, sidebarWidth: 840 };
    const narrowStore = new Store<AppState>({ ...dockedStore.get(), prefs: narrowPrefs });
    const narrowCtrl = ({ ...fakeCtrl, store: narrowStore } as unknown) as AncillaController;
    const overlayMarkup = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: narrowCtrl,
        children: createElement(TooltipProvider, {
          children: createElement(BrowserPanel),
        }),
      }),
    );
    assert.match(overlayMarkup, /data-overlay=""/);
    assert.match(overlayMarkup, /style="width:600px"/, "overlay backdrop scrim spans the available room below ThreadHeader");
  });

  it("reserves CaptionSpacer width in ActivityDrawer header when desktop WindowFrame is active", () => {
    const props: ActivityDrawerProps = {
      open: true,
      view: {
        needsYou: [],
        working: [],
        finishedToday: [],
        stopAll: null,
        foot: "",
        empty: true,
        note: null,
      },
      filter: "all",
      now: 1_700_000_000_000,
      onFilter: () => {},
      onOpen: () => {},
      onStop: () => {},
      onStopAll: () => {},
      onClose: () => {},
    };
    const framedHtml = renderToStaticMarkup(
      createElement(FrameProvider, {
        frame: MOCK_FRAME,
        children: createElement(ActivityDrawer, props),
      }),
    );
    assert.match(framedHtml, /w-\[138px\]/, "ActivityDrawer header must include CaptionSpacer so Close clears Windows caption controls");
  });

  it("renders AccountPicker on an open thread when Direct API keys exist and switches the session via setSessionAccount", async () => {
    const project: ProjectView = {
      cwd: "/work/app",
      displayName: "app",
      pinned: false,
      activityAt: "2026-11-25T00:00:00.000Z",
      defaultAccountId: null,
      folders: [{ cwd: "/work/app", displayName: "app" }],
    };
    const session: SessionSummary = {
      sessionId: "s-stuck",
      cwd: "/work/app",
      title: "assimilate the codebase",
      titleSource: "auto",
      turnCount: 1,
      modelId: "gpt-6.2-astra",
      providerId: "muse",
      accountId: null,
      origin: "ancilla",
      archived: false,
      createdAt: "2026-11-25T00:00:00.000Z",
      activityAt: "2026-11-25T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      live: null,
    };

    let patchedDelta: Record<string, unknown> | null = null;
    let projectDefaultArgs: { cwd: string; accountId: string | null; providerId?: string } | null = null;
    const stubClient = ({
      probeEnvironment: async () => ({
        platform: "win32",
        runtime: "wsl",
        wslAvailable: true,
        defaultDistro: "Ubuntu",
        museFound: true,
        musePath: "muse",
        version: "1.4.15",
        persistent: true,
      }),
      listProjects: async () => [project],
      listSessions: async () => [session],
      listAccounts: async () => [],
      accountsHealth: async () => ({ metaApiKeyInherited: false }),
      getTitleSettings: async () => ({ enabled: true, modelId: null }),
      getSandboxSettings: async () => ({ disabled: false }),
      getYoloSettings: async () => ({ enabled: false }),
      getResearchSettings: async () => ({ enabled: true, config: {} as never }),
      listModels: async () => [],
      listModelCatalog: async (_sid?: string, _aid?: string | null, providerId?: string | null) => ({
        models: [
          {
            modelId: "gpt-5.4",
            displayLabel: "gpt-5.4",
            description: null,
            isDefault: true,
            isActive: true,
            contextLimit: 128000,
            outputLimit: 16384,
            cost: null,
            contributor: false,
          },
        ],
        source: "providerCatalog",
        providerId: providerId ?? "api",
        profileId: null,
        hostVersion: "built-in",
      }),
      listSkills: async () => ({ skills: [], error: null }),
      discover: async () => {},
      planUsage: async () => ({ scopes: [] } as never),
      listProviders: async () => ({
        providers: [API_PROVIDER],
        accounts: [API_ACCOUNT],
        ambientKeyOverrides: {},
        remoteDeployment: false,
        license: "AGPL-3.0-only",
        sourceOfferUrl: "https://github.com/aleff-ferreira/ancilla",
      }),
      setProjectDefaultAccount: async (cwd: string, accountId: string | null, providerId?: string) => {
        projectDefaultArgs = { cwd, accountId, providerId };
      },
      updateSession: async (_id: string, delta: Record<string, unknown>) => {
        patchedDelta = delta;
        return {
          ...session,
          providerId: (delta["providerId"] ?? session.providerId) as SessionSummary["providerId"],
          accountId: delta["accountId"] !== undefined ? (delta["accountId"] as string | null) : session.accountId,
          modelId: "gpt-5.4",
        };
      },
      subscribe: () => () => {},
    } as unknown) as AncillaClient;

    const ctrl = new AncillaController(stubClient, makePlatform());
    await (ctrl as unknown as { refresh(): Promise<void> }).refresh();
    await ctrl.loadProviders(true);

    const composerHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: ctrl,
        children: createElement(TooltipProvider, {
          children: createElement(Composer, {
            sessionId: "s-stuck",
            cwd: "/work/app",
            running: false,
            readOnly: false,
            variant: "thread",
          }),
        }),
      }),
    );
    assert.match(composerHtml, /aria-label="Account: Meta Muse"/);

    await ctrl.setSessionAccount("s-stuck", "api-openai-main", "api");
    assert.deepEqual(patchedDelta, { providerId: "api", accountId: "api-openai-main" });
    assert.equal(projectDefaultArgs, null, "the thread switch keeps the project default");
    const updated = ctrl.store.get().sessions["s-stuck"];
    assert.equal(updated?.providerId, "api");
    assert.equal(updated?.accountId, "api-openai-main");
    assert.equal(updated?.modelId, "gpt-5.4");

    assert.equal(
      compactAccountTriggerLabel("api", "API · calderon-workstation (2× RTX 4090)", "calderon-workstation (2× RTX 4090)"),
      "calderon-workstation",
    );
    assert.match(composerHtml, /flex-wrap items-center/, "Composer toolbar must wrap gracefully instead of crushing controls");
    assert.match(composerHtml, /shrink-0 items-center gap-1\.5 rounded-lg border px-2 text-xs font-medium whitespace-nowrap/, "ToolbarTrigger must not compress to 1-letter stubs");
    ctrl.dispose();
  });
});
