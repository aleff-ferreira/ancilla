import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ControllerProvider } from "../src/app/context.js";
import type { AncillaClient } from "../src/client.js";
import { NewThread } from "../src/components/home/Home.js";
import { ProviderLoginBody, ProvidersSettings } from "../src/components/settings/ProvidersSettings.js";
import { ModelPick } from "../src/components/settings/SettingsPage.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { defaultPrefs, initialState, Store, type AppState, type Prefs } from "../src/model/store.js";
import type {
  AccountLoginProgress,
  ModelCatalog,
  ModelOption,
  ProviderId,
  ProviderLoginResult,
  ProvidersCatalogView,
  ProviderView,
} from "../src/types.js";

function renderWithState<P extends object>(
  Component: ComponentType<P>,
  props: P,
  patch: Partial<AppState> = {},
  prefs: Partial<Prefs> = {},
): string {
  const base = initialState({
    ...defaultPrefs("2026-11-12T00:00:00.000Z"),
    ...prefs,
  });
  const store = new Store<AppState>({
    ...base,
    connection: "open",
    ...patch,
  });
  const controller = ({
    store,
    cancelProviderLogin: () => {},
    checkProviderLogin: async () => {},
    beginProviderLogin: async () => {},
    submitProviderLoginCode: async () => true,
    refreshModels: async () => {},
    openThread: () => {},
    navigate: () => {},
  } as unknown) as AncillaController;

  return renderToStaticMarkup(
    createElement(ControllerProvider, {
      controller,
      children: createElement(TooltipProvider, {
        children: createElement(Component, props),
      }),
    }),
  );
}

function makeClaudeProviderView(authenticated: boolean): ProviderView {
  return {
    id: "claude",
    displayName: "Claude Code",
    vendorName: "Anthropic",
    subscriptionSummary: "Claude Pro, Max, Team & Enterprise",
    binaryName: "claude",
    serveArgs: ["-p"],
    loginArgs: ["auth", "login"],
    installDocsUrl: "https://docs.anthropic.com",
    usageDashboardUrl: "https://claude.ai/settings/usage",
    capabilities: {
      transport: "claude-stream-json",
      authKind: "cli-oauth",
      supportsResume: true,
      supportsFork: true,
      supportsCompact: true,
      supportsSteer: false,
      supportsReasoningEffort: true,
      supportsApprovalModes: ["onRequest", "allowAll"],
      supportsInteractiveQuestions: true,
      supportsSkills: true,
      supportsGoals: false,
      supportsSubagents: true,
      supportsOutputPaging: false,
      supportsImageAttachments: true,
      supportsNativeWebSearch: true,
      quotaSupport: "tier-only",
    },
    binary: {
      providerId: "claude",
      available: true,
      runtime: "wsl",
      binaryPath: "/home/aleff/.local/bin/claude",
      distro: "ubuntu",
      version: "2.1.310",
    },
    ambientKeyOverrides: [],
    defaultAuth: authenticated
      ? { state: "authenticated", summary: "Signed in (Max)", email: "user@example.com", planTier: "Max", authMethod: "oauth" }
      : { state: "unauthenticated", summary: null, email: null, planTier: null, authMethod: "oauth" },
    accounts: [],
  };
}

describe("ProviderLoginModal & CLI provider sign-in controller flow", () => {
  it("renders untruncated Claude OAuth URL, authorization code input form, and never renders a bogus 'true' code badge", () => {
    const fullUrl =
      "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&state=xyz_123";
    const html = renderWithState(ProviderLoginBody, {}, {
      providers: [makeClaudeProviderView(false)],
      providerLogin: {
        providerId: "claude",
        accountId: null,
        status: "waiting",
        url: fullUrl,
        code: null,
        needsCodeInput: true,
        loginId: "login-1",
        terminalCommand: "/home/aleff/.local/bin/claude auth login",
      },
    });

    assert.ok(html.includes("Authorization code from browser"));
    assert.ok(html.includes("Complete sign-in"));
    assert.ok(html.includes("client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e"));
    assert.ok(!html.includes(">true</code>"), "must never display ?code=true query flag as a verification code");
  });

  it("renders Try again button when provider login enters error state", () => {
    const html = renderWithState(ProviderLoginBody, {}, {
      providers: [makeClaudeProviderView(false)],
      providerLogin: {
        providerId: "claude",
        accountId: null,
        status: "error",
        url: null,
        code: null,
        loginId: "login-err",
        message: "OAuth error: Invalid or expired authorization code.",
      },
    });
    assert.ok(html.includes("OAuth error: Invalid or expired authorization code."));
    assert.ok(html.includes("Try again"));
  });

  it("submits pasted authorization code via controller, transitions to done, and force-refreshes live provider models", async () => {
    let authed = false;
    const submittedCodes: { providerId: ProviderId; loginId: string; code: string; accountId?: string | null }[] = [];
    const catalogCalls: { providerId?: ProviderId | null; refresh?: boolean }[] = [];

    const liveClaudeModels: ModelOption[] = [
      {
        modelId: "opus",
        displayLabel: "Opus",
        description: "Opus 5.5 · Best for everyday, complex tasks",
        isDefault: true,
        isActive: true,
        contextLimit: 200_000,
        outputLimit: null,
        cost: null,
        contributor: false,
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        modelId: "fable[1m]",
        displayLabel: "Fable",
        description: "Fable 5.1 · Most capable for your hardest tasks",
        isDefault: false,
        isActive: false,
        contextLimit: 1_000_000,
        outputLimit: null,
        cost: null,
        contributor: false,
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ];

    const platform: Platform = {
      loadPrefs: () => null,
      savePrefs: () => {},
      readHash: () => "",
      writeHash: () => {},
      onHashChange: () => () => {},
      now: () => Date.now(),
      schedule: (fn) => setTimeout(fn, 50),
      cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      focused: () => true,
    };

    const client = ({
      listProviders: async (): Promise<ProvidersCatalogView> => ({
        providers: [makeClaudeProviderView(authed)],
        accounts: [],
        ambientKeyOverrides: {},
        remoteDeployment: false,
        license: "AGPL-3.0-only",
        sourceOfferUrl: "https://github.com/aleff-ferreira/ancilla",
      }),
      planUsage: async () => ({
        usage: null,
        accountId: null,
        saved: false,
        savedAccounts: [],
        byAccount: {},
        accounts: [],
        providerQuotas: [],
      }),
      loginProvider: async (): Promise<ProviderLoginResult> => ({
        status: "waiting",
        url: "https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=st1",
        code: null,
        needsCodeInput: true,
        loginId: "login-claude-1",
        terminalCommand: "claude auth login",
      }),
      submitProviderLoginCode: async (
        providerId: ProviderId,
        loginId: string,
        code: string,
        accountId?: string | null,
      ): Promise<AccountLoginProgress> => {
        submittedCodes.push({ providerId, loginId, code, accountId });
        authed = true;
        return { status: "done" };
      },
      listModelCatalog: async (
        _sessionId?: string,
        _accountId?: string | null,
        providerId?: ProviderId | null,
        options?: { refresh?: boolean },
      ): Promise<ModelCatalog> => {
        catalogCalls.push({ providerId, refresh: options?.refresh });
        return {
          models: authed && providerId === "claude" ? liveClaudeModels : [],
          source: authed ? "providerCatalog" : "bundledCatalog",
          providerId: providerId ?? "muse",
          profileId: "default",
          hostVersion: "2.1.310",
        };
      },
      listModels: async () => liveClaudeModels,
    } as unknown) as AncillaClient;

    const controller = new AncillaController(client, platform);
    try {
      await controller.beginProviderLogin("claude", null);
      assert.equal(controller.store.get().providerLogin?.status, "waiting");
      assert.equal(controller.store.get().providerLogin?.needsCodeInput, true);

      const ok = await controller.submitProviderLoginCode("  my_oauth_code#st1  ");
      assert.equal(ok, true);
      assert.deepEqual(submittedCodes, [
        { providerId: "claude", loginId: "login-claude-1", code: "my_oauth_code#st1", accountId: null },
      ]);
      assert.equal(controller.store.get().providerLogin?.status, "done");

      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        catalogCalls.some((c) => c.providerId === "claude" && c.refresh === true),
        "must force-refresh Claude's live model catalog upon login completion",
      );
      assert.deepEqual(
        (controller.store.get().accountModels["prov:claude:default"] ?? []).map((m) => m.modelId),
        ["opus", "fable[1m]"],
      );
    } finally {
      controller.dispose();
    }
  });
});

describe("ModelPick one-click sign-in, Home provider card scoping, and uncached pre-login Claude catalog", () => {
  it("renders a one-click Sign in to Claude Code button inside ModelPick when Claude is unauthenticated", () => {
    const html = renderWithState(
      ModelPick,
      {
        value: null,
        onChange: () => {},
        full: true,
        scope: { providerId: "claude", accountId: null },
      },
      {
        providers: [makeClaudeProviderView(false)],
        accountModels: { "prov:claude:default": [] },
        modelsStatus: {
          "prov:claude:default": {
            status: "ready",
            error: null,
            loadedAt: 1000,
            catalog: { source: "bundledCatalog", providerId: "claude", profileId: "default", hostVersion: "2.1.310" },
          },
        },
      },
    );
    assert.ok(html.includes("Sign in to Claude Code"));
  });

  it("hides Meta Muse sign-in banner on NewThread when project defaultProviderId is Claude or Codex", () => {
    const html = renderWithState(
      NewThread,
      { cwd: "/work/app" },
      {
        defaultLogin: { hasLogin: false, email: null },
        metaApiKeyInherited: false,
        projects: [
          {
            cwd: "/work/app",
            displayName: "app",
            pinned: false,
            activityAt: "2026-11-12T00:00:00.000Z",
            folders: [{ cwd: "/work/app", displayName: "app" }],
            defaultProviderId: "claude",
            defaultAccountId: null,
          },
        ],
        providers: [makeClaudeProviderView(true)],
      },
    );
    assert.ok(!html.includes("Sign in with Meta"), "Muse onboarding card must not appear when project uses Claude Code");
  });
});

function makeGeminiProviderView(opts: { available: boolean; authenticated?: boolean; autoProvision?: boolean }): ProviderView {
  return {
    id: "gemini",
    displayName: "Gemini CLI",
    vendorName: "Google",
    subscriptionSummary: "Google AI Pro, AI Ultra & Gemini Code Assist",
    binaryName: "gemini",
    serveArgs: ["--acp"],
    loginArgs: null,
    installDocsUrl: "https://github.com/google-gemini/gemini-cli",
    usageDashboardUrl: "https://one.google.com/ai",
    autoProvision: opts.autoProvision ?? true,
    supportsInAppLogin: true,
    capabilities: {
      transport: "acp",
      authKind: "cli-oauth",
      supportsResume: true,
      supportsFork: true,
      supportsCompact: false,
      supportsSteer: false,
      supportsReasoningEffort: true,
      supportsApprovalModes: ["allowAll", "onRequest", "promptUnmatched"],
      supportsInteractiveQuestions: false,
      supportsSkills: false,
      supportsGoals: false,
      supportsSubagents: false,
      supportsOutputPaging: true,
      supportsImageAttachments: true,
      supportsNativeWebSearch: true,
      quotaSupport: "tier-only",
    },
    binary: {
      providerId: "gemini",
      available: opts.available,
      runtime: "posix",
      binaryPath: opts.available ? "/home/user/.ancilla/provider-clis/gemini/bin/gemini" : null,
      distro: null,
      version: opts.available ? "0.73.0" : null,
      managed: opts.available,
    },
    ambientKeyOverrides: [],
    defaultAuth: opts.authenticated
      ? { state: "authenticated", summary: "Signed in with Google", email: null, planTier: null, authMethod: "oauth-personal" }
      : { state: "unauthenticated", summary: "Sign in with Google", email: null, planTier: null, authMethod: null },
    accounts: [],
  };
}

describe("Zero-friction Google AI Ultra / auto-provision provider UX", () => {
  it("renders Connect and Ready to connect instead of Not installed / Install CLI when autoProvision is true", () => {
    const html = renderWithState(ProvidersSettings, {}, {
      providers: [makeGeminiProviderView({ available: false, autoProvision: true })],
    });
    assert.ok(html.includes("Gemini CLI"));
    assert.ok(html.includes("Google AI Pro, AI Ultra"));
    assert.ok(html.includes("Ready to connect"));
    assert.ok(html.includes("Connect"));
    assert.ok(!html.includes("Not installed"), "must never show Not installed for auto-provisionable providers");
    assert.ok(!html.includes("Install CLI"), "must never dump users to Install CLI external links");
    assert.ok(!html.includes("github.com/google-gemini/gemini-cli"), "must not render GitHub install link");
  });

  it("renders calm preparing state, browser-to-code fallback button, and hides terminal command during OAuth waiting", () => {
    const preparingHtml = renderWithState(ProviderLoginBody, {}, {
      providers: [makeGeminiProviderView({ available: false })],
      providerLogin: {
        providerId: "gemini",
        accountId: null,
        status: "preparing",
        url: null,
        code: null,
        loginId: "gem-prep-1",
        message: "Downloading official Gemini CLI…",
      },
    });
    assert.ok(preparingHtml.includes("Downloading official Gemini CLI…"));
    assert.ok(preparingHtml.includes("automatically in the background"));
    assert.ok(preparingHtml.includes("Cancel"));

    const browserOpenHtml = renderWithState(ProviderLoginBody, {}, {
      providers: [makeGeminiProviderView({ available: true })],
      providerLogin: {
        providerId: "gemini",
        accountId: null,
        status: "waiting",
        url: null,
        code: null,
        canSwitchToCodeFlow: true,
        loginId: "gem-wait-1",
        terminalCommand: "gemini",
        message: "Sign-in opened in your browser.",
      },
    });
    assert.ok(browserOpenHtml.includes("Use link &amp; code instead"));
    assert.ok(!browserOpenHtml.includes("Terminal sign-in command"));
  });

  it("renders one-click Sign in to Gemini CLI in ModelPick even when loginArgs is null", () => {
    const html = renderWithState(
      ModelPick,
      {
        value: null,
        onChange: () => {},
        full: true,
        scope: { providerId: "gemini", accountId: null },
      },
      {
        providers: [makeGeminiProviderView({ available: true, authenticated: false })],
        accountModels: { "prov:gemini:default": [] },
        modelsStatus: {
          "prov:gemini:default": {
            status: "ready",
            error: null,
            loadedAt: 1000,
            catalog: { source: "bundledCatalog", providerId: "gemini", profileId: "default", hostVersion: "0.73.0" },
          },
        },
      },
    );
    assert.ok(html.includes("Sign in to Gemini CLI"));
  });

  it("polls preparing -> waiting -> retry URL update -> done seamlessly in AncillaController", async () => {
    let pollStep = 0;
    let authed = false;
    const url1 = "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=s1";
    const url2 = "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=s2";

    const platform: Platform = {
      loadPrefs: () => null,
      savePrefs: () => {},
      readHash: () => "",
      writeHash: () => {},
      onHashChange: () => () => {},
      now: () => Date.now(),
      schedule: (fn) => setTimeout(fn, 15),
      cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      focused: () => true,
    };

    const client = ({
      listProviders: async (): Promise<ProvidersCatalogView> => ({
        providers: [makeGeminiProviderView({ available: pollStep >= 1, authenticated: authed })],
        accounts: [],
        ambientKeyOverrides: {},
        remoteDeployment: false,
        license: "AGPL-3.0-only",
        sourceOfferUrl: "https://github.com/aleff-ferreira/ancilla",
      }),
      planUsage: async () => ({
        usage: null,
        accountId: null,
        saved: false,
        savedAccounts: [],
        byAccount: {},
        accounts: [],
        providerQuotas: [],
      }),
      loginProvider: async (): Promise<ProviderLoginResult> => ({
        status: "preparing",
        url: null,
        code: null,
        needsCodeInput: false,
        loginId: "gem-auto-1",
        terminalCommand: "",
        message: "Setting up Gemini CLI automatically…",
      }),
      providerLoginProgress: async (): Promise<AccountLoginProgress> => {
        pollStep += 1;
        return {
          status: "waiting",
          url: url1,
          code: null,
          needsCodeInput: true,
        };
      },
      submitProviderLoginCode: async (_p: ProviderId, _id: string, code: string): Promise<AccountLoginProgress> => {
        if (code === "bad") {
          return { status: "waiting", url: url2, needsCodeInput: true, message: "Invalid code." };
        }
        authed = true;
        return { status: "done" };
      },
      listModelCatalog: async (): Promise<ModelCatalog> => ({
        models: authed
          ? [{
              modelId: "gemini-2.5-pro",
              displayLabel: "Gemini 2.5 Pro",
              description: "Flagship",
              isDefault: true,
              isActive: true,
              contextLimit: 1_000_000,
              outputLimit: null,
              cost: null,
              contributor: false,
              efforts: [],
            }]
          : [],
        source: authed ? "providerCatalog" : "bundledCatalog",
        providerId: "gemini",
        profileId: "default",
        hostVersion: "0.73.0",
      }),
      listModels: async () => [],
    } as unknown) as AncillaClient;

    const controller = new AncillaController(client, platform);
    try {
      await controller.beginProviderLogin("gemini", null);
      assert.equal(controller.store.get().providerLogin?.status, "preparing");

      await new Promise((r) => setTimeout(r, 60));
      assert.equal(controller.store.get().providerLogin?.status, "waiting");
      assert.equal(controller.store.get().providerLogin?.url, url1);
      assert.equal(controller.store.get().providerLogin?.needsCodeInput, true);

      const firstSubmit = await controller.submitProviderLoginCode("bad");
      assert.equal(firstSubmit, false);
      assert.equal(controller.store.get().providerLogin?.url, url2, "must update modal link to fresh Google retry URL");
      assert.equal(controller.store.get().providerLogin?.message, "Invalid code.");

      const secondSubmit = await controller.submitProviderLoginCode("valid_code");
      assert.equal(secondSubmit, true);
      assert.equal(controller.store.get().providerLogin?.status, "done");
    } finally {
      controller.dispose();
    }
  });

  it("clears stale browser-opened message on code-flow fallback poll and confirms interactive sign-in via checkProviderLogin", async () => {
    let authed = false;
    let pollCount = 0;
    const platform: Platform = {
      loadPrefs: () => null,
      savePrefs: () => {},
      readHash: () => "",
      writeHash: () => {},
      onHashChange: () => () => {},
      now: () => Date.now(),
      schedule: (fn) => setTimeout(fn, 15),
      cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      focused: () => true,
    };

    const client = ({
      listProviders: async (): Promise<ProvidersCatalogView> => ({
        providers: [makeGeminiProviderView({ available: true, authenticated: authed })],
        accounts: [],
        ambientKeyOverrides: {},
        remoteDeployment: false,
        license: "AGPL-3.0-only",
        sourceOfferUrl: "https://github.com/aleff-ferreira/ancilla",
      }),
      planUsage: async () => ({
        usage: null,
        accountId: null,
        saved: false,
        savedAccounts: [],
        byAccount: {},
        accounts: [],
        providerQuotas: [],
      }),
      loginProvider: async (): Promise<ProviderLoginResult> => ({
        status: "waiting",
        url: null,
        code: null,
        canSwitchToCodeFlow: true,
        loginId: "gem-browser-1",
        terminalCommand: "gemini",
        message: "Sign-in opened in your browser.",
      }),
      providerLoginProgress: async (): Promise<AccountLoginProgress> => {
        pollCount += 1;
        return {
          status: "waiting",
          url: "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=fb",
          code: null,
          needsCodeInput: true,
          canSwitchToCodeFlow: false,
        };
      },
      listModelCatalog: async (): Promise<ModelCatalog> => ({
        models: [],
        source: "bundledCatalog",
        providerId: "gemini",
        profileId: "default",
        hostVersion: "0.73.0",
      }),
      listModels: async () => [],
    } as unknown) as AncillaClient;

    const controller = new AncillaController(client, platform);
    try {
      await controller.beginProviderLogin("gemini", null);
      assert.equal(controller.store.get().providerLogin?.message, "Sign-in opened in your browser.");

      await new Promise((r) => setTimeout(r, 45));
      assert.ok(pollCount >= 1);
      assert.equal(controller.store.get().providerLogin?.needsCodeInput, true);
      assert.equal(
        controller.store.get().providerLogin?.message,
        undefined,
        "stale browser-opened message must be cleared when server switches to code flow",
      );

      // Verify checkProviderLogin works on status === 'interactive' even when loginId & providerLoginProgress exist.
      controller.store.set((s) => ({
        ...s,
        providerLogin: {
          providerId: "gemini",
          accountId: null,
          status: "interactive",
          url: null,
          code: null,
          loginId: "interactive-1",
          terminalCommand: "gemini",
        },
      }));
      authed = true;
      await controller.checkProviderLogin();
      assert.equal(controller.store.get().providerLogin?.status, "done");
    } finally {
      controller.dispose();
    }
  });
});
