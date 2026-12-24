import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localInferenceBusy, sheetQuality } from "../src/app/LightGovernor.js";
import { COMPANIONS } from "../src/components/assistant/companion/companions/catalog.js";
import { COMPANION_RIG, loadRelief } from "../src/components/assistant/companion/companions/rig.js";
import { BLINK_MS, CompanionBody, CompanionMind, lidAt, stillPose } from "../src/components/assistant/companion/presence.js";
import { dispatchSources, fieldEventsBetween, fieldIds, tokenEnergy, verdictPhase, type FieldEvent } from "../src/model/orchestratorField.js";
import { AncillaController } from "../src/model/controller.js";
import { defaultPrefs, initialState } from "../src/model/store.js";
import { getEffectsPreference, isEffectsPreference, setEffectsPreference, subscribeEffectsPreference } from "../src/rendering/effects.js";
import { SynapticDynamics, travelMs } from "../src/rendering/photon/dynamics.js";
import { fallbackPalette } from "../src/rendering/photon/palette.js";
import { renderScheduler } from "../src/rendering/scheduler.js";
import { LATTICE_PITCH, LatticeWave, exciteSubstrate, subscribeSubstrate } from "../src/rendering/substrate.js";
import type { OrchestratorArtifactView, OrchestratorDispatchView, OrchestratorRunView } from "../src/types.js";

function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, "apps/web/src/theme.css"))) dir = path.dirname(dir);
  return dir;
}

// ---------------------------------------------------------------- the user's say, and inference's

describe("How much the interface may draw", () => {
  afterEach(() => setEffectsPreference("auto"));

  it("starts at auto, tells listeners once per change, and refuses anything else", () => {
    assert.equal(getEffectsPreference(), "auto");
    let heard = 0;
    const off = subscribeEffectsPreference(() => {
      heard += 1;
    });
    setEffectsPreference("calm");
    setEffectsPreference("calm");
    assert.equal(heard, 1);
    off();
    setEffectsPreference("full");
    assert.equal(heard, 1);
    assert.equal(isEffectsPreference("full"), true);
    assert.equal(isEffectsPreference("ultra"), false);
    assert.equal(defaultPrefs("2026-12-18T00:00:00.000Z").visualEffects, "auto");
  });

  it("yields to a model running on this machine, and to nothing else", () => {
    const base = initialState(defaultPrefs("2026-12-18T00:00:00.000Z"));
    assert.equal(localInferenceBusy(base), false);
    const runtime = (over: Record<string, unknown>) => ({ ...base, localRuntime: { queueDepth: 0, instances: [], ...over } }) as unknown as typeof base;
    assert.equal(localInferenceBusy(runtime({})), false, "an idle runtime is not a busy one");
    assert.equal(localInferenceBusy(runtime({ instances: [{ status: "ready", activeRequests: 0 }] })), false);
    assert.equal(localInferenceBusy(runtime({ instances: [{ status: "ready", activeRequests: 1 }] })), true);
    assert.equal(localInferenceBusy(runtime({ instances: [{ status: "starting", activeRequests: 0 }] })), true);
    assert.equal(localInferenceBusy(runtime({ queueDepth: 2 })), true);
  });
});

// ---------------------------------------------------------------- light has a cause

const dispatch = (over: Partial<OrchestratorDispatchView>): OrchestratorDispatchView =>
  ({ dispatchId: "d1", wave: 1, dependsOnArtifacts: [], verifyArtifactId: null, status: "queued", toolCalls: 0, usage: null, preview: null, artifactId: null, ...over }) as OrchestratorDispatchView;
const artifact = (id: string, over: Partial<OrchestratorArtifactView> = {}): OrchestratorArtifactView => ({ artifactId: id, verdict: null, ...over }) as OrchestratorArtifactView;
const run = (over: Partial<OrchestratorRunView>, ...waves: OrchestratorDispatchView[][]): OrchestratorRunView =>
  ({ runId: "r1", status: "running", phase: "executing", blackboard: [], waves: waves.map((dispatches, i) => ({ wave: i + 1, dispatches })), ...over }) as OrchestratorRunView;
const causes = (events: readonly FieldEvent[]) => events.map((e) => e.cause);

describe("Orchestrator field events", () => {
  it("shows nothing moving between two equal snapshots, or for a run seen for the first time", () => {
    const live = run({ blackboard: [artifact("A1")] }, [dispatch({ status: "completed", artifactId: "A1" })], [dispatch({ dispatchId: "d2", wave: 2, status: "running", dependsOnArtifacts: ["A1"], toolCalls: 3 })]);
    assert.deepEqual(fieldEventsBetween(live, live), []);
    assert.deepEqual(fieldEventsBetween(null, live), []);
    assert.deepEqual(fieldEventsBetween(run({ runId: "another" }), live), [], "another run's past says nothing about this one");
  });

  it("sends work out along the Lead's fibre, and evidence only between agents that were given it", () => {
    const before = run({ blackboard: [artifact("A1")] }, [dispatch({ status: "completed", artifactId: "A1" }), dispatch({ dispatchId: "d9" })], [dispatch({ dispatchId: "d2", wave: 2, verifyArtifactId: "A1" })]);
    const after = run({ blackboard: [artifact("A1")] }, [dispatch({ status: "completed", artifactId: "A1" }), dispatch({ dispatchId: "d9", status: "running" })], [dispatch({ dispatchId: "d2", wave: 2, verifyArtifactId: "A1", status: "running" })]);
    const events = fieldEventsBetween(before, after);
    assert.deepEqual(
      events.map((e) => [e.type === "pulse" ? e.conduit : e.port, e.cause]),
      [[fieldIds.fromLead("d9"), "dispatched"], [fieldIds.between("d1", "d2"), "transferred"]],
    );
    assert.deepEqual(dispatchSources(after, after.waves[1]!.dispatches[0]!), [{ id: "d1", verifies: true }]);
  });

  it("answers tools, tokens and commits once each, with the energy of what happened", () => {
    const at = (over: Partial<OrchestratorDispatchView>, blackboard: OrchestratorArtifactView[] = []) => run({ blackboard }, [dispatch({ status: "running", ...over })]);
    const usage = (outputTokens: number) => ({ inputTokens: 0, outputTokens, cachedInputTokens: 0, totalTokens: outputTokens });
    assert.deepEqual(causes(fieldEventsBetween(at({ toolCalls: 1 }), at({ toolCalls: 2 }))), ["tool", "tool"]);
    const [tokens] = fieldEventsBetween(at({ usage: usage(10) }), at({ usage: usage(210) }));
    assert.ok(tokens && tokens.type === "pulse" && tokens.reverse === true, "what it writes travels back to the Lead");
    assert.equal(tokens.energy, tokenEnergy(200));
    assert.ok(tokenEnergy(10) < tokenEnergy(1000) && tokenEnergy(1e9) <= 0.9);
    const committed = fieldEventsBetween(at({}), at({ status: "completed", artifactId: "A1" }, [artifact("A1")]));
    assert.deepEqual(committed.map((e) => e.type === "pulse" && e.conduit), [fieldIds.toSynth("d1")]);
    assert.deepEqual(fieldEventsBetween(at({ status: "completed", artifactId: "A1" }, [artifact("A1")]), at({ status: "completed", artifactId: "A1" }, [artifact("A1")])), []);
  });

  it("never lights the way of work thrown away by a restart", () => {
    const events = fieldEventsBetween(run({}, [dispatch({ status: "running" })]), run({ blackboard: [artifact("A1")] }, [dispatch({ status: "completed", artifactId: "A1", abortedStale: true })]));
    assert.deepEqual(events, []);
  });

  it("reads a verdict as phase: agreement adds up, contradiction cancels", () => {
    assert.equal(verdictPhase("verified"), 1);
    assert.equal(verdictPhase("contradicted"), 0);
    assert.equal(verdictPhase(null as never), 0.5);
  });
});

describe("Synaptic field dynamics", () => {
  const line = (over: object = {}) => ({ id: "a>b", fromPort: "a", toPort: "b", from: { x: 0, y: 0 }, to: { x: 200, y: 0 }, tone: "cyber" as const, active: false, ...over });
  const ports = [{ id: "a", x: 0, y: 0, r: 2, tone: "brand" as const }, { id: "b", x: 200, y: 0, r: 2, tone: "cyber" as const }];
  const still = (field: SynapticDynamics) => {
    for (let i = 0; i < 400 && !field.quiet; i += 1) field.step(16);
    return field.quiet;
  };

  it("falls quiet when nothing happens, and a signal takes time to arrive", () => {
    const field = new SynapticDynamics(fallbackPalette(true));
    field.sync({ conduits: [line()], nodes: ports });
    assert.equal(still(field), true, "a topology at rest asks for no frames");
    assert.equal(field.busy, false);
    assert.equal(field.pulse("a>b", 1), true);
    assert.equal(field.quiet, false);
    const port = field.ports.get("b")!;
    const flight = travelMs(200);
    for (let t = 0; t < flight * 0.8; t += 16) field.step(16);
    assert.equal(port.charge, 0, "the far port is dark until the spike reaches it");
    for (let t = 0; t < flight * 0.4; t += 16) field.step(16);
    assert.ok(port.charge > 0);
    assert.equal(still(field), true, "and the field rests again once it has faded");
  });

  it("carries no signal on a fibre that is not there or whose work was stopped", () => {
    const field = new SynapticDynamics(fallbackPalette(true));
    field.sync({ conduits: [line({ abortedStale: true })], nodes: ports });
    assert.equal(field.pulse("a>b", 1), false);
    assert.equal(field.pulse("nowhere", 1), false);
    assert.equal(field.busy, false);
  });

  it("settles to one still frame for reduced motion", () => {
    const field = new SynapticDynamics(fallbackPalette(false));
    field.sync({ conduits: [line({ active: true })], nodes: ports }, { grow: true });
    field.pulse("a>b", 1);
    field.settle();
    const conduit = field.conduits.get("a>b")!;
    assert.deepEqual([field.quiet, conduit.grow, conduit.spikes.length], [true, 1, 0]);
  });
});

describe("The lattice behind the app", () => {
  const run = (wave: LatticeWave, seconds: number) => {
    let t = 0;
    for (; t < seconds && !wave.quiet; t += 1 / 60) wave.step(1 / 60);
    return t;
  };

  it("is still until something happens, carries it outward, and comes back to rest by itself", () => {
    const wave = new LatticeWave(1200, 720);
    assert.equal(wave.quiet, true);
    wave.step(1);
    assert.ok(wave.u.every((v) => v === 0), "time alone moves nothing");
    wave.excite(600, 360, 1, "ok");
    const far = (360 / LATTICE_PITCH) * wave.cols + (600 + 12 * LATTICE_PITCH) / LATTICE_PITCH;
    run(wave, 0.1);
    assert.ok(Math.abs(wave.u[far]!) < 0.01, "a place twelve nodes away has not heard of it yet");
    let heard = 0;
    for (let t = 0; t < 0.9; t += 1 / 60) {
      wave.step(1 / 60);
      heard = Math.max(heard, wave.u[far]!);
    }
    assert.ok(heard > 0.03, "and then it has");
    const rest = run(wave, 10);
    assert.ok(wave.quiet && rest < 6, `it takes ${rest.toFixed(1)} s to settle`);
    assert.ok(wave.u.every((v) => v === 0));
  });

  it("moves the same at any frame rate", () => {
    const at = (fps: number) => {
      const wave = new LatticeWave(960, 600);
      wave.excite(480, 300, 1, "brand");
      for (let i = 0; i < fps * 0.5; i += 1) wave.step(1 / fps);
      return wave.u[(300 / LATTICE_PITCH + 0.5 | 0) * wave.cols + 24]!;
    };
    assert.ok(Math.abs(at(60) - at(120)) < 0.05);
  });

  it("tells whoever is listening, and nobody after they leave", () => {
    const heard: string[] = [];
    const off = subscribeSubstrate((e) => heard.push(e.tone));
    exciteSubstrate({ x: 1, y: 1, tone: "warn", energy: 1 });
    off();
    exciteSubstrate({ x: 1, y: 1, tone: "ok", energy: 1 });
    assert.deepEqual(heard, ["warn"]);
  });
});

// ---------------------------------------------------------------- the companion

describe("Companion presence", () => {
  const input = { mood: "idle" as const, turn: 1, looks: false, breathes: false, voice: 0, mic: 0 };

  it("blinks shut faster than it opens, and is open otherwise", () => {
    assert.equal(lidAt(-1), 1);
    assert.equal(lidAt(BLINK_MS), 1);
    assert.equal(lidAt(90), 0);
    let shut = 0;
    while (lidAt(shut) > 0.5) shut += 1;
    let open = 106;
    while (lidAt(open) < 0.5) open += 1;
    assert.ok(shut < 60 && open - 106 < BLINK_MS - 106);
  });

  it("has one rhythm however often it is asked, and another for another assistant", () => {
    const watch = (seed: number) => {
      const mind = new CompanionMind(seed, () => 0);
      const out: string[] = [];
      for (let t = 0; t < 30_000; t += 40) {
        const a = mind.at(t);
        assert.deepEqual(mind.at(t), a, "two surfaces drawn in one frame agree");
        out.push(`${a.open.toFixed(2)}:${a.wander.x.toFixed(2)}`);
      }
      return out;
    };
    const vesper = watch(7);
    assert.deepEqual(watch(7), vesper);
    assert.notDeepEqual(watch(8), vesper);
    const blinks = vesper.filter((s, i) => s.startsWith("0.00") && !vesper[i - 1]?.startsWith("0.00")).length;
    assert.ok(blinks >= 3 && blinks <= 18, `blinks like something alive, not like a clock: ${blinks} in half a minute`);
  });

  it("asks for frames only while something in it moves", () => {
    let woken = 0;
    const body = new CompanionBody(new CompanionMind(3, () => 0), () => null, false, () => {
      woken += 1;
    });
    let frames = 0;
    let t = 1;
    for (; t < 1600; t += 16) if (body.step(t, input).moving !== "no") frames += 1;
    assert.ok(frames < 90, `a small face at rest draws a glance and a blink, not ${frames} frames of a second and a half`);
    assert.equal(woken, 0);
  });

  it("goes on breathing on its stage, and keeps its moods apart from other surfaces'", () => {
    const mind = new CompanionMind(5, () => 0);
    const stage = new CompanionBody(mind, () => null, true, () => {});
    const chip = new CompanionBody(mind, () => null, false, () => {});
    stage.step(1, { ...input, breathes: true });
    chip.step(1, { ...input, mood: "asleep" });
    for (let t = 17; t < 3000; t += 16) {
      stage.step(t, { ...input, breathes: true, mood: "working" });
      chip.step(t, { ...input, mood: "asleep" });
    }
    const up = stage.step(3001, { ...input, breathes: true, mood: "working" });
    const down = chip.step(3001, { ...input, mood: "asleep" });
    assert.ok(up.pose.activity > 0.9 && up.pose.light > 1, "one is at work");
    assert.deepEqual([down.pose.open, down.moving], [0, "no"], "the other sleeps, and costs nothing");
    assert.ok(up.spin > 0.6, "its parts have turned");
  });

  it("holds a true pose for people who asked for no motion", () => {
    assert.equal(stillPose("asleep").open, 0);
    assert.equal(stillPose("idle").open, 1);
    assert.ok(stillPose("concern").light < stillPose("idle").light);
  });

  it("has a rig and surface maps for every studio companion", async () => {
    for (const companion of COMPANIONS) {
      const rig = COMPANION_RIG[companion.id];
      assert.ok(rig, `${companion.id} has no rig`);
      for (const [x, y, r, wide] of rig.eyes) assert.ok(x > 15 && x < 145 && y > 14 && y < 144 && r > 2 && r < 24 && wide > 0.4 && wide <= 1, `${companion.id} has an eye off its face`);
      assert.ok(rig.turn > 0 && rig.turn <= 1);
      assert.equal(Math.max(...rig.light), 1);
      assert.match((await loadRelief(companion.id)) ?? "", /^data:image\/webp;base64,/);
    }
    assert.equal(await loadRelief("nobody"), null);
  });
});

describe("What the stylesheet may spend", () => {
  it("is little while a local model works, whatever the frame rate, unless everything was asked for", () => {
    assert.equal(sheetQuality("auto", true, "high"), "low");
    assert.equal(sheetQuality("auto", false, "medium"), "medium");
    assert.equal(sheetQuality("auto", false, "low"), "low");
    assert.equal(sheetQuality("full", true, "low"), "high");
  });

  it("is told only when the pace changes, and at once to whoever starts listening", () => {
    const heard: string[] = [];
    const stop = renderScheduler.subscribeQuality((q) => heard.push(q));
    assert.deepEqual(heard, ["high"]);
    stop();
  });
});

// ---------------------------------------------------------------- one loop for everything that draws

describe("The frame loop", () => {
  it("asks for one frame at a time, however many surfaces wake and sleep inside it", () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const before = { window: g["window"], raf: g["requestAnimationFrame"], cancel: g["cancelAnimationFrame"] };
    const queue: ((t: number) => void)[] = [];
    g["window"] = { addEventListener() {}, removeEventListener() {} };
    g["requestAnimationFrame"] = (f: (t: number) => void) => queue.push(f);
    g["cancelAnimationFrame"] = () => {};
    try {
      let drawn = 0;
      const sleeper = renderScheduler.register({ active: false, onFrame: () => { drawn += 1; sleeper.setActive(false); } });
      const waker = renderScheduler.register({ onFrame: () => { drawn += 1; sleeper.setActive(true); renderScheduler.register({ active: false, onFrame: () => {} }).dispose(); } });
      for (let frame = 1; frame <= 12; frame += 1) {
        const due = queue.splice(0);
        assert.equal(due.length, 1, `frame ${frame}`);
        due[0]?.(frame * 16.7);
      }
      assert.ok(drawn > 12);
      waker.dispose();
      sleeper.dispose();
    } finally {
      g["window"] = before.window;
      g["requestAnimationFrame"] = before.raf;
      g["cancelAnimationFrame"] = before.cancel;
    }
  });
});

// ---------------------------------------------------------------- the interface, held to what it says

describe("The motion layer", () => {
  const src = path.join(repoRoot(), "packages/ui/src");
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).map((f) => [f.split(path.sep).join("/"), fs.readFileSync(path.join(src, f), "utf8")] as const);

  it("never takes a method off the controller, which would leave it without one when it is pressed", () => {
    for (const [file, text] of files) {
      for (const [, taken] of text.matchAll(/const \{([^}]*)\} = useController\(\)/g)) {
        for (const name of (taken as string).split(",").map((n) => n.trim()).filter(Boolean)) assert.equal(typeof (AncillaController.prototype as unknown as Record<string, unknown>)[name], "undefined", `${file} takes ${name} off the controller`);
      }
    }
  });

  it("gives every exiting overlay and toast the ref its exit is timed by", () => {
    const text = (name: string) => files.find(([f]) => f.endsWith(name))?.[1] ?? "";
    assert.match(text("ui/overlays.tsx"), /const ScrimOverlay = forwardRef<HTMLDivElement>/);
    assert.match(text("ui/Toasts.tsx"), /const ToastNotificationCard = forwardRef<HTMLLIElement/);
  });

  it("never hides a pseudo-element inside :is(), where the browser would drop the rule without a word", () => {
    const css = fs.readFileSync(path.join(repoRoot(), "apps/web/src/theme.css"), "utf8");
    assert.deepEqual(css.match(/:(?:is|where)\([^()]*::[^()]*\)/g) ?? [], []);
  });

  it("holds animated light inside the thing it lights", () => {
    const css = fs.readFileSync(path.join(repoRoot(), "apps/web/src/theme.css"), "utf8");
    const rule = css.slice(css.indexOf("  .monitor-progress-live {"));
    assert.match(rule.slice(0, rule.indexOf("}")), /position: relative;[\s\S]*overflow: hidden;/);
  });
});
