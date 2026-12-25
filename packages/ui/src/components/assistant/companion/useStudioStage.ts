import { useEffect, useRef, useState, type RefObject } from "react";
import { getVoiceTelemetry, isDarkThemeActive, paintCompanion, paintSigil, prepareCompanion, subscribeVoiceTelemetry, type ProceduralCanvasControl, type ProceduralCanvasFrame, type SigilForm } from "../../../rendering/index.js";
import type { CompanionInfo } from "./companions/catalog.js";
import { COMPANION_RIG, loadRelief } from "./companions/rig.js";
import type { AvatarMood, AvatarSpec } from "./faces.js";
import { CompanionBody, mindOf, stillPose } from "./presence.js";

const STAGE_BREATH_PX = 92;

/** The owner's hue as linear light: a vivid mid tone, and the warm one while it wants you. */
function tintOf(hue: number): [number, number, number] {
  const h = (hue * Math.PI) / 180;
  const l = 0.76;
  const a = 0.15 * Math.cos(h);
  const b = 0.15 * Math.sin(h);
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  return [clamp(4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S), clamp(-1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S), clamp(-0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S)];
}

export interface StudioStage {
  /** Draws the companion as a solid object. Null when it cannot be drawn that way now; else whether it still moves. */
  paint(ctx: CanvasRenderingContext2D, frame: ProceduralCanvasFrame): boolean | null;
  /** True once the canvas holds the companion itself, so the flat picture steps aside. */
  readonly solid: boolean;
}

export interface StudioStageOptions {
  readonly companion: CompanionInfo | null;
  /** The sigil to draw when there is no companion. */
  readonly sigil: SigilForm | null;
  readonly spec: AvatarSpec;
  readonly mood: AvatarMood;
  readonly size: number;
  readonly disc: boolean;
  readonly looks: boolean;
  /** Which assistant this is: the same key on every surface is the same creature. */
  readonly identity: string;
  readonly enabled: boolean;
  /** Asked to hold still: a tile nobody points at, or a sleeping one. */
  readonly calm: boolean;
  readonly host: RefObject<Element | null>;
  readonly control: RefObject<ProceduralCanvasControl | null>;
}

/** One surface showing the assistant as a solid object on the GPU: its maps, its body and its claim on frames. */
export function useStudioStage(options: StudioStageOptions): StudioStage {
  const { companion, enabled, identity, size, host, control, spec } = options;
  const [solid, setSolid] = useState(false);
  const latest = useRef(options);
  latest.current = options;
  const body = useRef<CompanionBody | null>(null);
  const relief = useRef<string | null>(null);
  const shown = useRef(false);
  const paintedAt = useRef(-1e9);
  const id = companion?.id ?? options.sigil;

  useEffect(() => {
    relief.current = null;
    shown.current = false;
    setSolid(false);
    if (!enabled || !companion || !COMPANION_RIG[companion.id]) return undefined;
    let gone = false;
    void loadRelief(companion.id)
      .then(async (map) => (map && (await prepareCompanion(companion.id, companion.src, map)) ? map : null))
      .then((map) => {
        if (gone || !map) return;
        relief.current = map;
        control.current?.wake();
      });
    return () => {
      gone = true;
    };
  }, [companion, enabled, control, options.sigil]);

  useEffect(() => {
    if (!enabled || !id) return undefined;
    // One that was asked to hold still has one pose, whatever its mind and the pointer do.
    const wake = () => {
      if (!latest.current.calm) control.current?.wake();
    };
    const made = new CompanionBody(mindOf(identity, spec.seed), () => host.current, size >= STAGE_BREATH_PX, wake);
    body.current = made;
    const detach = made.attach();
    const offVoice = subscribeVoiceTelemetry(() => {
      const voice = getVoiceTelemetry();
      if (voice.voiceRms > 0.004 || voice.micRms > 0.004) wake();
    });
    return () => {
      detach();
      offVoice();
      body.current = null;
    };
  }, [enabled, id, identity, spec.seed, size, host, control]);

  const stage = useRef<StudioStage | null>(null);
  stage.current = {
    solid: solid && enabled,
    paint(ctx, frame) {
      const now = latest.current;
      const rig = now.companion ? COMPANION_RIG[now.companion.id] : undefined;
      const map = relief.current;
      if (!now.enabled || (now.companion ? !rig || !map : !now.sigil)) return null;
      const voice = getVoiceTelemetry();
      const heard = now.disc && now.size < 40 ? 0 : 1;
      const still = frame.reducedMotion || now.calm || !body.current;
      const stepped = still
        ? { pose: stillPose(now.mood), moving: "no" as const, spin: 0.6 }
        : (body.current as CompanionBody).step(frame.now, {
            mood: now.mood,
            turn: rig?.turn ?? 1,
            looks: now.looks,
            breathes: now.size >= STAGE_BREATH_PX,
            voice: voice.voiceRms * heard,
            mic: voice.micRms * heard,
          });
      // Breath alone is slow: half the frames show all of it.
      if (stepped.moving === "breathing" && !frame.fresh && shown.current && frame.now - paintedAt.current < 30) return true;
      const px = frame.backingWidth;
      const seen = {
        backing: px,
        disc: now.disc,
        // The rooms a companion is shown in are dark in both themes; anywhere else it stands in the page's own light.
        dark: now.disc || isDarkThemeActive() || Boolean(now.host.current?.closest(".ch-stage, .cp-card-stage")),
        tint: tintOf(now.mood === "attention" ? 75 : now.spec.hue),
        glow: now.spec.glow / 100,
        pose: stepped.pose,
        timeSec: still ? 0 : frame.now / 1000,
        voice: still ? 0 : Math.min(1, voice.voiceRms * 1.5),
        mic: still ? 0 : Math.min(1, voice.micRms * 1.5),
        bands: voice.bands,
      };
      const painted =
        now.companion && rig && map
          ? paintCompanion(ctx, {
              ...seen,
              ...rig,
              id: now.companion.id,
              art: now.companion.src,
              relief: map,
              steps: frame.quality === "low" ? 7 : px < 120 ? 10 : frame.quality === "medium" ? 14 : 22,
              samples: frame.quality === "low" ? 1 : px < 420 && frame.quality === "high" ? 4 : 2,
            })
          : paintSigil(ctx, {
              ...seen,
              form: now.sigil as SigilForm,
              detail: now.spec.detail,
              spin: stepped.spin,
              steps: frame.quality === "low" ? 26 : frame.quality === "medium" ? 40 : 56,
            });
      if (!painted) {
        // The canvas no longer holds it. Its flat picture stands in until it can be painted again, if it ever can.
        if (shown.current) {
          shown.current = false;
          setSolid(false);
        }
        return null;
      }
      paintedAt.current = frame.now;
      if (!shown.current) {
        shown.current = true;
        setSolid(true);
      }
      return stepped.moving !== "no";
    },
  };
  return stage.current;
}
