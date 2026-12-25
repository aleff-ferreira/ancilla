// The demo in a real browser, for tests that need real clicks, keys and wheel turns: the real interface on sample data, in
// whichever Edge, Chrome, Chromium or Brave this machine has.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CdpConnection } from "@ancilla/server/dist/src/browser/cdp.js";
import { findBrowser } from "@ancilla/server/dist/src/browser/find.js";
import { launchBrowser, type BrowserProcess } from "@ancilla/server/dist/src/browser/launch.js";
import { createServer } from "vite";

const found = findBrowser();
/** For a test's `skip`: why it cannot run here, or false when it can. */
export const SKIP: string | false = found.browser ? false : `no browser to drive: ${found.reason}`;

export interface DemoPage {
  send<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** What the page answers to an expression. */
  read<T>(expression: string): Promise<T>;
  /** Opens the demo with these parameters, as `view=diff&effects=calm`. */
  open(query: string): Promise<void>;
  /** Waits for `cond`, and says `what` it was when that was in vain. */
  until(what: string, cond: () => Promise<boolean>, ms?: number): Promise<void>;
  press(key: string, code: number, text?: string, modifiers?: number): Promise<void>;
  write(text: string): Promise<void>;
  /** Presses the middle of what a selector names, or of the button that says `text`. */
  click(selector: string, text?: string): Promise<void>;
}

/** Starts the demo and a browser, hands the page to `use`, and clears both away. `modules` are served along with the demo. */
export async function onDemo(name: string, use: (page: DemoPage) => Promise<void>, modules: Readonly<Record<string, string>> = {}): Promise<void> {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const profileDir = mkdtempSync(join(tmpdir(), `ancilla-${name}-`));
  // A cache of its own, so that a demo someone has running is not disturbed. It is on the same drive as the sources.
  const cacheDir = join(root, "dist-test", `vite-${name}`);
  const site = await createServer({
    root,
    configFile: join(root, "vite.config.ts"),
    cacheDir,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    plugins: [{ name: "test-modules", resolveId: (id) => (id in modules ? id : null), load: (id) => modules[id] ?? null }],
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
    const until = async (what: string, cond: () => Promise<boolean>, ms = 60_000): Promise<void> => {
      for (const end = performance.now() + ms; performance.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) if (await cond()) return;
      throw new Error(`waited in vain for this: ${what}`);
    };

    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
    await send("Page.enable");
    await use({
      send,
      read,
      until,
      open: async (query) => void (await send("Page.navigate", { url: `http://127.0.0.1:${(site.httpServer!.address() as { port: number }).port}/demo.html?${query}` })),
      press: async (key, code, text, modifiers = 0) => {
        await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: code, modifiers, ...(text ? { text } : {}) });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code, modifiers });
      },
      write: async (text) => void (await send("Input.insertText", { text })),
      click: async (selector, text = "") => {
        const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((element) => element.textContent.trim().startsWith(${JSON.stringify(text)}) && element.getBoundingClientRect().width > 0)`;
        await until(`${selector} ${text} is there`, () => read<boolean>(`Boolean(${find})`));
        const { x, y } = await read<{ x: number; y: number }>(`(() => { const { x, y, width, height } = ${find}.getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; })()`);
        for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      },
    });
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
}
