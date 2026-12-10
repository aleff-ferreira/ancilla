import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import { DailyChart, Models, RefreshFailed, Threads, Totals, UpdatedAge, UsageReportBody } from "../src/components/usage/UsagePage.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import type { AncillaController } from "../src/model/controller.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import { NO_MODEL_REASON } from "../src/model/usage-labels.js";
import { AGENT_SPEND_NOTE, loadFailed, loadSucceeded, NO_LOAD, noPriceTip, summarize, TOP_THREADS, type UsageLoad } from "../src/model/usage-report.js";
import { dayBasis } from "../src/model/usage-range.js";
import type { UsageBucket, UsageReport, UsageThread } from "../src/types.js";

// The page's rules live in pure helpers with their own tests; these render the pieces the page puts them in, so a
// wrong argument or a dropped branch in a component turns a test red too.

const NOW = new Date("2026-09-15T12:00:00.000Z");
const SPARK = "muse-spark-1.3";
const WONDER_FULL = "muse-wonder-full-1.0";

function bucket(modelId: string, calls: number, day = "2026-09-15"): UsageBucket {
  return {
    day,
    modelId,
    calls,
    promptTokens: calls * 100_000,
    outputTokens: calls * 10_000,
    cachedTokens: calls * 40_000,
    cacheReadTokens: calls * 40_000,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    durationMs: calls * 1_000,
  };
}

function thread(id: string, modelId: string, calls: number, extra: Partial<UsageThread> = {}): UsageThread {
  return {
    sessionId: id,
    title: id,
    cwd: "/work/app",
    calls,
    promptTokens: calls * 100_000,
    outputTokens: calls * 10_000,
    cachedTokens: calls * 40_000,
    modelIds: [modelId],
    models: [{ modelId, calls, promptTokens: calls * 100_000, outputTokens: calls * 10_000, cachedTokens: calls * 40_000 }],
    lastAt: "2026-09-15T10:00:00.000Z",
    ...extra,
  };
}

function report(buckets: UsageBucket[], threads: UsageThread[] = []): UsageReport {
  return { since: "2026-09-13T00:00:00.000Z", days: 3, tz: "UTC", buckets, threads };
}

function render(element: ReactElement): string {
  const store = new Store<AppState>({ ...initialState(defaultPrefs("2026-09-26T00:00:00.000Z")), connection: "open" });
  const controller = { store, openThread: () => {} } as unknown as AncillaController;
  return renderToStaticMarkup(createElement(ControllerProvider, { controller, children: createElement(TooltipProvider, { children: element }) }));
}

/** The value a totals card shows under its label. */
function card(markup: string, label: string): string {
  const found = new RegExp(`${label}</p><p[^>]*>([^<]*)</p>`).exec(markup);
  assert.ok(found, `a card labelled ${label}`);
  return found[1] as string;
}

const mixed = summarize(
  report(
    [bucket(SPARK, 10, "2026-09-14"), bucket(WONDER_FULL, 5, "2026-09-14"), bucket(SPARK, 2, "2026-09-15")],
    [thread("a", SPARK, 12), thread("b", WONDER_FULL, 5)],
  ),
  [],
  NOW,
);
const unpricedOnly = summarize(report([bucket(WONDER_FULL, 5, "2026-09-14"), bucket("unknown", 3, "2026-09-15")], [thread("b", WONDER_FULL, 5)]), [], NOW);

describe("usage page: totals", () => {
  it("reads a total that leaves calls out as a lower bound, in both dollar cards", () => {
    const markup = render(createElement(Totals, { view: mixed }));
    assert.match(card(markup, "Cost at API rates"), /^≥ \$\d/);
    assert.match(card(markup, "Caching saved"), /^≥ \$\d/);
    assert.match(markup, /17 model calls/);
    assert.match(markup, /5 calls have no published price/);
  });

  it("shows a dash, not $0, when no call has a price", () => {
    const markup = render(createElement(Totals, { view: unpricedOnly }));
    assert.equal(card(markup, "Cost at API rates"), "—");
    assert.equal(card(markup, "Caching saved"), "—");
    assert.doesNotMatch(markup, /\$0/);
    assert.match(markup, /8 calls have no published price/);
  });

  it("shows the plain amount when every call is priced", () => {
    const priced = summarize(report([bucket(SPARK, 2)], [thread("a", SPARK, 2)]), [], NOW);
    const markup = render(createElement(Totals, { view: priced }));
    assert.match(card(markup, "Cost at API rates"), /^\$\d/);
    assert.match(card(markup, "Caching saved"), /^\$\d/);
    assert.doesNotMatch(markup, /no published price/);
  });
});

describe("usage page: models and the daily chart", () => {
  it("gives an unpriced model a dash and the reason, and a priced one its rate", () => {
    const markup = render(createElement(Models, { view: mixed }));
    assert.match(markup, /muse-wonder-full-1\.0/);
    assert.match(markup, /—<\/span>/);
    assert.match(markup, /no published price\. Meta publishes no price for this model/);
    assert.match(markup, /\/M in, /);
  });

  it("scales the chart and the model bars by tokens when nothing is priced", () => {
    const chart = render(createElement(DailyChart, { view: unpricedOnly, basis: dayBasis(unpricedOnly) }));
    assert.match(chart, /Tokens by day/);
    assert.match(chart, /peak \d+(\.\d+)?[kM]</);
    assert.doesNotMatch(chart, /Cost excludes/);
    const models = render(createElement(Models, { view: unpricedOnly }));
    assert.match(models, /\d+(\.\d+)?[kM] tokens<\/span>/);
    assert.doesNotMatch(models, />—<\/span>/);
  });

  it("keeps the chart on cost with a note when only some calls are priced, and marks today", () => {
    const chart = render(createElement(DailyChart, { view: mixed, basis: dayBasis(mixed) }));
    assert.match(chart, /Cost by day/);
    assert.match(chart, /Cost excludes 5 calls with no published price/);
    assert.match(chart, /2026-09-15 \(today so far\)/);
    assert.doesNotMatch(chart, /2026-09-13 \(today so far\)/);
    assert.match(chart, /\(UTC\)/);
  });

  it("calls a zoned report's days local time", () => {
    const zoned = summarize({ ...report([bucket(SPARK, 1)]), tz: "America/Sao_Paulo", since: "2026-09-13T03:00:00.000Z" }, [], NOW);
    const chart = render(createElement(DailyChart, { view: zoned, basis: dayBasis(zoned) }));
    assert.match(chart, /\(local time\)/);
  });
});

describe("usage page: calls that name no model", () => {
  const unnamed = summarize(report([bucket(SPARK, 2), bucket("unknown", 3)], [thread("a", SPARK, 2), thread("u", "unknown", 3)]), [], NOW);

  it("explains the unknown row as a missing model, not as a model Meta does not price", () => {
    const markup = render(createElement(Models, { view: unnamed }));
    assert.match(markup, /Unknown model/);
    assert.match(markup, new RegExp(`no price\\. ${NO_MODEL_REASON}`));
    assert.doesNotMatch(markup, /Meta publishes no price/);
    assert.doesNotMatch(markup, /no published price/);
    // The priced row beside it keeps its rates.
    assert.match(markup, /\/M in, /);
  });

  it("keeps Meta's reason on a model it publishes no price for, beside the unknown row", () => {
    const markup = render(createElement(Models, { view: summarize(report([bucket(WONDER_FULL, 2), bucket("unknown", 3)]), [], NOW) }));
    assert.match(markup, /no published price\. Meta publishes no price for this model/);
    assert.match(markup, new RegExp(`no price\\. ${NO_MODEL_REASON}`));
  });

  it("words the totals card and the chart note for calls that name no model", () => {
    const totals = render(createElement(Totals, { view: unnamed }));
    assert.match(totals, /3 calls have no price</);
    assert.doesNotMatch(totals, /no published price/);
    const chart = render(createElement(DailyChart, { view: unnamed, basis: dayBasis(unnamed) }));
    assert.match(chart, /Cost excludes 3 calls with no price</);
    assert.doesNotMatch(chart, /no published price/);
  });
});

describe("usage page: what the totals do not count", () => {
  const sessions = { a: {} };
  const body = (extra: Partial<UsageReport> = {}) => {
    const view = summarize({ ...report([bucket(SPARK, 2)], [thread("a", SPARK, 2)]), ...extra }, [], NOW);
    return render(createElement(UsageReportBody, { view, sessions, sessionsLoaded: true }));
  };
  const count = (markup: string, needle: string) => markup.split(needle).length - 1;

  it("always says in the footer that agent spend is not included", () => {
    assert.equal(count(body(), AGENT_SPEND_NOTE), 1);
    assert.equal(count(body({ coverage: { countedThreads: 1, partialThreads: 0, uncountedThreads: 0 } }), AGENT_SPEND_NOTE), 1);
  });

  it("puts the coverage note right under the totals as well, when threads are missing from them", () => {
    const missing = body({ coverage: { countedThreads: 1, partialThreads: 1, uncountedThreads: 2 } });
    assert.equal(count(missing, "so these totals are a lower bound"), 2, "under the totals and in the footer");
    assert.equal(count(missing, "2 threads have not been counted yet"), 2);
    const first = missing.indexOf("so these totals are a lower bound");
    assert.ok(first > missing.indexOf("Caching saved"), "after the totals cards");
    assert.ok(first < missing.indexOf("By model"), "and before everything else");
    const onlyUncounted = body({ coverage: { countedThreads: 1, partialThreads: 0, uncountedThreads: 1 } });
    assert.equal(count(onlyUncounted, "so these totals are a lower bound"), 2);
    const onlyPartial = body({ coverage: { countedThreads: 1, partialThreads: 1, uncountedThreads: 0 } });
    assert.equal(count(onlyPartial, "so these totals are a lower bound"), 2);
  });

  it("keeps the totals clean when nothing is missing", () => {
    for (const coverage of [undefined, { countedThreads: 3, partialThreads: 0, uncountedThreads: 0 }]) {
      const markup = body(coverage ? { coverage } : {});
      assert.equal(count(markup, "so these totals are a lower bound"), 0);
      assert.equal(count(markup, "Counts the model calls Ancilla has seen."), 1, "only the footer says what is counted");
    }
  });
});

describe("usage page: how old the numbers are", () => {
  const at = Date.parse("2026-09-15T12:00:00.000Z");
  const shown = loadSucceeded(report([bucket(SPARK, 1)]), at);
  const age = (load: UsageLoad, now: number) => render(createElement(UpdatedAge, { load, now }));
  const warning = (load: UsageLoad, now: number) => render(createElement(RefreshFailed, { load, now, onRetry: () => {} }));

  it("shows how old the report on screen is, and nothing before the first read", () => {
    assert.match(age(shown, at + 3 * 60_000), />Updated 3 min ago</);
    assert.match(age(shown, at + 10_000), />Updated just now</);
    assert.equal(age(NO_LOAD, at), "");
    assert.equal(age({ ...NO_LOAD, error: "offline" }, at), "");
  });

  it("warns, with a Retry, when a quiet refresh failed and the numbers are older than they look", () => {
    const failed = loadFailed(shown, true, "offline");
    const html = warning(failed, at + 3 * 60_000);
    assert.match(html, /Could not refresh; showing numbers from 3 min ago/);
    assert.match(html, />Retry<\/button>/);
    assert.match(html, /role="status"/);
    assert.match(age(failed, at + 3 * 60_000), /text-warn-text[^>]*>Updated 3 min ago</, "the age beside the buttons turns warn-toned too");
  });

  it("shows the warning's Retry as working while a quiet retry is in flight, and keeps the numbers it warns about", () => {
    const failed = loadFailed(shown, true, "offline");
    const idle = warning(failed, at + 3 * 60_000);
    assert.doesNotMatch(idle, /aria-busy/);
    assert.doesNotMatch(idle, /<button[^>]* disabled=""/);
    const busy = render(createElement(RefreshFailed, { load: failed, now: at + 3 * 60_000, busy: true, onRetry: () => {} }));
    assert.match(busy, /<button[^>]*aria-busy="true"/);
    assert.match(busy, /<button[^>]* disabled=""/);
    assert.match(busy, /Could not refresh; showing numbers from 3 min ago/, "the warning stays while it works");
    // A retry that fails again goes through the same quiet path: the report, its age and the flag all stay.
    const again = loadFailed(failed, true, "offline");
    assert.equal(again.report, shown.report);
    assert.equal(again.loadedAt, at);
    assert.equal(again.refreshFailed, true);
    assert.equal(again.error, null);
  });

  it("says nothing while the numbers are current, and again once the next read lands", () => {
    assert.equal(warning(shown, at + 3 * 60_000), "");
    assert.equal(warning(NO_LOAD, at), "");
    const failed = loadFailed(shown, true, "offline");
    assert.equal(warning(loadSucceeded(report([bucket(SPARK, 2)]), at + 4 * 60_000), at + 4 * 60_000), "");
    assert.notEqual(warning(failed, at + 4 * 60_000), "");
  });
});

describe("usage page: the thread list", () => {
  const sessionsOf = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, {}]));
  const buttons = (markup: string) => markup.match(/<button[\s\S]*?<\/button>/g) ?? [];

  it("lists the top threads and says what it cut, with the others' cost", () => {
    const many = Array.from({ length: 12 }, (_, index) => thread(`t${index}`, SPARK, index + 1));
    const view = summarize(report([bucket(SPARK, 78)], many), [], NOW);
    const markup = render(createElement(Threads, { view, sessions: sessionsOf(...many.map((t) => t.sessionId)), sessionsLoaded: true }));
    assert.equal(buttons(markup).length, TOP_THREADS);
    assert.match(markup, /Showing top 8 of 12 threads, others \$\d/);
    assert.match(markup, /Costliest threads/);
  });

  it("puts a thread with no priced calls in the list, with a dash, not a zero", () => {
    const view = summarize(report([bucket(SPARK, 12), bucket(WONDER_FULL, 5)], [thread("a", SPARK, 12), thread("b", WONDER_FULL, 5)]), [], NOW);
    const markup = render(createElement(Threads, { view, sessions: sessionsOf("a", "b"), sessionsLoaded: true }));
    assert.match(markup, />—<\/span>/);
    assert.doesNotMatch(markup, /\$0\b/);
    assert.match(markup, /Costliest threads/);
  });

  it("lists by tokens when nothing is priced", () => {
    const markup = render(createElement(Threads, { view: unpricedOnly, sessions: sessionsOf("b"), sessionsLoaded: true }));
    assert.match(markup, /Busiest threads/);
    assert.match(markup, /\d+(\.\d+)?[kM] tokens<\/span>/);
  });

  it("opens a thread that is in the list, and says so for one that is not", () => {
    const view = summarize(report([bucket(SPARK, 3)], [thread("kept", SPARK, 2), thread("gone", SPARK, 1)]), [], NOW);
    const markup = render(createElement(Threads, { view, sessions: sessionsOf("kept"), sessionsLoaded: true }));
    assert.equal(buttons(markup).length, 1);
    assert.match(markup, /not in your thread list/);
    assert.equal(markup.match(/not in your thread list/g)?.length, 1);
  });

  it("opens every real thread until the thread list has loaded, and says nothing about its absence", () => {
    const view = summarize(report([bucket(SPARK, 3)], [thread("kept", SPARK, 2), thread("gone", SPARK, 1)]), [], NOW);
    const markup = render(createElement(Threads, { view, sessions: {}, sessionsLoaded: false }));
    assert.equal(buttons(markup).length, 2);
    assert.doesNotMatch(markup, /not in your thread list/);
  });

  it("shows the folded research row as no thread, with nothing to click", () => {
    const research = thread("research-workers:/work/app", SPARK, 3, { kind: "research", title: "DeepResearch workers" });
    const view = summarize(report([bucket(SPARK, 3)], [research]), [], NOW);
    for (const sessionsLoaded of [true, false]) {
      const markup = render(createElement(Threads, { view, sessions: sessionsOf(research.sessionId), sessionsLoaded }));
      assert.match(markup, /DeepResearch workers/);
      assert.match(markup, /not a thread/);
      assert.equal(buttons(markup).length, 0);
    }
  });

  it("puts no second tab stop inside a row's button, and keeps one on a row that is no button", () => {
    const partly = thread("partly", SPARK, 4, {
      modelIds: [SPARK, WONDER_FULL],
      models: [
        { modelId: SPARK, calls: 3, promptTokens: 300_000, outputTokens: 30_000, cachedTokens: 120_000 },
        { modelId: WONDER_FULL, calls: 1, promptTokens: 100_000, outputTokens: 10_000, cachedTokens: 40_000 },
      ],
    });
    const view = summarize(report([bucket(SPARK, 3), bucket(WONDER_FULL, 1)], [partly]), [], NOW);
    assert.equal(view.threads[0]?.unpricedCalls, 1);

    const open = render(createElement(Threads, { view, sessions: sessionsOf("partly"), sessionsLoaded: true }));
    assert.equal(buttons(open).length, 1);
    assert.match(open, /≥ \$\d/, "the row still reads as a lower bound");
    assert.ok(buttons(open).every((button) => !/tabindex/i.test(button)), "nothing focusable is nested in the button");

    const plain = render(createElement(Threads, { view, sessions: {}, sessionsLoaded: true }));
    assert.equal(buttons(plain).length, 0);
    assert.match(plain, /<span tabindex="0"[^>]*>≥ \$\d/, "the value itself is the tab stop when there is no button");
  });
});

describe("usage page: multi-provider & local model pricing attribution", () => {
  it("never blames Meta for local models or Codex models, treats local models as $0 (not unpriced), and keeps Meta wording for Muse", () => {
    const mixedProviders = summarize(
      report(
        [
          { ...bucket("qwen4", 188, "2026-09-15"), providerId: "api", local: true },
          { ...bucket("unsloth/Qwen4-35B-A3B-GGUF", 77, "2026-09-15"), providerId: "api", local: true },
          { ...bucket("medgemma", 11, "2026-09-15"), providerId: "api", local: true },
          { ...bucket("gpt-9-unlisted-preview", 4, "2026-09-15"), providerId: "codex" },
          { ...bucket(WONDER_FULL, 22, "2026-09-15"), providerId: "muse" },
        ],
        [
          thread("t-local", "qwen4", 188, {
            providerId: "api",
            models: [{ modelId: "qwen4", providerId: "api", local: true, calls: 188, promptTokens: 18_800_000, outputTokens: 1_880_000, cachedTokens: 0 }],
          }),
          thread("t-codex", "gpt-9-unlisted-preview", 4, {
            providerId: "codex",
            models: [{ modelId: "gpt-9-unlisted-preview", providerId: "codex", calls: 4, promptTokens: 92_927, outputTokens: 8_703, cachedTokens: 0 }],
          }),
          thread("t-muse", WONDER_FULL, 22, {
            providerId: "muse",
            models: [{ modelId: WONDER_FULL, providerId: "muse", calls: 22, promptTokens: 684_270, outputTokens: 22_403, cachedTokens: 0 }],
          }),
        ],
      ),
      [],
      NOW,
    );

    assert.equal(mixedProviders.localCalls, 276);
    assert.equal(mixedProviders.unpriced, 26, "local calls must NOT inflate unpriced count");
    assert.equal(mixedProviders.metric, "tokens", "no priced cloud calls -> chart by tokens");

    const mixedTotals = render(createElement(Totals, { view: mixedProviders }));
    assert.equal(card(mixedTotals, "Cost at API rates"), "—", "mixed local + unpriced cloud must show dash, not ≥ $0");
    assert.match(mixedTotals, /276 local · \$0/);
    assert.match(mixedTotals, /26 calls have no published price/);

    const modelsHtml = render(createElement(Models, { view: mixedProviders }));
    assert.match(modelsHtml, /local model · \$0 API cost/);
    assert.match(modelsHtml, /OpenAI publishes no list price for this model/);
    assert.match(modelsHtml, /Meta publishes no price for this model/);
    // Verify Meta is NOT blamed on the local or Codex rows
    const qwenSection = modelsHtml.slice(modelsHtml.indexOf("qwen4"), modelsHtml.indexOf("</article>", modelsHtml.indexOf("qwen4")));
    assert.doesNotMatch(qwenSection, /Meta publishes no price/);
    const codexSection = modelsHtml.slice(
      modelsHtml.indexOf("gpt-9-unlisted-preview"),
      modelsHtml.indexOf("</article>", modelsHtml.indexOf("gpt-9-unlisted-preview")),
    );
    assert.doesNotMatch(codexSection, /Meta publishes no price/);

    // Local-only report shows $0 API cost and zero Meta wording
    const localOnly = summarize(
      report([{ ...bucket("qwen4", 50, "2026-09-15"), providerId: "api", local: true }], [
        thread("t-only-local", "qwen4", 50, {
          providerId: "api",
          models: [{ modelId: "qwen4", providerId: "api", local: true, calls: 50, promptTokens: 500_000, outputTokens: 50_000, cachedTokens: 0 }],
        }),
      ]),
      [],
      NOW,
    );
    assert.equal(localOnly.unpriced, 0);
    assert.equal(localOnly.localCalls, 50);
    assert.equal(localOnly.metric, "tokens");
    const localTotals = render(createElement(Totals, { view: localOnly }));
    assert.equal(card(localTotals, "Cost at API rates"), "$0");
    assert.doesNotMatch(localTotals, /no published price/);
    assert.doesNotMatch(localTotals, /Meta publishes no price/);
  });

  it("never prints ≥ $0 on DailyChart or threadsCutNote when local calls mix with unpriced cloud calls alongside a priced day", () => {
    const manyThreads = Array.from({ length: 10 }, (_, idx) =>
      idx === 0
        ? thread(`t-priced`, "gpt-5.4", 2, {
            providerId: "codex",
            models: [{ modelId: "gpt-5.4", providerId: "codex", calls: 2, promptTokens: 200_000, outputTokens: 20_000, cachedTokens: 0 }],
          })
        : idx < 8
          ? thread(`t-local-${idx}`, "qwen4", 5, {
              providerId: "api",
              models: [{ modelId: "qwen4", providerId: "api", local: true, calls: 5, promptTokens: 50_000, outputTokens: 5_000, cachedTokens: 0 }],
            })
          : idx === 8
            ? thread(`t-other-local`, "qwen4", 4, {
                providerId: "api",
                models: [{ modelId: "qwen4", providerId: "api", local: true, calls: 4, promptTokens: 4_000, outputTokens: 400, cachedTokens: 0 }],
              })
            : thread(`t-other-unpriced`, "gpt-9-unlisted-preview", 2, {
                providerId: "codex",
                models: [{ modelId: "gpt-9-unlisted-preview", providerId: "codex", calls: 2, promptTokens: 2_000, outputTokens: 200, cachedTokens: 0 }],
              }),
    );

    const view = summarize(
      report(
        [
          // Day 1: priced cloud call -> sets metric = "cost"
          { ...bucket("gpt-5.4", 2, "2026-09-14"), providerId: "codex" },
          // Day 2: local calls + unpriced cloud calls, ZERO priced cloud calls -> tooltip must be "—", NOT "≥ $0"
          { ...bucket("qwen4", 10, "2026-09-15"), providerId: "api", local: true },
          { ...bucket("gpt-9-unlisted-preview", 2, "2026-09-15"), providerId: "codex" },
          // Same modelId on both local and cloud in same day
          { ...bucket("deepseek-chat", 1, "2026-09-14"), providerId: "api", local: true },
          { ...bucket("deepseek-chat", 1, "2026-09-14"), providerId: "api", local: false },
        ],
        manyThreads,
      ),
      [],
      NOW,
    );

    assert.equal(view.metric, "cost");
    const day15 = view.days.find((d) => d.day === "2026-09-15");
    assert.equal(day15?.localCalls, 10);
    assert.equal(day15?.unpricedCalls, 2);

    const chartHtml = render(createElement(DailyChart, { view, basis: dayBasis(view) }));
    assert.doesNotMatch(chartHtml, /≥ \$0/);

    const threadsHtml = render(createElement(Threads, { view, sessions: {}, sessionsLoaded: true }));
    assert.match(threadsHtml, /Showing top 8 of 10 threads, others —/);
    assert.doesNotMatch(threadsHtml, /others ≥ \$0/);
  });

  it("never blames Meta even when legacy SQLite DEFAULT 'muse' buckets carry non-Muse or local models", () => {
    const legacyMixed = summarize(
      report(
        [
          { ...bucket("qwen4", 10, "2026-09-15"), providerId: "muse" },
          { ...bucket("flux-1-dev", 3, "2026-09-15"), providerId: "muse" },
          { ...bucket("gpt-9-unlisted-preview", 4, "2026-09-15"), providerId: "muse" },
        ],
        [
          thread("t-legacy-codex", "gpt-9-unlisted-preview", 4, {
            providerId: "muse",
            models: [{ modelId: "gpt-9-unlisted-preview", providerId: "muse", calls: 4, promptTokens: 40_000, outputTokens: 4_000, cachedTokens: 0 }],
          }),
        ],
      ),
      [],
      NOW,
    );
    assert.equal(legacyMixed.localCalls, 13);
    assert.equal(legacyMixed.unpriced, 4);
    assert.deepEqual(legacyMixed.unpricedProviders, ["openai"]);

    const modelsHtml = render(createElement(Models, { view: legacyMixed }));
    assert.match(modelsHtml, /OpenAI publishes no list price for this model/);
    assert.match(modelsHtml, /local model · \$0 API cost/);
    assert.doesNotMatch(modelsHtml, /Meta publishes no price/);
  });

  it("keeps explicit cloud local:false buckets separate from local:true buckets and separates unpriced vs unrecorded providers", () => {
    const view = summarize(
      report(
        [
          { ...bucket("qwen3:8b", 5, "2026-09-15"), providerId: "api", local: true },
          { ...bucket("qwen3:8b", 3, "2026-09-15"), providerId: "api", local: false },
        ],
        [
          thread("t-cloud-qwen3", "qwen3:8b", 3, {
            providerId: "api",
            models: [{ modelId: "qwen3:8b", providerId: "api", local: false, calls: 3, promptTokens: 30_000, outputTokens: 3_000, cachedTokens: 0 }],
          }),
        ],
      ),
      [],
      NOW,
    );
    assert.equal(view.localCalls, 5, "only the local:true bucket counts as local");
    assert.equal(view.unpriced, 3, "explicit cloud local:false qwen3:8b must stay non-local and unpriced");
    assert.equal(view.models.length, 2, "local and cloud buckets for same modelId must not merge");
    assert.deepEqual(view.unpricedProviders, ["qwen"]);

    // Mixed named OpenAI unpriced + unrecorded Muse unknown must keep both specific attributions intact
    const mixedCauses = summarize(
      report([
        { ...bucket("gpt-9-unlisted-preview", 4, "2026-09-15"), providerId: "codex" },
        { ...bucket("unknown", 2, "2026-09-15"), providerId: "muse" },
      ]),
      [],
      NOW,
    );
    assert.deepEqual(mixedCauses.unpricedProviders, ["openai"]);
    assert.deepEqual(mixedCauses.unrecordedProviders, ["muse"]);
    const totalsHtml = render(createElement(Totals, { view: mixedCauses }));
    assert.match(totalsHtml, /6 calls have no published price/);
    const chartHtml = render(createElement(DailyChart, { view: mixedCauses, basis: dayBasis(mixedCauses) }));
    assert.ok(chartHtml.length > 0);
    const tip = noPriceTip(
      mixedCauses.unpriced,
      mixedCauses.unpricedUnrecorded,
      mixedCauses.unpricedProviders,
      mixedCauses.unrecordedProviders,
    );
    assert.match(tip, /OpenAI publishes no list price for this model/);
    assert.match(tip, /Muse did not record the model for these calls/);
  });

  it("prices gpt-6.2-*, marks ancilla voice models as $0 local, leaves only muse-wonder-full-1.0 unpriced under Meta, and supports tokens metric override", () => {
    const eightModelReport = report(
      [
        { ...bucket(SPARK, 299, "2026-09-14"), promptTokens: 50_000_000, cachedTokens: 47_000_000, outputTokens: 187_000, providerId: "muse" },
        { ...bucket(WONDER_FULL, 913, "2026-09-14"), promptTokens: 93_000_000, cachedTokens: 90_000_000, outputTokens: 505_000, providerId: "muse" },
        { ...bucket("medgemma", 57, "2026-09-15"), promptTokens: 879_000, cachedTokens: 676_000, outputTokens: 21_000, providerId: "muse" },
        { ...bucket("qwen4-long", 4, "2026-09-15"), promptTokens: 471_000, cachedTokens: 0, outputTokens: 4_600, providerId: "muse" },
        { ...bucket("gpt-6.2-astra", 8, "2026-09-15"), promptTokens: 232_000, cachedTokens: 56_000, outputTokens: 1_200, providerId: "muse" },
        { ...bucket("gpt-6.2-sol", 7, "2026-09-15"), promptTokens: 213_000, cachedTokens: 120_000, outputTokens: 143, providerId: "muse" },
        { ...bucket("ancilla-inkling", 2, "2026-09-15"), promptTokens: 2_800, cachedTokens: 0, outputTokens: 232, providerId: "muse" },
        { ...bucket("ancilla-qwen38-nariq-25", 2, "2026-09-15"), promptTokens: 2_700, cachedTokens: 0, outputTokens: 51, providerId: "muse" },
      ],
      [
        thread("t-wonder", WONDER_FULL, 913, {
          providerId: "muse",
          models: [{ modelId: WONDER_FULL, providerId: "muse", calls: 913, promptTokens: 93_000_000, outputTokens: 505_000, cachedTokens: 90_000_000 }],
        }),
        thread("t-spark", SPARK, 299, {
          providerId: "muse",
          models: [{ modelId: SPARK, providerId: "muse", calls: 299, promptTokens: 50_000_000, outputTokens: 187_000, cachedTokens: 47_000_000 }],
        }),
        thread("t-astra", "gpt-6.2-astra", 8, {
          providerId: "codex",
          models: [{ modelId: "gpt-6.2-astra", providerId: "codex", calls: 8, promptTokens: 232_000, outputTokens: 1_200, cachedTokens: 56_000 }],
        }),
      ],
    );

    const costView = summarize(eightModelReport, [], NOW);
    assert.equal(costView.metric, "cost");
    assert.equal(costView.unpriced, 913, "only muse-wonder-full-1.0 lacks a standalone API price");
    assert.equal(costView.localCalls, 65, "medgemma + qwen4-long + ancilla-inkling + ancilla-qwen38-nariq-25 all count as $0 local");
    assert.deepEqual(costView.unpricedProviders, ["meta"]);

    const astraRow = costView.models.find((m) => m.modelId === "gpt-6.2-astra");
    const solRow = costView.models.find((m) => m.modelId === "gpt-6.2-sol");
    const inklingRow = costView.models.find((m) => m.modelId === "ancilla-inkling");
    const nariqRow = costView.models.find((m) => m.modelId === "ancilla-qwen38-nariq-25");
    assert.ok((astraRow?.cost ?? 0) > 1.4 && (astraRow?.cost ?? 0) < 1.55);
    assert.ok((solRow?.cost ?? 0) > 0.19 && (solRow?.cost ?? 0) < 0.21);
    assert.equal(inklingRow?.local, true);
    assert.equal(nariqRow?.local, true);

    const modelsHtml = render(createElement(Models, { view: costView }));
    assert.match(modelsHtml, /\$8\.00\/M in, \$40\.00\/M out/);
    assert.match(modelsHtml, /\$2\.00\/M in, \$10\.00\/M out/);
    assert.equal((modelsHtml.match(/Meta publishes no price for this model/g) ?? []).length, 1, "only muse-wonder-full-1.0 cites Meta no-price");

    const tokensView = summarize(eightModelReport, [], NOW, "tokens");
    assert.equal(tokensView.metric, "tokens");
    assert.equal(tokensView.models[0]?.modelId, WONDER_FULL, "tokens metric ranks largest token volume first");
    assert.equal(tokensView.threads[0]?.sessionId, "t-wonder");
  });
});
