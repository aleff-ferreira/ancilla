import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import { ComposerFooter } from "../src/components/composer/Composer.js";
import { AttachmentTray, SentAttachments } from "../src/components/composer/attachments.js";
import { PhaseRail } from "../src/components/crew/PhaseRail.js";
import { CodeBlock } from "../src/components/ui/Markdown.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { CallDock } from "../src/components/voice/CallDock.js";
import type { AncillaController } from "../src/model/controller.js";
import { defaultPrefs, initialState, Store, type AppState, type AssistantGlance } from "../src/model/store.js";
import { renderPanel } from "./crew-panel-fixture.js";

function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, "apps/web/src/theme.css"))) dir = path.dirname(dir);
  return dir;
}

// ---------------------------------------------------------------- the cascade, as far as this stylesheet needs it

const LAYERS = ["theme", "base", "components", "utilities"];

interface Rule {
  selector: string;
  body: string;
  /** The place of its layer. A rule outside of them outranks them all. */
  layer: number;
  media: string;
}

/** Splits at a character that is not inside brackets. */
function split(text: string, by: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const c of text) {
    if (c === "(" || c === "[") depth += 1;
    if (c === ")" || c === "]") depth -= 1;
    if (c === by && depth === 0) parts.push("");
    else parts[parts.length - 1] += c;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

function readRules(css: string, layer = LAYERS.length, media = ""): Rule[] {
  const rules: Rule[] = [];
  let at = 0;
  for (let open = css.indexOf("{"); open >= 0; open = css.indexOf("{", at)) {
    let end = open + 1;
    for (let depth = 1; depth > 0; end += 1) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
    const head = css.slice(at, open).split(";").at(-1)!.trim();
    const body = css.slice(open + 1, end - 1);
    if (head.startsWith("@layer")) rules.push(...readRules(body, LAYERS.indexOf(head.slice(7)), media));
    else if (head.startsWith("@media")) rules.push(...readRules(body, layer, head));
    else if (!head.startsWith("@")) rules.push(...split(head, ",").map((selector) => ({ selector, body, layer, media })));
    at = end;
  }
  return rules;
}

const simple = (compound: string): string[] => compound.match(/::?[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?|\[[^\]]+\]|[.#]?[\w-]+/g) ?? [];
const inside = (test: string): string[] => split(test.slice(test.indexOf("(") + 1, -1), ",");
const steps = (selector: string): string[] => split(selector.replace(/\s*>\s*/g, " >"), " ");

/** Whether a selector picks the last of these elements, each written as its own simple selectors, from the outermost in. */
function picks(selector: string[], elements: string[]): boolean {
  const [step, element] = [selector.at(-1), elements.at(-1)];
  if (step === undefined) return true;
  if (element === undefined) return false;
  const own = simple(element);
  const holds = simple(step).every((test) => {
    if (/^:(is|where)\(/.test(test)) return inside(test).some((s) => picks(steps(s), elements));
    if (test.startsWith(":not(")) return !inside(test).some((s) => picks(steps(s), elements));
    const part = /^\[class\*="(.+)"\]$/.exec(test)?.[1];
    return part ? own.some((name) => name.startsWith(`.${part}`)) : own.includes(test);
  });
  if (!holds) return false;
  const [before, around] = [selector.slice(0, -1), elements.slice(0, -1)];
  if (step.startsWith(">")) return picks(before, around);
  return before.length === 0 || around.some((_, i) => picks(before, around.slice(0, i + 1)));
}

function weight(selector: string): number {
  return simple(selector).reduce((sum, test) => {
    if (test.startsWith(":where(")) return sum;
    if (/^:(is|not)\(/.test(test)) return sum + Math.max(...inside(test).map(weight));
    return sum + (/^(::|[\w-])/.test(test) ? 1 : 100);
  }, 0);
}

const THEME = readRules(fs.readFileSync(path.join(repoRoot(), "apps/web/src/theme.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""));

/** What the stylesheet makes of one property of an element, written like `.run-card > .run-spine > i.live::before`. */
function style(element: string, property: string, media = "none", rules = THEME): string | undefined {
  const [, where, pseudo = ""] = /^(.*?)(::[\w-]+)?$/.exec(element)!;
  const declared = new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*((?:"[^"]*"|[^;"])+)`, "g");
  let best = -1;
  let value: string | undefined;
  rules.forEach((rule, order) => {
    const [, base, part = ""] = /^(.*?)(::[\w-]+)?$/.exec(rule.selector)!;
    if ((rule.media && !rule.media.includes(media)) || part !== pseudo || !picks(steps(base!), where!.split(" > "))) return;
    const said = [...rule.body.matchAll(declared)].at(-1)?.[1];
    const rank = rule.layer * 1e9 + weight(rule.selector) * 1e5 + order;
    if (said !== undefined && rank > best) [best, value] = [rank, said.trim().replace(/\s+/g, " ")];
  });
  return value;
}

const REDUCED = "prefers-reduced-motion";
const FORCED = "forced-colors";
const STILL = [
  ["reduced motion", "", REDUCED],
  ["Calm", ':root[data-effects="calm"] > ', "none"],
] as const;

// ---------------------------------------------------------------- light that says something

describe("The light in a run", () => {
  it("stays only in the step at work when the feed is lost, and never comes back to a prompt that has ended", () => {
    const light = (card: string, spine: string, step: string) => style(`.run-card${card} > .run-spine${spine} > i.${step} > .lv`, "opacity");
    const lost = '[data-stale="true"]';
    assert.deepEqual(["live", "hold", "todo"].map((step) => light("", "", step)), ["1", "1", "0"]);
    assert.deepEqual(["live", "hold", "todo"].map((step) => light(lost, "", step)), ["0.5", "0.5", "0"]);
    assert.deepEqual([light(lost, ".rhythm", "live"), light(lost, ".rhythm.done", "live")], ["0.5", "0"]);
  });

  it("turns to the state's colour with its crest when the run waits or its feed is stale", () => {
    for (const light of [".run-spine", ".run-trail"]) {
      for (const state of ["data-wait", "data-stale"]) assert.equal(style(`.run-card[${state}="true"] > ${light}`, "--orbit-crest"), "var(--wave)");
      assert.equal(style(`.run-card > ${light}`, "--orbit-crest"), undefined);
    }
  });

  it("rests in the middle of its guide when nothing may move, with no second light beside it", () => {
    const percent = (value: string | undefined) => Number(/(-?[\d.]+)%/.exec(value ?? "")?.[1]);
    const rail = ".crew-strip.rail > .crew-phase > .crew-cell";
    const first = [".monitor-progress-live::before", ".monitor-share-live::before", ".monitor-share-track > .monitor-share-sweep", `${rail}.work::before`, `${rail}.finishing::before`, ".run-card > .run-spine > i.live > .lv::before"];
    const second = [`${rail}.work::after`, `${rail}.finishing::after`, ".run-card > .run-spine > i.live > .lv::after", ".run-card > .run-spine.rhythm > i.live::before", ".run-card > .run-spine.rhythm > i.live > .lv::after"];
    for (const [mode, root, media] of STILL) {
      for (const pulse of first) {
        const [width, shift] = [percent(style(root + pulse, "width", media)), percent(style(root + pulse, "transform", media))];
        assert.ok(Math.abs(width * (0.5 + shift / 100) - 50) < 1, `${mode}: ${pulse} rests at ${width * (0.5 + shift / 100)}%`);
      }
      for (const pulse of second) assert.equal(style(root + pulse, "transform", media), "translateX(-100%)", `${mode}: ${pulse} is left in sight`);
    }
  });

  it("holds still at the start of a thread with no plan, also when the prompt was waiting as it appeared", () => {
    for (const [mode, root, media] of STILL) {
      const thread = `${root}.run-card[data-wait="true"] > .run-spine.rhythm > i.live`;
      assert.deepEqual(["transform", "width"].map((p) => style(`${thread} > .lv::before`, p, media)), ["none", "12px"], mode);
      for (const pulse of [`${thread}::before`, `${thread} > .lv::before`, `${thread} > .lv::after`]) assert.equal(style(pulse, "animation", media), "none", `${mode}: a paused ${pulse} never ends`);
    }
  });
});

describe("What a mark or a card says", () => {
  it("outlines an agent that has not started when it is chosen", () => {
    assert.match(style('button.nucleus[data-node="queued"]', "border")!, /dashed/);
    assert.equal(style('button.nucleus[data-node="queued"][data-selected="true"]', "border"), "1px solid var(--cyber)");
  });

  it("keeps the colour of a card's state under the pointer", () => {
    for (const edge of ["--ea", "--eb", "--ed", "box-shadow"]) assert.match(style('.plate.plate-press[data-tone="danger"]:hover', edge)!, /var\(--tone, var\(--brand\)\)/);
  });

  it("tells an outcome that nobody reported from an agent that is queued, in every size of strip", () => {
    for (const size of ["", ".rail", ".xs"]) {
      const cell = (state: string) => style(`.crew-strip${size} > .crew-phase > .crew-cell.${state}`, "background");
      assert.match(cell("unknown")!, /repeating-linear-gradient/, `strip${size}`);
      assert.notEqual(cell("unknown"), cell("pending"));
    }
  });
});

describe("While a local model needs the machine", () => {
  it("drops a blur that the markup asks for, which only a rule outside the layers can", () => {
    const utility = readRules(".blurred { backdrop-filter: blur(6px) }", LAYERS.indexOf("utilities"));
    const scrim = (quality: string) => style(`:root[data-quality="${quality}"] > .blurred.backdrop-blur-6`, "backdrop-filter", "none", [...THEME, ...utility]);
    assert.deepEqual([scrim("high"), scrim("low")], ["blur(6px)", "none"]);
  });

  it("keeps the marks of what waits for you lit, without a pulse that never ends", () => {
    for (const mark of [".attention-pulse", '.av[data-mood="attention"] > .av-bang']) {
      const says = (quality: string, property: string) => style(`:root[data-quality="${quality}"] > ${mark}`, property);
      assert.match(says("high", "animation")!, /^ancilla-pulse .* infinite$/);
      assert.equal(says("low", "animation"), "none");
      assert.equal(says("low", "opacity") ?? "1", "1", mark);
    }
  });
});

// ---------------------------------------------------------------- a contrast theme

describe("With forced colors", () => {
  const forced = (element: string, property: string) => style(element, property, FORCED);

  it("puts the system's ground under everything that is read or pressed", () => {
    // A background with a picture in it is kept as it is, so every surface that has the grain has to be named.
    const grained = THEME.filter((rule) => /var\(--(grain|atmosphere)\)/.test(rule.body) && !rule.selector.startsWith(":root[") && rule.selector !== ":root");
    const surfaces = new Set(grained.map((rule) => split(rule.selector, " ").at(-1)!));
    for (const artwork of [".ch-stage", ".cp-card-stage"]) assert.ok(surfaces.delete(artwork), `${artwork} is gone, and so is its exception`);
    assert.ok(surfaces.has(".ancilla-dock") && surfaces.has(".ancilla-recess"));
    for (const surface of [...surfaces, ".run-card > .run-foot"]) assert.equal(forced(surface, "background"), "Canvas", surface);
  });

  it("draws with a line what was only light and shadow", () => {
    for (const box of [".key-cap", ".kpi-panel", ".kpi-cell"]) assert.equal(forced(box, "outline"), "1px solid CanvasText", box);
    assert.equal(forced(".ancilla-recess", "border-inline-end"), "1px solid CanvasText");
    assert.deepEqual(["forced-color-adjust", "border", "border-top-color", "mask"].map((p) => forced(".spin-ring", p)), ["none", "1.5px solid CanvasText", "transparent", "none"], "a ring with a gap that is seen to turn");
  });

  it("paints progress and the timeline's words in the system's own ink", () => {
    for (const mark of [".crew-cell", ".crew-bin > span", ".monitor-progress-track", ".monitor-share-track", ".run-spine > i", ".run-trail > i"]) assert.equal(forced(mark, "color"), "CanvasText", mark);
    const timeline = (token: string) => forced('section[aria-label="Timeline"]', token);
    for (const ink of ["--fg-subtle", "--fg-muted", "--cyber-text", "--ok-text", "--warn-text"]) assert.equal(timeline(ink), "CanvasText", ink);
    assert.equal(timeline("--pane-bg"), "Canvas");
    assert.equal(forced(".monitor-share-track", "--bar-fill"), "currentColor");
  });
});

// ---------------------------------------------------------------- surfaces and what they wear

const html = (element: ReactElement): string => renderToStaticMarkup(element);
const classes = (markup: string, name: string): string => new RegExp(`class="([^"]*\\b${name}\\b[^"]*)"`).exec(markup)?.[1] ?? assert.fail(`nothing here is ${name}`);

describe("Edges", () => {
  it("draws a recess once: its shade is its edge, and a plain line around it would be a second one", () => {
    const src = path.join(repoRoot(), "packages/ui/src");
    const twice: string[] = [];
    for (const file of (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx"))) {
      for (const [list] of fs.readFileSync(path.join(src, file), "utf8").matchAll(/"[^"\n]*(?<![\w-])shadow-(?:well|tag)(?![\w-])[^"\n]*"/g)) {
        // A dashed line says that the words are still being spoken.
        if (/(?<![\w:-])(border|ring)-line(?![\w-])/.test(list) && !list.includes("border-dashed")) twice.push(`${file}: ${list}`);
      }
    }
    assert.deepEqual(twice, []);
    for (const recess of [".ancilla-surface-sunken", ".voice-hud-frame", ".composer-prompt-well"]) assert.equal(style(recess, "border"), "1px solid transparent");
    assert.match(style('.voice-hud-frame[data-live="true"]', "border-color")!, /var\(--cyber\)/, "a line that says something stays");
  });

  it("lets the figures of a run show the panel that they lie on, and parts them by grooves that meet", () => {
    for (const part of [".kpi-panel", ".kpi-cell"]) for (const ground of ["background", "background-color"]) assert.equal(style(part, ground), undefined, `${part} has a ${ground} of its own`);
    assert.match(style(".kpi-cell", "box-shadow")!, / 0 0 0 0\.5px var\(--groove\)$/, "drawn on some sides only, a groove leaves a gap where it crosses another");
  });

  it("leaves code blocks and phase tiles the outline and shadow of their own", () => {
    assert.doesNotMatch(classes(html(createElement(CodeBlock, { code: "npm test", language: "sh" })), "code-surface"), /shadow-/);
    assert.equal(style(".code-surface", "margin-inline"), "1px", "the outline lies outside the block, and a row that folds away would cut it off");
    const phase = { name: "Audit", state: "live", counts: { total: 1, done: 0, working: 1, failed: 0 }, agents: [{ id: "a", state: "working" }] };
    const rail = html(createElement(PhaseRail, { phases: [phase], openPhase: null, finale: false, stale: false, onOpen: () => {} } as unknown as Parameters<typeof PhaseRail>[0]));
    assert.doesNotMatch(classes(rail, "crew-seg"), /shadow-/);
  });

  it("outlines a picture that fills its frame, where no shade inside the frame could be seen", () => {
    const picture = { id: "p1", kind: "image", name: "shot.png", url: "blob:shot" };
    const staged = html(createElement(AttachmentTray, { files: [picture], onRemove: () => {} } as unknown as Parameters<typeof AttachmentTray>[0]));
    const sent = html(createElement(SentAttachments, { files: [picture] } as unknown as Parameters<typeof SentAttachments>[0]));
    for (const markup of [staged, sent]) assert.match(/<button[^>]*aria-label="Open shot\.png"[^>]*>/.exec(markup)![0], /ring-1 ring-line/);
  });

  it("keeps the loader's light off the edges of the boxes that mask it, where WebKit would leave a hairline", () => {
    for (const [box, light] of [["edge", "light"], ["net", "front"]]) {
      const inset = style(`.pixel-loader > .pixel-loader-${box} > .pixel-loader-${light}`, "inset")!;
      assert.ok(parseFloat(inset) >= 0, `${light}: ${inset}`);
    }
  });

  it("fades the end of a shortened text itself: a colour laid over it would show on a card that carries light", () => {
    const src = path.join(repoRoot(), "packages/ui/src");
    const read = (file: string) => fs.readFileSync(path.join(src, file), "utf8");
    const flat = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx") && /\b(?:from|via|to)-(?:raised|bg|sunken|sidebar|pane)\b/.test(read(f)));
    assert.deepEqual(flat, []);
    for (const file of ["thread/ResearchRunRow.tsx", "orchestrator/OrchestratorRunRow.tsx"]) assert.match(read(path.join("components", file)), /"fades-out max-h-/);
    assert.match(style(".fades-out", "mask-image")!, /^linear-gradient\(to top, transparent, #000 /);
  });

  it("leaves the pinned assistant's pill to the glass it is made of", () => {
    const base = initialState({ ...defaultPrefs("2026-12-24T00:00:00.000Z"), assistantFloat: true });
    const avatar = { form: "halo", hue: 24, glow: 68, detail: 1, seed: 7 };
    const glance = { enabled: true, name: "Vesper", open: 0, needsYou: 0, running: 0, character: { avatar } } as unknown as AssistantGlance;
    const controller = { store: new Store<AppState>({ ...base, connection: "open", assistantGlance: glance }), hasVoice: false } as unknown as AncillaController;
    const dock = html(createElement(ControllerProvider, { controller, children: createElement(TooltipProvider, { children: createElement(CallDock) }) }));
    assert.doesNotMatch(/<div[^>]*class="[^"]*ancilla-surface-glass[^>]*>/.exec(dock)![0], /box-shadow|background/);
  });
});

describe("Small print", () => {
  it("is written in the subtle ink itself, which is as faint as text may be", () => {
    const composer = html(createElement(ComposerFooter, { cwd: null, branch: null, running: false }));
    const panel = /<footer class="([^"]*)"/.exec(renderPanel())![1]!;
    assert.match(renderPanel(), /text-subtle tabular-nums">\d+\/\d+<span class="ml-1">\d+%</, "how much of the run is done");
    for (const list of [/<span class="([^"]*)">Enter to send/.exec(composer)![1]!, panel]) assert.doesNotMatch(list, /opacity-|text-[a-z]+\/\d/);
    assert.match(panel, /text-subtle(?!\/)/);
    assert.match(/^<div class="([^"]*)"/.exec(composer)![1]!, /^relative /, "the composer's shadow would fall on words that are not positioned");
  });
});
