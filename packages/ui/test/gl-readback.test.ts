import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRenderCapabilities } from "../src/rendering/capabilities.js";
import { setEffectsPreference } from "../src/rendering/effects.js";
import { COPIES_JUDGED, CopyJudge, PhotonStage, READ_BACK_MS } from "../src/rendering/photon/stage.js";

// In a file of its own: what the stage finds out about a machine holds for as long as the page, here the process, lives.

describe("A browser that puts its pages together on the CPU", () => {
  afterEach(() => setEffectsPreference("auto"));

  it("is told by the middle of a run of copies, not by a few late ones", () => {
    const judge = new CopyJudge();
    const run = (ms: (n: number) => number) => Array.from({ length: COPIES_JUDGED }, (_, n) => judge.slow(ms(n))).at(-1);
    assert.equal(run(() => 0.1), false);
    assert.equal(run((n) => (n % 3 === 0 ? 40 : 0.1)), false, "a third of them late");
    assert.equal(run(() => READ_BACK_MS + 4), true);
    assert.equal(run(() => 0), false, "each run is judged by itself");
  });

  it("has every companion drawn again when the solid versions come or go, a resting one too", () => {
    // Its flat picture is shown at once; a canvas left as it was would hold the solid one behind it.
    let dir = path.dirname(fileURLToPath(import.meta.url));
    while (!fs.existsSync(path.join(dir, "packages/ui/src"))) dir = path.dirname(dir);
    const avatar = fs.readFileSync(path.join(dir, "packages/ui/src/components/assistant/companion/Avatar.tsx"), "utf8");
    assert.match(avatar.match(/redrawKey=\{`[^`]+`\}/)?.[0] ?? "", /\$\{solidStudio \? 1 : 0\}/);
  });

  it("gets the 2D versions from then on, and the solid ones back when everything is asked for", (t) => {
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    const gl = new Proxy({}, { get: (_, key) => (key === "isContextLost" ? () => false : key === "getParameter" ? () => "NVIDIA GeForce RTX 4090" : /^[A-Z][A-Z0-9_]*$/.test(String(key)) ? 1 : () => null) });
    const g = globalThis as unknown as Record<string, unknown>;
    const before = { window: g["window"], document: g["document"] };
    g["window"] = { devicePixelRatio: 1, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
    g["document"] = { createElement: () => ({ width: 0, height: 0, addEventListener() {}, getContext: (kind: string) => (kind === "webgl2" ? gl : {}) }) };
    try {
      const copying = (ms: number) => ({ save() {}, setTransform() {}, clearRect() {}, restore() {}, drawImage: () => void (clock += ms) }) as unknown as CanvasRenderingContext2D;
      const stage = new PhotonStage();
      const paint = (ms: number) => stage.paint(copying(ms), 64, 64, () => true);
      assert.equal(getRenderCapabilities().tier, "webgl2");
      for (let n = 0; n < COPIES_JUDGED * 3; n += 1) assert.equal(paint(0.1), true);
      assert.equal(getRenderCapabilities().tier, "webgl2", "copies that take no time leave everything as it is");

      for (let n = 0; n < COPIES_JUDGED; n += 1) assert.equal(paint(8), true, "what was asked for is still drawn");
      assert.equal(getRenderCapabilities().tier, "canvas2d");
      assert.equal(paint(8), false, "and then the surface draws its 2D version");

      setEffectsPreference("full");
      assert.equal(paint(8), true);
      setEffectsPreference("auto");
      assert.equal(paint(8), false);
    } finally {
      g["window"] = before.window;
      g["document"] = before.document;
    }
  });
});
