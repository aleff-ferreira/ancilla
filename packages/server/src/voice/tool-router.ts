import { MACHINE_TOOL_NAMES } from "../machine/tools.js";
import type { ToolSpec } from "./brain.js";

/**
 * Lightweight deterministic turn-level tool router for live voice calls.
 *
 * Pure 1–3 word greetings, pleasantries, and acknowledgements omit the full tool schema block
 * to save prompt tokens and TTFT on chat turns, while any substantive utterance or follow-up
 * retains the complete tool surface so capabilities (`delegate_task`, `recall`, workspace tools, etc.)
 * are never accidentally hidden.
 *
 * A model that runs on this computer (a "talker") is given fewer tools and always the same ones: a model of a few billion
 * parameters picks the right one more often from seven than from nineteen (measured: 4 of 6 against 3 of 6, and 5 of 6 against
 * 4 of 6), and a tool list that changes from one turn to the next makes the server read the whole prompt again.
 */

const PURE_PLEASANTRY_RE =
  /^(?:hi|hey|hello|howdy|yo|good\s+(?:morning|afternoon|evening|night)|thanks|thank\s+you|thx|cheers|cool|nice|awesome|great|bye|goodbye|see\s+ya|oi|ol[áa]|opa|e\s+a[íi]|bom\s+dia|boa\s+(?:tarde|noite)|obrigad[oa]|valeu|beleza|tchau|at[ée]\s+logo|hola|buenos\s+d[íi]as|buenas\s+(?:tardes|noches)|gracias|adi[óo]s)(?:\s+[a-záàâãéêíóôõúüñç]{1,16})?[.!?,]*$/i;

/**
 * What a talker may call. Everything else the voice can do (read a project, launch an app, look at a page, pause a task) is
 * work for `delegate_task`, which hands it to the assistant's own model. `use_connector` is in the list only while an account is
 * connected, because the host offers it only then.
 */
export const TALKER_TOOL_NAMES: readonly string[] = ["delegate_task", "propose_change", "browse", "use_connector", "list_tasks", "task_status", "cancel_task", "recall", "control_app"];

export const PINNED_USE_CONNECTOR_SPEC: ToolSpec = {
  name: "use_connector",
  description: "Use a connected account. Writes require on-screen approval.",
  parameters: {
    type: "object",
    properties: {
      connector: { type: "string", description: "Account ID, such as github or gdrive." },
      goal: { type: "string", description: "Self-contained task." },
      title: { type: "string", description: "Short task title." },
    },
    required: ["connector", "goal"],
  },
};

/**
 * Returns a KV-prefix-stable talker tool list where `use_connector` carries a fixed static schema
 * so connecting or toggling accounts never invalidates llama.cpp / vLLM prompt prefix caches.
 */
export function prefixStableTalkerTools(allTools: readonly ToolSpec[]): ToolSpec[] {
  const kept = talkerTools(allTools);
  const hasUseConnector = kept.some((t) => t.name === "use_connector");
  const hasDelegate = kept.some((t) => t.name === "delegate_task");
  const canonicalRank = (name: string): number => {
    const idx = TALKER_TOOL_NAMES.indexOf(name);
    return idx >= 0 ? idx : TALKER_TOOL_NAMES.length;
  };
  const base = kept
    .filter((t) => t.name !== "use_connector")
    .sort((a, b) => canonicalRank(a.name) - canonicalRank(b.name));
  if (hasUseConnector || hasDelegate) {
    const browseIdx = base.findIndex((t) => t.name === "browse");
    const insertAt = browseIdx >= 0 ? browseIdx + 1 : Math.min(2, base.length);
    base.splice(insertAt, 0, PINNED_USE_CONNECTOR_SPEC);
  }
  return base;
}

/** The tools of a talker, in the order the host gave them, with `use_connector` pinned to a static schema when present. */
export function talkerTools(allTools: readonly ToolSpec[]): ToolSpec[] {
  const kept = allTools
    .filter((t) => TALKER_TOOL_NAMES.includes(t.name))
    .map((t) => (t.name === "use_connector" ? PINNED_USE_CONNECTOR_SPEC : t));
  return kept.length > 0 ? kept : [...allTools];
}

const MACHINE_TOOL_ORDER: readonly string[] = [...MACHINE_TOOL_NAMES];

function machineToolRank(name: string): number {
  const idx = MACHINE_TOOL_ORDER.indexOf(name);
  return idx >= 0 ? idx : MACHINE_TOOL_ORDER.length;
}

export function selectToolsForTurn(
  text: string,
  allTools: readonly ToolSpec[],
  recentTools: readonly string[] = [],
  options: { talker?: boolean; prefixCache?: boolean; hasHistory?: boolean; includeMachineTools?: boolean } = {},
): ToolSpec[] {
  if (allTools.length === 0) return [];
  if (options.talker) {
    const base = talkerTools(allTools);
    if (!options.includeMachineTools) return base;
    const baseNames = new Set(base.map((t) => t.name));
    const machine = allTools
      .filter((t) => MACHINE_TOOL_NAMES.has(t.name) && !baseNames.has(t.name))
      .sort((a, b) => machineToolRank(a.name) - machineToolRank(b.name));
    return machine.length > 0 ? [...base, ...machine] : base;
  }
  if (options.prefixCache || options.hasHistory) return [...allTools];
  if (recentTools.length > 0) return [...allTools];
  const trimmed = text.trim();
  if (trimmed === "") return [...allTools];
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  if (wordCount <= 3 && PURE_PLEASANTRY_RE.test(trimmed)) {
    return [];
  }
  return [...allTools];
}
