// First, so that React finds the page when it is loaded.
import { drawnBy, element, focus, host, press, settled, words } from "./fixtures/live-page.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { createRoot, type Container, type Root } from "react-dom/client";
import ts from "typescript";
import { AncillaApp } from "../src/app/AncillaApp.js";
import { ControllerProvider } from "../src/app/context.js";
import type { AncillaClient } from "../src/client.js";
import { AssistantChatPanel } from "../src/components/assistant/AssistantChatPanel.js";
import { DesktopPanel } from "../src/components/assistant/DesktopPanel.js";
import { PersonaPanel } from "../src/components/assistant/PersonaPanel.js";
import { Samples } from "../src/components/assistant/companion/edit.js";
import { badgeCounter } from "../src/components/crew/ActivityBadge.js";
import { CrewDockCard } from "../src/components/crew/CrewCard.js";
import { StalledNotice } from "../src/components/requests/Requests.js";
import { ThreadView } from "../src/components/thread/ThreadView.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { VoicePanel } from "../src/components/voice/VoicePanel.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { ACTIVITY_PARTS, crewView } from "../src/model/crew.js";
import { applyEvents } from "../src/model/fold.js";
import type { AppState } from "../src/model/store.js";
import type { AssistantProfileView, ViewEvent, WorkflowChild } from "../src/types.js";
import { NOW, T0, appState, approvalEvents, at, fold, runEvents, session, taskEvents, thread } from "./crew-fixtures.js";

/**
 * A change of the store draws the components that show what has changed, and no others. The whole window used to be drawn on
 * every change, and some of what it showed was up to date only because of that. Now each part has to see to it by itself.
 */

const MINUTE = 60_000;
const nothing = () => {};
const PLATFORM: Platform = { loadPrefs: () => null, savePrefs: nothing, readHash: () => "", writeHash: nothing, onHashChange: () => nothing, now: () => Date.now(), schedule: () => 0, cancel: nothing, focused: () => true };

/** A server that says nothing by itself. It answers what is asked for under one of these paths and leaves everything else open. */
const server = (answers: Record<string, unknown> = {}): AncillaClient =>
  new Proxy({}, {
    get: (_, name) => {
      if (name === "subscribe") return () => nothing;
      if (name === "voice" || name === "assistant") return (_method: string, path: string) => (path in answers ? Promise.resolve(answers[path]) : new Promise(nothing));
      return () => new Promise(nothing);
    },
  }) as AncillaClient;

let root: Root;
const mount = async (page: ReactElement): Promise<void> => {
  root = createRoot(host as unknown as Container);
  root.render(page);
  await settled();
};
beforeEach(() => mock.timers.enable({ apis: ["Date", "setInterval"], now: NOW }));
afterEach(async () => {
  root?.unmount();
  await settled();
  mock.timers.reset();
  mock.restoreAll();
});

/** Opens the whole app in this state. Its controller does not start, so that only the test changes the store. */
async function openApp(state: Partial<AppState>): Promise<AncillaController> {
  let controller!: AncillaController;
  mock.method(AncillaController.prototype, "start", function (this: AncillaController) {
    controller = this;
    controller.store.set(() => appState({ boot: "ready", env: ENV, ...state }));
    return nothing;
  });
  await mount(createElement(AncillaApp, { client: server(), platform: PLATFORM }));
  return controller;
}

/** Puts one part of the app on the page. */
async function open(part: ReactElement, state: Partial<AppState> = {}, answers: Record<string, unknown> = {}): Promise<AncillaController> {
  const controller = new AncillaController(server(answers), PLATFORM);
  controller.store.set(() => appState(state));
  await mount(createElement(ControllerProvider, { controller, children: createElement(TooltipProvider, { children: part }) }));
  return controller;
}

const change = async (controller: AncillaController, patch: object): Promise<void> => {
  controller.store.set((s) => ({ ...s, ...patch }));
  await settled();
};
const hear = async (controller: AncillaController, ...events: ViewEvent[]): Promise<void> => {
  const threads = controller.store.get().threads;
  await change(controller, { threads: { ...threads, s1: { ...threads["s1"]!, fold: applyEvents(threads["s1"]!.fold, events) } } });
};
/** Lets this much time pass, and everything that is due in it happen. */
const wait = async (minutes: number): Promise<void> => {
  mock.timers.tick(minutes * MINUTE);
  await settled();
};

const ENV = { platform: "linux", runtime: "posix", wslAvailable: false, defaultDistro: null, museFound: true, musePath: "/usr/bin/muse", version: "0.0.0", persistent: true } as AppState["env"];
const PROFILE = {
  id: "p1", enabled: true, name: "Ancilla", persona: "", updatedAt: 1, autonomy: "ask", capturePaused: false, contextBudgetTokens: 0,
  communication: { verbosity: "balanced", tone: "plain", language: "", notes: "" },
  character: { avatar: { form: "orb", hue: 200, glow: 40, detail: 2, seed: 1 }, voice: { archetype: "steady", warmth: 1, humor: 1, directness: 3, curiosity: 1, formality: 1 }, callsUser: "Alex", quirks: [], presence: "tone", showBond: true, setupAt: 1 },
} as unknown as AssistantProfileView;

const started: ViewEvent = { method: "turn/started", at: at(0), params: { turnId: "t1" } };
const goal = (percentComplete: number): ViewEvent => ({ method: "session/goalChanged", at: at(2), params: { goal: { objective: "Sync offline notes", status: "active", percentComplete } } });
const agent = (childId: string, status: string, terminal = "completed"): WorkflowChild => ({ childId, attempt: 1, status, ...(status === "terminal" ? { terminal, durationMs: 2000 } : {}) });
const workflow = (revision: number, children: WorkflowChild[], status = "inProgress"): ViewEvent => ({
  method: status === "completed" ? "item/completed" : "item/updated", at: at(revision),
  params: { item: { itemId: "wf", kind: "workflow", status, revision, turnId: "t1", workflowRunId: "workflow-run-model-tool-call1", entryId: "audit", recordedAt: new Date(at(revision)).toISOString(), children } },
});
/** A thread in which a workflow runs, with a goal, a task in the background and a request for the user. */
const atWork = (events: ViewEvent[] = [goal(20), ...runEvents(), ...taskEvents(), ...approvalEvents()]): Partial<AppState> => ({
  route: { kind: "thread", sessionId: "s1" },
  sessions: { s1: session("s1", "Design the sync"), s2: session("s2", "Fix the build", { live: null }) },
  threads: { s1: thread(fold([started, ...events])) },
});

describe("A change of the store that the page does not show", () => {
  const PAGES: Record<string, { state: Partial<AppState>; says: RegExp }> = {
    "Home": { state: { sessions: { s2: session("s2", "Fix the build", { live: null, scope: "general" }) } }, says: /Start a thread in/ },
    "a thread at work": { state: atWork(), says: /Muse wants to run a shell command.*Sync offline notes/ },
    "Settings": { state: { route: { kind: "settings" } }, says: /Most settings leave running threads alone/ },
    "Usage": { state: { route: { kind: "usage" } }, says: /Thread activity/ },
    "the assistant's page": { state: { route: { kind: "assistant" } }, says: /Opening the assistant/ },
  };
  for (const [page, { state, says }] of Object.entries(PAGES)) {
    it(`draws nothing on ${page}`, async () => {
      const controller = await openApp(state);
      // Some pages are fetched when they are first opened.
      for (let n = 0; n < 500 && !says.test(words()); n += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.match(words(), says);
      assert.deepEqual(await drawnBy(() => change(controller, { unrelated: 1 })), []);
    });
  }

  it("draws nothing beside the open Crew panel either", async () => {
    const controller = await openApp(atWork());
    controller.toggleCrewPanel(true);
    await settled();
    assert.match(words(), /Stop run.*Timeline/);
    assert.deepEqual(await drawnBy(() => change(controller, { unrelated: 1 })), []);
  });

  it("leaves the page alone when it notes how far the user has read, which it does every few seconds in a thread at work", async () => {
    const controller = await openApp(atWork());
    const drawn = await drawnBy(() => controller.markSeen("s1", true));
    assert.ok(controller.store.get().prefs.lastSeen["s1"], "it has been noted");
    assert.deepEqual(drawn.filter((name) => ["Shell", "Main", "ThreadView", "Transcript"].includes(name)), []);
  });

  it("is told from one that it does show: another page, or the sidebar folded away", async () => {
    const controller = await openApp(atWork());
    const away = await drawnBy(() => controller.navigate({ kind: "home" }));
    assert.ok(away.includes("Main") && away.includes("NewThread") && !away.includes("Shell"), away.join(", "));
    const folded = await drawnBy(() => controller.toggleSidebar());
    assert.ok(folded.includes("Shell"), folded.join(", "));
  });

  it("does not have the Activity badge count again", () => {
    let counted = 0;
    const counts = badgeCounter(() => ({ count: (counted += 1), needs: 0 }));
    const state = appState(atWork());
    for (const [key, value] of Object.entries(state)) {
      counts(state);
      const before = counted;
      counts({ ...state, [key]: Array.isArray(value) ? [...value] : value && typeof value === "object" ? { ...value } : `not ${String(value)}` });
      assert.strictEqual(counted > before, (ACTIVITY_PARTS as readonly string[]).includes(key), key);
    }
  });

  it("is not mistaken for another because a selector builds its answer anew each time", () => {
    /** What a selector answers with: its one expression, or everything that it returns. */
    const answers = (selector: ts.Node): ts.Node[] => {
      if (!ts.isArrowFunction(selector) && !ts.isFunctionExpression(selector)) return [];
      if (!ts.isBlock(selector.body)) return [selector.body];
      const returned: ts.Node[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isReturnStatement(node) && node.expression) returned.push(node.expression);
        else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
      };
      visit(selector.body);
      return returned;
    };
    const buildsAnew = (node: ts.Node): boolean => {
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return buildsAnew(node.expression);
      if (ts.isConditionalExpression(node)) return buildsAnew(node.whenTrue) || buildsAnew(node.whenFalse);
      if (ts.isBinaryExpression(node)) return buildsAnew(node.left) || buildsAnew(node.right);
      if (ts.isCallExpression(node)) return /^(Object|Array)\.\w+$|\.(map|filter|flatMap|slice|concat|toSorted)$/.test(node.expression.getText());
      return ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isNewExpression(node);
    };

    let sources = dirname(fileURLToPath(import.meta.url));
    while (!existsSync(join(sources, "packages/ui/src"))) sources = dirname(sources);
    sources = join(sources, "packages/ui/src");
    let selectors = 0;
    const uncompared: string[] = [];
    for (const name of readdirSync(sources, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/.test(name)) continue;
      const source = ts.createSourceFile(name, readFileSync(join(sources, name), "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && node.expression.getText() === "useApp") {
          selectors += 1;
          if (node.arguments.length === 1 && answers(node.arguments[0]!).some(buildsAnew)) uncompared.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    assert.ok(selectors > 300, `the selectors are found (${selectors})`);
    assert.deepEqual(uncompared, [], "pass shallowEqual to useApp here, or select each part by itself");
  });
});

describe("What the page shows", () => {
  it("keeps up with a thread at work: what is written, who asks, how the goal stands and for how long, who works", async () => {
    const controller = await openApp(atWork());
    const activity = () => host.all().map((one) => one.getAttribute("aria-label")).find((label) => label?.startsWith("Activity"));
    const write = (delta: string): ViewEvent => ({ method: "item/delta", at: NOW, params: { itemId: "m1", turnId: "t1", delta } });
    await hear(controller, write("Two designs"));
    await hear(controller, write(" were compared."));
    assert.match(words(), /Two designs were compared\./);

    assert.match(words(), /Muse wants to run a shell command/);
    assert.strictEqual(activity(), "Activity, 1 needs you, 2 working");
    await hear(controller, { method: "approval/resolved", at: NOW, params: { approvalId: "ap-1", decision: "approved" } });
    assert.doesNotMatch(words(), /Muse wants to run a shell command/);
    assert.strictEqual(activity(), "Activity, 2 working");
    const question = { id: "q1", header: "Merge", question: "Which copy wins?", options: [{ label: "The newer one" }], selection: { mode: "single" } };
    await hear(controller, { method: "userInput/requested", at: NOW, params: { userInputId: "in-1", sessionId: "s1", questions: [question] } });
    assert.match(words(), /Which copy wins\?.*The newer one/);
    await hear(controller, { method: "userInput/settled", at: NOW, params: { userInputId: "in-1", outcome: "answered", answers: [] } });
    assert.doesNotMatch(words(), /The newer one/);

    const goalCard = () => words(element("aria-label", "Goal"));
    assert.match(goalCard(), /20 %.*Running for 1m 18s/);
    await hear(controller, goal(60));
    assert.match(goalCard(), /60 %/);
    await wait(2);
    assert.match(goalCard(), /Running for 3m 18s/);

    controller.toggleCrewPanel(true);
    await settled();
    const panel = () => words(element("id", "crew-panel"));
    assert.match(panel(), /1 of 3 done.*Judge judge:perf · Working/);
    await hear(controller, workflow(4, [agent("a", "terminal"), agent("b", "terminal")]));
    assert.match(panel(), /2 of 3 done.*Judge judge:perf · Done/);
    await hear(controller, ...taskEvents("completed"));
    assert.match(panel(), /3 of 3 done/);
    assert.strictEqual(activity(), "Activity, 1 working");
  });

  const conversations = { conversations: [{ id: "c1", title: "Plans", turns: 3, updatedAt: NOW - 5 * MINUTE, project: null }] };
  const AGES: Record<string, { part: ReactElement; answers: Record<string, unknown>; says: RegExp }> = {
    "the last chat with the assistant": { part: createElement(AssistantChatPanel, { profile: PROFILE, bump: 0, changed: nothing }), answers: { "/conversations?limit=50": conversations }, says: /Updated (.+?) ago/ },
    "a spoken conversation": { part: createElement(VoicePanel, {}), answers: { "/conversations": conversations }, says: /3 turns · (.+?) ago/ },
    "the return to the desk": {
      part: createElement(DesktopPanel, { changed: nothing, bump: 0 }),
      answers: {
        "/desktop": {
          supported: true, settings: { watch: true, act: false, dryRun: false }, watching: true, collector: { state: "running", lastError: null }, wifi: { state: "connected", profile: "", ssid: "", since: null },
          open: [], order: { manifest: null, keeper: { armed: false } }, presence: { state: "here", since: null, reason: null },
        },
        "/desktop/findings?limit=200": { findings: [{ id: "f1", key: "k", kind: "away-summary", severity: "minor", title: "All quiet", detail: "Nothing happened.", at: NOW, updatedAt: NOW - 5 * MINUTE, resolvedAt: null, count: 1 }] },
      },
      says: /Back (.+?) ago/,
    },
  };
  for (const [what, { part, answers, says }] of Object.entries(AGES)) {
    it(`goes on telling how long ago ${what} was`, async () => {
      await open(part, {}, answers);
      assert.strictEqual(says.exec(words())?.[1], "5 minutes");
      await wait(10);
      assert.strictEqual(says.exec(words())?.[1], "15 minutes");
    });
  }

  it("greets by the hour where a character is tried out", async () => {
    mock.timers.setTime(new Date(2026, 8, 26, 11, 55).getTime());
    const { character, name } = PROFILE;
    await open(createElement("div", null, createElement(PersonaPanel, { profile: PROFILE, changed: nothing }), createElement(Samples, { draft: character, name })));
    const greetings = () => words().match(/Good \w+, Alex/g);
    // The character's own greeting, and the one among the samples of its voice: on its page, and without a page that keeps time.
    assert.deepEqual(greetings(), ["Good morning, Alex", "Good morning, Alex", "Good morning, Alex"]);
    await wait(10);
    assert.deepEqual(greetings(), ["Good afternoon, Alex", "Good afternoon, Alex", "Good afternoon, Alex"]);
  });

  it("lets a task that has ended leave the dock after ten minutes, also in a thread without a run", async () => {
    const view = crewView(fold(taskEvents("completed")), session("s1", "Docs"), NOW);
    assert.deepEqual([view.runs.length, view.tasks.length], [0, 1]);
    await open(createElement(CrewDockCard, { sessionId: "s1", view, stale: false, readOnly: false, compact: false }));
    assert.match(words(), /npm run docs:build/);
    await wait(11);
    assert.strictEqual(words(), "");
  });

  it("names whoever is to answer, also after the account has got another name", async () => {
    const account = { id: "a1", providerId: "api", name: "Workstation" } as unknown as AppState["providerAccounts"][number];
    const state = { ...atWork(), sessions: { s1: session("s1", "Design the sync", { providerId: "api", accountId: "a1" }) }, providerAccounts: [account] };
    const controller = await open(createElement(StalledNotice, { busy: false, onRetry: nothing }), state);
    assert.match(words(), /Workstation may still be working/);
    await change(controller, { providerAccounts: [{ ...account, name: "Laptop" }] });
    assert.match(words(), /Laptop may still be working/);
  });

  it("tells of a workflow in the transcript what the dock tells of it", async () => {
    const controller = await open(createElement(ThreadView, { sessionId: "s1" }), atWork([workflow(1, [])]));
    const line = () => words(element("data-crew-anchor", "wf"));
    assert.match(line(), /^Started workflow audit · 0 agents/);
    await hear(controller, workflow(2, [agent("a", "started"), agent("b", "started"), agent("c", "scheduled")]));
    assert.match(line(), /^Started workflow audit · 3 agents .*in the dock$/);
    await hear(controller, workflow(3, ["a", "b", "c"].map((id) => agent(id, "terminal")), "completed"));
    assert.match(line(), /^Workflow finished audit · 3 agents .*report in the dock$/);
  });

  it("knows a goal's start and budget as soon as the call that set it has ended", async () => {
    const call = (status: string, visibleOutput = ""): ViewEvent => ({ method: status === "completed" ? "item/completed" : "item/started", at: at(3), params: { item: { itemId: "g1", kind: "toolCall", status, revision: 1, turnId: "t1", tool: "create_goal", args: "{}", visibleOutput } } });
    const controller = await open(createElement(ThreadView, { sessionId: "s1" }), atWork([call("inProgress"), goal(20)]));
    assert.match(words(), /Tokens 0 Cost/);
    await hear(controller, call("completed", JSON.stringify({ goal: { objective: "Sync offline notes", status: "active", percent_complete: 20, created_at_ms: T0, last_progress_at_ms: at(3), token_budget: 50_000 } })));
    assert.match(words(), /Tokens 0 of 50k/);
  });

  it("takes the focus to a row of the Crew panel when a key asks for it, and not later, from what the user does by then", async () => {
    const failed = agent("b", "terminal", "failed");
    const controller = await open(createElement(ThreadView, { sessionId: "s1" }), atWork([...runEvents(), workflow(4, [agent("a", "started"), failed])]));
    controller.toggleCrewPanel(true);
    await settled();
    element("id", "crew-panel").focus();
    // The next one that needs a look. It is the only one, so the second key asks for the row that has the focus already.
    for (let n = 0; n < 2; n += 1) {
      press("n");
      await settled();
      assert.strictEqual(focus().getAttribute("data-agent"), "b");
    }
    const composer = host.all().find(({ tagName }) => tagName === "TEXTAREA")!;
    composer.focus();
    await hear(controller, workflow(5, [agent("a", "terminal"), failed]));
    assert.ok(focus() === composer, `the focus is in the composer, not in ${focus().tagName}`);
  });
});
