import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ControllerProvider, useApp } from "../src/app/context.js";
import type { AncillaClient } from "../src/client.js";
import { Transcript } from "../src/components/thread/Transcript.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, blankThread } from "../src/model/controller.js";
import { applyEvents } from "../src/model/fold.js";
import type { OrchestratorAgentSelection, OrchestratorRunView, SessionSummary, ShellRun, ViewEvent } from "../src/types.js";
import { fakeResearchRun } from "./fixtures/research.js";
import { ScrollingPage, type Engine } from "./fixtures/scrolling-page.js";

/**
 * Where the view of a thread is, in the two engines Ancilla runs in: Chromium (WebView2 on Windows, browsers) and WebKit
 * (WebKitGTK on Linux). The transcript and the controller are the real ones; the page is `fixtures/scrolling-page.ts`.
 */

const START = Date.UTC(2026, 8, 26, 14, 0, 0);
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();

/** A finished turn: what was asked and what was answered. */
const turn = (id: string, minute: number): ViewEvent[] => [
  { method: "item/completed", params: { item: { itemId: `u-${id}`, kind: "userMessage", status: "completed", revision: 1, turnId: id, text: `Question ${id}`, recordedAt: at(minute) } } },
  { method: "item/completed", params: { item: { itemId: `a-${id}`, kind: "agentMessage", status: "completed", revision: 1, turnId: id, text: `Answer ${id}, first part.\n\nSecond part.\n\nThird part.`, recordedAt: at(minute) } } },
  { method: "turn/completed", params: { turnId: id, terminal: "completed" } },
];

const LEAD: OrchestratorAgentSelection = { providerId: "codex", accountId: null, modelId: "gpt-5.4" };
const run = (runId: string, prompt: string): OrchestratorRunView => ({
  runId, sessionId: "s1", status: "running", phase: "planning", prompt, wave: 0, maxWaves: 4, waves: [], blackboard: [], synergiesTriggered: [],
  blueprint: { executors: [], families: [], synergies: [], warnings: [], orchestrator: { ...LEAD, refKey: "codex::gpt-5.4", displayLabel: "GPT-5.4", profile: {} } },
  config: { orchestrator: LEAD, executors: [LEAD], strategy: "adaptive", verificationPolicy: "auto", workspaceAccess: "read-only", maxWaves: 4, maxParallel: 2 },
  synthesis: null, synthesisPath: null, failure: null, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
  createdAt: at(200), startedAt: at(200), endedAt: null,
}) as unknown as OrchestratorRunView;

function Thread() {
  const thread = useApp((s) => s.threads["s1"]);
  return thread ? createElement(Transcript, { sessionId: "s1", thread }) : null;
}

/** Opens a thread of twenty turns, much longer than the window, and hands it to `use` once it stands still. */
async function inThread(engine: Engine, use: (thread: { page: ScrollingPage; controller: AncillaController; output: (events: ViewEvent[]) => void }) => Promise<void>): Promise<void> {
  const page = new ScrollingPage(engine);
  const client = {
    sendTurn: async () => ({ turnId: "sent", disposition: "started" }),
    startResearch: async (sessionId: string, question: string) => fakeResearchRun({ sessionId, question, createdAt: at(200) }),
    startOrchestratorRun: async (_: string, prompt: string) => run("mine", prompt),
    runShellProxy: async (sessionId: string, command: string): Promise<ShellRun> => ({ id: "r1", sessionId, command, exitCode: 0, output: "a\nb", truncated: false, durationMs: 12, at: at(200) }),
  } as unknown as AncillaClient;
  let now = Date.parse(at(200));
  const nothing = () => {};
  const controller = new AncillaController(client, { loadPrefs: () => null, savePrefs: nothing, readHash: () => "#/t/s1", writeHash: nothing, onHashChange: () => nothing, now: () => (now += 1), schedule: () => 0, cancel: nothing, focused: () => true });
  const fold = applyEvents(blankThread().fold, Array.from({ length: 20 }, (_, n) => turn(String(n), n)).flat());
  controller.store.set((s) => ({
    ...s,
    route: { kind: "thread", sessionId: "s1" },
    sessions: { s1: { sessionId: "s1", cwd: "/work/app", title: "Caches", live: null } as unknown as SessionSummary },
    threads: { s1: { ...blankThread(), load: "ready", fold } },
    orchestratorDraft: { ...s.orchestratorDraft, orchestrator: LEAD, executors: [LEAD] },
  }));
  const output = (events: ViewEvent[]) =>
    controller.store.set((s) => ({ ...s, threads: { ...s.threads, s1: { ...s.threads["s1"]!, fold: applyEvents(s.threads["s1"]!.fold, events) } } }));

  const root = createRoot(page.host as unknown as Element);
  try {
    flushSync(() => root.render(createElement(ControllerProvider, { controller, children: createElement(TooltipProvider, { children: createElement(Thread) }) })));
    await comesToEnd(page, "the thread opens");
    assert.ok(page.top > 2000, `the thread is much longer than the window (${page.top} px)`);
    await use({ page, controller, output });
  } finally {
    root.unmount();
    // What React still has to clean up needs the page.
    await new Promise((resolve) => setTimeout(resolve, 5));
    page.close();
  }
}

/** The end is in view in every one of the next pictures, not only in the last. */
async function staysAtEnd(page: ScrollingPage, what: string, frames = 6): Promise<void> {
  let most = 0;
  await page.paint(frames, () => { most = Math.max(most, page.fromEnd); });
  assert.ok(most <= 1, `${what}: the end was ${most} px away`);
}

/** The view gets to the end, in however many pictures as long as it moves, and then it stays there. */
async function comesToEnd(page: ScrollingPage, what: string): Promise<void> {
  let still = 0;
  do {
    const before = page.top;
    await page.paint();
    still = page.top === before ? still + 1 : 0;
  } while (page.fromEnd > 1 && still < 15);
  await staysAtEnd(page, what, 3);
}

for (const engine of ["Chromium", "WebKit"] as const) {
  describe(`The view of a thread in ${engine}`, () => {
    it("stays at the end when the ensemble panel opens above the input, and when it closes", async () => {
      await inThread(engine, async ({ page, output }) => {
        page.exchangeComposer(232, 92);
        await staysAtEnd(page, "the panel opens");
        page.exchangeComposer(120, 92);
        await staysAtEnd(page, "the panel closes");
        output(turn("next", 100));
        await comesToEnd(page, "output after that");
      });
    });

    it("stays at the end while a message of several lines is typed", async () => {
      await inThread(engine, async ({ page, output }) => {
        for (const height of [144, 168, 192]) {
          page.composer = height;
          await staysAtEnd(page, `a composer of ${height} px`, 2);
          page.typeKey();
          await staysAtEnd(page, `a key in a composer of ${height} px`, 2);
        }
        output(turn("next", 100));
        await comesToEnd(page, "output after that");
      });
    });

    it("goes to what the user sends, wherever they had scrolled to, and stays with it", async () => {
      const sends: Record<string, (controller: AncillaController) => Promise<unknown>> = {
        "a message": (controller) => controller.send("What about write-through?"),
        "a prompt that is sent again": (controller) => controller.retryTurn("s1", "Question 3"),
        "a mission for the Orchestrator": (controller) => controller.orchestrate("Compare cache designs"),
        "a research question": (controller) => controller.research("How do caches fail?"),
        "a shell command": (controller) => controller.send("!ls"),
      };
      for (const [what, send] of Object.entries(sends)) {
        await inThread(engine, async ({ page, controller, output }) => {
          page.scroll(-1500);
          await page.paint(3);
          await send(controller);
          await comesToEnd(page, what);
          output(turn("answer", 201));
          await comesToEnd(page, `the answer to ${what}`);
        });
      }
    });

    it("leaves a user who has scrolled up where they are", async () => {
      await inThread(engine, async ({ page, controller, output }) => {
        page.scroll(-1500);
        await page.paint(3);
        const { top } = page;
        const stands = async (what: string) => {
          await page.paint(40);
          assert.strictEqual(page.top, top, what);
        };
        output(turn("next", 100));
        await stands("output arrives");
        controller.store.set((s) => ({ ...s, threads: { ...s.threads, s1: { ...s.threads["s1"]!, orchestratorRuns: [run("theirs", "Started somewhere else")] } } }));
        await stands("a run that was started elsewhere arrives");
        page.exchangeComposer(232, 92);
        await stands("the panel opens");
        page.typeKey();
        await stands("a key is typed");
        page.exchangeComposer(120, 92);
        await stands("the panel closes");
      });
    });

    it("keeps a place a little above the end when the composer grows and shrinks", async () => {
      await inThread(engine, async ({ page, output }) => {
        page.scroll(-40);
        await page.paint(3);
        const left = page.fromEnd;
        page.exchangeComposer(232, 92);
        await page.paint(40);
        assert.strictEqual(page.fromEnd, left, "the panel opens");
        page.exchangeComposer(120, 92);
        await page.paint(40);
        assert.strictEqual(page.fromEnd, left, "the panel closes");
        const { top } = page;
        output(turn("next", 100));
        await page.paint(40);
        assert.strictEqual(page.top, top, "output does not pull");
      });
    });

    it("follows again when what a turn did folds away and that leaves the view at the end", async () => {
      await inThread(engine, async ({ page, output }) => {
        const commands = Array.from({ length: 12 }, (_, n): ViewEvent => ({
          method: "item/completed",
          params: { item: { itemId: `tool-${n}`, kind: "toolCall", tool: "bash", status: "completed", revision: 1, turnId: "live", args: JSON.stringify({ command: `step ${n}` }) } },
        }));
        output([{ method: "turn/started", params: { turnId: "live" } }, ...commands]);
        await comesToEnd(page, "commands run");
        page.scroll(-200);
        await page.paint(3);
        output(turn("live", 100));
        await page.paint(6);
        assert.ok(page.fromEnd <= 1, `the turn is over and its commands are one line (${page.fromEnd} px left)`);
        output(turn("next", 101));
        await comesToEnd(page, "output after that");
      });
    });

    it("does not go back when a row takes the place of another, or when room and output come at once", async () => {
      await inThread(engine, async ({ page, output }) => {
        const tool = (status: string, revision: number): ViewEvent => ({
          method: status === "completed" ? "item/completed" : "item/started",
          params: { item: { itemId: "tool", kind: "toolCall", tool: "bash", status, revision, turnId: "live", args: JSON.stringify({ command: "git status" }) } },
        });
        /** The position never goes back further than to the end. */
        const goesOn = async (what: string) => {
          let before = page.top;
          await page.paint(8, () => {
            assert.ok(page.top >= before || page.fromEnd <= 1, `${what}: the view went back from ${before} to ${page.top}, ${page.fromEnd} px from the end`);
            before = page.top;
          });
        };
        output([{ method: "turn/started", params: { turnId: "live" } }, tool("inProgress", 1)]);
        await comesToEnd(page, "a command runs");
        output([tool("completed", 2)]);
        await goesOn("the command has run");
        await comesToEnd(page, "the command has run");
        page.exchangeComposer(232, 92);
        await comesToEnd(page, "a card opens above the input");
        page.exchangeComposer(120, 92);
        output(turn("live", 100));
        await goesOn("the card closes as the answer arrives");
        await comesToEnd(page, "the answer");
      });
    });
  });
}
