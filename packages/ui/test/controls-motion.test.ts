import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, useRef, type ReactElement, type RefCallback } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Container, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { departWith, isDestination, useTravel } from "../src/app/travel.js";
import { useNotice } from "../src/components/assistant/companion/useNotice.js";
import { Tabs } from "../src/components/assistant/companion/ui.js";
import { NewThread } from "../src/components/home/Home.js";
import { OrchestratorStrategyControls } from "../src/components/orchestrator/OrchestratorStudioModal.js";
import { attachGlide, useGlide } from "../src/components/ui/glide.js";
import { defaultOrchestratorDraft } from "../src/model/orchestrator.js";
import { Store, defaultPrefs, initialState, type AppState, type Route } from "../src/model/store.js";
import { renderScheduler, setEffectsPreference, subscribeSubstrate } from "../src/rendering/index.js";
import { session } from "./crew-fixtures.js";
import { renderWith } from "./crew-panel-fixture.js";

function repoFile(name: string): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, "apps/web/src/theme.css"))) dir = path.dirname(dir);
  return fs.readFileSync(path.join(dir, name), "utf8");
}

// ---------------------------------------------------------------- as much of a page as the code under test asks for

const g = globalThis as unknown as Record<string, unknown>;
const GLOBALS = ["window", "document", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "MutationObserver", "ResizeObserver"];
const listens = { addEventListener() {}, removeEventListener() {} };

let before: unknown[] = [];
let asked = 0;
let frames = new Map<number, () => void>();
let watching: (() => void)[] = [];
let page: { visibilityState: string; startViewTransition?: unknown } & Record<string, unknown>;

/** The next frame, with everything that was asked for by then. */
const frame = () => {
  const due = [...frames.values()];
  frames.clear();
  for (const run of due) run();
};
/** Something in a watched list changed. */
const changed = () => {
  for (const heard of watching) heard();
  frame();
};

beforeEach(() => {
  before = GLOBALS.map((name) => g[name]);
  frames = new Map();
  watching = [];
  page = { ...listens, nodeType: 9, visibilityState: "visible", documentElement: { dataset: {} }, activeElement: null };
  g["document"] = page;
  g["window"] = { ...listens, document: page, HTMLIFrameElement: class {}, matchMedia: () => ({ matches: false, ...listens }) };
  g["requestAnimationFrame"] = (run: () => void) => {
    frames.set((asked += 1), run);
    return asked;
  };
  g["cancelAnimationFrame"] = (id: number) => void frames.delete(id);
  g["getComputedStyle"] = (element: Row) => ({ overflowY: element.overflowY });
  g["MutationObserver"] = class {
    constructor(private readonly heard: () => void) {}
    observe() {
      watching.push(this.heard);
    }
    disconnect() {
      watching = watching.filter((heard) => heard !== this.heard);
    }
  };
  g["ResizeObserver"] = class {
    observe() {}
    disconnect() {}
  };
});
afterEach(() => GLOBALS.forEach((name, i) => (g[name] = before[i])));

/** Draws a component that shows nothing, so that its hooks run as they do in the app. */
function mount(element: ReactElement): { draw(next: ReactElement): void; root: Root } {
  const root = createRoot({ ...listens, nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: page, textContent: "" } as unknown as Container);
  const draw = (next: ReactElement) => flushSync(() => root.render(next));
  draw(element);
  return { draw, root };
}

class Row {
  isConnected = true;
  constructor(public top: number, public height: number, public parentElement: Row | null = null, public overflowY = "visible") {}
  getBoundingClientRect() {
    return { left: 0, top: this.top, bottom: this.top + this.height, width: 200, height: this.height };
  }
}

/** A box with a marker. `at` tells what the marker was told: how it goes there, how far down, how high. */
class List extends Row {
  chosen: Row | null = null;
  readonly dataset: Record<string, string> = {};
  readonly at: string[] = [];
  readonly place = new Map<string, string>();
  readonly style = {
    setProperty: (name: string, value: string) => {
      this.place.set(name, value);
      if (name === "--gh") this.at.push(`${this.dataset["glide"]} ${this.place.get("--gy")} ${value}`);
    },
    removeProperty: (name: string) => void this.place.delete(name),
  };
  offsetWidth = 200;
  clientLeft = 0;
  clientTop = 0;
  scrollLeft = 0;
  scrollTop = 0;
  firstElementChild = null;
  heard: ((event: { target: Row }) => void)[] = [];
  querySelector() {
    return this.chosen;
  }
  addEventListener(_: string, listener: (event: { target: Row }) => void) {
    this.heard.push(listener);
  }
  removeEventListener(_: string, listener: (event: { target: Row }) => void) {
    this.heard = this.heard.filter((one) => one !== listener);
  }
  row(top: number, height = 36, parent: Row = this) {
    return new Row(top, height, parent);
  }
  choose(row: Row | null) {
    this.chosen = row;
    changed();
  }
  scrolls(what: Row) {
    for (const listener of this.heard) listener({ target: what });
    frame();
  }
}
const attach = (list: List) => attachGlide(list as unknown as HTMLElement);

// ---------------------------------------------------------------- the marker

describe("The marker of a list", () => {
  it("takes up no room once its row is gone, so a list that became short is not kept long", () => {
    const list = new List(0, 440);
    const last = (list.chosen = list.row(1110));
    const detach = attach(list);
    assert.equal(list.place.get("--gy"), "1110.0px");
    last.isConnected = false;
    list.choose(null);
    assert.equal(list.dataset["glide"], undefined);
    assert.equal(list.place.size, 0);
    detach();
  });

  it("remembers its place for as long as it takes to cross a gap, and then lets go of it by itself", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const list = new List(0, 440);
    const [one, two] = [list.row(0), list.row(50)];
    list.chosen = one;
    const detach = attach(list);
    list.choose(null);
    t.mock.timers.tick(200);
    list.choose(two);
    assert.equal(list.at.at(-1), "move 50.0px 36.0px", "over the gap it glides");
    list.choose(null);
    t.mock.timers.tick(300);
    assert.equal(list.place.size, 0, "though nothing else has happened");
    list.choose(one);
    assert.equal(list.at.at(-1), "with 0.0px 36.0px", "and is simply there when something is chosen again");
    detach();
  });

  it("sets out from where its row is now, not from a place that a shortened list no longer has", () => {
    const list = new List(0, 440);
    const [first, last] = [list.row(38), list.row(1110)];
    list.chosen = last;
    const detach = attach(list);
    last.top = 142;
    list.choose(first);
    assert.deepEqual(list.at.slice(1), ["with 142.0px 36.0px", "move 38.0px 36.0px"]);
    detach();
  });

  it("sets out from what was chosen last, even if that had only come to where another row was", () => {
    const list = new List(0, 440);
    const [top, next] = [list.row(38), list.row(74)];
    list.chosen = top;
    const detach = attach(list);
    // The list is sorted anew, and what comes to the top is chosen there.
    const newTop = list.row(38);
    top.top = 110;
    list.choose(newTop);
    list.choose(next);
    assert.deepEqual(list.at.slice(1), ["move 74.0px 36.0px"]);
    detach();
  });

  it("keeps to its row when a list inside the box scrolls, and is cut off where the row is", () => {
    const menu = new List(0, 400);
    const inner = new Row(50, 200, menu, "auto");
    const row = (menu.chosen = menu.row(220, 60, inner));
    const detach = attach(menu);
    assert.equal(menu.at.at(-1), "with 220.0px 30.0px", "half of it is below the edge");
    row.top = 190;
    menu.scrolls(inner);
    assert.equal(menu.at.at(-1), "with 190.0px 60.0px");
    row.top = -40;
    menu.scrolls(inner);
    assert.equal(menu.dataset["glide"], undefined, "a row out of sight has no marker");
    detach();
    assert.deepEqual([menu.heard.length, watching.length, frames.size], [0, 0, 0], "and nothing outlives the box");
  });

  it("is not begun anew when a list passes its ref on afresh with every render", async () => {
    let ref: RefCallback<HTMLElement> = () => {};
    const list = new List(0, 440) as List & HTMLElement;
    const Probe = () => {
      ref = useGlide<HTMLElement>();
      return null;
    };
    renderToStaticMarkup(createElement(Probe));
    const [one, two] = [list.row(0), list.row(36)];
    list.chosen = one;
    ref(list);
    // The render that changes the choice lets go of the list and takes it up again.
    list.chosen = two;
    ref(null);
    ref(list);
    await Promise.resolve();
    changed();
    assert.equal(list.at.at(-1), "move 36.0px 36.0px");
    assert.equal(watching.length, 1);
    ref(null);
    await Promise.resolve();
    assert.equal(watching.length, 0, "and it ends with the list");
  });
});

// ---------------------------------------------------------------- a message on its way

describe("A message sent from Home", () => {
  const home: Route = { kind: "home" };
  const thread = (sessionId: string): Route => ({ kind: "thread", sessionId });

  /** What is on the page after each redraw; `picture` lets the browser take its picture of the old view and go on. */
  const journey = (travel = { useTravel, departWith }) => {
    let picture: () => void = () => assert.fail("no journey");
    let begin: () => void = () => assert.fail("no journey");
    const slab = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 700, height: 200 }), contains: () => true } as unknown as Element;
    page["elementFromPoint"] = () => slab;
    page.startViewTransition = (update: () => void) => {
      picture = update;
      const under = new Promise(() => {});
      return { finished: under, ready: new Promise<void>((ready) => { begin = ready; }), updateCallbackDone: under };
    };
    let shown: Route = home;
    const Probe = (props: { route: Route }) => {
      shown = travel.useTravel(props.route);
      return null;
    };
    const view = mount(createElement(Probe, { route: home }));
    return {
      go: (route: Route) => view.draw(createElement(Probe, { route })),
      send: (sessionId: string) => { travel.departWith(slab, { old: {} }); view.draw(createElement(Probe, { route: thread(sessionId) })); },
      slab, picture: () => picture(), begin: () => begin(), shown: () => shown, end: () => view.root.unmount(),
    };
  };

  it("stays on the page until the browser has its picture, however often the page redraws", () => {
    const trip = journey();
    departWith(trip.slab, { old: {} });
    const opened = thread("new");
    trip.go(opened);
    trip.go(opened);
    trip.go(opened);
    assert.equal(trip.shown(), home);
    trip.picture();
    assert.equal(trip.shown(), opened);
    trip.end();
  });

  it("travels to the thread it opens, never to one that was there when it left", () => {
    const trip = journey();
    departWith(trip.slab, { old: {} });
    trip.go(thread("old"));
    assert.deepEqual(trip.shown(), thread("old"), "a thread that is only picked is shown at once");
    assert.throws(trip.picture, /no journey/);
    trip.end();
  });

  it("opens its thread at once where the frames come late, or came late just now: there a journey would be a pause", () => {
    const root = (page as unknown as { documentElement: { dataset: Record<string, string> } }).documentElement;
    let sinceLowest = Infinity;
    const pace = mock.getter(renderScheduler, "sinceLowest", () => sinceLowest);
    const travels = () => {
      const trip = journey();
      trip.send("new");
      const under = trip.shown() === home;
      if (under) trip.picture();
      trip.end();
      return under;
    };
    try {
      assert.equal(travels(), true);
      root.dataset["quality"] = "low";
      assert.equal(travels(), false, "a local model needs the machine, for one");
      delete root.dataset["quality"];
      sinceLowest = 60_000;
      assert.equal(travels(), false, "at rest the quality is given back on trust, which proves nothing");
      setEffectsPreference("full");
      assert.equal(travels(), true, "whoever wants all of it gets it");
      setEffectsPreference("auto");
      sinceLowest = 10 * 60_000;
      assert.equal(travels(), true);
    } finally {
      delete root.dataset["quality"];
      setEffectsPreference("auto");
      pace.mock.restore();
    }
  });

  it("does not travel again on a machine that took too long to set out", async () => {
    // A module of its own, for it remembers.
    const travel = (await import(`${"../src/app/travel.js"}?slow`)) as { useTravel: typeof useTravel; departWith: typeof departWith };
    let now = performance.now();
    const clock = mock.method(performance, "now", () => now);
    const takes = async (ms: number) => {
      const trip = journey(travel);
      trip.send("new");
      const under = trip.shown() === home;
      if (under) {
        now += ms;
        trip.picture();
        trip.begin();
        await Promise.resolve();
      }
      trip.end();
      return under;
    };
    try {
      assert.deepEqual([await takes(80), await takes(900), await takes(80)], [true, true, false]);
    } finally {
      clock.mock.restore();
    }
  });

  it("does not find its thread listed on the page it leaves, which would push the composer aside", () => {
    const sessions = { old: { ...session("old", "An older thread"), scope: "general" as const }, new: { ...session("new", "The new thread"), scope: "general" as const } };
    const listed = () => {
      const html = renderWith(new Store<AppState>({ ...initialState(defaultPrefs("")), sessions }), createElement(NewThread, { cwd: null }));
      return ["An older thread", "The new thread"].filter((title) => html.includes(title));
    };
    const trip = journey();
    departWith(trip.slab, { old: {} });
    assert.deepEqual(listed(), ["An older thread"]);
    trip.go(thread("new"));
    assert.deepEqual(listed(), ["An older thread"], "nor while the browser takes its picture");
    trip.picture();
    assert.deepEqual([isDestination("new"), listed().length], [false, 2]);
    trip.end();
  });

  it("travels in a slab that stays solid: the new one is there from the start, and the old one goes from over it", () => {
    const css = repoFile("apps/web/src/theme.css");
    const rule = (side: string) => new RegExp(`::view-transition-${side}\\(composer\\) \\{([^}]*)\\}`).exec(css)![1]!;
    assert.match(rule("new"), /mix-blend-mode: normal;\s*animation: none;/);
    assert.match(rule("old"), /z-index: 1;\s*mix-blend-mode: normal;/);
  });

  it("leaves everything but the composer within reach while it travels", () => {
    const css = repoFile("apps/web/src/theme.css");
    assert.match(css, /::view-transition \{\s*pointer-events: none;/);
    assert.match(css, /:root\[data-travel="send"\] \{\s*view-transition-name: none;/, "a page that is a picture cannot be pressed");
  });
});

// ---------------------------------------------------------------- what has just arrived

describe("A request that waits", () => {
  it("sends one wave when it is first seen, wherever it stands and however often its thread is opened", () => {
    const waves: number[] = [];
    const off = subscribeSubstrate((wave) => waves.push(wave.y));
    const Card = (props: { id: string; top: number }) => {
      useNotice(useRef({ getBoundingClientRect: () => ({ left: 0, top: props.top, width: 300, height: 90 }) } as unknown as Element), "warn", props.id);
      return null;
    };
    const visit = (...ids: string[]) => {
      const cards = ids.map((id, i) => mount(createElement(Card, { id, top: i * 100 })));
      frame();
      for (const card of cards) card.root.unmount();
    };
    visit("a", "b");
    assert.deepEqual(waves, [28, 128], "each from its own card");
    visit("a", "b", "c");
    assert.deepEqual(waves, [28, 128, 228], "only the new one is news");
    off();
  });
});

describe("A notice that leaves", () => {
  it("is held by the edge its stack hangs from, so it does not land on the one below", () => {
    const toasts = repoFile("packages/ui/src/components/ui/Toasts.tsx");
    assert.match(toasts, /TOAST_CONTAINER_CLASS = "[^"]* bottom-4 /);
    assert.match(toasts, /<AnimatePresence [^>]*anchorY="bottom"/);
  });
});

// ---------------------------------------------------------------- controls

describe("Controls", () => {
  const css = repoFile("apps/web/src/theme.css");
  const forced = css.slice(css.indexOf("@media (forced-colors: active)"));

  it("say in the studio, one and all, whether they are chosen", () => {
    const draft = { ...defaultOrchestratorDraft(), maxWaves: 4, workspaceAccess: "read-only" as const };
    const html = renderToStaticMarkup(createElement(OrchestratorStrategyControls, { draft, hasWorkspace: true, onUpdate: () => {} }));
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    assert.ok(buttons.length > 12 && buttons.every((button) => /aria-pressed="(true|false)"/.test(button)));
    assert.match(html, /aria-pressed="true"[^>]*>4</);
    assert.match(html, /aria-pressed="false"[^>]*>6</);
    assert.match(html, /aria-pressed="true"[^>]*>Read-Only</);
  });

  it("have a line around what is chosen in forced colors, unless a marker is on it", () => {
    const [, chosen] = /(:is\([^{]+):not\(\[data-glide\] \*\) \{\s*outline: 2px solid Highlight;/.exec(forced) ?? [];
    for (const says of ['[aria-pressed="true"]', '[aria-selected="true"]', '[role="radio"][aria-checked="true"]', '[role="checkbox"][aria-checked="true"]']) assert.ok(chosen?.includes(says), says);
  });

  it("keep the page's focus outline on tabs, a ring being taken away with the shadow of the chosen one", () => {
    const html = renderToStaticMarkup(createElement(Tabs<string>, { value: "a", onChange: () => {}, label: "Tabs", options: [{ value: "a", label: "A" }] }));
    assert.match(css, /\.glide-row\[data-glide\] > \.selected-control \{[^}]*box-shadow: none !important;/);
    assert.doesNotMatch(html, /outline-none|focus-visible:ring/);
    assert.doesNotMatch(repoFile("packages/ui/src/components/crew/Inspector.tsx"), /outline-none/);
  });

  it("fade as a whole when they are off", () => {
    const button = /disabled:opacity-(\d+)/.exec(repoFile("packages/ui/src/components/settings/layout.tsx"))?.[1];
    const plate = /\.glide-row\[data-glide\]:has\(> \.selected-control:disabled\)::before \{\s*opacity: ([\d.]+);/.exec(css)?.[1];
    assert.equal(Number(plate) * 100, Number(button));
  });

  it("are never dimmed by a list's fade while the focus shows, and the fade never outlasts the scrolling", () => {
    assert.match(css, /\.scroll-depth:has\(:focus-visible\) \{\s*mask-image: none;/);
    assert.ok(Number(/#000 min\(30px, (\d+)%, var\(--sink-top\)\)/.exec(css)?.[1]) <= 25, "at least half of a low list stays as it is");
    assert.ok(Number(/animation-range: 0 (\d+)px/.exec(css)?.[1]) >= 1_000_000, "an animation that ends holds its last value");
    assert.match(forced, /\.scroll-depth \{\s*mask-image: none;/);
  });
});
