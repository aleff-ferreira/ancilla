import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { dialogCloses, dialogHearsEscape, dialogOpens, focusIsOutside, giveFocusBack, takeFocusAgain, watchFocus, type OpenDialog } from "../src/components/ui/focusReturn.js";

/**
 * Where the keyboard goes when a dialog closes, rule by rule, on a page of nothing but elements that can have the focus.
 * apps/web/test/dialog-focus-real.test.ts has the real dialogs, in a browser.
 */

type Listener = (event: Record<string, unknown>) => void;

class Page {
  readonly heard = new Map<string, Set<Listener>>();
  readonly body = new El(this, "the page", null);
  activeElement: El = this.body;
  time = 1000;
  addEventListener(type: string, listener: Listener): void { this.heard.set(type, (this.heard.get(type) ?? new Set()).add(listener)); }
  removeEventListener(type: string, listener: Listener): void { this.heard.get(type)?.delete(listener); }
  tell(type: string, event: Record<string, unknown>): void { for (const listener of this.heard.get(type) ?? []) listener(event); }
  /** A key, and whether what lies behind the document's own listeners hears of it. */
  key(key: string, after = 1000): boolean {
    let heard = true;
    this.time += after;
    this.tell("keydown", { key, target: this.activeElement, timeStamp: this.time, stopPropagation: () => (heard = false) });
    return heard;
  }
  /** The mouse, or a finger, presses this, and it takes the focus as a button does. */
  press(element: El, pointerType = "mouse"): void {
    this.tell("pointerdown", { target: element, pointerType });
    element.focus();
  }
}

class El {
  parent: El | null = null;
  disabled = false;
  state = "open";
  selectionStart: number | undefined;
  constructor(readonly page: Page, readonly name: string, readonly role: string | null) {}
  add(name: string, role: string | null = null): El { const child = new El(this.page, name, role); child.parent = this; return child; }
  /** Something one can write in. */
  addField(name: string): El { const child = this.add(name); child.selectionStart = 0; return child; }
  get isConnected(): boolean { return this === this.page.body || (this.parent?.isConnected ?? false); }
  contains(other: El | null): boolean { for (let at = other; at; at = at.parent) if (at === this) return true; return false; }
  matches(selector: string): boolean {
    const roles = [...selector.matchAll(/\[role="(\w+)"\]/g)].map(([, role]) => role);
    return roles.includes(this.role ?? "") && (!selector.includes('[data-state="closed"]') || this.state === "closed");
  }
  closest(selector: string): El | null { for (let at: El | null = this; at; at = at.parent) if (at.matches(selector)) return at; return null; }
  /** As browsers do it: what has the focus is told first, and whoever hears of that can still turn it elsewhere. */
  focus(): void {
    const { page } = this;
    const was = page.activeElement;
    if (!this.isConnected || this.disabled || was === this) return;
    page.activeElement = page.body;
    if (was !== page.body) page.tell("focusout", { target: was, relatedTarget: this });
    if (page.activeElement !== page.body) return;
    page.activeElement = this;
    page.tell("focusin", { target: this, relatedTarget: was });
  }
  remove(): void {
    if (this.contains(this.page.activeElement)) this.page.activeElement = this.page.body;
    this.parent = null;
  }
}

let page: Page;
let composer: El;
let stopWatching: () => void;
const opened: OpenDialog[] = [];
/** What has the focus. */
const at = (): string => page.activeElement.name;
const documentBefore = Object.getOwnPropertyDescriptor(globalThis, "document");

beforeEach(() => {
  page = new Page();
  Object.defineProperty(globalThis, "document", { value: page, configurable: true });
  stopWatching = watchFocus();
  composer = page.body.addField("composer");
  composer.focus();
});
afterEach(() => {
  for (const dialog of opened.splice(0)) dialogCloses(dialog);
  stopWatching();
  if (documentBefore) Object.defineProperty(globalThis, "document", documentBefore);
  else delete (globalThis as { document?: unknown }).document;
});

/** A dialog with a field, that is opened and closed as `useFocusReturn` does it. */
function dialogOf(name = "dialog") {
  const content = new El(page, name, "dialog");
  const input = content.addField(`field of the ${name}`);
  const ref: { current: El | null } = { current: null };
  const record = { content: ref, under: null, due: false } as unknown as OpenDialog;
  return {
    content, input, record,
    open() {
      opened.push(record);
      dialogOpens(record);
      content.parent = page.body;
      content.state = "open";
      ref.current = content;
      input.focus();
      return this;
    },
    /** It fades, and what is in it can still have the focus. */
    close() {
      content.state = "closed";
      dialogCloses(record);
      giveFocusBack(record);
      return this;
    },
    /** It is off the page. */
    go() {
      content.remove();
      ref.current = null;
      giveFocusBack(record);
      return this;
    },
  };
}

describe("the focus after a dialog", () => {
  it("is back where it was as soon as the dialog closes, while it still fades", () => {
    const palette = dialogOf("palette").open();
    assert.equal(at(), "field of the palette");
    palette.close();
    assert.equal(at(), "composer");
    palette.go();
    assert.equal(at(), "composer");
  });

  it("is back when the dialog is taken off the page without closing first", () => {
    const drawer = dialogOf("drawer").open();
    dialogCloses(drawer.record);
    drawer.go();
    assert.equal(at(), "composer");
  });

  it("does not go to what has gone with the palette or the menu that opened the dialog", () => {
    const palette = dialogOf("palette").open();
    palette.content.state = "closed";
    dialogCloses(palette.record);
    const dialog = dialogOf().open();
    palette.go();
    assert.equal(at(), "field of the dialog", "nor is it taken from the dialog that has just opened");
    dialog.close();
    assert.equal(at(), "composer");

    const menu = page.body.add("menu", "menu");
    menu.add("item").focus();
    const other = dialogOf().open();
    menu.remove();
    other.close();
    assert.equal(at(), "composer");
  });

  it("is left with a thread that has taken it", () => {
    const palette = dialogOf("palette").open();
    composer.remove();
    const next = page.body.addField("composer of the next thread");
    palette.content.state = "closed";
    dialogCloses(palette.record);
    next.focus();
    giveFocusBack(palette.record);
    assert.equal(at(), "composer of the next thread");
    palette.go();
    assert.equal(at(), "composer of the next thread");
  });

  it("is not given anywhere by a dialog that never opened", () => {
    page.activeElement = page.body;
    giveFocusBack(dialogOf().record);
    assert.equal(at(), "the page");
  });
});

describe("the focus after a dialog that a button opened", () => {
  let button: El;
  beforeEach(() => (button = page.body.add("button")));

  it("goes back to the field that was written in, if the mouse pressed the button", () => {
    page.press(button);
    assert.equal(at(), "button");
    const dialog = dialogOf().open();
    page.key("Escape");
    dialog.close();
    assert.equal(at(), "composer");
  });

  it("goes back to the button if the keys are used on it, or if a finger pressed it", () => {
    button.focus();
    page.key("Enter");
    dialogOf().open().close().go();
    assert.equal(at(), "button", "reached by the keys");

    composer.focus();
    page.press(button);
    page.key("x");
    dialogOf().open().close().go();
    assert.equal(at(), "button", "pressed, and then used by the keys");

    composer.focus();
    page.press(button, "touch");
    dialogOf().open().close().go();
    assert.equal(at(), "button", "in the field, a phone would bring up its keyboard");
  });

  it("goes back to the button when the field takes it no more", () => {
    page.press(button);
    const dialog = dialogOf().open();
    composer.disabled = true;
    dialog.close();
    assert.equal(at(), "button");
  });
});

describe("the focus while a dialog is open", () => {
  it("goes back into the dialog below when the one above closes", () => {
    const below = dialogOf("dialog below").open();
    const above = dialogOf("palette").open().close();
    assert.equal(at(), "field of the dialog below");
    above.go();
    below.close();
    assert.equal(at(), "composer");
  });

  it("goes to the dialog below itself, and not behind it, when what had it there has gone", () => {
    const below = dialogOf("dialog below").open();
    const above = dialogOf("palette").open();
    below.input.remove();
    above.close();
    assert.equal(at(), "dialog below");
  });

  it("goes back into the menu that the dialog opened over", () => {
    page.body.add("menu", "menu").add("item").focus();
    dialogOf("palette").open().close();
    assert.equal(at(), "item");
  });

  it("stays in the dialog when a thread comes up behind it, whose composer has it afterwards", () => {
    const dialog = dialogOf().open();
    composer.remove();
    page.body.addField("composer of the next thread").focus();
    assert.equal(at(), "field of the dialog");
    dialog.close();
    assert.equal(at(), "composer of the next thread");
  });

  it("stays in the dialog when the button of the menu that opened it asks for it, and does not go there afterwards", () => {
    const dialog = dialogOf().open();
    page.body.add("button").focus();
    assert.equal(at(), "field of the dialog");
    dialog.close();
    assert.equal(at(), "composer");
  });

  it("goes back into a dialog that is called back while it fades", () => {
    const palette = dialogOf("palette").open().close();
    assert.equal(at(), "composer");
    dialogOpens(palette.record);
    takeFocusAgain(palette.record);
    assert.equal(at(), "field of the palette");
    palette.close();
    assert.equal(at(), "composer");
  });
});

describe("Escape", () => {
  it("is for the dialog that hears it alone, and so is a second one right after, but not a later one", () => {
    let heard = true;
    dialogHearsEscape({ timeStamp: page.time, stopPropagation: () => (heard = false) } as unknown as KeyboardEvent);
    assert.equal(heard, false);
    assert.equal(page.key("Escape", 250), false, "in the composer it would stop the turn");
    assert.equal(page.key("e", 10), true);
    assert.equal(page.key("Escape", 500), true);
  });
});

describe("a menu that has closed", () => {
  it("learns whether what it opened has the focus, or whether its own button should", () => {
    const menu = page.body.add("menu", "menu");
    const isOutside = () => focusIsOutside(menu as unknown as Element);
    menu.add("item").focus();
    assert.equal(isOutside(), false);
    menu.remove();
    assert.equal(isOutside(), false, "it was lost with the menu");
    page.body.add("panel").focus();
    assert.equal(isOutside(), true);
  });
});

describe("every dialog of the interface", () => {
  it("gives the focus back", () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
    const dialogs = (fs.readdirSync(src, { recursive: true }) as string[]).filter((file) => /\.tsx$/.test(file)).map((file) => [file, fs.readFileSync(path.join(src, file), "utf8")] as const).filter(([, text]) => text.includes("<RDialog.Content"));
    assert.ok(dialogs.length >= 2, "they are found by how they are written");
    for (const [file, text] of dialogs) {
      assert.equal(text.match(/= useFocusReturn\(/g)?.length, text.match(/<RDialog\.Content/g)?.length, `${file} has a dialog that loses the focus when it closes: see ui/focusReturn.ts`);
    }
  });
});
