import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import { About } from "../src/components/settings/About.js";
import { ProvidersSettings } from "../src/components/settings/ProvidersSettings.js";
import { ThreadRow } from "../src/components/sidebar/Sidebar.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { ProviderQuotasSection, UsagePage } from "../src/components/usage/UsagePage.js";
import { PlanPill } from "../src/components/usage/PlanMeter.js";
import { costCell } from "../src/components/crew/KpiStrip.js";
import type { RunVM } from "../src/model/crew.js";
import {
  isLocalSession,
  mergeProviderQuotas,
  providerQuotaView,
  sessionLocalFlag,
  shouldPrioritizeProviderQuotas,
  sortProviderQuotas,
  startPlanSync,
} from "../src/model/plan.js";
import { sessionUsage, turnCost, turnsCost } from "../src/model/usage.js";
import {
  PROVIDER_NO_MODEL_REASON,
  SUBAGENT_CAPTION,
  costNotes,
  goalCostTip,
  goalCostValue,
  subagentCaption,
  turnCostTip,
  unpricedWhy,
} from "../src/model/usage-labels.js";
import { emptyFold } from "../src/model/fold.js";
import type { AncillaController } from "../src/model/controller.js";
import { parseModelList } from "../src/client.js";
import { slashMenuOver } from "../src/components/composer/Composer.js";
import {
  MODEL_COPY,
  isModelId,
  literalModelId,
  modelIdError,
  modelMenu,
  modelsKey,
  modelsShown,
  providerBadgeName,
} from "../src/model/models.js";
import { slashCommands } from "../src/model/slash.js";
import {
  GENERIC_NO_PRICE_REASON,
  inferModelVendor,
  isLocalModel,
  listedPrice,
  noPriceReasonFor,
  noPriceReasonForProviders,
  publishedModelIds,
} from "../src/model/pricing.js";
import { threadStatus } from "../src/model/status.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import type { ProviderCapabilities, ProviderQuotaView, ProviderView, SessionSummary } from "../src/types.js";

const CAPS: ProviderCapabilities = {
  transport: "codex-app-server",
  authKind: "cli-oauth",
  supportsResume: true,
  supportsFork: true,
  supportsCompact: true,
  supportsSteer: true,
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

function renderInApp(element: ReactElement, extra: Partial<AppState> = {}): string {
  const store = new Store<AppState>({
    ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
    connection: "open",
    ...extra,
  });
  const controller = {
    store,
    loadProviders: async () => {},
    loadAccounts: async () => {},
    openThread: () => {},
  } as unknown as AncillaController;
  return renderToStaticMarkup(
    createElement(ControllerProvider, {
      controller,
      children: createElement(TooltipProvider, { children: element }),
    }),
  );
}

function text(markup: string): string {
  return markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

describe("multi-provider model scoping and pricing", () => {
  it("scopes model caches by provider and account while preserving Muse keys", () => {
    assert.equal(modelsKey({}), "default");
    assert.equal(modelsKey({ providerId: "muse", accountId: "work" }), "acct:work");
    assert.equal(modelsKey({ providerId: "codex", accountId: null }), "prov:codex:default");
    assert.equal(modelsKey({ providerId: "claude", accountId: "claude-work" }), "prov:claude:claude-work");
    assert.equal(modelsKey({ sessionId: "s42", providerId: "gemini" }), "thread:s42");
  });

  it("uses Muse fallback only for Muse accounts and never substitutes Muse models into non-Muse scopes", () => {
    const museModel = {
      modelId: "muse-spark-1.3",
      displayLabel: "Muse Spark 1.3",
      description: null,
      isDefault: true,
      isActive: false,
      contextLimit: 200_000,
      outputLimit: null,
      cost: null,
      contributor: false,
    };
    const state = {
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      models: [museModel],
      modelsStatus: {
        "acct:work": { status: "error" as const, error: "offline", loadedAt: null, catalog: null },
        "prov:codex:default": { status: "error" as const, error: "offline", loadedAt: null, catalog: null },
      },
    };
    const museFallback = modelsShown(state, { providerId: "muse", accountId: "work" });
    assert.equal(museFallback.fallback, true);
    assert.ok(museFallback.models.some((m) => m.modelId === "muse-spark-1.3"));

    const codexEmpty = modelsShown(state, { providerId: "codex" });
    assert.equal(codexEmpty.fallback, false);
    assert.equal(codexEmpty.models.length, 0);
  });

  it("formats provider badge names cleanly", () => {
    assert.equal(providerBadgeName("codex"), "Codex");
    assert.equal(providerBadgeName("claude"), "Claude");
    assert.equal(providerBadgeName("gemini"), "Gemini");
    assert.equal(providerBadgeName("copilot"), "Copilot");
    assert.equal(providerBadgeName("api"), "API");
    assert.equal(providerBadgeName("acp:aider"), "aider");
  });

  it("prices common OpenAI, Anthropic, and Google models without polluting publishedModelIds()", () => {
    const museIds = publishedModelIds();
    assert.ok(museIds.includes("muse-spark-1.3"));
    assert.ok(!museIds.some((id) => id.startsWith("claude") || id.startsWith("gpt-") || id.startsWith("gemini-")));

    assert.deepEqual(listedPrice("gpt-6.2-astra"), { input: 8, output: 40, cached: 0.4, currency: "USD" });
    assert.deepEqual(listedPrice("gpt-6.2-sol"), { input: 2, output: 10, cached: 0.1, currency: "USD" });
    assert.deepEqual(listedPrice("muse-ember-1.0"), { input: 0.1, output: 0.5, cached: 0.004, currency: "USD" });
    assert.deepEqual(listedPrice("muse-ember-1.1"), { input: 0.07, output: 0.35, cached: 0.002, currency: "USD" });
    assert.ok(listedPrice("gpt-5.4") !== null);
    assert.ok(listedPrice("claude-opus-4-7") !== null);
    assert.ok(listedPrice("claude-sonnet-4-6") !== null);
    assert.ok(listedPrice("anthropic/claude-sonnet-4.6") !== null);
    assert.ok(listedPrice("gemini-3-pro") !== null);
    assert.ok(listedPrice("gemini-2.5-pro") !== null);
  });
});

describe("ProvidersSettings, ProviderQuotasSection, About, and ThreadRow badges", () => {
  const PROVIDERS: ProviderView[] = [
    {
      id: "codex",
      displayName: "OpenAI Codex",
      vendorName: "OpenAI",
      subscriptionSummary: "ChatGPT Plus, Pro, Team, Edu & Enterprise",
      binaryName: "codex",
      serveArgs: ["app-server", "--listen", "stdio://"],
      loginArgs: ["login"],
      installDocsUrl: "https://developers.openai.com/codex/cli",
      usageDashboardUrl: "https://chatgpt.com/codex/settings/usage",
      capabilities: CAPS,
      binary: { providerId: "codex", available: true, runtime: "posix", binaryPath: "/usr/local/bin/codex", distro: null, version: "0.42.0" },
      ambientKeyOverrides: ["OPENAI_API_KEY"],
      defaultAuth: { state: "authenticated", summary: "ChatGPT Plus", email: null, planTier: "plus", authMethod: "chatgpt" },
      accounts: [],
    },
    {
      id: "api",
      displayName: "Direct API & Local",
      vendorName: "Direct HTTP",
      subscriptionSummary: "OpenRouter, Venice, BYOK & Local Servers",
      binaryName: null,
      serveArgs: [],
      loginArgs: null,
      installDocsUrl: null,
      usageDashboardUrl: null,
      capabilities: { ...CAPS, transport: "http-api", authKind: "api-key", quotaSupport: "ledger-only" },
      binary: { providerId: "api", available: true, runtime: "builtin", binaryPath: null, distro: null, version: null },
      ambientKeyOverrides: [],
      defaultAuth: { state: "ready", summary: null, email: null, planTier: null, authMethod: null },
      accounts: [
        {
          id: "api-openrouter",
          providerId: "api",
          name: "OpenRouter",
          runtimeOverride: null,
          binaryPath: null,
          customArgs: [],
          apiKind: "openai",
          apiBaseUrl: "https://openrouter.ai/api/v1",
          hasApiKey: true,
          stripAmbientKeys: false,
          defaultModelId: "anthropic/claude-sonnet-4.6",
          customModels: [],
          createdAt: "2026-10-01T00:00:00.000Z",
          lastUsedAt: null,
        },
        {
          id: "api-tailnet-unsloth",
          providerId: "api",
          name: "calderon-workstation · Unsloth Studio",
          runtimeOverride: null,
          binaryPath: null,
          customArgs: [],
          apiKind: "openai",
          apiBaseUrl: "https://calderon-workstation.tail66f23f.ts.net:8888/v1",
          hasApiKey: false,
          stripAmbientKeys: false,
          defaultModelId: "qwen4",
          customModels: [],
          createdAt: "2026-12-06T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
    },
  ];

  it("renders subscription CLIs, ambient API-key stripping warning, and Direct API endpoints", () => {
    const html = renderInApp(createElement(ProvidersSettings), {
      providers: PROVIDERS,
      ambientKeyOverrides: { codex: ["OPENAI_API_KEY"] },
    });
    const plain = text(html);
    assert.match(plain, /OpenAI Codex/);
    assert.match(plain, /Signed in \(plus\)/);
    assert.match(plain, /Ambient API keys detected \(OPENAI_API_KEY\)/);
    assert.match(plain, /OpenRouter/);
    assert.match(plain, /Key saved/);
    assert.match(plain, /calderon-workstation/);
    assert.match(plain, /Tailnet/);
    assert.doesNotMatch(plain, /Missing API key/);
  });

  it("renders honest non-Muse quota cards on Usage and stays absent when empty", () => {
    assert.equal(renderInApp(createElement(ProviderQuotasSection), { providerQuotas: [] }), "");

    const quotas: ProviderQuotaView[] = [
      {
        providerId: "codex",
        displayName: "OpenAI Codex",
        accountId: null,
        accountName: null,
        quotaSupport: "windows",
        usageDashboardUrl: "https://chatgpt.com/codex/settings/usage",
        usage: {
          tier: "plus",
          observedAtMs: 1_700_000_000_000,
          window: { usedPercent: 35, resetsAtMs: 1_700_010_000_000, windowDurationMins: 300 },
          weekly: { usedPercent: 20, resetsAtMs: 1_700_500_000_000, windowDurationMins: null },
        },
      },
      {
        providerId: "claude",
        displayName: "Anthropic Claude",
        accountId: "claude-work",
        accountName: "Work",
        quotaSupport: "tier-only",
        usageDashboardUrl: "https://claude.ai/settings/usage",
        usage: null,
      },
    ];

    const html = renderInApp(createElement(ProviderQuotasSection), { providerQuotas: quotas });
    const plain = text(html);
    assert.match(plain, /35% used · 65% left/);
    assert.match(plain, /20% used · 80% left/);
    assert.match(plain, /Anthropic Claude · Work/);
    assert.match(plain, /does not expose numeric remaining percentages over stdio/);
  });

  it("surfaces the AGPLv3 §13 Complete Corresponding Source Code offer when remoteDeployment is active", () => {
    const localHtml = renderToStaticMarkup(createElement(About, { version: "0.27.3", remoteDeployment: false }));
    assert.doesNotMatch(localHtml, /AGPLv3 §13/);

    const remoteHtml = renderToStaticMarkup(
      createElement(About, {
        version: "0.27.3",
        remoteDeployment: true,
        sourceOfferUrl: "https://github.com/aleff-ferreira/ancilla",
      }),
    );
    assert.match(text(remoteHtml), /GNU AGPLv3 §13/);
    assert.ok(remoteHtml.includes('href="https://github.com/aleff-ferreira/ancilla"'));
  });

  it("renders provider badges on non-Muse sidebar threads without altering default Muse threads", () => {
    const baseSession: SessionSummary = {
      sessionId: "s-muse",
      cwd: "/work/app",
      title: "Fix tests",
      titleSource: "auto",
      turnCount: 1,
      modelId: "muse-spark-1.3",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-10-01T00:00:00.000Z",
      activityAt: "2026-10-01T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      accountId: null,
      live: null,
    };
    const codexSession: SessionSummary = {
      ...baseSession,
      sessionId: "s-codex",
      providerId: "codex",
      modelId: "gpt-5.4",
    };

    const statusOpts = { fold: null, lastSeen: null, baseline: "2026-10-01T00:00:00.000Z", active: false };
    const museHtml = renderInApp(
      createElement(ThreadRow, {
        entry: { session: baseSession, status: threadStatus(baseSession, statusOpts) },
        active: false,
        now: Date.parse("2026-10-01T00:05:00.000Z"),
      }),
    );
    assert.doesNotMatch(museHtml, /Provider:/);

    const codexHtml = renderInApp(
      createElement(ThreadRow, {
        entry: { session: codexSession, status: threadStatus(codexSession, statusOpts) },
        active: false,
        now: Date.parse("2026-10-01T00:05:00.000Z"),
      }),
    );
    assert.match(codexHtml, /title="Provider: Codex"/);
  });
});

describe("provider-aware model selector, IDs, efforts, and sign-in prompts", () => {
  it("suppresses contradictory empty copy on Muse 1.4.15 empty bundledCatalog and offers default Muse sign-in when unauthenticated", () => {
    const emptyBundledStatus = {
      default: {
        status: "ready" as const,
        error: null,
        loadedAt: 1_000,
        catalog: { source: "bundledCatalog", providerId: "meta", profileId: "default", hostVersion: "1.4.15" },
      },
    };
    const baseMenu = modelMenu(
      { models: [], accountModels: { default: [] }, modelsStatus: emptyBundledStatus, accounts: null },
      { scope: {}, accountId: null, current: null, pref: "muse-spark-1.3", plan: null },
    );
    assert.equal(baseMenu.limited, true);
    assert.equal(baseMenu.message, null, "never shows 'Muse listed no models' alongside the built-in catalog notice");
    assert.deepEqual(baseMenu.notes, [MODEL_COPY.limited]);
    assert.ok(baseMenu.published.some((p) => p.id === "muse-wonder-1.0"));

    // When default Muse login has no login or rejected credentials, surface Sign in with Meta directly in ModelMenu
    const signedOutMenu = modelMenu(
      {
        models: [],
        accountModels: { default: [] },
        modelsStatus: emptyBundledStatus,
        accounts: null,
        defaultLogin: { hasLogin: false, email: null },
      },
      { scope: {}, accountId: null, current: null, pref: null, plan: null },
    );
    assert.deepEqual(signedOutMenu.signIn, { id: null, name: "Muse" });
    assert.match(signedOutMenu.message ?? "", /Sign in with Meta/);

    const rejectedMenu = modelMenu(
      {
        models: [],
        accountModels: { default: [] },
        modelsStatus: emptyBundledStatus,
        accounts: null,
        planUsageAccounts: [{ accountId: null, status: "login-required" }],
      },
      { scope: {}, accountId: null, current: null, pref: null, plan: null },
    );
    assert.deepEqual(rejectedMenu.signIn, { id: null, name: "Muse" });
  });

  it("accepts Claude [1m], OpenRouter vendor/model, and Ollama tag IDs, and parses supportedReasoningEfforts", () => {
    for (const id of ["fable[1m]", "claude-opus-4-6[1m]", "openai/gpt-5.4", "anthropic/claude-sonnet-4.6", "qwen3:8b"]) {
      assert.equal(isModelId(id), true, id);
      assert.equal(modelIdError(id), null, id);
      assert.equal(literalModelId(id, []), id, id);
    }

    const parsed = parseModelList({
      models: [
        {
          modelId: "gpt-5.4",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
          ],
        },
      ],
    });
    assert.deepEqual(parsed[0]?.efforts, ["low", "medium", "high", "xhigh"]);
  });

  it("uses provider-specific labels, omits Meta published stubs, and offers provider sign-in on non-Muse scopes", () => {
    const unauthedCodex: ProviderView = {
      id: "codex",
      displayName: "OpenAI Codex",
      vendorName: "OpenAI",
      subscriptionSummary: "ChatGPT Plus & Pro",
      binaryName: "codex",
      serveArgs: ["app-server", "--listen", "stdio://"],
      loginArgs: ["login"],
      installDocsUrl: null,
      usageDashboardUrl: null,
      capabilities: CAPS,
      binary: { providerId: "codex", available: true, runtime: "posix", binaryPath: "/usr/bin/codex", distro: null, version: "0.42.0" },
      ambientKeyOverrides: [],
      defaultAuth: { state: "unauthenticated", summary: "Not signed in", email: null, planTier: null, authMethod: null },
      accounts: [],
    };
    const key = modelsKey({ providerId: "codex", accountId: null });
    const statuses = {
      [key]: {
        status: "ready" as const,
        error: null,
        loadedAt: 1_000,
        catalog: { source: "bundledCatalog", providerId: "codex", profileId: null, hostVersion: "0.42.0" },
      },
    };
    const fallbackRows = [
      {
        modelId: "gpt-5.4",
        displayLabel: "GPT-5.4",
        description: "Flagship",
        isDefault: true,
        isActive: false,
        contextLimit: 400_000,
        outputLimit: null,
        cost: null,
        contributor: false,
      },
    ];
    const source = {
      models: fallbackRows,
      accountModels: { [key]: fallbackRows },
      modelsStatus: statuses,
      accounts: null,
      providers: [unauthedCodex],
    };

    const menu = modelMenu(source, {
      scope: { providerId: "codex", accountId: null },
      accountId: null,
      current: null,
      pref: null,
      plan: null,
    });
    assert.equal(menu.rows[0]?.label, "Codex default");
    assert.deepEqual(menu.published, [], "never lists Meta published stubs on non-Muse providers");
    assert.equal(menu.footer.line, "Codex 0.42.0");
    assert.equal(menu.footer.hint, null);
    assert.equal(menu.signIn?.providerId, "codex");
    assert.equal(menu.signIn?.actionLabel, "Sign in to OpenAI Codex");

    // /model slash completions on a non-Muse limited list must not autocomplete Meta's muse-wonder-1.0
    const slash = slashMenuOver("/model ", 7, slashCommands([], { inThread: true }), undefined, source, { providerId: "codex" });
    assert.equal(slash?.kind, "models");
    if (slash?.kind === "models") {
      assert.deepEqual(slash.items.map((i) => i.id), ["gpt-5.4"]);
    }
  });

  it("renders single-window Codex prolite quota as one Weekly limit bar with reset countdown, handles legacy cli-direct, and labels local API endpoints", () => {
    const now = 1_796_284_217_000;
    const resetsAtMs = now + 5 * 86_400_000 + 3 * 3_600_000;
    const proliteSingle: ProviderQuotaView = {
      providerId: "codex",
      displayName: "OpenAI Codex",
      accountId: null,
      accountName: null,
      // Intentionally test legacy daemon string defensively too
      quotaSupport: "cli-direct" as ProviderQuotaView["quotaSupport"],
      usageDashboardUrl: "https://chatgpt.com/codex/settings/usage",
      usage: {
        tier: "prolite",
        observedAtMs: now - 60_000,
        window: { usedPercent: 44, resetsAtMs, windowDurationMins: 10080 },
        weekly: { usedPercent: 44, resetsAtMs, windowDurationMins: null },
      },
    };
    const localEndpoint: ProviderQuotaView = {
      providerId: "api",
      displayName: "Direct API / Local",
      accountId: "api-mesh-local",
      accountName: "calderon-workstation",
      quotaSupport: "ledger-only",
      usageDashboardUrl: null,
      local: true,
      usage: null,
    };

    const view = providerQuotaView(proliteSingle.usage, now);
    assert.ok(view);
    assert.equal(view.rows.length, 1, "single-window 7-day plan must not duplicate into two bars");
    assert.equal(view.rows[0]?.label, "Weekly limit");
    assert.equal(view.rows[0]?.percent, 44);
    assert.match(view.rows[0]?.resets ?? "", /^Resets in 5d 3h$/);

    const html = renderInApp(createElement(ProviderQuotasSection), {
      providerQuotas: [proliteSingle, localEndpoint],
    });
    const plain = text(html);
    assert.match(plain, /Weekly limit/);
    assert.match(plain, /44% used · 56% left/);
    assert.doesNotMatch(plain, /5-hour window/, "must not show a bogus 5-hour window on a 7-day-only Codex plan");
    assert.match(plain, /Local · \$0/);
    assert.match(plain, /Local \/ Tailnet model server \(\$0 API cost\)/);
  });

  it("shows Codex quota in PlanPill on Codex threads, hides Muse quota on local API threads, merges fresher provider-usage, and syncs without Muse", () => {
    const now = Date.now();
    const resetsAtMs = now + 86_400_000 * 4;
    const baseSession: SessionSummary = {
      sessionId: "s-codex",
      cwd: "/work/app",
      title: "Codex thread",
      titleSource: "auto",
      turnCount: 1,
      modelId: "gpt-6.2-sol",
      providerId: "codex",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-10-01T00:00:00.000Z",
      activityAt: "2026-10-01T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      accountId: null,
      live: null,
    };
    const localSession: SessionSummary = {
      ...baseSession,
      sessionId: "s-local",
      providerId: "api",
      accountId: "api-mesh-local",
      modelId: "qwen4",
    };
    const museAccount = {
      accountId: null,
      usage: {
        tier: "pro",
        observedAtMs: now - 10_000,
        window: { usedPercent: 2, resetsAtMs: now + 3_600_000, windowDurationMins: 300 },
        weekly: { usedPercent: 3, resetsAtMs, windowDurationMins: null },
      },
      planName: "Muse Pro",
      source: "meta" as const,
      status: "ready" as const,
      checkedAtMs: now - 10_000,
    };
    const codexQuota: ProviderQuotaView = {
      providerId: "codex",
      displayName: "OpenAI Codex",
      accountId: null,
      accountName: null,
      quotaSupport: "windows",
      usageDashboardUrl: "https://chatgpt.com/codex/settings/usage",
      usage: {
        tier: "prolite",
        observedAtMs: now - 10_000,
        window: { usedPercent: 44, resetsAtMs, windowDurationMins: 10080 },
        weekly: { usedPercent: 44, resetsAtMs, windowDurationMins: 10080 },
      },
    };

    const codexPill = renderInApp(createElement(PlanPill), {
      route: { kind: "thread", sessionId: "s-codex" },
      sessions: { "s-codex": baseSession },
      planUsageAccounts: [museAccount],
      providerQuotas: [codexQuota],
    });
    assert.match(text(codexPill), /44% wk/, "Codex thread must show Codex quota, not Muse 2%");

    // Multi-account Codex: named account without its own reading must NOT fall back to default account's 44%
    const workCodexSession: SessionSummary = {
      ...baseSession,
      sessionId: "s-codex-work",
      accountId: "codex-work",
    };
    const workMissingPill = renderInApp(createElement(PlanPill), {
      route: { kind: "thread", sessionId: "s-codex-work" },
      sessions: { "s-codex-work": workCodexSession },
      planUsageAccounts: [museAccount],
      providerQuotas: [codexQuota],
    });
    assert.equal(workMissingPill, "", "Named Codex account must not leak default Codex account's quota");

    const workCodexQuota: ProviderQuotaView = {
      ...codexQuota,
      accountId: "codex-work",
      accountName: "Work",
      usage: {
        tier: "pro",
        observedAtMs: now - 10_000,
        window: { usedPercent: 18, resetsAtMs, windowDurationMins: 10080 },
        weekly: { usedPercent: 18, resetsAtMs, windowDurationMins: 10080 },
      },
    };
    const workPill = renderInApp(createElement(PlanPill), {
      route: { kind: "thread", sessionId: "s-codex-work" },
      sessions: { "s-codex-work": workCodexSession },
      planUsageAccounts: [museAccount],
      providerQuotas: [codexQuota, workCodexQuota],
    });
    assert.match(text(workPill), /18% wk/, "Named Codex account must show its own distinct quota");

    const localPill = renderInApp(createElement(PlanPill), {
      route: { kind: "thread", sessionId: "s-local" },
      sessions: { "s-local": localSession },
      planUsageAccounts: [museAccount],
      providerQuotas: [codexQuota],
    });
    assert.equal(localPill, "", "Local API thread must not show Muse quota in PlanPill");

    // mergeProviderQuotas keeps fresher SSE observation over stale HTTP poll
    const newer: ProviderQuotaView = {
      ...codexQuota,
      usage: { ...codexQuota.usage!, observedAtMs: now + 5_000, window: { ...codexQuota.usage!.window, usedPercent: 51 } },
    };
    const merged = mergeProviderQuotas([newer], [codexQuota]);
    assert.equal(merged[0]?.usage?.window.usedPercent, 51);

    // startPlanSync polls for Codex-only users even when Muse is not installed
    let clockNow = 1_000_000;
    const reads: unknown[] = [];
    const tickCallbacks: Array<() => void> = [];
    const state = {
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      boot: "ready" as const,
      env: { museFound: false } as unknown as AppState["env"],
      providerQuotas: [codexQuota],
    };
    const stop = startPlanSync(
      {
        store: { get: () => state },
        loadPlanUsage: (opts) => {
          reads.push(opts);
          return Promise.resolve();
        },
      },
      { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} },
      {
        now: () => clockNow,
        setInterval: (fn) => {
          tickCallbacks.push(fn);
          return 1;
        },
        clearInterval: () => {},
      },
    );
    clockNow += 5 * 60_000;
    for (const fn of tickCallbacks) fn();
    assert.equal(reads.length, 1, "startPlanSync must refresh when Codex/providerQuotas is configured without Muse");
    stop();
  });

  it("listedPrice resolves versioned/suffixed third-party model IDs accurately", () => {
    assert.ok(listedPrice("claude-sonnet-4-5-20250929[1m]"));
    assert.ok(listedPrice("claude-3-5-sonnet-latest"));
    assert.ok(listedPrice("claude-opus-4-0"));
    assert.ok(listedPrice("openai/gpt-5.2-codex"));
    assert.ok(listedPrice("gpt-5.4-mini"));
    assert.ok(listedPrice("gpt-4.1"));
    assert.ok(listedPrice("gemini-2.5-pro-preview-05-06"));
    assert.ok(listedPrice("gemini-2.5-flash-lite"));
    assert.ok(listedPrice("deepseek-chat"));
    assert.equal(listedPrice("muse-wonder-full-1.0"), null);
  });

  it("never blames Meta on turn footer, goal panel, cost panel, or crew KPI for Codex/local/custom models", () => {
    // 1. noPriceReasonFor without providerId never blames Meta for non-muse models
    assert.equal(noPriceReasonFor("muse-wonder-full-1.0"), "Meta publishes no price for this model");
    assert.equal(noPriceReasonFor("gpt-9-unlisted-preview"), "OpenAI publishes no list price for this model");
    assert.equal(noPriceReasonFor("medgemma"), "Local model ($0 API cost)");
    assert.equal(noPriceReasonFor("qwen4"), "Local model ($0 API cost)");
    assert.equal(noPriceReasonFor("ancilla-inkling"), "Local model ($0 API cost)");
    assert.equal(noPriceReasonFor("ancilla-qwen38-nariq-25"), "Local model ($0 API cost)");
    assert.equal(noPriceReasonFor("deepseek-v3-custom"), "DeepSeek publishes no list price for this model");
    assert.equal(noPriceReasonFor("custom-org-model"), "No published API price for this model");

    // 2. Codex thread with priced + unpriced calls: turnCostTip & goalCostTip cite OpenAI, never Meta
    const codexFold = emptyFold();
    codexFold.meta.calls["c1"] = {
      turnId: "t1",
      modelId: "gpt-5.4",
      promptTokens: 1000,
      outputTokens: 200,
      inputTokens: 1000,
      cachedTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs: 500,
    };
    codexFold.meta.calls["c2"] = {
      turnId: "t1",
      modelId: "gpt-9-unlisted-preview",
      promptTokens: 2000,
      outputTokens: 300,
      inputTokens: 2000,
      cachedTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs: 700,
    };
    const codexTurn = turnCost(codexFold, "t1", [], { providerId: "codex" });
    assert.ok(codexTurn);
    assert.equal(codexTurn.complete, false);
    const tTip = turnCostTip(codexTurn, "codex");
    assert.match(tTip, /OpenAI publishes no list price/);
    assert.doesNotMatch(tTip, /Meta publishes no price/);

    const codexGoal = turnsCost(codexFold, ["t1"], [], false, null, { providerId: "codex" });
    assert.ok(codexGoal);
    const gTip = goalCostTip(codexGoal, "codex");
    assert.match(gTip, /OpenAI publishes no list price/);
    assert.doesNotMatch(gTip, /Meta publishes no price/);

    // 3. Local endpoint serving even a cloud-named model (deepseek-chat) stays $0, complete, zero Meta blame
    const localFold = emptyFold();
    localFold.meta.calls["l1"] = {
      turnId: "t1",
      modelId: "deepseek-chat",
      promptTokens: 5000,
      outputTokens: 800,
      inputTokens: 5000,
      cachedTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs: 400,
    };
    const localSessionUsage = sessionUsage(localFold, [], false, { providerId: "api", local: true });
    assert.equal(localSessionUsage.cost, 0);
    assert.equal(localSessionUsage.costComplete, true);
    assert.equal(localSessionUsage.localOnly, true);
    assert.equal(localSessionUsage.unpricedModel, false);
    assert.deepEqual(costNotes(localSessionUsage, true), ["Local model ($0 API cost)."]);

    const localGoal = turnsCost(localFold, ["t1"], [], false, null, { providerId: "api", local: true });
    assert.equal(goalCostValue(localGoal), "$0");
    assert.equal(goalCostTip(localGoal, "api"), "Local model ($0 API cost).");

    // 4. Mixed local + unpriced cloud (0 priced cloud) keeps sessionUsage.cost = null (never ≥ $0)
    const mixedLocalUnpriced = emptyFold();
    mixedLocalUnpriced.meta.calls["m1"] = { ...localFold.meta.calls["l1"]!, modelId: "qwen4" };
    mixedLocalUnpriced.meta.calls["m2"] = { ...codexFold.meta.calls["c2"]! };
    const mixedUsage = sessionUsage(mixedLocalUnpriced, [], false, { providerId: "api" });
    assert.equal(mixedUsage.cost, null, "local + unpriced cloud with zero priced cloud must be null (dash), not ≥ $0");
    assert.equal(mixedUsage.costComplete, false);
    assert.equal(mixedUsage.localCalls, 1);

    // 5. Crew KPI strip shows $0 for local models and OpenAI reason for Codex models
    const localRun = {
      cost: null,
      tokens: { total: 12_000, reported: 1, of: 1 },
      mixedModels: false,
      priceModel: "medgemma",
    } as unknown as RunVM;
    const localCell = costCell(localRun);
    assert.equal(localCell.value, "$0");
    assert.match(String(localCell.sub ?? ""), /local model/i);
    assert.doesNotMatch(localCell.title ?? "", /Meta publishes no price/);

    const codexRun = { ...localRun, priceModel: "gpt-9-unlisted-preview" } as unknown as RunVM;
    const codexCell = costCell(codexRun);
    assert.equal(codexCell.value, "—");
    assert.match(codexCell.title ?? "", /OpenAI publishes no list price/);
    assert.doesNotMatch(codexCell.title ?? "", /Meta publishes no price/);

    // 6. isLocalSession recognizes api-mesh-local, quota.local, and Tailnet/loopback providerAccounts
    const baseState = initialState(defaultPrefs("2026-10-01T00:00:00.000Z"));
    const sessionBase: SessionSummary = {
      sessionId: "s-custom-local",
      cwd: "/work/demo",
      title: "Ollama",
      titleSource: "auto",
      turnCount: 1,
      modelId: "qwen4",
      providerId: "api",
      origin: "ancilla",
      archived: false,
      createdAt: "2026-10-01T00:00:00.000Z",
      activityAt: "2026-10-01T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      accountId: "ollama-tailnet",
      live: null,
    };
    assert.equal(
      isLocalSession(
        {
          ...baseState,
          sessions: { "s-custom-local": sessionBase },
          providerAccounts: [
            {
              id: "ollama-tailnet",
              providerId: "api",
              name: "GPU Box",
              runtimeOverride: null,
              binaryPath: null,
              customArgs: [],
              apiKind: "openai",
              apiBaseUrl: "http://100.88.12.5:11434/v1",
              hasApiKey: false,
              stripAmbientKeys: false,
              defaultModelId: "qwen4",
              customModels: [],
              createdAt: "2026-10-01T00:00:00.000Z",
              lastUsedAt: null,
            },
          ],
        },
        "s-custom-local",
      ),
      true,
    );
  });

  it("closes remaining Meta/Muse fallback leaks, supports broader local model IDs, and prioritizes active non-Muse quotas on UsagePage", () => {
    // 1. inferModelVendor(null, null) and empty provider arrays never blame Meta/Muse
    assert.equal(inferModelVendor(null, null), "generic");
    assert.equal(inferModelVendor("gpt-6.2-sol", "muse"), "openai", "legacy DEFAULT 'muse' must not override non-Muse model");
    assert.equal(inferModelVendor("claude-opus-9", "muse"), "anthropic");
    assert.equal(inferModelVendor("gemini-3-ultra", "muse"), "google");
    assert.equal(inferModelVendor("muse-wonder-full-1.0", "muse"), "meta");
    assert.equal(noPriceReasonForProviders([]), GENERIC_NO_PRICE_REASON);
    assert.equal(unpricedWhy({ unpricedModel: false, unknownModel: true }, []), PROVIDER_NO_MODEL_REASON);
    assert.equal(noPriceReasonFor("gpt-9-unlisted-preview", "muse"), "OpenAI publishes no list price for this model");
    assert.equal(noPriceReasonFor("qwen4", "muse"), "Local model ($0 API cost)");
    assert.equal(isLocalModel("ancilla-inkling", "muse"), true);
    assert.equal(isLocalModel("ancilla-qwen38-nariq-25", "muse"), true);
    assert.equal(isLocalModel("ancilla-nariq", "api"), true);
    assert.equal(isLocalModel("ancilla-inkling", "api", false), false);
    assert.equal(noPriceReasonFor("ancilla-inkling", "muse"), "Local model ($0 API cost)");
    assert.equal(noPriceReasonFor("ancilla-qwen38-nariq-25", "muse"), "Local model ($0 API cost)");

    // 2. Broader local-model recognition while keeping cloud qwen3 & explicit localFlag=false non-local
    for (const localId of [
      "qwen3",
      "qwen3:8b",
      "flux-1-dev",
      "kandinsky-imagesr",
      "unsloth/Qwen4-35B-A3B-GGUF",
      "mlx-community/Qwen2.5-Coder-32B-4bit",
      "lmstudio-community/Meta-Llama-3.1-8B",
      "bartowski/Mistral-24B",
      "my-org/llama-awq",
      "my-org/llama-gptq",
    ]) {
      assert.equal(isLocalModel(localId, "api"), true, `${localId} should be local`);
    }
    assert.equal(isLocalModel("qwen3-coder-plus", "api"), false, "paid Alibaba qwen3-coder-plus must stay cloud");
    assert.equal(isLocalModel("qwen3-max", "api"), false, "paid Alibaba qwen3-max must stay cloud");
    assert.equal(isLocalModel("qwen4", "api", false), false, "explicit cloud flag overrides local heuristic");

    // 3. subagentCaption is provider-aware instead of hardcoded to Muse
    assert.equal(subagentCaption("Muse"), SUBAGENT_CAPTION);
    assert.equal(subagentCaption("OpenAI Codex"), "Outside OpenAI Codex's total and not priced.");
    assert.equal(subagentCaption("Claude Code"), "Outside Claude Code's total and not priced.");

    // 4. UsagePage prioritizes active non-Muse quotas when Muse is unsigned/no-subscription, and renders extraLimits
    const now = Date.now();
    const resetsAtMs = now + 4 * 86_400_000;
    const codexWithExtra: ProviderQuotaView = {
      providerId: "codex",
      displayName: "OpenAI Codex",
      accountId: null,
      accountName: null,
      quotaSupport: "windows",
      usageDashboardUrl: "https://chatgpt.com/codex/settings/usage",
      usage: {
        tier: "prolite",
        observedAtMs: now - 10_000,
        window: { usedPercent: 43, resetsAtMs, windowDurationMins: 10080 },
        weekly: { usedPercent: 43, resetsAtMs, windowDurationMins: 10080 },
        extraLimits: [
          {
            id: "codex_spark",
            name: "GPT-5.3-Codex-Spark",
            window: { usedPercent: 61, resetsAtMs: now + 3_600_000, windowDurationMins: 300 },
            weekly: { usedPercent: 61, resetsAtMs: now + 3_600_000, windowDurationMins: 300 },
          },
        ],
      },
    };
    const localMesh: ProviderQuotaView = {
      providerId: "api",
      displayName: "Direct API / Local",
      accountId: "api-mesh-local",
      accountName: "Workstation 4090",
      quotaSupport: "ledger-only",
      usageDashboardUrl: null,
      local: true,
      usage: null,
    };

    // sortProviderQuotas puts live numeric quota meters before local/API endpoints
    const sorted = sortProviderQuotas([localMesh, codexWithExtra]);
    assert.equal(sorted[0]?.providerId, "codex");
    assert.equal(sorted[1]?.providerId, "api");

    const unsignedState: AppState = {
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      planUsageAccounts: [
        {
          accountId: null,
          usage: null,
          planName: null,
          source: null,
          status: "login-required",
          checkedAtMs: null,
        },
      ],
      providerQuotas: [localMesh, codexWithExtra],
    };
    assert.equal(shouldPrioritizeProviderQuotas(unsignedState), true);

    const unsignedUsageHtml = renderInApp(createElement(UsagePage), {
      planUsageAccounts: unsignedState.planUsageAccounts,
      providerQuotas: unsignedState.providerQuotas,
    });
    const quotasIdx = unsignedUsageHtml.indexOf("AI subscriptions &amp; endpoints");
    const museIdx = unsignedUsageHtml.indexOf("Muse subscription");
    assert.ok(quotasIdx > 0 && museIdx > 0, "both sections render");
    assert.ok(quotasIdx < museIdx, "active non-Muse quotas must appear above unauthenticated Muse card");
    assert.match(unsignedUsageHtml, /GPT-5\.3-Codex-Spark/, "extra Codex model limit bucket renders");
    assert.match(unsignedUsageHtml, /61% used/);

    const activeMuseState: AppState = {
      ...unsignedState,
      planUsageAccounts: [
        {
          accountId: null,
          usage: {
            tier: "pro",
            observedAtMs: now - 5_000,
            window: { usedPercent: 5, resetsAtMs: now + 3_600_000, windowDurationMins: 300 },
            weekly: { usedPercent: 8, resetsAtMs, windowDurationMins: null },
          },
          planName: "Muse Pro",
          source: "meta",
          status: "ready",
          checkedAtMs: now - 5_000,
        },
      ],
    };
    assert.equal(shouldPrioritizeProviderQuotas(activeMuseState), false);
    const activeMuseHtml = renderInApp(createElement(UsagePage), {
      planUsageAccounts: activeMuseState.planUsageAccounts,
      providerQuotas: activeMuseState.providerQuotas,
    });
    assert.ok(
      activeMuseHtml.indexOf("Muse subscription") < activeMuseHtml.indexOf("Other AI subscriptions &amp; endpoints"),
      "active Muse subscription remains first when signed in",
    );

    // 5. Third-party router/open-weight prefixes never blame Meta even on legacy DEFAULT 'muse' rows
    assert.equal(inferModelVendor("openrouter/auto", "muse"), "generic");
    assert.equal(inferModelVendor("meta-llama/llama-3.3-70b-instruct", "muse"), "generic");
    assert.equal(inferModelVendor("cohere/command-r-plus", "muse"), "generic");
    assert.equal(noPriceReasonFor("openrouter/auto", "muse"), GENERIC_NO_PRICE_REASON);

    // 6. Tri-state sessionLocalFlag separates explicit cloud API (false), local/LAN API (true), and orphan/legacy (undefined)
    const makeSession = (
      sessionId: string,
      title: string,
      modelId: string,
      providerId: "api" | "muse" | "codex",
      accountId: string | null,
    ): SessionSummary => ({
      sessionId,
      cwd: "/work/a",
      title,
      titleSource: "user",
      turnCount: 1,
      modelId,
      origin: "ancilla",
      archived: false,
      createdAt: "2026-10-01T00:00:00.000Z",
      activityAt: "2026-10-01T00:00:00.000Z",
      settled: false,
      settledAt: null,
      unsettledAt: null,
      sandboxDisabled: false,
      providerId,
      accountId,
      live: null,
    });
    const triState: AppState = {
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      sessions: {
        "s-lan": makeSession("s-lan", "LAN", "custom-ckpt", "api", "api-lan-172"),
        "s-cloud": makeSession("s-cloud", "Cloud", "qwen3:8b", "api", "api-cloud-together"),
        "s-orphan-api": makeSession("s-orphan-api", "Orphan local", "qwen4", "api", null),
      },
      providerAccounts: [
        {
          id: "api-lan-172",
          providerId: "api",
          name: "LAN 172",
          runtimeOverride: null,
          binaryPath: null,
          customArgs: [],
          apiKind: "openai",
          apiBaseUrl: "http://172.16.0.10:8080/v1",
          hasApiKey: false,
          stripAmbientKeys: false,
          defaultModelId: "custom-ckpt",
          customModels: [],
          createdAt: "2026-10-01T00:00:00.000Z",
          lastUsedAt: null,
        },
        {
          id: "api-cloud-together",
          providerId: "api",
          name: "Together",
          runtimeOverride: null,
          binaryPath: null,
          customArgs: [],
          apiKind: "openai",
          apiBaseUrl: "https://api.together.xyz/v1",
          hasApiKey: true,
          stripAmbientKeys: false,
          defaultModelId: "qwen3:8b",
          customModels: [],
          createdAt: "2026-10-01T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
    };
    assert.equal(sessionLocalFlag(triState, "s-lan"), true);
    assert.equal(sessionLocalFlag(triState, "s-cloud"), false);
    assert.equal(sessionLocalFlag(triState, "s-orphan-api"), undefined);

    // Passing tri-state localFlag into sessionUsage keeps explicit cloud qwen3:8b non-local and orphan api qwen4 local!
    const cloudFold = emptyFold();
    cloudFold.meta.calls["c1"] = {
      turnId: "t1",
      modelId: "qwen3:8b",
      promptTokens: 1000,
      outputTokens: 200,
      inputTokens: 1000,
      cachedTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs: 300,
    };
    const cloudUsage = sessionUsage(cloudFold, [], false, { providerId: "api", local: sessionLocalFlag(triState, "s-cloud") });
    assert.equal(cloudUsage.localOnly, false, "explicit cloud API running qwen3:8b must NOT be classified local");
    assert.equal(cloudUsage.unpricedModel, true);

    const orphanFold = emptyFold();
    orphanFold.meta.calls["c2"] = {
      turnId: "t1",
      modelId: "qwen4",
      promptTokens: 1000,
      outputTokens: 200,
      inputTokens: 1000,
      cachedTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs: 300,
    };
    const orphanUsage = sessionUsage(orphanFold, [], false, { providerId: "api", local: sessionLocalFlag(triState, "s-orphan-api") });
    assert.equal(orphanUsage.localOnly, true, "orphan api session running qwen4 must still be classified local ($0)");
    assert.equal(orphanUsage.cost, 0);

    // 7. Symmetric single-window weekly dedupe in providerQuotaView
    const symWeekly = providerQuotaView(
      {
        tier: "prolite",
        observedAtMs: now - 5_000,
        window: { usedPercent: 43, resetsAtMs, windowDurationMins: null },
        weekly: { usedPercent: 43, resetsAtMs, windowDurationMins: 10080 },
      },
      now,
    );
    assert.equal(symWeekly?.rows.length, 1);
    assert.equal(symWeekly?.rows[0]?.label, "Weekly limit");
  });
});
