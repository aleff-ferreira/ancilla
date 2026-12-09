import type { BrainTokenLogprob, ChatMessage, ToolSpec } from "../voice/brain.js";

const CONSERVATIVE_CHARS_PER_TOKEN = 3.4;
const PRUNED_TOOL_MARKER = "[Pruned older ";

export interface HarnessBudget {
  windowTokens: number;
  maxOutputTokens: number;
  pruneTriggerTokens: number;
  pruneTargetTokens: number;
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
    name === "grep_content" ||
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
  const targetMaxOut = options.thinkingEnabled
    ? isHighEffort
      ? 12_288
      : win >= 32_000
        ? 10_240
        : 8_192
    : 4_096;
  const quarterWindow = Math.floor(win * 0.25);
  const minOutput = win < 8192 ? 512 : 1024;
  const maxOutputTokens = Math.max(minOutput, Math.min(targetMaxOut, quarterWindow));

  const compactTriggerTokens = Math.min(
    Math.floor(win * 0.76),
    Math.max(Math.floor(win * 0.55), win - maxOutputTokens - 1024),
  );
  const pruneTriggerTokens = Math.min(
    Math.floor(win * 0.72),
    Math.max(Math.floor(win * 0.48), compactTriggerTokens - Math.max(256, Math.floor(win * 0.04))),
  );
  const pruneTargetTokens = Math.floor(win * 0.5);

  const maxReadChars = win <= 20_000 ? 6_000 : win <= 40_000 ? 12_000 : 20_000;
  const maxCmdOutputChars = win <= 20_000 ? 7_000 : win <= 40_000 ? 14_000 : 24_000;
  const keepRecentToolMessages = win <= 24_000 ? 2 : 4;
  const pruneMinToolChars = win <= 24_000 ? 600 : 1_200;

  return {
    windowTokens: win,
    maxOutputTokens,
    pruneTriggerTokens,
    pruneTargetTokens,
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
  opts: { keepRecentToolMessages: number; minChars: number; maxKeptChars?: number; targetSavedTokens?: number },
): { history: ChatMessage[]; prunedCount: number; savedTokens: number } {
  if (opts.targetSavedTokens !== undefined && opts.targetSavedTokens <= 0) {
    return { history: history as ChatMessage[], prunedCount: 0, savedTokens: 0 };
  }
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
    if (
      opts.targetSavedTokens !== undefined &&
      Math.ceil(savedChars / CONSERVATIVE_CHARS_PER_TOKEN) >= opts.targetSavedTokens
    ) {
      break;
    }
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
    } else if (!emergency && lastBalancedStart !== null && history.slice(lastBalancedStart).some((m) => m.role === "tool")) {
      // Preserve unread fresh `[assistant, ...tool]` groups during non-emergency compaction.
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

type SummaryMessage = { role: "user" | "assistant"; content: string };

function coalesceSummaryMessages(messages: readonly ChatMessage[]): SummaryMessage[] {
  const out: SummaryMessage[] = [];
  for (const m of messages) {
    const role: "user" | "assistant" = m.role === "user" ? "user" : "assistant";
    const content = m.content.trim();
    if (!content) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${content}`;
    } else {
      out.push({ role, content });
    }
  }
  return out;
}

function enforceSummaryTokenBudget(messages: readonly ChatMessage[], budget: number): SummaryMessage[] {
  let out: SummaryMessage[] = coalesceSummaryMessages(messages);
  if (estimateHistoryTokens(out) <= budget) {
    return out;
  }
  if (out.length === 0) return out;

  const totalOverheadChars = out.length * 24;
  const maxContentCharsTotal = Math.max(out.length * 16, Math.floor(budget * CONSERVATIVE_CHARS_PER_TOKEN) - totalOverheadChars - out.length * 4);
  const perMsgCap = Math.max(16, Math.floor(maxContentCharsTotal / out.length));
  out = out.map((m) => {
    if (m.content.length <= perMsgCap) return m;
    const sliced = perMsgCap >= 400 ? truncateToolOutput(m.content, perMsgCap, "file") : m.content.slice(0, perMsgCap);
    return { role: m.role, content: sliced };
  });

  // Deterministic trim if rounding or multi-message overhead still exceeds budget.
  let guard = 0;
  while (estimateHistoryTokens(out) > budget && guard < 32) {
    guard += 1;
    let longestIdx = -1;
    let longestLen = 0;
    for (let i = 0; i < out.length; i += 1) {
      const len = out[i]!.content.length;
      if (len > longestLen) {
        longestLen = len;
        longestIdx = i;
      }
    }
    if (longestIdx < 0 || longestLen <= 12) {
      if (out.length > 1) {
        out = [out[0]!];
        continue;
      }
      break;
    }
    const overTokens = estimateHistoryTokens(out) - budget;
    const trimChars = Math.max(8, Math.ceil(overTokens * CONSERVATIVE_CHARS_PER_TOKEN) + 8);
    const nextLen = Math.max(12, longestLen - trimChars);
    out[longestIdx] = {
      role: out[longestIdx]!.role,
      content: out[longestIdx]!.content.slice(0, nextLen),
    };
  }
  return out;
}

function flattenPrefixUnits(prefix: readonly ChatMessage[], perUserCap: number): SummaryMessage[] {
  const units: SummaryMessage[] = [];
  for (let i = 0; i < prefix.length; i += 1) {
    const m = prefix[i]!;
    if (m.role === "user") {
      const cleaned = stripResidualThinkTags(m.content);
      const imageNote = m.images && m.images.length > 0 ? `\n[User attached ${m.images.length} image(s)]` : "";
      const body = `${truncateToolOutput(cleaned, perUserCap, "file", "excerpted for summary")}${imageNote}`.trim();
      units.push({ role: "user", content: body || "[User turn]" });
      continue;
    }
    if (m.role === "assistant") {
      const lines: string[] = [];
      const cleaned = stripResidualThinkTags(m.content);
      if (cleaned) {
        lines.push(`[assistant] ${truncateToolOutput(cleaned, 1800, "file", "excerpted for summary")}`);
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          const argPreview = tc.arguments.length > 180 ? `${tc.arguments.slice(0, 180)}...` : tc.arguments;
          lines.push(`[assistant] ${tc.name}(${argPreview})`);
        }
      }
      while (i + 1 < prefix.length && prefix[i + 1]?.role === "tool") {
        i += 1;
        const tm = prefix[i]!;
        if (tm.role === "tool") {
          const excerpt = truncateToolOutput(tm.content, 480, "command", "excerpted for summary");
          lines.push(`[tool ${tm.name}] ${excerpt}`);
        }
      }
      units.push({ role: "assistant", content: lines.join("\n") || "[assistant]" });
      continue;
    }
    if (m.role === "tool") {
      const excerpt = truncateToolOutput(m.content, 480, "command", "excerpted for summary");
      units.push({ role: "assistant", content: `[tool ${m.name}] ${excerpt}` });
      continue;
    }
    if (m.content.trim()) {
      units.push({ role: "assistant", content: `[system] ${m.content.trim()}` });
    }
  }
  return units;
}

/**
 * Prepares a compacted `prefix` slice for the continuation-summary call so the summarizer request
 * itself strictly stays within `maxTokens` and never triggers a secondary context overflow.
 * Tool calls and `role: "tool"` messages are flattened into plain `[assistant]` / `[tool <name>]`
 * transcript text and adjacent same-role turns are coalesced.
 */
export function preparePrefixForSummarizer(prefix: readonly ChatMessage[], maxTokens: number): ChatMessage[] {
  const budget = Math.max(256, Math.trunc(maxTokens));
  const perUserCap = Math.max(128, Math.floor(budget * 0.25) * 3);
  const units = flattenPrefixUnits(prefix, perUserCap);
  const coalesced = coalesceSummaryMessages(units);

  if (estimateHistoryTokens(coalesced) <= budget) {
    return coalesced;
  }

  if (units.length <= 2) {
    return enforceSummaryTokenBudget(coalesced, budget);
  }

  // Retain the initial unit (user's original goal, bounded) plus as many trailing units as strictly fit.
  let firstUnit = units[0]!;
  const maxFirstTokens = Math.max(48, Math.floor(budget * 0.4));
  if (estimateMessageTokens(firstUnit) > maxFirstTokens) {
    const firstCharCap = Math.max(32, Math.floor(maxFirstTokens * CONSERVATIVE_CHARS_PER_TOKEN) - 28);
    firstUnit = {
      role: firstUnit.role,
      content: firstCharCap >= 400 ? truncateToolOutput(firstUnit.content, firstCharCap, "file") : firstUnit.content.slice(0, firstCharCap),
    };
  }
  const reserveForOmitted = 28;
  let usedTokens = estimateMessageTokens(firstUnit) + reserveForOmitted;
  const trailing: SummaryMessage[] = [];

  for (let i = units.length - 1; i >= 1; i -= 1) {
    const unit = units[i]!;
    const unitTokens = estimateMessageTokens(unit);
    if (usedTokens + unitTokens > budget) {
      break;
    }
    trailing.unshift(unit);
    usedTokens += unitTokens;
  }

  const droppedUnits = units.length - 1 - trailing.length;
  const assembled: SummaryMessage[] = [firstUnit];
  if (droppedUnits > 0) {
    assembled.push({
      role: "assistant",
      content: `[${droppedUnits} intermediate step(s) omitted to fit summarization window]`,
    });
  }
  assembled.push(...trailing);
  return enforceSummaryTokenBudget(assembled, budget);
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

function coarseErrorTarget(name: string, args: Record<string, unknown>): string {
  if (name === "read_file" || name === "edit_file" || name === "write_file" || name === "list_folder" || name === "grep_content") {
    return typeof args["path"] === "string" ? args["path"].trim() : "";
  }
  if (name === "shell") {
    const cmd = typeof args["command"] === "string" ? args["command"].trim() : "";
    const tokens = cmd.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return "";
    if (tokens.length >= 2 && !tokens[1]!.startsWith("-")) {
      return `${tokens[0]} ${tokens[1]}`;
    }
    return tokens[0]!;
  }
  return "";
}

/**
 * Detects repetitive, cyclic, unknown-tool, or failing tool invocations within a single turn and injects
 * concise course-correction hints so smaller local models do not exhaust step budgets in a loop.
 */
export class ToolLoopGuard {
  private readonly counts = new Map<string, { total: number; errors: number }>();
  private readonly coarseErrorCounts = new Map<string, number>();
  private readonly recentKeys: string[] = [];
  private unknownToolErrors = 0;

  record(name: string, args: Record<string, unknown>, isError: boolean, opts?: { isUnknownTool?: boolean }): string | null {
    if (!isError && (name === "write_file" || name === "edit_file")) {
      // Successful workspace mutation invalidates prior read/diagnostic repetition counts.
      this.counts.clear();
      this.coarseErrorCounts.clear();
      this.recentKeys.length = 0;
      this.unknownToolErrors = 0;
      return null;
    }
    const key = `${name}:${stableCanonicalArgs(args)}`;
    const prev = this.counts.get(key) ?? { total: 0, errors: 0 };
    const next = {
      total: prev.total + 1,
      errors: prev.errors + (isError ? 1 : 0),
    };
    this.counts.set(key, next);

    this.recentKeys.push(key);
    if (this.recentKeys.length > 12) {
      this.recentKeys.shift();
    }

    if (isError && opts?.isUnknownTool) {
      this.unknownToolErrors += 1;
      if (this.unknownToolErrors >= 2) {
        return `[Loop warning: repeated unknown tool "${name}" (${this.unknownToolErrors} times). Only call tools declared in the tool list.]`;
      }
    }

    if (isError && next.errors >= 2) {
      return `[Loop warning: ${name} with identical arguments failed ${next.errors} times. Change the arguments or try a different approach rather than repeating this call.]`;
    }

    if (isError) {
      const coarseKey = `${name}:${coarseErrorTarget(name, args)}`;
      const coarseNext = (this.coarseErrorCounts.get(coarseKey) ?? 0) + 1;
      this.coarseErrorCounts.set(coarseKey, coarseNext);
      if (coarseNext >= 3) {
        return `[Loop warning: ${name} failed ${coarseNext} times on the same target with minor argument tweaks. Stop repeating variations and inspect the underlying cause or answer directly.]`;
      }
    }

    if (!isError && next.total >= 3) {
      return `[Loop warning: ${name} with identical arguments has already run ${next.total} times with no workspace edits in between. Use the output already in context and advance to the next step or give your final response.]`;
    }

    const n = this.recentKeys.length;
    if (
      n >= 4 &&
      this.recentKeys[n - 1] === this.recentKeys[n - 3] &&
      this.recentKeys[n - 2] === this.recentKeys[n - 4] &&
      this.recentKeys[n - 1] !== this.recentKeys[n - 2]
    ) {
      return `[Loop warning: alternating tool call cycle detected involving ${name}. Break the A->B->A->B cycle and advance to the next step or give your final response.]`;
    }
    if (
      n >= 6 &&
      this.recentKeys[n - 1] === this.recentKeys[n - 4] &&
      this.recentKeys[n - 2] === this.recentKeys[n - 5] &&
      this.recentKeys[n - 3] === this.recentKeys[n - 6] &&
      new Set(this.recentKeys.slice(n - 3)).size >= 2
    ) {
      return `[Loop warning: repeating 3-step tool call cycle detected involving ${name}. Break the cycle and advance to the next step or give your final response.]`;
    }

    return null;
  }
}

export interface TokenCertaintyMetrics {
  tokenCount: number;
  meanLogprob: number;
  perplexity: number;
  meanEntropyNats: number;
  meanMargin: number;
  lowConfidenceTokens: number;
  hasEntropy?: boolean;
  hasMargin?: boolean;
}

/**
 * Computes token-level certainty and Shannon entropy statistics from native `logprobs` /
 * `top_logprobs` returned by llama.cpp or the local Transformers worker.
 */
export function computeTokenCertainty(tokens: readonly BrainTokenLogprob[]): TokenCertaintyMetrics | null {
  if (tokens.length === 0) return null;
  let validCount = 0;
  let sumLogprob = 0;
  let entropySum = 0;
  let entropyCount = 0;
  let marginSum = 0;
  let marginCount = 0;
  let lowConfidenceTokens = 0;

  for (const tok of tokens) {
    if (!Number.isFinite(tok.logprob)) continue;
    validCount += 1;
    sumLogprob += tok.logprob;
    if (tok.logprob < -1.5) lowConfidenceTokens += 1;

    if (tok.topLogprobs && tok.topLogprobs.length > 0) {
      // Deduplicate candidate entries by token id (or text) so backends that repeat the
      // chosen token in top_logprobs cannot collapse top-1/top-2 margin to 0.
      const dedup = new Map<string, { token: string; logprob: number; id?: number }>();
      for (const cand of tok.topLogprobs) {
        if (!Number.isFinite(cand.logprob)) continue;
        const key = cand.id !== undefined ? `id:${cand.id}` : `tok:${cand.token}`;
        const prev = dedup.get(key);
        if (!prev || cand.logprob > prev.logprob) {
          dedup.set(key, cand);
        }
      }
      const sorted = [...dedup.values()].sort((a, b) => b.logprob - a.logprob);
      if (sorted.length > 0) {
        let h = 0;
        let pSum = 0;
        for (const cand of sorted) {
          const p = Math.exp(Math.min(0, cand.logprob));
          pSum += p;
          if (p > 1e-12) h -= p * Math.log(p);
        }
        const tail = Math.max(0, 1 - pSum);
        if (tail > 1e-12) {
          // Every unobserved tail token has probability <= min(p_k, tail), yielding a tight
          // monotonic lower bound on true Shannon entropy even when top_logprobs is small (e.g. k=4).
          const lowestTopP = Math.exp(Math.min(0, sorted[sorted.length - 1]!.logprob));
          const tailMaxP = Math.max(1e-12, Math.min(tail, lowestTopP));
          h -= tail * Math.log(tailMaxP);
        }
        entropySum += Math.max(0, h);
        entropyCount += 1;
        if (sorted.length >= 2) {
          marginSum += Math.max(0, sorted[0]!.logprob - sorted[1]!.logprob);
          marginCount += 1;
        }
      }
    }
  }

  if (validCount === 0) return null;
  const meanLogprob = sumLogprob / validCount;
  return {
    tokenCount: validCount,
    meanLogprob,
    perplexity: Math.exp(-Math.max(-20, Math.min(0, meanLogprob))),
    meanEntropyNats: entropyCount > 0 ? entropySum / entropyCount : 0,
    meanMargin: marginCount > 0 ? marginSum / marginCount : 0,
    lowConfidenceTokens,
    hasEntropy: entropyCount > 0,
    hasMargin: marginCount > 0,
  };
}

export interface CertaintyGateOptions {
  /** Minimum sampled tokens required before gating triggers (prevents false alarms on terse replies). */
  minTokens?: number;
  /** Mean Shannon entropy (nats) at or above which token distributions are considered uncertain. */
  entropyThresholdNats?: number;
  /** Mean top-1 vs top-2 log-probability margin at or below which competing tokens are close. */
  marginThresholdNats?: number;
  /** Fraction of low-confidence tokens (logprob < -1.5) triggering verification. */
  lowConfidenceRatioThreshold?: number;
}

export interface CertaintyGateDecision {
  shouldVerify: boolean;
  lowConfidenceRatio: number;
  reasons: string[];
}

/**
 * Evaluates token-level certainty metrics to decide whether a local model reply exhibits
 * enough distributional uncertainty (high Shannon entropy, narrow top-1/top-2 margin, and/or
 * sustained low-confidence tokens) to trigger a bounded self-verification pass.
 */
export function evaluateCertaintyGate(
  certainty: TokenCertaintyMetrics | null,
  opts: CertaintyGateOptions = {},
): CertaintyGateDecision {
  if (!certainty || !Number.isFinite(certainty.tokenCount) || certainty.tokenCount <= 0) {
    return { shouldVerify: false, lowConfidenceRatio: 0, reasons: [] };
  }
  const minTokens = Math.max(1, Math.trunc(opts.minTokens ?? 16));
  const entropyThreshold = opts.entropyThresholdNats ?? 1.35;
  const marginThreshold = opts.marginThresholdNats ?? 0.65;
  const lowConfThreshold = opts.lowConfidenceRatioThreshold ?? 0.3;

  const lowConfTokens = Number.isFinite(certainty.lowConfidenceTokens) ? Math.max(0, certainty.lowConfidenceTokens) : 0;
  const lowConfidenceRatio = Math.max(0, Math.min(1, lowConfTokens / certainty.tokenCount));
  if (certainty.tokenCount < minTokens) {
    return { shouldVerify: false, lowConfidenceRatio, reasons: [] };
  }

  const entropy = Number.isFinite(certainty.meanEntropyNats) ? certainty.meanEntropyNats : 0;
  const margin = Number.isFinite(certainty.meanMargin) ? certainty.meanMargin : 0;
  const inferredDist = entropy > 0 || margin > 0;
  const hasEntropy = Number.isFinite(certainty.meanEntropyNats) && (certainty.hasEntropy ?? inferredDist);
  const hasMargin = Number.isFinite(certainty.meanMargin) && (certainty.hasMargin ?? inferredDist);
  const hasDistribution = hasEntropy || hasMargin;

  const highEntropy = hasEntropy && entropy >= entropyThreshold;
  const narrowMargin = hasMargin && margin <= marginThreshold;
  const highLowConf = lowConfidenceRatio >= lowConfThreshold;
  const extremeLowConf = lowConfidenceRatio >= Math.min(0.95, lowConfThreshold + 0.15);

  const reasons: string[] = [];
  if (highEntropy) {
    reasons.push(`mean entropy ${entropy.toFixed(2)} nats >= ${entropyThreshold.toFixed(2)}`);
  }
  if (narrowMargin) {
    reasons.push(`top-1/top-2 margin ${margin.toFixed(2)} <= ${marginThreshold.toFixed(2)}`);
  }
  if (highLowConf) {
    reasons.push(
      `${lowConfTokens}/${certainty.tokenCount} (${Math.round(lowConfidenceRatio * 100)}%) low-confidence tokens`,
    );
  }

  const shouldVerify =
    (highEntropy && narrowMargin) ||
    (highLowConf && (!hasDistribution || highEntropy || narrowMargin)) ||
    extremeLowConf;

  return {
    shouldVerify,
    lowConfidenceRatio,
    reasons: shouldVerify ? reasons : [],
  };
}

