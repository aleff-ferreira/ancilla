import { useEffect, useRef } from "react";
import {
  VOICE_SPECTRUM_BANDS,
  ProceduralCanvas,
  drawAcousticRibbon2D,
  getVoiceTelemetry,
  isDarkThemeActive,
  subscribeVoiceTelemetry,
  useVoiceTelemetry,
  type ProceduralCanvasControl,
} from "../../rendering/index.js";
import { cn } from "../ui/primitives.js";

/** The string that the voice plays, yours or the assistant's. It asks for frames only while somebody can be heard. */
export function AcousticString(props: { width?: number; height: number; active: boolean; className?: string }) {
  const control = useRef<ProceduralCanvasControl>(null);
  useEffect(() => {
    if (!props.active) return undefined;
    return subscribeVoiceTelemetry(() => {
      const now = getVoiceTelemetry();
      if (now.micRms > 0.004 || now.voiceRms > 0.004) control.current?.wake();
    });
  }, [props.active]);
  return (
    <ProceduralCanvas
      controlRef={control}
      width={props.width}
      height={props.height}
      prefer2D
      active={props.active}
      className={cn("block shrink-0", props.className)}
      onDrawCanvas2D={(ctx, frame) => {
        const now = getVoiceTelemetry();
        return drawAcousticRibbon2D(ctx, now.bands, now.micRms, now.voiceRms, {
          width: frame.width,
          height: frame.height,
          darkTheme: isDarkThemeActive(),
          phaseSec: frame.elapsedSec,
          reducedMotion: frame.reducedMotion,
        });
      }}
    />
  );
}

/** The eight bands of what is being heard, as rods in the colour of who is speaking. */
export function VoiceSpectrumBars({ compact = false }: { compact?: boolean }) {
  const telemetry = useVoiceTelemetry();
  const tone = !telemetry.active ? "bg-subtle/40" : telemetry.speaking ? "bg-accent" : telemetry.listening ? "bg-brand" : "bg-ok-text/75";
  const tall = compact ? 12 : 18;
  return (
    <div data-voice-spectrum="8" aria-hidden="true" className={cn("flex shrink-0 items-end gap-[2px]", compact ? "h-[12px]" : "h-[18px]")}>
      {Array.from({ length: VOICE_SPECTRUM_BANDS }, (_, i) => {
        const level = telemetry.active ? Math.max(0, Math.min(1, telemetry.bands[i] ?? 0)) : 0;
        return (
          <span
            key={i}
            className={cn("voice-spectrum-bar w-[2.5px] rounded-full", tone)}
            style={{ transform: `scaleY(${((2 + level * (tall - 2)) / tall).toFixed(3)})`, opacity: telemetry.active ? 0.5 + level * 0.5 : 0.35 }}
          />
        );
      })}
    </div>
  );
}
