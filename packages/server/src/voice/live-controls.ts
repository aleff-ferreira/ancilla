import type { ToolSpec } from "./brain.js";
import { foldText } from "./pre-router.js";

export const CALL_ACTIONS = ["end_call", "stop_speaking"] as const;
export const SCREEN_ACTIONS = [
  "mute_microphone", "unmute_microphone", "hands_free", "push_to_talk",
  "open_home", "open_memory", "open_tasks", "open_connectors", "open_desktop", "open_persona", "open_voice", "open_settings",
] as const;
export type NamedControl = { kind: "press_control"; label: string } | { kind: "set_field"; label: string; value: string };
export type ScreenAction = typeof SCREEN_ACTIONS[number] | NamedControl;
export type LiveAction = typeof CALL_ACTIONS[number] | ScreenAction;

export function controlTool(screen: boolean): ToolSpec {
  return {
    name: "control_app",
    description: "Operate this app. Use end_call to hang up and stop_speaking to silence a reply. Use press_control or set_field for a control the user names on screen.",
    parameters: {
      type: "object", required: ["action"], additionalProperties: false,
      properties: {
        action: { type: "string", enum: screen ? [...CALL_ACTIONS, ...SCREEN_ACTIONS, "press_control", "set_field"] : [...CALL_ACTIONS] },
        ...(screen ? { label: { type: "string", description: "Exact control label for press_control or set_field." }, value: { type: "string", description: "Field value from the user." } } : {}),
      },
    },
  };
}

export function parseLiveAction(raw: string): LiveAction | null {
  try {
    const { action, label, value } = JSON.parse(raw);
    if (typeof label === "string" && label.trim() && label.length <= 160) {
      if (action === "press_control") return { kind: action, label: label.trim() };
      if (action === "set_field" && typeof value === "string" && value.length <= 2000) return { kind: action, label: label.trim(), value };
    }
    return [...CALL_ACTIONS, ...SCREEN_ACTIONS].find(value => value === action) ?? null;
  } catch {
    return null;
  }
}

const hangupPhrases = [
  /^hang ?up(?: (?:on )?(?:me|this call|the call|the phone))?$/,
  /^(?:end|stop|finish|close|terminate|disconnect|leave|wrap up) (?:this|the|our|my|current|the current) (?:voice |phone |video )?(?:call|conversation)$/,
  /^(?:(?:end|stop) (?:voice )?call|disconnect(?: (?:me|us)(?: from (?:this|the) call)?)?|get off the (?:line|phone)|put the phone down)$/,
  /^(?:press|tap|click|hit|use) (?:the |your )?(?:end call|hang ?up) (?:button|control)$/,
  /^(?:encerr[ae]|termin[ae]|deslig[ae]) (?:a|esta|essa) (?:chamada|ligacao)$/,
  /^(?:(?:cuelga|cuelgue)(?: la llamada)?|(?:termina|termine|finaliza) (?:la|esta) llamada)$/,
];
const leading = /^(?:(?:please|just|now|okay|ok|hey|well|alright|thanks|thank you|por favor) |(?:can|could|will|would) (?:you|we) |you (?:can|may) |(?:id|wed|i would|we would|i|we|well) like (?:you )?to |(?:i|we) (?:want|need) (?:you )?to |lets |(?:pode|podemos|puedes) )+/;
const trailing = /(?: (?:please|now|right now|for me|thanks|thank you|por favor|agora|ahora))+$/;
const instructionAbout = /\b(?:how (?:do|can|would|should|to)|what (?:if|happens|does)|(?:if|when|unless|after|before|until|once) |(?:example|quote|repeat|translate|explain|demonstrate|pretend|suppose|hypothetically)\b)/;
const negative = /\b(?:dont|do not|never|shouldnt|should not|cant|cannot|not yet|nao|no (?:cuelgues|termines))\b/;

const quoted = /["“”]|(?:^|[\s:])['‘][^'’]+['’](?:$|[\s.!?,])/;
const reported = /\b(?:he|she|they|you|the assistant|the caller|the message) (?:said|says|asked|told|reads)\b/;
const incomplete = /\b(?:dont|do not|never|not|say|said|saying|phrase|words|asked|told|reading|reads|means|called)(?: (?:to|ever|please|just))?$/;

function namedControl(text: string): NamedControl | null {
  const body = text.trim().replace(/^[\s,]*(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/i, "").replace(/[.!?]+$/, "").trim();
  const press = /^(?:click|press|tap|activate)\s+(?:(?:on|the)\s+)*(?:button (?:named|labeled) )?(.{1,160}?)(?: button| control)?$/i.exec(body);
  const field = /^set\s+(?:the\s+)?(.{1,160}?)\s+(?:field|box|input|dropdown)\s+to\s+(.{1,2000})$/i.exec(body)
    ?? /^fill\s+(?:the\s+)?(.{1,160}?)(?: field)?\s+with\s+(.{1,2000})$/i.exec(body);
  const unquote = (s: string) => s.replace(/^["“](.*)["”]$/, "$1").trim();
  if (press && !instructionAbout.test(foldText(press[1]!))) return { kind: "press_control", label: unquote(press[1]!) };
  if (field) return { kind: "set_field", label: unquote(field[1]!), value: unquote(field[2]!) };
  return null;
}

export function namesRequestedControl(text: string, control: NamedControl): boolean {
  const words = " " + foldText(text) + " ";
  const label = foldText(control.label);
  if (!label || !words.includes(" " + label + " ")) return false;
  return control.kind === "press_control" ? /\b(?:click|press|tap|activate|select)\b/.test(words)
    : /\b(?:set|fill|enter|type)\b/.test(words) && !!control.value && text.includes(control.value);
}

function command(words: string, persona: string): LiveAction | null {
  let body = words.replace(trailing, "");
  // Preserve "well like to" when streaming recognition loses the subject of a polite request.
  body = body.replace(/^well like to /, "");
  body = body.replace(leading, "");
  body = body.replace(/^use (?:your|the) call control to /, "");
  const name = foldText(persona);
  if (name && body.startsWith(name + " ")) body = body.slice(name.length + 1).replace(leading, "");
  if (name && body.endsWith(" " + name)) body = body.slice(0, -name.length - 1).replace(trailing, "");
  body = body.replace(/^mind hanging up/, "hang up").replace(/^mind ending /, "end ");
  if (hangupPhrases.some(phrase => phrase.test(body))) return "end_call";
  if (/^(?:stop (?:talking|speaking)|be quiet)$/.test(body)) return "stop_speaking";
  if (/^mute (?:my |the |this )?(?:mic|microphone)$/.test(body)) return "mute_microphone";
  if (/^unmute (?:my |the |this )?(?:mic|microphone)$/.test(body)) return "unmute_microphone";
  if (/^(?:switch|change|go) to hands free(?: mode)?$/.test(body)) return "hands_free";
  if (/^(?:switch|change|go) to push to talk(?: mode)?$/.test(body)) return "push_to_talk";
  const tab = /^(?:open|show|go to|take me to) (?:me )?(?:(?:the|your|my|assistant|companion) )*(home|memory|tasks|connectors|desktop|persona|voice|settings)(?: tab| page| panel)?$/.exec(body);
  return tab ? SCREEN_ACTIONS.find(action => action === "open_" + tab[1]) ?? null : null;
}

/** Only finalized words from the person enter this path. */
export function directLiveAction(text: string, persona: string): LiveAction | null {
  const words = foldText(text);
  const named = namedControl(text);
  const requestWords = named?.kind === "set_field" && /["”][.!?]?\s*$/.test(text) ? foldText(named.label) : words;
  if (named && !instructionAbout.test(requestWords) && !reported.test(requestWords)) {
    if (named.kind === "press_control" && /^(?:end (?:the )?call|hang up)$/.test(foldText(named.label))) return "end_call";
    return named;
  }
  if (instructionAbout.test(words) || quoted.test(text) || reported.test(words)) return null;
  const whole = command(words, persona);
  if (whole) return whole;
  // A separate request can follow another instruction, including a refusal to restart a task.
  const clauses = text.split(/[.!?;,]+|\s+(?:and then|and please|instead)\s+/i).map(foldText).filter(Boolean);
  const last = clauses.at(-1);
  if (clauses.length < 2 || !last || negative.test(last) || incomplete.test(clauses.slice(0, -1).join(" "))) return null;
  return command(last, persona);
}

export function discussesControl(text: string): boolean {
  const words = foldText(text);
  return instructionAbout.test(words) || negative.test(words) || quoted.test(text) || reported.test(words);
}

/** A reply to an unrelated user turn cannot disconnect a live call. */
export function refersToHangup(text: string): boolean {
  return /\b(?:hang ?up|end call|off the (?:line|phone)|disconnect|red (?:phone|receiver)|call it a day|goodbye|(?:end|finish|wrap up|leave|close|stop|terminate)\b.{0,40}\b(?:call|conversation))\b/.test(foldText(text));
}
