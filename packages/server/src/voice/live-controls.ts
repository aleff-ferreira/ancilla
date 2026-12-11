import type { ToolSpec } from "./brain.js";
import { foldText } from "./pre-router.js";

export const CALL_HOTWORDS = ["end the call", "hang up", "end this call", "cancel the hang up timer"] as const;
export const CALL_ACTIONS = ["end_call", "stop_speaking"] as const;
export const SCREEN_ACTIONS = [
  "mute_microphone", "unmute_microphone", "hands_free", "push_to_talk",
  "open_home", "open_memory", "open_tasks", "open_connectors", "open_desktop", "open_persona", "open_voice", "open_settings",
] as const;
export type NamedControl = { kind: "press_control"; label: string } | { kind: "set_field"; label: string; value: string };
export type ScreenAction = typeof SCREEN_ACTIONS[number] | NamedControl;
export type CallTimer = { kind: "schedule_end_call"; delayMs: number } | { kind: "cancel_end_call" | "clarify_end_time" };
export type LiveAction = typeof CALL_ACTIONS[number] | ScreenAction | CallTimer | "confirm_hangup" | "keep_call";

export function isCallTimer(action: LiveAction): action is CallTimer {
  return typeof action === "object" && (action.kind === "schedule_end_call" || action.kind === "cancel_end_call" || action.kind === "clarify_end_time");
}

export const EXTENDED_CONTROL_ACTIONS = [
  "ancilla",
  "terminal",
  "fs",
  "computer",
  "navigate",
  "open_settings",
  "open_orchestrator_studio",
  "open_browser",
  "open_usage",
  "find_project",
  "list_projects",
  "open_project",
  "list_threads",
  "open_thread",
  "read_thread",
  "orchestrator_status",
  "orchestrator_inspect",
  "orchestrator_start",
  "orchestrator_stop",
  "create_task",
  "extend_task",
  "pause_task",
  "resume_task",
  "retry_task",
  "confirm_task",
  "set_yolo",
  "set_reasoning_effort",
  "set_thread_provider",
  "set_sandbox_mode",
  "set_research_settings",
  "refresh_providers",
  "sync_mesh",
  "restart_hosts",
  "local_models",
  "local_runtime_status",
  "local_runtime_scan",
  "local_runtime_check_updates",
  "local_runtime_install_update",
  "local_runtime_slots",
  "run_command",
  "system_info",
  "gpu_status",
  "process_list",
  "service_status",
  "service_logs",
] as const;

export function controlTool(screen: boolean, extended = false): ToolSpec {
  const baseActions = screen ? [...CALL_ACTIONS, ...SCREEN_ACTIONS, "press_control", "set_field"] : [...CALL_ACTIONS];
  const actions = extended ? [...new Set([...baseActions, ...EXTENDED_CONTROL_ACTIONS])] : baseActions;
  return {
    name: "control_app",
    description: extended
      ? [
          "Operate Ancilla at every level and control this computer.",
          "Direct actions: end_call, stop_speaking, press_control, set_field, navigate (value=settings|usage|browser|orchestrator_studio|home|memory|tasks|connectors|desktop|persona|voice|sidebar|inspector), open_settings, open_orchestrator_studio, open_browser, open_usage, find_project (value=name), list_projects, open_project (value=name), list_threads (value=running|waiting|all, params={project}), open_thread (value=id|title|model, params={project}), read_thread (value=current|id|title|model, params={project}), orchestrator_status, orchestrator_inspect, orchestrator_start (value=prompt), orchestrator_stop, create_task (value=goal), extend_task (value=task id/title, params={turns,minutes}), pause_task, resume_task, retry_task, confirm_task, set_yolo (value=true|false), set_reasoning_effort (value=effort), set_thread_provider, set_sandbox_mode (value=on|off), set_research_settings, refresh_providers, sync_mesh, restart_hosts, local_models, local_runtime_status, local_runtime_scan, local_runtime_check_updates, local_runtime_install_update, local_runtime_slots, run_command (value=shell command), system_info, gpu_status, process_list (value=filter), service_status, service_logs.",
          "Sub-gateways (pass sub-action in label or params.action):",
          "- action='fs': label=list|read|grep|find|stat|write|edit|mkdir|move|copy|delete, params={path, project, startLine, endLine, query, content, oldText, newText, destination, recursive}.",
          "- action='terminal': exec via value/params.command, or interactive PTY session with label=start|write|read|list|signal|kill, params={sessionId, command, input, cwd, pty}.",
          "- action='computer': label=capabilities|system_info|gpu_status|process_list|process_kill|ports|service_status|service_logs|service_control|clipboard_read|clipboard_write|screenshot|browser_open|browser_snapshot|browser_click|browser_type|browser_screenshot|open_app|open_url.",
          "- action='ancilla': label=overview|navigate|add_project|create_project|rename_project|pin_project|remove_project|create_thread|send_message|interrupt_thread|compact_thread|fork_thread|archive_thread|rename_thread|delete_thread|switch_model|set_reasoning_effort|set_thread_provider|set_approval_mode|decide_approval|orchestrator_models|orchestrator_presets|orchestrator_blueprint|load_local_model|unload_local_model|unload_all_local_models|local_runtime_status|local_runtime_scan|local_runtime_check_updates|local_runtime_install_update|local_runtime_slots|get_providers|refresh_providers|sync_mesh|restart_hosts|get_settings|set_yolo|set_sandbox_mode|set_research_settings|get_voice_settings|set_voice_settings|set_voice_model|get_persona|update_persona|memory_search|memory_list|memory_save|memory_delete|research_start|research_status|research_stop|list_tasks|task_status|create_task|extend_task|pause_task|resume_task|retry_task|confirm_task|cancel_task|usage.",
        ].join(" ")
      : "Operate this app. Use end_call to hang up and stop_speaking to silence a reply. Use press_control or set_field for a control the user names on screen.",
    parameters: {
      type: "object",
      required: ["action"],
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: actions },
        ...(screen || extended
          ? {
              label: { type: "string", description: "Control label (press_control/set_field) or sub-action name for ancilla/fs/terminal/computer (e.g. read, list, process_list, navigate)." },
              value: { type: "string", description: "Field value, project/thread query, tab name, file path, filter, or shell command." },
            }
          : {}),
        ...(extended
          ? {
              params: {
                type: "object",
                description: "Structured arguments for ancilla, terminal, fs, computer, or orchestrator_start (e.g. {path, startLine, endLine, query, command, cwd, pty, project, tab, enabled}).",
              },
            }
          : {}),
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
  const pressBody = body.replace(/(?:,\s*|\s+)(?:please|thank you|thanks)$/i, "").trim();
  const press = /^(?:click|press|tap|activate)\s+(?:(?:on|the)\s+)*(?:button (?:named|labeled) )?(.{1,160}?)(?: button| control)?$/i.exec(pressBody);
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

const numbers = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function durationMs(words: string): number | null {
  if (/^(?:half an hour|a half hour)$/.test(words)) return 1_800_000;
  const match = /^(.+?) (seconds?|minutes?|hours?|days?)(?: from now)?$/.exec(words);
  if (!match) return null;
  const [first, second, extra] = match[1]!.split(" ");
  const decade = tens.indexOf(first!);
  const unit = numbers.indexOf(second ?? "");
  let count = /^[0-9]+$/.test(match[1]!) ? Number(match[1]) : numbers.indexOf(match[1]!);
  if (match[1] === "a" || match[1] === "an") count = 1;
  if (decade >= 0 && !extra && (!second || (unit > 0 && unit < 10))) count = (decade + 2) * 10 + Math.max(unit, 0);
  const ms = count * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]![0]!] ?? 0);
  return ms > 0 && ms <= 2147483647 ? ms : null;
}

export function timerAnswer(text: string): CallTimer | null {
  const ms = durationMs(foldText(text).replace(/^(?:in|after) /, "").replace(trailing, ""));
  return ms === null ? null : { kind: "schedule_end_call", delayMs: ms };
}

export function deferredHangup(text: string): boolean {
  return refersToHangup(text) && /\b(?:in|after|at|by|tomorrow|later|tonight|next|when|once|until|if|before|from now)\b/.test(foldText(text));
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
  const hangup = (phrase: string) => hangupPhrases.some(pattern => pattern.test(phrase));
  if (hangup(body)) return "end_call";
  if (/^(?:cancel|remove|clear) (?:the |my |that |this )?(?:(?:scheduled |automatic )?(?:hang ?up|end call|call end)(?: timer)?|call timer)$/.test(body)) return { kind: "cancel_end_call" };
  const timed = /^(.+?) (in|after|at|by|when|once|tomorrow|later|tonight|next|if)(?: (.+))?$/.exec(body);
  if (timed && hangup(timed[1]!)) {
    const delay = /^(in|after)$/.test(timed[2]!) ? durationMs(timed[3] ?? "") : null;
    return delay === null ? { kind: "clarify_end_time" } : { kind: "schedule_end_call", delayMs: delay };
  }
  if (/^(?:stop (?:talking|speaking)|be quiet)$/.test(body)) return "stop_speaking";
  if (/^mute (?:my |the |this )?(?:mic|microphone)$/.test(body)) return "mute_microphone";
  if (/^unmute (?:my |the |this )?(?:mic|microphone)$/.test(body)) return "unmute_microphone";
  if (/^(?:switch|change|go) to hands free(?: mode)?$/.test(body)) return "hands_free";
  if (/^(?:switch|change|go) to push to talk(?: mode)?$/.test(body)) return "push_to_talk";
  const tab = /^(?:open|show|go to|take me to) (?:me )?(?:(?:the|your|my|assistant|companion) )*(home|memory|tasks|connectors|desktop|persona|voice|settings)(?: tab| page| panel)?(?: in (?:ancilla|the app))?$/.exec(body);
  return tab ? SCREEN_ACTIONS.find(action => action === "open_" + tab[1]) ?? null : null;
}

/** Only finalized words from the person enter this path. */
export function directLiveAction(text: string, persona: string): LiveAction | null {
  const words = foldText(text);
  const named = namedControl(text);
  const requestWords = named?.kind === "set_field" && /["”][.!?]?\s*$/.test(text) ? foldText(named.label) : words;
  if (named && !(named.kind === "press_control" && deferredHangup(text)) && !instructionAbout.test(requestWords) && !reported.test(requestWords)) {
    if (named.kind === "press_control" && /^(?:end (?:the )?call|hang up)$/.test(foldText(named.label))) return "end_call";
    return named;
  }
  if (quoted.test(text) || reported.test(words)) return null;
  const whole = command(words, persona);
  if (whole && !negative.test(words)) return whole;
  if (deferredHangup(text) && !negative.test(words) && /^(?:in|at|after|tomorrow|later|tonight)\b/.test(words) && /\b(?:end|stop|finish|close|hang up|disconnect)\b/.test(words)) return { kind: "clarify_end_time" };
  if (instructionAbout.test(words) || deferredHangup(text)) return null;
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
