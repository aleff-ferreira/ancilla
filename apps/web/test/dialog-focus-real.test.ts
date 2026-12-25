// Where the keyboard is after the palette, a dialog or a menu, in a real browser (demo-page.ts), with real keys and presses.
// packages/ui/test/focus-return.test.ts has the rules one by one.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SKIP, onDemo } from "./demo-page.js";

const COMPOSER = ".composer-surface textarea";
const PALETTE = "Search threads, projects and actions, in a dialog";
const ADD_PROJECT = "Folder path, Git URL, or Google Drive link, in a dialog";
const RUNNING = `${COMPOSER.split(" ")[0]}[data-running]`;
const MOD = process.platform === "darwin" ? 4 : 2;

/** What has the focus, in words. */
const FOCUS = `(() => {
  const at = document.activeElement;
  if (!at || at === document.body) return 'nothing';
  if (at.matches('${COMPOSER}')) return 'the composer';
  const name = at.getAttribute('aria-label') ?? at.getAttribute('placeholder') ?? at.textContent.trim();
  return name + (at.closest('[role="dialog"]') ? ', in a dialog' : at.closest('[role="menu"]') ? ', in a menu' : '');
})()`;

/** Effects are calm for the machine's sake, but what closes fades, and slowly, so that there is time to do something meanwhile. */
const FADES = `document.head.append(Object.assign(document.createElement('style'), { textContent: ':root[data-effects="calm"] :is(.modal-pop, .overlay-fade, .sheet-in, .pop)[data-state="closed"] { animation-duration: 400ms !important }' }))`;

/** No view uses a sheet yet, so this puts one on the page. */
const SHEET = `
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { Sheet } from ${JSON.stringify(`/@fs/${join(fileURLToPath(new URL("../../../../", import.meta.url)), "packages/ui/src/components/ui/overlays.tsx").replace(/\\/g, "/").replace(/^\//, "")}`)};
function Page() {
  const [open, setOpen] = useState(false);
  window.openSheet = () => setOpen(true);
  return createElement(Sheet, { open, onOpenChange: setOpen, title: "A sheet" }, "What it says");
}
createRoot(document.body.appendChild(document.createElement("div"))).render(createElement(Page));
`;

test("the keyboard goes back to where it was when a dialog closes", { skip: SKIP, timeout: 300_000 }, (t) =>
  onDemo("focus-real", async ({ send, read, until, open, press, write, click }) => {
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const focus = () => read<string>(FOCUS);
    const text = () => read<string>(`document.querySelector('${COMPOSER}').value`);
    const count = (selector: string) => read<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
    const layers = (state = "") => count(`:is([role="dialog"], [role="menu"])${state}`);
    const has = async (what: string) => {
      let last = "";
      await until(`${what} has the focus`, async () => (last = await focus()) === what, 10_000).catch((error: Error) => { throw new Error(`${error.message}, but it was on: ${last}`); });
    };
    const gone = () => until("nothing lies over the page", async () => (await layers()) === 0, 10_000);
    /** Letter by letter, unlike `write`: a page that takes them for shortcuts gets them as such. */
    const type = async (words: string) => {
      for (const key of words) await press(key, key.toUpperCase().charCodeAt(0), key);
    };
    /**
     * Until the topmost dialog listens for Escape, a moment after it has come: Radix lets the mouse into it in the same step.
     * Before that, the key is lost, or closes the dialog below.
     */
    const listens = async () => {
      await until("the topmost dialog listens", () => read<boolean>(`[...document.querySelectorAll('[role="dialog"][data-state="open"]')].at(-1)?.style.pointerEvents === 'auto'`));
      await pause(100);
    };
    /** Does this until the topmost layer closes, for one that may not listen yet. */
    const closeBy = async (act: () => Promise<unknown>) => {
      const were = await layers('[data-state="open"]');
      for (let n = 0; n < 40; n += 1) {
        await act();
        if ((await layers('[data-state="open"]')) < were) return;
        await pause(25);
      }
      throw new Error("tried in vain to close what lies over the page");
    };
    const escape = () => closeBy(() => press("Escape", 27));
    const enter = () => press("Enter", 13, "\r");
    const move = (x: number, y: number) => send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    /** Moves the mouse to a menu's row until there are so many menus: a row that has a submenu opens it. */
    const point = (row: string, menus: number) =>
      until(`${row} is pointed at, and ${menus} menus are open`, async () => {
        const at = await read<{ x: number; y: number } | null>(`(() => { const box = [...document.querySelectorAll('[role="menuitem"]')].findLast((item) => item.textContent.startsWith(${JSON.stringify(row)}))?.getBoundingClientRect(); return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null; })()`);
        if (!at) return false;
        await move(at.x - 3, at.y);
        await move(at.x, at.y);
        return (await count('[role="menu"]')) === menus;
      }, 10_000);

    /** Whether anything fades. The machine may have its animations switched off, so this does not leave it to the machine. */
    const motion = (value: "no-preference" | "reduce") => send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
    const openThread = async (query: string) => {
      await open(`${query}&theme=dark&effects=calm`);
      await until("the thread is open", () => read<boolean>(`Boolean(document.activeElement?.matches('${COMPOSER}'))`), 120_000);
      await read(`(${FADES}, true)`);
    };
    const palette = async () => {
      await press("k", 75, undefined, MOD);
      await has(PALETTE);
    };
    const choose = async (action: string) => {
      await palette();
      await write(action);
      await until(`${action} is found`, () => read<boolean>(`document.querySelector('[cmdk-item][data-selected="true"]')?.textContent.startsWith(${JSON.stringify(action)}) ?? false`));
      await enter();
    };
    /** How every case begins: someone writes in the composer. */
    const writing = async (words = "one ") => {
      await click(COMPOSER);
      await read(`document.querySelector('${COMPOSER}').select()`);
      await type(words);
    };
    /** Goes on at once, while what has closed may still fade, and again when it has gone. */
    const goesOn = async (was = "one ") => {
      await type("two ");
      await gone();
      await type("three");
      assert.deepStrictEqual({ text: await text(), focus: await focus() }, { text: `${was}two three`, focus: "the composer" });
    };

    await motion("no-preference");
    await openThread("view=diff");
    // A case that failed may have left something open, which is no reason for the next one to fail.
    t.beforeEach(async () => {
      for (let n = 0; n < 30 && (await layers()) > 0; n += 1) {
        await press("Escape", 27);
        await pause(100);
      }
    });

    await t.test("the palette, however it closes", async () => {
      await writing();
      await palette();
      await escape();
      assert.strictEqual(await layers('[data-state="closed"]'), 1, "the palette still fades while the user goes on");
      await goesOn();
      await writing();
      await palette();
      await closeBy(async () => { for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: 12, y: 700, button: "left", clickCount: 1 }); await pause(20); });
      await goesOn();
      await writing();
      await choose("Use light theme");
      await goesOn();
    });

    await t.test("the caret stays where it was", async () => {
      await writing("one three");
      for (const _ of "three") await press("ArrowLeft", 37);
      await palette();
      await escape();
      await type("two ");
      assert.strictEqual(await text(), "one two three");
    });

    await t.test("the palette, called back while it fades", async () => {
      await writing();
      await palette();
      await escape();
      await palette();
      await type("theme");
      assert.strictEqual(await read(`document.querySelector('[cmdk-input]').value`), "theme");
      await escape();
      await goesOn();
    });

    await t.test("a dialog that was opened from the palette", async () => {
      await writing();
      await choose("Add project");
      await has(ADD_PROJECT);
      await until("the palette has gone", async () => (await count(".command-palette")) === 0);
      assert.strictEqual(await focus(), ADD_PROJECT, "the palette takes nothing along");
      await escape();
      await goesOn();
    });

    await t.test("a dialog that was opened by its button", async () => {
      for (const [button, field] of [["Add project", ADD_PROJECT], ["Configure orchestrator ensemble", "Filter available models by name, provider, or specialty…, in a dialog"]] as const) {
        await writing();
        await click(`[aria-label="${button}"]`);
        await has(field);
        await escape();
        await goesOn();
      }
      await click('[aria-label="Exit Orchestrator Mode"]'); // Its studio switches it on.
      // With the keys one was on the button, and is again.
      await read(`document.querySelector('[aria-label="Add project"]').focus()`);
      await enter();
      await has(ADD_PROJECT);
      await escape();
      await gone();
      assert.strictEqual(await focus(), "Add project");
    });

    await t.test("a dialog that was opened from a menu", async () => {
      const inDialog = () => until("the dialog has the focus", async () => (await focus()).endsWith(", in a dialog"), 10_000);
      await writing();
      await click('[aria-label^="Model: "]');
      await click('[role="menuitem"]', "Other model");
      await inDialog();
      await until("the menu has gone", async () => (await count('[role="menu"]')) === 0);
      await inDialog();
      await escape();
      await goesOn();
      await writing();
      await click('[aria-label^="Permissions: "]');
      await click('[role="menuitemradio"]', "Full access");
      await inDialog();
      await closeBy(() => click('[role="dialog"] button', "Keep asking"));
      await goesOn();
    });

    await t.test("the palette over another dialog gives the focus back to that one", async () => {
      await writing();
      await click('[aria-label="Add project"]');
      await has(ADD_PROJECT);
      await palette();
      await listens();
      await escape();
      assert.strictEqual(await focus(), ADD_PROJECT);
      await until("the palette has gone", async () => (await count(".command-palette")) === 0);
      assert.strictEqual(await focus(), ADD_PROJECT);
      await escape();
      await goesOn();
    });

    await t.test("a drawer that goes at once, and a sheet", async () => {
      await writing();
      await choose("Activity");
      await until("the drawer has the focus", async () => (await count('[role="dialog"][aria-label="Activity"]')) === 1 && (await focus()).endsWith(", in a dialog"));
      await listens();
      // In one breath with the next word: Radix says that a dialog has gone only after the keys that are waiting.
      await Promise.all([press("Escape", 27), type("two ")]);
      await gone();
      assert.deepStrictEqual([await text(), await focus()], ["one two ", "the composer"]);
      await read(`import("/sheet-page.js").then(() => true)`);
      await until("the sheet can be opened", () => read<boolean>(`typeof window.openSheet === 'function'`));
      await writing();
      await read(`window.openSheet()`);
      await has("Close, in a dialog");
      await escape();
      await goesOn();
    });

    await t.test("what was opened from a menu keeps the focus while the menu fades under the mouse", async () => {
      const LUMEN = '[aria-label="lumen-web actions"]';
      await writing();
      await click(LUMEN);
      await point("New thread", 1);
      await click('[role="menuitem"]', "New thread");
      for (const x of [500, 520, 540]) await move(x, 300);
      await goesOn("");
      await click(LUMEN);
      await point("Folders", 2);
      await point("lumen-web", 3);
      await point("Rename folder", 3);
      await click('[role="menuitem"]', "Rename folder");
      await has("Folder display name, in a dialog");
      await until("the menus have gone", async () => (await count('[role="menu"]')) === 0);
      await type("web");
      assert.strictEqual(await read(`document.querySelector('[aria-label="Folder display name"]').value`), "web");
      await escape();
      await gone();
    });

    await t.test("a thread that was chosen in the palette keeps it", async () => {
      await writing();
      await choose("Fix low-contrast muted text");
      await until("the other thread is open", async () => (await count('[aria-label="Approval needed"]')) === 1);
      await goesOn("");
    });

    await t.test("a letter does not answer the approval that waits in that thread", async () => {
      await writing();
      await palette();
      await escape();
      await gone();
      await type("a");
      await pause(300);
      assert.deepStrictEqual([await text(), await count('[aria-label="Approval needed"]')], ["one a", 1]);
    });

    await t.test("a thread that comes up behind a dialog leaves it the focus, and has it afterwards", async () => {
      await writing();
      await click('[aria-label="Add project"]');
      await has(ADD_PROJECT);
      await read(`history.back()`);
      await until("the first thread is back", async () => (await count('[aria-label="Approval needed"]')) === 0);
      await type("x");
      assert.deepStrictEqual(await read(`[document.activeElement.value, ${FOCUS}]`), ["x", ADD_PROJECT]);
      await escape();
      assert.strictEqual(await focus(), "the composer");
      await palette();
      await read(`history.forward()`);
      await until("the other thread is back", async () => (await count('[aria-label="Approval needed"]')) === 1);
      assert.strictEqual(await focus(), PALETTE);
      await escape();
      assert.strictEqual(await focus(), "the composer");
    });

    await motion("reduce"); // From here on, what closes goes at once.
    await openThread("view=agents");

    await t.test("the palette, closed and called back in one breath", async () => {
      await writing();
      await palette();
      await listens();
      await Promise.all([press("Escape", 27), press("k", 75, undefined, MOD)]);
      await has(PALETTE);
      await escape();
      await goesOn();
    });

    await t.test("Escape, pressed twice or held, closes the dialog and leaves the turn alone", async () => {
      const running = () => count(RUNNING);
      assert.strictEqual(await running(), 1);
      await palette();
      await escape();
      await press("Escape", 27);
      await gone();
      await pause(100);
      assert.deepStrictEqual([await running(), await focus()], [1, "the composer"], "pressed twice");
      await pause(500);
      await palette();
      await escape();
      for (let n = 0; n < 30; n += 1) {
        await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, autoRepeat: true });
        await pause(30);
      }
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      assert.deepStrictEqual([await running(), await focus()], [1, "the composer"], "held");
      await pause(500);
      await press("Escape", 27);
      await until("a later Escape stops the turn, as ever", async () => (await running()) === 0, 10_000);
    });

    await t.test("Escape in a dialog leaves the panel behind it open", async () => {
      await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 820, deviceScaleFactor: 1, mobile: false });
      await openThread("view=agents&panel=crew");
      await writing();
      await click("#crew-panel [role=row]");
      await has("Run Monitor");
      await type("x");
      await until("it asks whether to stop the run", async () => (await focus()).endsWith(", in a dialog"));
      await escape();
      await gone();
      assert.deepStrictEqual([await count("#crew-panel"), await focus(), await text()], [1, "Run Monitor", "one "], "the keys that were used on the panel go on there");
    });
  }, { "/sheet-page.js": SHEET }));
