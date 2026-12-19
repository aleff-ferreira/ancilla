import { useApp, useController } from "../../../app/context.js";
import { MicrophoneIcon, PhoneDisconnectIcon, PictureInPictureIcon, XIcon } from "../../ui/icons.js";
import { useTalk } from "../../voice/talk.js";
import { Tip } from "../../ui/overlays.js";
import { cn } from "../../ui/primitives.js";
import { Avatar } from "./Avatar.js";
import { stateOf, useFaceMood, type CompanionState } from "./mood.js";

/** The words under the name, plain on purpose: this is the one place that has to say clearly what is going on. */
export function chipSub(state: CompanionState, needsYou: number): string {
  switch (state) {
    case "invite": return "Give it a face and a voice";
    case "off": return "Switched off";
    case "needs": return needsYou === 1 ? "1 needs you" : `${needsYou} need you`;
    case "working": return "Working";
    default: return "Ready";
  }
}

/**
 * The assistant in the sidebar, under New thread and Search, where it is seen every time the app is. Until it is set up
 * it asks, with a light moving round its card; the "x" says "not now" and stops the light, and the card keeps asking in
 * words. Once it is set up it is its face, its name and one plain line, and a badge when something waits on you.
 */
export function CompanionChip() {
  const controller = useController();
  const glance = useApp((s) => s.assistantGlance);
  const reaction = useApp((s) => s.assistantReaction);
  const invite = useApp((s) => s.prefs.assistantInvite);
  const floating = useApp((s) => s.prefs.assistantFloat);
  const active = useApp((s) => s.route.kind === "assistant");
  const face = useFaceMood(glance, reaction);
  const voice = useTalk();
  if (!glance || invite === "hidden") return null;
  const state = stateOf(glance);
  const asking = state === "invite";
  const sub = chipSub(state, glance.needsYou);
  return (
    <div className="group/cc relative" onPointerEnter={voice.warm}>
      <button
        type="button"
        data-state={state}
        data-invite={asking ? invite : undefined}
        aria-current={active ? "page" : undefined}
        aria-label={asking ? "Meet your assistant: give it a face and a voice" : `${glance.name}: ${sub}`}
        onClick={() => controller.navigate({ kind: "assistant" })}
        className={cn("companion-chip", active && "active")}
      >
        <span className="cc-face">
          <Avatar spec={glance.character.avatar} name={glance.name} mood={face.mood} burst={face.burst} size={36} stage look />
        </span>
        <span className="cc-tx">
          <span className="cc-name">{asking ? "Meet your assistant" : glance.name}</span>
          <span className="cc-sub">{sub}</span>
        </span>
        {state === "needs" ? <span className="cc-badge" aria-hidden="true">{glance.needsYou}</span> : null}
        {asking ? <span className="cc-go" aria-hidden="true">Set up</span> : null}
      </button>
      {!asking && glance.enabled ? (
        <div className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center gap-0.5">
          <Tip label={floating ? `Stop floating ${glance.name}` : `Float ${glance.name} on screen`}>
            <button
              type="button"
              aria-label={floating ? `Stop floating ${glance.name}` : `Float ${glance.name} on screen`}
              onClick={() => controller.setPrefs({ assistantFloat: !floating })}
              className={cn(
                "inline-flex size-7 items-center justify-center rounded-lg transition-[opacity,background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.95]",
                floating
                  ? "bg-accent-soft/40 text-accent-text shadow-[var(--rim-top)]"
                  : "text-subtle opacity-0 hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/cc:opacity-100",
              )}
            >
              <PictureInPictureIcon size={14} />
            </button>
          </Tip>
          {controller.hasVoice ? (
            <Tip label={voice.live ? "End the call" : `Talk to ${glance.name}`}>
              <button
                type="button"
                aria-label={voice.live ? "End the call" : `Talk to ${glance.name}`}
                onClick={voice.talk}
                onFocus={voice.warm}
                className={cn(
                  "inline-flex size-7 items-center justify-center rounded-lg transition-[opacity,background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.95]",
                  voice.live ? "bg-danger-soft text-danger-text" : "text-subtle opacity-0 hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/cc:opacity-100",
                )}
              >
                {voice.live ? <PhoneDisconnectIcon size={14} /> : <MicrophoneIcon size={14} />}
              </button>
            </Tip>
          ) : null}
        </div>
      ) : null}
      {asking && invite === "pulse" ? (
        <Tip label="Not now">
          <button
            type="button"
            aria-label="Not now: stop the light, keep the card"
            onClick={() => controller.setPrefs({ assistantInvite: "calm" })}
            className="absolute top-1 right-1 inline-flex size-5 items-center justify-center rounded-md text-subtle opacity-0 transition-opacity hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/cc:opacity-100"
          >
            <XIcon size={11} />
          </button>
        </Tip>
      ) : null}
    </div>
  );
}
