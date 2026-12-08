import type { ChatMessage, ToolSpec } from "../voice/brain.js";

const CONSERVATIVE_CHARS_PER_TOKEN = 3.4;
const PRUNED_TOOL_MARKER = "[Pruned older ";

export interface HarnessBudget {
  windowTokens: number;
  maxOutputTokens: number;
  pruneTriggerTokens: number;
  compactTriggerTokens: number;
  maxReadChars: number;
  maxCmdOutputChars: number;
  keepRecentToolMessages: number;
  pruneMinToolChars: number;
}

/**
 * Strips any leaked `<think>...</think>` reasoning blocks (including unclosed trailing blocks)
 * before persisting assistant responses into active replay history.
 */
export function stripResidualThinkTags(text: string): string {
  if (!text || !/<\/?think>/i.test(text)) return text;
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  cleaned = cleaned.replace(/<think>[\s\S]*$/gi, "");
  cleaned = cleaned.replace(/<\/think>/gi, "");
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

export function isReadOnlyAgentTool(name: string): boolean {
  return (
    name === "list_folder" ||
    name === "read_file" ||
    name === "search_files" ||
    name === "web_search" ||
    name === "web_fetch"
  );
}

/**
 * Estimates prompt tokens for a single chat message using a conservative 3.4 chars/token heuristic
 * suited to dense source code, JSON tool schemas, and mixed open-weight tokenizers.
 */
export function estimateMessageTokens(m: ChatMessage): number {
  let chars = (m.content?.length ?? 0) + 24;
  let imageTokens = 0;
  if (m.role === "assistant" && m.toolCalls) {
    for (const tc of m.toolCalls) {
      chars += tc.name.length + tc.arguments.length + 32;
    }
  }
  if (m.role === "user" && m.images && m.images.length > 0) {
    imageTokens += m.images.length * 1400;
  }
  return Math.ceil(chars / CONSERVATIVE_CHARS_PER_TOKEN) + imageTokens;
}

export function estimateHistoryTokens(history: readonly ChatMessage[]): number {
  let total = 0;
  for (const m of history) {
    total += estimateMessageTokens(m);
  }
  return total;
}

export function estimateConversationTokens(
  systemPrompt: string,
  tools: readonly ToolSpec[],
  history: readonly ChatMessage[],
): number {
  let chars = systemPrompt ? systemPrompt.length + 24 : 0;
  if (tools.length > 0) {
    chars += JSON.stringify(tools).length + tools.length * 24;
  }
  return Math.ceil(chars / CONSERVATIVE_CHARS_PER_TOKEN) + estimateHistoryTokens(history);
}

/**
 * Derives adaptive generation, pruning, auto-compaction, and tool-output caps for a model's
 * configured context window (`16K` small local models up to `128K+` long-context models).
 */
export function computeHarnessBudget(
  windowTokens: number,
  options: { thinkingEnabled: boolean; effort?: string | null },
): HarnessBudget {
  const win = Number.isFinite(windowTokens) && windowTokens > 0 ? Math.max(4096, Math.trunc(windowTokens)) : 64_000;
  const isHighEffort = options.effort === "high" || options.effort === "max" || options.effort === "xhigh";
  const targetMaxOut = options.thinkingEnabled ? (isHighEffort ? 12_288 : 8_192) : 4_096;
  const quarterWindow = Math.floor(win * 0.25);
  const minOutput = win < 8192 ? 512 : 1024;
  const maxOutputTokens = Math.max(minOutput, Math.min(targetMaxOut, quarterWindow));

  const pruneTriggerTokens = Math.floor(win * 0.6);
  const compactTriggerTokens = Math.min(
    Math.floor(win * 0.76),
    Math.max(Math.floor(win * 0.55), win - maxOutputTokens - 1024),
  );

  const maxReadChars = win <= 20_000 ? 6_000 : win <= 40_000 ? 12_000 : 20_000;
  const maxCmdOutputChars = win <= 20_000 ? 7_000 : win <= 40_000 ? 14_000 : 24_000;
  const keepRecentToolMessages = win <= 24_000 ? 2 : 4;
  const pruneMinToolChars = win <= 24_000 ? 600 : 1_200;

  return {
    windowTokens: win,
    maxOutputTokens,
    pruneTriggerTokens,
    compactTriggerTokens,
    maxReadChars,
    maxCmdOutputChars,
    keepRecentToolMessages,
    pruneMinToolChars,
  };
}

/** Clamps `max_tokens` so `estimatedInputTokens + max_tokens` never intentionally overshoots `n_ctx`. */
export function clampRoundMaxTokens(
  desiredMaxTokens: number,
  windowTokens: number,
  estimatedInputTokens: number,
): number {
  const win = Math.max(2048, Math.trunc(windowTokens));
  const available = Math.max(512, win - Math.max(0, Math.trunc(estimatedInputTokens)) - 512);
  return Math.max(512, Math.min(Math.trunc(desiredMaxTokens), available));
}

function snapSliceEndToNewline(text: string, targetEnd: number): number {
  if (targetEnd >= text.length) return text.length;
  const searchFrom = Math.max(0, targetEnd - 120);
  const nl = text.lastIndexOf("\n", targetEnd);
  return nl > searchFrom ? nl + 1 : targetEnd;
}

function snapSliceStartToNewline(text: string, targetStart: number): number {
  if (targetStart <= 0) return 0;
  const searchUntil = Math.min(text.length, targetStart + 120);
  const nl = text.indexOf("\n", targetStart);
  return nl >= 0 && nl < searchUntil ? nl + 1 : targetStart;
}

/**
 * Truncates oversized tool outputs while preserving both beginning and end context
 * (`65%` head / `35%` tail for files; `35%` head / `65%` tail for command logs/errors).
 */
export function truncateToolOutput(
  text: string,
  maxChars: number,
  mode: "file" | "command",
  hint?: string,
): string {
  if (text.length <= maxChars) return text;
  if (maxChars < 400) return text.slice(0, maxChars);

  const headRatio = mode === "file" ? 0.65 : 0.35;
  const usable = Math.max(240, maxChars - 180);
  const rawHeadEnd = Math.floor(usable * headRatio);
  const rawTailStart = text.length - (usable - rawHeadEnd);

  const headEnd = Math.min(text.length, snapSliceEndToNewline(text, rawHeadEnd));
  const tailStart = Math.max(headEnd, snapSliceStartToNewline(text, rawTailStart));
  const omitted = text.slice(headEnd, tailStart);
  const omittedLines = omitted.length > 0 ? omitted.split(/\r?\n/).length : 0;
  const marker = `\n... [${omitted.length} chars / ${omittedLines} lines omitted${hint ? ` — ${hint}` : ""}] ...\n`;
  return `${text.slice(0, headEnd)}${marker}${text.slice(tailStart)}`;
}

/**
 * Tier-2 observation masking: compresses stale `role: "tool"` messages older than the most recent
 * `keepRecentToolMessages` into short structured tombstones while preserving assistant/tool pairing.
 * Already-pruned tombstones are skipped verbatim so earlier prompt prefixes remain cache-stable.
 */
export function pruneStaleToolResults(
  history: readonly ChatMessage[],
  opts: { keepRecentToolMessages: number; minChars: number; maxKeptChars?: number },
): { history: ChatMessage[]; prunedCount: number; savedTokens: number } {
  const toolIndices: number[] = [];
  for (let i = 0; i < history.length; i += 1) {
    if (history[i]?.role === "tool") {
      toolIndices.push(i);
    }
  }
  const keepRecent = Math.max(0, opts.keepRecentToolMessages);
  if (toolIndices.length <= keepRecent) {
    return { history: history as ChatMessage[], prunedCount: 0, savedTokens: 0 };
  }

  const eligibleCutoff = toolIndices.length - keepRecent;
  const maxPreviewChars = Math.max(260, opts.maxKeptChars ?? 450);
  let prunedCount = 0;
  let savedChars = 0;
  let next: ChatMessage[] | null = null;

  for (let k = 0; k < eligibleCutoff; k += 1) {
    const idx = toolIndices[k]!;
    const msg = history[idx];
    if (!msg || msg.role !== "tool") continue;
    if (msg.content.length <= opts.minChars || msg.content.startsWith(PRUNED_TOOL_MARKER)) {
      continue;
    }
    const lineCount = msg.content.split(/\r?\n/).length;
    const trimmed = msg.content.trim();
    const head = trimmed.slice(0, 140).replace(/\s+/g, " ");
    const tail = trimmed.length > 260 ? trimmed.slice(-140).replace(/\s+/g, " ") : "";
    const preview = tail ? `${head}\n...\n${tail}` : head;
    const header = `${PRUNED_TOOL_MARKER}${msg.name} output (${msg.content.length} chars, ${lineCount} lines); re-run if full text is needed]`;
    const replacement = `${header}\n${preview}`.slice(0, maxPreviewChars);

    if (!next) next = [...history];
    next[idx] = { ...msg, content: replacement };
    prunedCount += 1;
    savedChars += Math.max(0, msg.content.length - replacement.length);
  }

  return {
    history: next ?? (history as ChatMessage[]),
    prunedCount,
    savedTokens: Math.ceil(savedChars / CONSERVATIVE_CHARS_PER_TOKEN),
  };
}

function collectSafeSplitIndices(history: readonly ChatMessage[]): number[] {
  const safe: number[] = [];
  for (let idx = 1; idx <= history.length; idx += 1) {
    if (idx === history.length || history[idx]?.role !== "tool") {
      safe.push(idx);
    }
  }
  return safe;
}

/**
 * Selects a balanced `{ prefix, tail }` compaction boundary that never splits between an assistant
 * `tool_calls` message and its `tool` results, and still handles single-turn multi-tool loops.
 */
export function findSafeCompactionSplit(
  history: readonly ChatMessage[],
  keepTail: number,
  emergency: boolean,
): { prefix: ChatMessage[]; tail: ChatMessage[] } | null {
  if (history.length === 0) return null;
  if (history.length === 1) {
    return emergency ? { prefix: [...history], tail: [] } : null;
  }

  if (keepTail <= 0) {
    return { prefix: [...history], tail: [] };
  }

  const safeIndices = collectSafeSplitIndices(history);
  const ideal = Math.max(0, history.length - Math.max(0, keepTail));

  let chosen: number | null = null;
  for (let i = safeIndices.length - 1; i >= 0; i -= 1) {
    const candidate = safeIndices[i]!;
    if (candidate <= ideal) {
      chosen = candidate;
      break;
    }
  }

  const totalTokens = estimateHistoryTokens(history);

  // If the requested tail boundary falls too early (e.g. a single large parallel tool batch or
  // short prefix carrying negligible tokens), try keeping just the final balanced group, or fall back to full compaction.
  const isChosenUseful = (idx: number | null): idx is number => {
    if (idx === null) return false;
    if (idx === history.length) return true;
    if (idx < 2 && history.length > 2) return false;
    const prefixTokens = estimateHistoryTokens(history.slice(0, idx));
    return prefixTokens >= Math.max(16, Math.floor(totalTokens * 0.2));
  };

  if (!isChosenUseful(chosen)) {
    const nonFullSafe = safeIndices.filter((idx) => idx < history.length);
    const lastBalancedStart = nonFullSafe.length > 0 ? nonFullSafe[nonFullSafe.length - 1]! : null;
    if (isChosenUseful(lastBalancedStart)) {
      chosen = lastBalancedStart;
    } else if (emergency || totalTokens >= 400 || history.length >= 3) {
      chosen = history.length;
    }
  }

  if (chosen === null || chosen <= 0) {
    return null;
  }

  return {
    prefix: history.slice(0, chosen),
    tail: history.slice(chosen),
  };
}

/**
 * Prepares a compacted `prefix` slice for the continuation-summary call so the summarizer request
 * itself strictly stays within `maxTokens` and never triggers a secondary context overflow.
 */
export function preparePrefixForSummarizer(prefix: readonly ChatMessage[], maxTokens: number): ChatMessage[] {
  const budget = Math.max(800, Math.trunc(maxTokens));
  const perUserCap = Math.max(600, Math.floor(budget * 0.25) * 3);

  const shrunk: ChatMessage[] = prefix.map((m) => {
    if (m.role === "user") {
      const cleaned = stripResidualThinkTags(m.content);
      const imageNote = m.images && m.images.length > 0 ? `\n[User attached ${m.images.length} image(s)]` : "";
      const body = `${truncateToolOutput(cleaned, perUserCap, "file", "excerpted for summary")}${imageNote}`.trim();
      return { role: "user", content: body || "[User turn]" };
    }
    if (m.role === "assistant") {
      const cleaned = stripResidualThinkTags(m.content);
      const compactContent = truncateToolOutput(cleaned, 1800, "file", "excerpted for summary");
      return m.toolCalls ? { ...m, content: compactContent } : { role: "assistant", content: compactContent };
    }
    if (m.role === "tool") {
      return { ...m, content: truncateToolOutput(m.content, 480, "command", "excerpted for summary") };
    }
    return { ...m };
  });

  if (estimateHistoryTokens(shrunk) <= budget) {
    return shrunk;
  }

  // Group into indivisible balanced units (so an assistant tool_calls stays glued to its tool outputs).
  const units: ChatMessage[][] = [];
  for (const m of shrunk) {
    if (m.role === "tool" && units.length > 0) {
      units[units.length - 1]!.push(m);
    } else {
      units.push([m]);
    }
  }

  if (units.length <= 2) {
    // Fit the last unit tightly if there are only 1-2 balanced groups.
    const hardCharCap = Math.max(400, Math.floor((budget * CONSERVATIVE_CHARS_PER_TOKEN) / Math.max(1, shrunk.length)));
    return shrunk.map((m) => ({
      ...m,
      content: m.content.length > hardCharCap ? truncateToolOutput(m.content, hardCharCap, "file") : m.content,
    }));
  }

  // Always retain the initial unit (user's original goal) plus as many trailing units as fit.
  const firstUnit = units[0]!;
  let usedTokens = estimateHistoryTokens(firstUnit) + 32;
  const trailing: ChatMessage[][] = [];

  for (let i = units.length - 1; i >= 1; i -= 1) {
    const unit = units[i]!;
    const unitTokens = estimateHistoryTokens(unit);
    if (usedTokens + unitTokens > budget && trailing.length > 0) {
      break;
    }
    trailing.unshift(unit);
    usedTokens += unitTokens;
  }

  const droppedUnits = units.length - 1 - trailing.length;
  const out: ChatMessage[] = [...firstUnit];
  if (droppedUnits > 0) {
    out.push({
      role: "assistant",
      content: `[${droppedUnits} intermediate step(s) omitted to fit summarization window]`,
    });
  }
  for (const unit of trailing) {
    out.push(...unit);
  }
  return out;
}

function stableCanonicalArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  const sorted: Record<string, unknown> = {};
  for (const k of keys) {
    sorted[k] = args[k];
  }
  try {
    return JSON.stringify(sorted);
  } catch {
    return "{}";
  }
}

/**
 * Detects repetitive or failing identical tool invocations within a single turn and injects
 * concise course-correction hints so smaller local models do not exhaust step budgets in a loop.
 */
export class ToolLoopGuard {
  private readonly counts = new Map<string, { total: number; errors: number }>();

  record(name: string, args: Record<string, unknown>, isError: boolean): string | null {
    if (!isError && (name === "write_file" || name === "edit_file")) {
      // Successful workspace mutation invalidates prior read/diagnostic repetition counts.
      this.counts.clear();
      return null;
    }
    const key = `${name}:${stableCanonicalArgs(args)}`;
    const prev = this.counts.get(key) ?? { total: 0, errors: 0 };
    const next = {
      total: prev.total + 1,
      errors: prev.errors + (isError ? 1 : 0),
    };
    this.counts.set(key, next);

    if (isError && next.errors >= 2) {
      return `[Loop warning: ${name} with identical arguments failed ${next.errors} times. Change the arguments or try a different approach rather than repeating this call.]`;
    }
    if (!isError && next.total >= 3) {
      return `[Loop warning: ${name} with identical arguments has already run ${next.total} times with no workspace edits in between. Use the output already in context and advance to the next step or give your final response.]`;
    }
    return null;
  }
}
