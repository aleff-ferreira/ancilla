// The thread's view in a real browser: whichever Edge, Chrome, Chromium or Brave this machine has, skipped with the reason
// when there is none. It opens the demo, which is the real interface on sample data, and uses real clicks, keys and wheel
// turns. packages/ui/test/transcript-scroll.test.ts has the cases in detail, for WebKit too.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CdpConnection } from "@ancilla/server/dist/src/browser/cdp.js";
import { findBrowser } from "@ancilla/server/dist/src/browser/find.js";
import { launchBrowser, type BrowserProcess } from "@ancilla/server/dist/src/browser/launch.js";
import { createServer } from "vite";

const found = findBrowser();
const SKIP: string | false = found.browser ? false : `no browser to drive: ${found.reason}`;

/** What the page shows: the view's position and size, how far its end is, and whether it offers the way there. */
interface Seen {
  top: number;
  height: number;
  content: number;
  fromEnd: number;
  latest: boolean;
}

const SEEN = `(() => {
  const view = document.querySelector('[data-column] .overflow-y-auto');
  if (!view || !document.querySelector('textarea')) return null;
  const latest = [...document.querySelectorAll('button')].some((button) => button.textContent.trim() === 'Latest');
  return { top: view.scrollTop, height: view.clientHeight, content: view.scrollHeight, fromEnd: view.scrollHeight - view.clientHeight - view.scrollTop, latest };
})()`;

test("a thread's view stays at its end while the composer changes, and goes to what the user sends", { skip: SKIP, timeout: 240_000 }, async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const profileDir = mkdtempSync(join(tmpdir(), "ancilla-scroll-real-"));
  // A cache of its own, so that a demo someone has running is not disturbed. It is on the same drive as the sources.
  const cacheDir = join(root, "dist-test", "vite-scroll-real");
  const site = await createServer({
    root,
    configFile: join(root, "vite.config.ts"),
    cacheDir,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  });
  let browser: BrowserProcess | null = null;
  try {
    await site.listen();
    browser = launchBrowser({ path: found.browser!.path, profileDir });
    const cdp = new CdpConnection(browser.toBrowser, browser.fromBrowser);
    const { targetInfos } = await cdp.send<{ targetInfos: Array<{ type: string; targetId: string }> }>("Target.getTargets", {}, undefined, 60_000);
    const { targetId } = targetInfos.find((target) => target.type === "page") ?? (await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" }));
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const send = <T>(method: string, params: Record<string, unknown> = {}) => cdp.send<T>(method, params, sessionId);

    const read = async <T>(expression: string): Promise<T> => {
      const { result, exceptionDetails } = await send<{ result: { value: T }; exceptionDetails?: { text: string } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(`the page answered ${exceptionDetails.text} to ${expression}`);
      return result.value;
    };
    let last: Seen | null = null;
    const until = async (what: string, cond: (seen: Seen) => boolean | Promise<boolean>, ms = 60_000): Promise<Seen> => {
      for (const end = performance.now() + ms; performance.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
        last = await read<Seen | null>(SEEN);
        if (last && (await cond(last))) return last;
      }
      throw new Error(`waited in vain for this: ${what} (${JSON.stringify(last)})`);
    };
    const atEnd = (what: string) => until(`${what}, and the view is at its end`, (seen) => seen.fromEnd <= 2 && !seen.latest, 20_000);

    const press = async (key: string, code: number, text?: string, modifiers = 0) => {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: code, modifiers, ...(text ? { text } : {}) });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code, modifiers });
    };
    const enter = () => press("Enter", 13, "\r");
    const newLine = () => press("Enter", 13, "\r", 8);
    const write = (text: string) => send("Input.insertText", { text });
    /** Presses the middle of what a selector names, or of the button that says `text`. */
    const click = async (selector: string, text = "") => {
      const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((element) => element.textContent.trim().startsWith(${JSON.stringify(text)}) && element.getBoundingClientRect().width > 0)`;
      await until(`${selector} ${text} is there`, () => read<boolean>(`Boolean(${find})`));
      const { x, y } = await read<{ x: number; y: number }>(`(() => { const { x, y, width, height } = ${find}.getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    };
    /** Until the view has come to rest, and the page has heard of the last move. */
    const atRest = () => {
      let top = -1;
      return until("the view stands still", (seen) => seen.top === top || ((top = seen.top), false));
    };
    const scrollUp = async () => {
      const { x, y } = await read<{ x: number; y: number }>(`(() => { const { x, y } = document.querySelector('[data-column] .overflow-y-auto').getBoundingClientRect(); return { x: x + 60, y: y + 60 }; })()`);
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: -260 });
      await until("the user has scrolled up", (seen) => seen.latest);
      return atRest();
    };
    /** A message that goes to this thread, but not from this window. */
    const fromElsewhere = (text: string) => read<boolean>(`window.ancillaDemo.sendTurn(decodeURIComponent(location.hash.replace('#/t/', '')), ${JSON.stringify(text)}).then(() => true)`);
    const idle = () => until("the turn is over", () => read<boolean>(`!document.querySelector('[data-running]')`));

    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
    // The demo pretends to think and to type. Here it does so four times as fast.
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: "const later = window.setTimeout; window.setTimeout = (run, ms, ...rest) => later(run, ms / 4, ...rest);" });
    await send("Page.navigate", { url: `http://127.0.0.1:${(site.httpServer!.address() as { port: number }).port}/demo.html?view=diff&theme=dark&effects=calm` });
    await until("the thread is longer than the window", (seen) => seen.content > seen.height + 200, 120_000);
    let was = await atEnd("a thread is opened");

    await click("button", "Orchestrate");
    await until("the ensemble panel takes room", (seen) => seen.height < was.height - 60);
    await atEnd("the ensemble panel is open");
    await click('[aria-label="Exit Orchestrator Mode"]');
    await until("the panel gives the room back", (seen) => seen.height === was.height);
    was = await atEnd("the ensemble panel is closed");
    await fromElsewhere("From another window");
    await until("output arrives", (seen) => seen.content > was.content + 100);
    await atEnd("output arrives after that");
    await idle();

    await click("textarea");
    await write("first line");
    for (const line of ["second", "third", "fourth"]) {
      await newLine();
      await write(`${line} line`);
    }
    await until("the composer has four lines", (seen) => seen.height < was.height - 60);
    await atEnd("a message of four lines is written");
    await enter();
    await until("the composer is short again", (seen) => seen.height === was.height);
    await atEnd("that message is sent");
    await idle();
    await atEnd("it is answered");

    was = await scrollUp();
    await fromElsewhere("From another window again");
    const now = await until("output arrives", (seen) => seen.content > was.content + 100);
    assert.strictEqual(now.top, was.top, "output does not pull down a user who has scrolled up");
    await idle();
    await click("textarea");
    await write("from here");
    await enter();
    await atEnd("a message is sent by a user who had scrolled up");
    await idle();

    await scrollUp();
    await click("button", "Orchestrate");
    await click("textarea");
    await write("Compare three cache designs");
    await enter();
    await until("the run is in view", () => read<boolean>(`(() => { const view = document.querySelector('[data-column] .overflow-y-auto').getBoundingClientRect(); const run = [...document.querySelectorAll('[data-column] .overflow-y-auto p')].find((p) => p.textContent === 'Compare three cache designs')?.closest('section, article'); const box = run?.getBoundingClientRect(); return Boolean(box) && box.bottom > view.top && box.top < view.bottom; })()`), 20_000);
    await atEnd("a mission is sent by a user who had scrolled up");
    await idle();

    // A run's diagram raises its agents above the lines between them. They must not lie over the way to the end as well.
    await scrollUp();
    await read<number>(`(() => {
      const view = document.querySelector('[data-column] .overflow-y-auto');
      const latest = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Latest');
      const middle = (element) => { const { y, height } = element.getBoundingClientRect(); return y + height / 2; };
      return (view.scrollTop += middle([...view.querySelectorAll('[data-node="lead"]')].at(-1)) - middle(latest));
    })()`);
    assert.ok((await atRest()).latest, "the way to the end is offered over the diagram");
    await click("button", "Latest");
    await atEnd("the way to the end is pressed where it lies over a run's diagram");
  } finally {
    await browser?.killTree();
    await browser?.exited;
    await site.close();
    // Windows may hold a profile file for a moment after the browser exits; a leftover folder is not a failure.
    for (const folder of [profileDir, cacheDir]) {
      try {
        rmSync(folder, { recursive: true, force: true });
      } catch {
        // see above
      }
    }
  }
});
