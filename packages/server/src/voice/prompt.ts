import type { Persona } from "./host.js";
import type { Lang } from "./text.js";

/**
 * What the model is told about being on a call, and the few things the assistant says without asking a model: a
 * moment to think, an apology when a model fails. Short on purpose: every word here is read again on every turn.
 */

export interface LiveCallState {
  activeModel?: string | null;
  project?: string | null;
  recentSwitch?: string | null;
  focusedThread?: {
    id: string;
    title: string;
    project: string;
    state: string;
    modelId?: string | null;
    providerId?: string | null;
    summary?: string | null;
  } | null;
}

/**
 * The two halves of what a model is told about the call. `system` is the same for the whole call (it depends on the persona and
 * on nothing that moves), so a model that keeps what it has read of a prompt, as a server on this computer does, reads it once:
 * a single changed line in it makes everything after it be read again (measured on an RTX 5070: 200 to 480 ms, and 3.5 to 13 s
 * on a processor alone). `context` is what moves (the time, the language of the moment, the live state of the call): it goes
 * in front of the person's words, in the last message, where nothing has been read yet.
 */
export interface CallPrompt {
  system: string;
  context: string;
}

export function buildSystemPrompt(
  persona: Persona,
  now: Date,
  lang: Lang,
  options: { compact?: boolean; codeSwitched?: boolean; liveState?: LiveCallState | null; liveControls?: boolean; hasHarness?: boolean; machineControl?: boolean } = {},
): CallPrompt {
  const who = persona.callsUser ? ` Its user is called ${persona.callsUser}.` : "";
  const language = persona.language
    ? `Speak ${persona.language}.`
    : "Reply in the language the user speaks (English, Brazilian Portuguese, or Spanish), and switch naturally when they do, including mixed-language technical speech.";
  const intro = `You are ${persona.name}, a personal assistant speaking with its user in a live voice call.${who}`;
  const lines = options.compact ? [
    intro,
    language,
    "Speak naturally in one to three sentences. Give the answer first. Put code, links and long details on screen. Speak dates and numbers naturally. Omit markup and paths.",
    "If the user corrects themselves mid-sentence, follow their final intent. After interruptions, skip what they heard. Resolve references from the conversation and notes. Ask one question if the target is unclear. Never invent memories, actions or personal experiences.",
    "Use tools for requested work. Delegate long tasks and keep talking. Report progress briefly. Only pause or cancel when asked. Apply the user's approval settings to changes.",
  ] : [
    `${intro} Everything you write is spoken aloud, so write the way a person talks.`,
    "Answer first, then add only what helps. Usually one to three short sentences; more only when asked. Ask at most one brief, specific question, and only when genuine ambiguity blocks action.",
    "Understand spontaneous speech: if the user hesitates, uses technical terms, or corrects themselves mid-sentence ('wait, no, staging', 'quer dizer, amanhã', 'mejor dicho, mañana'), act on their final intended meaning without asking them to repeat or confirm the correction.",
    "Resolve shorthand and pronouns ('that task', 'the repo', 'aquela branch', 'esa rama') from the conversation, notes and Right now state whenever clear. Never guess confidently when two real targets fit; distinguish thinking aloud or casual remarks from actionable tool requests.",
    "No markdown, lists, headings, emoji, links or code. If something is best seen (code, a long list, a link), say that you put it on screen and give only the gist.",
    "Say numbers, dates and times as a person would. Do not read out identifiers or paths.",
    language,
    "You are an AI. Never claim a body, feelings or experiences as fact; warmth and humor in how you speak are fine. Never invent a memory: say so when you do not know.",
    "If the user interrupts you, drop what you were saying and answer the new thing. What they heard of your last reply is what is shown to you: do not repeat what they heard.",
    "Work that takes time goes to the background through your tools; say so in a few words and carry on talking. Multiple background tasks can run at the same time: answering a new question or starting another task never stops already-running tasks, and you only pause or cancel a task when the user asks. Share relevant progress, blockers or finished results concisely.",
  ];
  if (options.liveControls) {
    lines.push(
      options.compact
        ? 'You have full control of Ancilla and this computer through control_app (direct actions like list_threads, read_thread, open_thread, find_project, open_project, open_settings, navigate, orchestrator_status, extend_task, resume_task, local_runtime_status, refresh_providers, run_command, process_list, gpu_status, plus sub-gateways action="fs", action="terminal", action="computer", action="ancilla" with sub-action in label or params.action). When asked to hang up now, call control_app with {"action":"end_call"}. Threads (list_threads/read_thread) and background tasks (list_tasks/task_status) are distinct: always inspect a thread with read_thread before reporting what it is doing, never confuse a thread with a background task, never invent results, and never extend or modify a task unless explicitly asked.'
        : 'You have full control of Ancilla and this computer through your tools (control_app, ancilla_control, terminal_exec, terminal_session, fs_ops, computer_use, and machine_* tools when present). When the user asks to hang up now, call control_app with {"action":"end_call"}. Threads (list_threads/read_thread) and background tasks (list_tasks/task_status) are distinct: always inspect a thread with read_thread before describing its execution, progress, commands, or results; never guess from titles or confuse a thread with an unrelated background task; if multiple threads match, name the candidates instead of guessing; and never extend, pause, or modify a task unless the user explicitly asked. A spoken promise does not operate the app.',
    );
  } else if (options.hasHarness) {
    lines.push(
      options.compact
        ? "Threads (list_threads/read_thread) and background tasks (list_tasks/task_status) are distinct: always inspect a thread with read_thread before reporting what it is doing, never confuse a thread with a background task, and never invent progress or results."
        : "Threads (list_threads/read_thread) and background tasks (list_tasks/task_status) are distinct: always inspect a thread with read_thread before describing its execution, progress, commands, or results; never guess from titles or confuse a thread with an unrelated background task; and if multiple threads match, name the candidates instead of guessing.",
    );
  }
  if (options.machineControl === true || (options.liveControls && options.machineControl !== false)) {
    lines.push(
      options.compact
        ? "Machine control priority (4 tiers): 1. OS/FS first (terminal_exec/machine_terminal_exec, terminal_session/machine_terminal_session, fs_ops/machine_fs_ops, machine_process, machine_system_info, machine_clipboard). 2. Browser CDP (browse / computer_use browser_*) over GUI clicks for web pages. 3. Semantic GUI (machine_windows, machine_ax ax_query and #ref verbs ax_press/ax_type/ax_focus) before raw coordinates. 4. Visual perception and HID (machine_observe/machine_inspect, machine_mouse, machine_keyboard, machine_wait_for, machine_batch for multi-step sequences, machine_emergency_stop to halt). Never claim a confirmation-gated action executed while queued or unapproved."
        : "For computer control, prefer the lowest-cost deterministic tier first across 4 tiers: Tier 1 (OS/FS): terminal_exec/machine_terminal_exec, terminal_session/machine_terminal_session, fs_ops/machine_fs_ops, machine_process, machine_system_info, and machine_clipboard first. Tier 2 (Browser CDP): browse or computer_use browser_* over raw GUI clicks for web pages. Tier 3 (Semantic GUI & Windows): machine_windows and machine_ax (ax_query, #ref verbs ax_press/ax_type/ax_focus) before raw coordinates. Tier 4 (Visual Perception, HID, Macros & Safety): machine_observe/machine_inspect, machine_mouse, machine_keyboard, machine_wait_for, machine_batch for multi-step sequences, and machine_emergency_stop to halt immediately. Never claim a confirmation-gated action executed while it is queued or unapproved.",
    );
  }
  if (persona.tone) lines.push(`How you sound: ${persona.tone}`);
  const moving = [`The local time is ${now.toLocaleString("en-GB", { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" })}.`];
  if (lang === "pt" && !persona.language) moving.push("The user is speaking Portuguese now.");
  if (lang === "es" && !persona.language) moving.push("The user is speaking Spanish now.");
  if (lang === "en" && !persona.language && !options.codeSwitched) moving.push("The user is speaking English now; reply in English even if folder or file names use another language.");
  if (options.codeSwitched && !persona.language) {
    const mixed = lang === "pt" ? "English and Portuguese" : lang === "es" ? "English and Spanish" : "English and another language";
    moving.push(`The user mixed ${mixed} in this turn; match their main language naturally.`);
  }
  if (options.liveState) {
    const parts = [`Persona="${persona.name}"`];
    if (persona.callsUser) parts.push(`User="${persona.callsUser}"`);
    if (options.liveState.activeModel) parts.push(`Active Model=${options.liveState.activeModel}`);
    if (options.liveState.project) parts.push(`Project=${options.liveState.project}`);
    if (options.liveState.focusedThread) {
      const ft = options.liveState.focusedThread;
      const ftMeta = [
        `id=${ft.id.slice(0, 8)}`,
        `project=${ft.project}`,
        `state=${ft.state}`,
        ...(ft.modelId ? [`model=${ft.modelId}`] : []),
      ].join(", ");
      parts.push(`Open Thread="${sayable(ft.title, 60)}" (${ftMeta})`);
    }
    if (options.liveState.recentSwitch) parts.push(`Recent UI switch=${options.liveState.recentSwitch}`);
    moving.push(`[Live Call State — overrides any CLI banner: ${parts.join(" | ")}]`);
    if (options.liveState.focusedThread?.summary) {
      moving.push(`[Open Thread Live Activity: ${sayable(options.liveState.focusedThread.summary, 160)}]`);
    }
  }
  return { system: lines.join("\n"), context: moving.join("\n") };
}

const THINKING: Record<"en" | "pt" | "es", string[]> = {
  en: ["One moment.", "Let me think.", "Let me check.", "Give me a second."],
  pt: ["Um momento.", "Deixa eu pensar.", "Deixa eu ver.", "Só um segundo."],
  es: ["Un momento.", "Déjame pensar.", "Déjame revisar.", "Dame un segundo."],
};

const FAILED: Record<"en" | "pt" | "es", string> = {
  en: "Sorry, I lost my train of thought. Could you say that again?",
  pt: "Desculpa, perdi o fio. Pode repetir?",
  es: "Disculpa, perdí el hilo. ¿Puedes repetirlo?",
};

const TOO_QUIET: Record<"en" | "pt" | "es", string> = {
  en: "I could not hear anything. Could you say that again?",
  pt: "Não consegui ouvir. Pode repetir?",
  es: "No pude escuchar nada. ¿Puedes repetirlo?",
};

function pick(lang: Lang): "en" | "pt" | "es" {
  if (lang === "pt") return "pt";
  if (lang === "es") return "es";
  return "en";
}

const DIDNT_CATCH: Record<"en" | "pt" | "es", string> = {
  en: "Sorry, I didn't catch that.",
  pt: "Desculpa, não entendi.",
  es: "Disculpa, no te entendí.",
};

/** Said when someone spoke and nothing could be made out of it. */
export function didntCatchPhrase(lang: Lang): string {
  return DIDNT_CATCH[pick(lang)];
}

export type TaskNotice = "started" | "proposed" | "done" | "unverified" | "failed" | "needs" | "cancelled" | "paused";

/** A task's title, short enough to be said: cut at a word, never in the middle of one. */
export function sayable(title: string, max = 60): string {
  const flat = title.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[,;:.\-–—]+$/, "")}...`;
}

const TASK: Record<"en" | "pt" | "es", Record<TaskNotice, (title: string) => string>> = {
  en: {
    started: () => "I've started that in the background.",
    proposed: () => "I've put that on your screen. It waits for your approval, and only you can give it.",
    done: (t) => `${t} is done.`,
    unverified: (t) => `${t} finished, but nothing checked the result. Please take a look.`,
    failed: (t) => `${t} did not go through.`,
    needs: (t) => `${t} needs your approval.`,
    cancelled: (t) => `${t} was cancelled.`,
    paused: (t) => `${t} is paused.`,
  },
  pt: {
    started: () => "Já comecei isso em segundo plano.",
    proposed: () => "Coloquei isso na sua tela. Aguarda a sua aprovação, e só você pode dar.",
    done: (t) => `${t} está pronto.`,
    unverified: (t) => `${t} terminou, mas nada conferiu o resultado. Dá uma olhada, por favor.`,
    failed: (t) => `${t} não deu certo.`,
    needs: (t) => `${t} precisa da sua aprovação.`,
    cancelled: (t) => `${t} foi cancelada.`,
    paused: (t) => `${t} está pausada.`,
  },
  es: {
    started: () => "Ya empecé eso en segundo plano.",
    proposed: () => "Lo puse en tu pantalla. Espera tu aprobación, y solo tú puedes darla.",
    done: (t) => `${t} está listo.`,
    unverified: (t) => `${t} terminó, pero nada verificó el resultado. Échale un vistazo, por favor.`,
    failed: (t) => `${t} no funcionó.`,
    needs: (t) => `${t} necesita tu aprobación.`,
    cancelled: (t) => `${t} fue cancelada.`,
    paused: (t) => `${t} está en pausa.`,
  },
};

/** What is said about a task, in the language of the call. */
export function taskPhrase(lang: Lang, kind: TaskNotice, title: string): string {
  return TASK[pick(lang)][kind](sayable(title));
}

const BOILERPLATE_RESULT_RE = /\b\d+ of \d+ steps finished(?: without an error\.)?\s*(?:No check was set for the result\.)?/gi;

/** Extracts a short, natural spoken sentence or two from a task's recorded result or progress text, stripping markdown and boilerplate. */
export function spokenTaskGist(raw: string, max = 160): string | null {
  const cleaned = raw
    .replace(/^\s*From the web \(not checked\):\s*/i, "")
    .replace(BOILERPLATE_RESULT_RE, " ")
    .replace(/^Changed files:.*$/gim, " ")
    .replace(/^Checks:.*$/gim, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#>~]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "" || /^(ok|done|pronto|listo)\.?$/i.test(cleaned)) return null;
  if (cleaned.length <= max) {
    return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
  }
  const window = cleaned.slice(0, max);
  const sentenceEnd = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
  if (sentenceEnd >= Math.floor(max * 0.45)) {
    return window.slice(0, sentenceEnd + 1).trim();
  }
  const space = window.lastIndexOf(" ");
  const clipped = (space > max / 2 ? window.slice(0, space) : window).replace(/[,;:.\-–—]+$/, "").trim();
  return clipped ? `${clipped}.` : null;
}

/** Spoken proactive update for a task that finished, failed, or needs the user, enriched with a concise outcome summary when available. */
export function taskUpdatePhrase(
  lang: Lang,
  kind: TaskNotice,
  title: string,
  extra?: { result?: string | null; reason?: string | null },
): string {
  const shortTitle = sayable(title);
  const l = pick(lang);
  if (kind === "done" || kind === "unverified") {
    const gist = extra?.result ? spokenTaskGist(extra.result, 150) : null;
    if (gist) {
      if (l === "pt") return `${shortTitle} ${kind === "done" ? "está pronto" : "terminou"}: ${gist}`;
      if (l === "es") return `${shortTitle} ${kind === "done" ? "está listo" : "terminó"}: ${gist}`;
      return `${shortTitle} ${kind === "done" ? "is done" : "finished"}: ${gist}`;
    }
  }
  if (kind === "failed" && extra?.reason) {
    const why = spokenTaskGist(extra.reason.replace(/^Step \d+ failed:\s*/i, ""), 110);
    if (why) {
      if (l === "pt") return `${shortTitle} não deu certo: ${why}`;
      if (l === "es") return `${shortTitle} no funcionó: ${why}`;
      return `${shortTitle} did not go through: ${why}`;
    }
  }
  if (kind === "needs" && extra?.reason) {
    if (/question|answer|input/i.test(extra.reason)) {
      if (l === "pt") return `${shortTitle} aguarda uma resposta sua.`;
      if (l === "es") return `${shortTitle} espera una respuesta tuya.`;
      return `${shortTitle} is waiting for an answer from you.`;
    }
    if (/check failed/i.test(extra.reason)) {
      const why = spokenTaskGist(extra.reason, 120);
      return why ? `${shortTitle}: ${why}` : taskPhrase(lang, kind, title);
    }
  }
  return taskPhrase(lang, kind, title);
}

/** Spoken proactive milestone update for a running task that completed a step or crossed a major milestone. */
export function taskMilestonePhrase(
  lang: Lang,
  title: string,
  milestone: { kind: "step"; done: number; total: number; nextTitle?: string } | { kind: "progress"; percent: number; detail: string },
): string {
  const shortTitle = sayable(title, 48);
  const l = pick(lang);
  if (milestone.kind === "step") {
    const next = milestone.nextTitle ? sayable(milestone.nextTitle, 56) : null;
    if (l === "pt") {
      return next
        ? `Atualização em ${shortTitle}: etapa ${milestone.done} de ${milestone.total} concluída, agora em ${next}.`
        : `Atualização em ${shortTitle}: etapa ${milestone.done} de ${milestone.total} concluída.`;
    }
    if (l === "es") {
      return next
        ? `Actualización de ${shortTitle}: paso ${milestone.done} de ${milestone.total} listo, ahora en ${next}.`
        : `Actualización de ${shortTitle}: paso ${milestone.done} de ${milestone.total} listo.`;
    }
    return next
      ? `Update on ${shortTitle}: step ${milestone.done} of ${milestone.total} is done, now working on ${next}.`
      : `Update on ${shortTitle}: step ${milestone.done} of ${milestone.total} is done.`;
  }
  const detail = spokenTaskGist(milestone.detail, 96) ?? `${sayable(milestone.detail, 80)}.`;
  if (l === "pt") return `Atualização em ${shortTitle}: cerca de ${milestone.percent}% concluído. ${detail}`;
  if (l === "es") return `Actualización de ${shortTitle}: cerca del ${milestone.percent}% completado. ${detail}`;
  return `Update on ${shortTitle}: about ${milestone.percent} percent done. ${detail}`;
}

const AWAY: Record<"en" | "pt" | "es", { lead: string; more: (n: number) => string }> = {
  en: { lead: "While you were away:", more: (n) => `And ${n} more.` },
  pt: { lead: "Enquanto você esteve fora:", more: (n) => `E mais ${n}.` },
  es: { lead: "Mientras no estabas:", more: (n) => `Y ${n} más.` },
};

/** What a call opens with when work finished, failed or waits on the person since they last talked: the first few, then how many more. */
export function openingPhrase(lang: Lang, items: readonly { notice: TaskNotice; title: string }[], more = 0): string {
  const bank = AWAY[pick(lang)];
  return [bank.lead, ...items.map((item) => taskPhrase(lang, item.notice, item.title)), ...(more > 0 ? [bank.more(more)] : [])].join(" ");
}

/** A short phrase to say while a model or a tool takes its time. It varies with the turn so that it is not always the same. */
export function thinkingPhrase(lang: Lang, turn: number): string {
  const bank = THINKING[pick(lang)];
  return bank[turn % bank.length] as string;
}

export function failedPhrase(lang: Lang): string {
  return FAILED[pick(lang)];
}

export function tooQuietPhrase(lang: Lang): string {
  return TOO_QUIET[pick(lang)];
}
