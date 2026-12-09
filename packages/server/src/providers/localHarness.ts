import type { ChatMessage, ToolSpec } from "../voice/brain.js";

const CONSERVATIVE_CHARS_PER_TOKEN = 3.4;
const PRUNED_TOOL_MARKER = "[Pruned older ";
export const WORKSPACE_IMAGES_PREFIX = "[Workspace image(s) loaded for visual inspection:";
const PRUNED_IMAGE_MARKER = "[Previously inspected workspace image(s) omitted to conserve context";

export interface RasterImageInfo {
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  width: number | null;
  height: number | null;
}

/**
 * Sniffs raster image format and pixel dimensions directly from file header bytes
 * (pure TypeScript, zero native addons) for PNG, JPEG, WebP, and GIF images.
 */
export function inspectRasterImageBytes(bytes: Uint8Array): RasterImageInfo | null {
  if (bytes.length < 8) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..23
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    let width: number | null = null;
    let height: number | null = null;
    if (
      bytes.length >= 24 &&
      bytes[12] === 0x49 &&
      bytes[13] === 0x48 &&
      bytes[14] === 0x44 &&
      bytes[15] === 0x52
    ) {
      const w = ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0;
      const h = ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0;
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }
    return { mediaType: "image/png", width, height };
  }

  // GIF: GIF87a / GIF89a, LE uint16 width/height at offsets 6..9
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    let width: number | null = null;
    let height: number | null = null;
    if (bytes.length >= 10) {
      const w = bytes[6]! | (bytes[7]! << 8);
      const h = bytes[8]! | (bytes[9]! << 8);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }
    return { mediaType: "image/gif", width, height };
  }

  // JPEG: FF D8 FF..., walk top-level marker segments for SOF frame header
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let width: number | null = null;
    let height: number | null = null;
    let pos = 2;
    while (pos + 1 < bytes.length) {
      if (bytes[pos] !== 0xff) break;
      while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
      if (pos >= bytes.length) break;
      const marker = bytes[pos]!;
      pos += 1;
      if (marker === 0x00) continue;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (pos + 1 >= bytes.length) break;
      const segLen = (bytes[pos]! << 8) | bytes[pos + 1]!;
      if (segLen < 2 || pos + segLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && pos + 6 < bytes.length) {
        const h = (bytes[pos + 3]! << 8) | bytes[pos + 4]!;
        const w = (bytes[pos + 5]! << 8) | bytes[pos + 6]!;
        if (w > 0 && h > 0) {
          width = w;
          height = h;
        }
        break;
      }
      pos += segLen;
    }
    return { mediaType: "image/jpeg", width, height };
  }

  // WebP: RIFF....WEBP (VP8X / VP8L / VP8 )
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    let width: number | null = null;
    let height: number | null = null;
    if (bytes.length >= 30 && bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38) {
      const variant = bytes[15];
      if (variant === 0x58) {
        // VP8X: 24-bit LE width-1 at 24..26, height-1 at 27..29
        width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
        height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      } else if (variant === 0x20 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        // VP8 lossy keyframe
        const w = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
        const h = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
        if (w > 0 && h > 0) {
          width = w;
          height = h;
        }
      }
    } else if (
      bytes.length >= 25 &&
      bytes[12] === 0x56 &&
      bytes[13] === 0x50 &&
      bytes[14] === 0x38 &&
      bytes[15] === 0x4c &&
      bytes[20] === 0x2f
    ) {
      // VP8L lossless
      const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    }
    return { mediaType: "image/webp", width, height };
  }

  return null;
}

export interface HarnessBudget {
  windowTokens: number;
  maxOutputTokens: number;
  pruneTriggerTokens: number;
  compactTriggerTokens: number;
  maxReadChars: number;
  maxCmdOutputChars: number;
  keepRecentToolMessages: number;
  pruneMinToolChars: number;
  maxImagesPerCall: number;
  maxActiveToolImages: number;
  maxActiveToolImageBatches: number;
  maxBatchImageBytes: number;
  maxActiveToolBase64Chars: number;
}

/**
 * Resolves known specification context windows when a server omits explicit context metadata
 * (e.g. cloud OpenAI/Anthropic model lists or unannotated endpoints).
 */
export function inferModelContextWindowTokens(modelId: string): number | null {
  const trimmed = modelId.trim();
  if (!trimmed || /^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  const slashIdx = trimmed.lastIndexOf("/");
  let bare = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  bare = bare.replace(/:[^/]+$/, "").trim().toLowerCase();
  if (!bare) return null;

  if (/^(?:gemini-3|gemini-2\.5|gemini-2\.0|gemini-1\.5-pro|gpt-4\.1)/.test(bare)) return 1_000_000;
  if (/^(?:gpt-5\.2-codex-mini|codex-mini|o1|o3-mini)/.test(bare)) return 200_000;
  if (/^(?:gpt-5|o3|o4)/.test(bare)) return 400_000;
  if (/^(?:gpt-4o|gpt-4-turbo)/.test(bare)) return 128_000;
  if (/^(?:claude-opus-4|claude-sonnet-4|claude-haiku-4|claude-3[-.])/.test(bare)) return 200_000;
  if (/^(?:kimi-k2|qwen3-coder|qwen3\.5|qwen4|medgemma|gemma-4-26b|gemma-4-31b)/.test(bare)) return 262_144;
  if (/^(?:cellgemma|gemma-4-e|deepseek)/.test(bare)) return 131_072;
  return null;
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
    name === "read_image" ||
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
    imageTokens += m.images.length * 512;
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
      ? win >= 200_000
        ? 24_576
        : 12_288
      : win >= 200_000
        ? 16_384
        : 8_192
    : win >= 200_000
      ? 8_192
      : 4_096;
  const quarterWindow = Math.floor(win * 0.25);
  const minOutput = win < 8192 ? 512 : 1024;
  const maxOutputTokens = Math.max(minOutput, Math.min(targetMaxOut, quarterWindow));

  const compactTriggerTokens = Math.min(
    Math.floor(win * 0.84),
    Math.max(Math.floor(win * 0.6), win - maxOutputTokens - 1024),
  );
  const pruneTriggerTokens = Math.min(
    Math.floor(win * 0.7),
    Math.max(Math.floor(win * 0.5), compactTriggerTokens - Math.max(512, Math.floor(win * 0.08))),
  );

  const maxReadChars = win <= 20_000 ? 8_000 : win <= 40_000 ? 16_000 : win <= 100_000 ? 32_000 : win <= 220_000 ? 64_000 : 128_000;
  const maxCmdOutputChars = win <= 20_000 ? 8_000 : win <= 40_000 ? 16_000 : win <= 100_000 ? 32_000 : win <= 220_000 ? 64_000 : 100_000;
  const keepRecentToolMessages = win <= 24_000 ? 2 : win <= 180_000 ? 4 : 8;
  const pruneMinToolChars = win <= 24_000 ? 600 : win <= 180_000 ? 1_200 : 2_400;

  const maxImagesPerCall = win <= 24_000 ? 6 : win <= 80_000 ? 16 : win <= 180_000 ? 24 : win <= 300_000 ? 32 : 48;
  const maxActiveToolImages = win <= 24_000 ? 8 : win <= 80_000 ? 24 : win <= 180_000 ? 48 : win <= 300_000 ? 80 : 128;
  const maxActiveToolImageBatches = win <= 24_000 ? 2 : win <= 100_000 ? 4 : 8;
  const maxBatchImageBytes = win <= 24_000 ? 16 * 1024 * 1024 : win <= 100_000 ? 32 * 1024 * 1024 : 48 * 1024 * 1024;
  const maxActiveToolBase64Chars = win <= 24_000 ? 24_000_000 : win <= 100_000 ? 48_000_000 : 72_000_000;

  return {
    windowTokens: win,
    maxOutputTokens,
    pruneTriggerTokens,
    compactTriggerTokens,
    maxReadChars,
    maxCmdOutputChars,
    keepRecentToolMessages,
    pruneMinToolChars,
    maxImagesPerCall,
    maxActiveToolImages,
    maxActiveToolImageBatches,
    maxBatchImageBytes,
    maxActiveToolBase64Chars,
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

function extractWorkspaceImagePathsLabel(content: string): string {
  if (!content.startsWith(WORKSPACE_IMAGES_PREFIX)) return "";
  const rest = content.slice(WORKSPACE_IMAGES_PREFIX.length);
  const closeIdx = rest.indexOf("]");
  const raw = closeIdx >= 0 ? rest.slice(0, closeIdx) : (rest.split("\n")[0] ?? "");
  return raw.trim();
}

/**
 * Slides a bounded window over synthetic workspace-image inspection messages so multi-series
 * visual walkthroughs never accumulate unbounded vision tokens or overflow local context limits.
 * Genuine user-attached chat images are left untouched.
 */
export function pruneStaleToolImages(
  history: readonly ChatMessage[],
  opts: { maxRecentBatches: number; maxTotalImages: number; maxTotalBase64Chars?: number },
): { history: ChatMessage[]; prunedBatches: number; prunedImages: number; savedTokens: number } {
  const imageBatchIndices: number[] = [];
  for (let i = 0; i < history.length; i += 1) {
    const m = history[i];
    if (m?.role === "user" && m.content.startsWith(WORKSPACE_IMAGES_PREFIX) && Array.isArray(m.images) && m.images.length > 0) {
      imageBatchIndices.push(i);
    }
  }
  if (imageBatchIndices.length === 0) {
    return { history: history as ChatMessage[], prunedBatches: 0, prunedImages: 0, savedTokens: 0 };
  }

  const maxRecentBatches = Math.max(0, Math.trunc(opts.maxRecentBatches));
  const maxTotalImages = Math.max(0, Math.trunc(opts.maxTotalImages));
  const maxTotalBase64Chars = Math.max(0, Math.trunc(opts.maxTotalBase64Chars ?? 16_000_000));

  let keptBatches = 0;
  let keptImages = 0;
  let keptBase64Chars = 0;
  let prunedBatches = 0;
  let prunedImages = 0;
  let next: ChatMessage[] | null = null;

  for (let k = imageBatchIndices.length - 1; k >= 0; k -= 1) {
    const idx = imageBatchIndices[k]!;
    const msg = history[idx];
    if (!msg || msg.role !== "user" || !msg.images || msg.images.length === 0) continue;

    const batchImageCount = msg.images.length;
    let batchBase64Chars = 0;
    for (const img of msg.images) {
      batchBase64Chars += img.base64Data.length;
    }

    const forceStripAll = maxRecentBatches <= 0 || maxTotalImages <= 0 || maxTotalBase64Chars <= 0;
    const preserveVeryLatest = keptBatches === 0 && !forceStripAll;
    const fitsWindow =
      !forceStripAll &&
      keptBatches < maxRecentBatches &&
      keptImages + batchImageCount <= maxTotalImages &&
      keptBase64Chars + batchBase64Chars <= maxTotalBase64Chars;

    if (preserveVeryLatest || fitsWindow) {
      keptBatches += 1;
      keptImages += batchImageCount;
      keptBase64Chars += batchBase64Chars;
      continue;
    }

    const pathsLabel = extractWorkspaceImagePathsLabel(msg.content);
    const replacementText = pathsLabel
      ? `${PRUNED_IMAGE_MARKER}: ${pathsLabel} — call read_image again if you need to re-inspect them.]`
      : `${PRUNED_IMAGE_MARKER} — call read_image again if you need to re-inspect them.]`;
    if (!next) next = [...history];
    next[idx] = { role: "user", content: replacementText };
    prunedBatches += 1;
    prunedImages += batchImageCount;
  }

  return {
    history: next ?? (history as ChatMessage[]),
    prunedBatches,
    prunedImages,
    savedTokens: prunedImages * 512,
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
      const imageNote =
        m.images && m.images.length > 0
          ? m.content.startsWith(WORKSPACE_IMAGES_PREFIX)
            ? `\n[Loaded ${m.images.length} workspace image(s)]`
            : `\n[User attached ${m.images.length} image(s)]`
          : "";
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

const DEFERRED_INVITATION_RE =
  /(?:\blet\s+me\s+know\b|\bfeel\s+free\s+to\b|\bif\s+you(?:'d|\s+would|\s+want|\s+like|\s+prefer|\s+need)\b|\b(?:would|do)\s+you\s+(?:want|like|prefer)\b|\b(?:shall|should)\s+i\b|\bplease\s+(?:confirm|let\s+me\s+know|provide|share|upload|attach|specify|clarify|tell|send|select|choose)\b|\b(?:could|can|would)\s+you\s+(?:please\s+)?(?:provide|share|upload|attach|clarify|confirm|send|specify)\b|\bonce\s+(?:you|the\s+\w+)\s+(?:upload|provide|attach|share|confirm|are\s+uploaded|are\s+provided)\b|\bme\s+avise\b|\bme\s+diga\b|\bse\s+(?:voc[êe]\s+)?(?:quiser|desejar|preferir|precisar)\b|\bgostaria\s+que\b|\bpode\s+(?:confirmar|enviar|anexar|informar)\b|\bpor\s+favor,?\s*(?:confirme|envie|anexe|informe)\b|\bsi\s+(?:deseas|quieres|prefieres)\b|\bav[íi]same\b|\bpuedes\s+(?:proporcionar|enviar|adjuntar|confirmar)\b)/i;

const DEFERRED_INABILITY_RE =
  /(?:\bi\s+(?:am|'m)\s+(?:unable|not\s+able)\s+to\b|\b(?:unable|not\s+able)\s+to\s+(?:access|view|open|read|inspect|complete|proceed|continue|run|execute)\b|\bi\s+(?:cannot|can't|do\s+not|don't|could\s+not|couldn't)\s+(?:access|view|open|read|inspect|see|complete|run|execute)\b|\b(?:do\s+not|don't)\s+have\s+access\s+to\b|\byou\s+(?:will|'ll)\s+need\s+to\s+(?:provide|upload|attach|share)\b|\bn[ãa]o\s+(?:consigo|posso)\s+(?:acessar|visualizar|abrir|ler|inspecionar|executar)\b|\bn[ãa]o\s+tenho\s+acesso\b|\bno\s+(?:puedo)\s+(?:acceder|ver|abrir|leer|inspeccionar|ejecutar)\b|\bno\s+tengo\s+acceso\b)/i;

const TRAILING_DISCLAIMER_HEADER_RE =
  /^(?:note|disclaimer|important(?:\s+note)?|medical\s+disclaimer|aviso|observa[çc][ãa]o|nota|warning)\s*:/i;

const TRAILING_DISCLAIMER_BODY_RE =
  /(?:\bi\s+am\s+an\s+ai\b|\bnot\s+a\s+(?:physician|doctor|medical\s+professional|radiologist|substitute\s+for)\b|\bcannot\s+(?:provide|give|make)\s+a\s+(?:medical\s+)?diagnosis\b|\bdefinitive\s+diagnosis\s+requires\b|\bqualified\s+(?:radiologist|physician|doctor|healthcare)\b|\bboard-certified\s+(?:radiologist|physician)\b|\binformational\s+purposes\s+only\b|\bn[ãa]o\s+sou\s+(?:m[ée]dico|uma?\s+ia\s+que)\b|\bno\s+soy\s+m[ée]dico\b)/i;

const YOLO_CHOICE_OR_MISSING_INFO_RE =
  /\b(?:which\b|what\s+(?:format|directory|file|folder|model|language|path)|prefer\b|instead\b|or\s+(?:would|should|do)\b|qual\b|quais\b|cu[áa]l\b)\b/i;

const YOLO_PERMISSION_PAUSE_RE =
  /(?:\b(?:would\s+you\s+like\s+me\s+to|do\s+you\s+want\s+me\s+to|shall\s+i|should\s+i|may\s+i|can\s+i\s+(?:now\s+)?(?:proceed|continue)|(?:please\s+)?(?:confirm|let\s+me\s+know)\s+if\s+(?:i\s+should|you(?:'d|\s+would)?\s+(?:like|want)\s+me\s+to))\s+(?:now\s+|to\s+)?(?:proceed|continue|go\s+ahead|move\s+on|examine|inspect|analyze|analyse|read|view|review|process|check|list|explore|scan|keep\s+going)\b|\b(?:gostaria\s+que\s+eu|quer\s+que\s+eu|posso\s+(?:continuar|prosseguir)|deseas\s+que|quieres\s+que|puedo\s+(?:continuar|proceder))\s+(?:a\s+|com\s+)?(?:continuar|prosseguir|examinar|inspecionar|analisar|ler|processar|verificar|continuar|proceder|examinar|inspeccionar|analizar|leer)\b)/i;

const CONDITIONAL_SENTENCE_RE =
  /^(?:if|unless|when|once|should|provided|assuming|suppose|se|caso|cuando|si)\b/i;

const HYPOTHETICAL_MODAL_RE = /\b(?:i\s+(?:would|could|might|can|should)|eu\s+(?:poderia|deveria)|yo\s+(?:podr[íi]a|deber[íi]a))\b/i;

const EN_FUTURE_ACTION_RE =
  /(?:^|[,;:]\s*)(?:(?:so|ok|okay|alright|now|next|then|first|finally|to\s+start|to\s+begin|meanwhile|firstly),?\s+)*(?:i\s+will|i'll|i\s+am\s+going\s+to|i'm\s+going\s+to)\s+(?:now\s+|first\s+|next\s+|immediately\s+|go\s+ahead\s+and\s+)?(?:(?:begin|start|proceed|continue|move\s+on)\s+(?:by|with|to)\s+)?(?:analyz\w*|analys\w*|inspect\w*|examin\w*|check\w*|read\w*|view\w*|open\w*|look(?:ing)?\s+(?:at|into|through|over)|list\w*|search\w*|find\w*|scan\w*|review\w*|explor\w*|investigat\w*|fetch\w*|query\w*|run\w*|execut\w*|test\w*|build\w*|compil\w*|verif\w*|edit\w*|modif\w*|updat\w*|writ\w*|creat\w*|fix\w*|patch\w*|refactor\w*|debug\w*|compar\w*|process\w*|evaluat\w*|assess\w*|summariz\w*|extract\w*|parse\w*)\b/i;

const EN_SHORT_START_ACTION_RE =
  /(?:^|[,;:]\s*)(?:(?:so|now|next|then|first),?\s+)*(?:i\s+will|i'll|i\s+am\s+going\s+to|i'm\s+going\s+to)\s+(?:now\s+|first\s+|next\s+)?(?:(?:begin|start)\s+(?:with|on)|(?:proceed|continue)\s+(?:with|to))\b/i;

const EN_LET_ME_ACTION_RE =
  /(?:^|[,;:]\s*)(?:(?:now|first|next|then|ok|alright|so),?\s+)*(?:let\s+me|let's)\s+(?:now\s+|first\s+|next\s+|quickly\s+|go\s+ahead\s+and\s+)?(?:(?:begin|start)\s+(?:by|with)\s+)?(?:analyz\w*|analys\w*|inspect\w*|examin\w*|check\w*|read\w*|view\w*|open\w*|look\s+(?:at|into|through)|list\w*|search\w*|find\w*|scan\w*|review\w*|explor\w*|investigat\w*|fetch\w*|query\w*|run\w*|execut\w*|test\w*|build\w*|verif\w*|edit\w*|updat\w*|fix\w*|debug\w*|compar\w*|process\w*|evaluat\w*|assess\w*|try\b)\b/i;

const EN_TRANSITION_OPENER_RE =
  /(?:^|[,;:]\s*)(?:now\s+)?(?:proceeding\s+(?:to|with)|moving\s+on\s+to|starting\s+(?:with|by)|beginning\s+(?:with|by)|continuing\s+(?:with|to)|next\s+up\s*:?)\s+(?:analyz\w*|analys\w*|inspect\w*|examin\w*|check\w*|read\w*|view\w*|open\w*|list\w*|search\w*|review\w*|run\w*|test\w*|the\s+next\b|serie[s]?\b|folder\b|director\w+|file[s]?\b|image[s]?\b|batch\b|step\b)/i;

const PT_ES_FUTURE_ACTION_RE =
  /(?:^|[,;:]\s*)(?:(?:agora|primeiro|em\s+seguida|a\s+seguir|ent[ãa]o|pr[óo]ximo\s+passo|ahora|luego|primero|a\s+continuaci[óo]n|despu[ée]s),?\s+)*(?:(?:eu\s+)?(?:vou|irei|come[çc]arei|iniciarei|deixe-me|vamos)|(?:voy\s+a|comenzar[ée]|empezar[ée]|proceder[ée]\s+a))\s+(?:(?:agora|primeiro|agora\s+mesmo|ahora)\s+)?(?:(?:a|por)\s+)?(?:(?:come[çc]ar|iniciar|empezar|comenzar)\s+(?:a|por)\s+)?(?:analisar\w*|inspecionar\w*|examinar\w*|verificar\w*|checar\w*|ler\b|visualizar\w*|abrir\w*|listar\w*|buscar\w*|procurar\w*|revisar\w*|explorar\w*|investigar\w*|executar\w*|rodar\w*|testar\w*|compilar\w*|editar\w*|atualizar\w*|corrigir\w*|comparar\w*|processar\w*|avaliar\w*|inspeccionar\w*|leer\b|ver\b|revisar\w*|probar\w*|ejecutar\w*)\b/i;

const COLON_LEAD_IN_RE =
  /(?:\bi\s+will\b|\bi'll\b|\blet\s+me\b|\blet's\b|\bnow\b|\bnext\b|\bfirst\b|\bproceeding\b|\bstarting\b|\bbeginning\b|\binspecting\b|\banalyzing\b|\banalysing\b|\bchecking\b|\breading\b|\bviewing\b|\bexamining\b|\blisting\b|\bverifying\b|\bagora\b|\bvou\b|\banalisando\b|\bverificando\b|\binspecionando\b)/i;

function stripSentenceMarkdown(raw: string): string {
  return raw
    .replace(/^[-*•>\s]+/, "")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isDisclaimerText(raw: string): boolean {
  const clean = stripSentenceMarkdown(raw);
  return (
    (TRAILING_DISCLAIMER_HEADER_RE.test(clean) && TRAILING_DISCLAIMER_BODY_RE.test(clean)) ||
    /^(?:i\s+am\s+an\s+ai|disclaimer\s*:|this\s+analysis\s+is\s+(?:based\s+on|intended\s+for)|a\s+definitive\s+diagnosis\s+requires|please\s+consult\s+with\s+a\s+(?:qualified\s+)?(?:medical|physician|radiologist|doctor)|my\s+analysis\s+is\s+not\s+a\s+substitute)/i.test(
      clean,
    )
  );
}

function stripTrailingDisclaimers(paragraphs: readonly string[]): string[] {
  const out = [...paragraphs];
  while (out.length > 0 && isDisclaimerText(out[out.length - 1]!)) {
    out.pop();
  }
  if (out.length > 0) {
    const lines = out[out.length - 1]!.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    while (lines.length > 0 && isDisclaimerText(lines[lines.length - 1]!)) {
      lines.pop();
    }
    if (lines.length === 0) {
      out.pop();
      return stripTrailingDisclaimers(out);
    }
    out[out.length - 1] = lines.join("\n");
  }
  return out;
}

/**
 * Detects when an assistant turn ends with plain narration promising an immediate next step
 * (even when followed by a boilerplate AI/medical disclaimer) or pauses in YOLO mode asking
 * permission to continue inspecting further files/batches.
 */
export function detectDeferredContinuation(
  text: string,
  opts: { hasTools: boolean; executedAnyTools?: boolean; yoloMode?: boolean },
): { shouldContinue: boolean; reason: string | null } {
  if (!opts.hasTools) {
    return { shouldContinue: false, reason: null };
  }
  const cleaned = stripResidualThinkTags(text).trim();
  if (!cleaned) {
    return { shouldContinue: false, reason: null };
  }

  const rawParagraphs = cleaned
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const paragraphs = stripTrailingDisclaimers(rawParagraphs);
  if (paragraphs.length === 0) {
    return { shouldContinue: false, reason: null };
  }

  const lastPara = paragraphs[paragraphs.length - 1]!;
  const cleanLastPara = stripSentenceMarkdown(lastPara);
  if (!cleanLastPara) {
    return { shouldContinue: false, reason: null };
  }
  const nonDisclaimerText = paragraphs.join("\n\n");

  // 1. Explicit inability, missing access, or blocker (don't loop when genuinely blocked).
  if (
    DEFERRED_INABILITY_RE.test(cleanLastPara) ||
    (nonDisclaimerText.length <= 700 && DEFERRED_INABILITY_RE.test(stripSentenceMarkdown(nonDisclaimerText)))
  ) {
    return { shouldContinue: false, reason: null };
  }

  // 2. In YOLO mode, override pure permission-asking pauses ("Would you like me to proceed with examining more slices?").
  if (
    opts.yoloMode === true &&
    !YOLO_CHOICE_OR_MISSING_INFO_RE.test(cleanLastPara) &&
    YOLO_PERMISSION_PAUSE_RE.test(cleanLastPara)
  ) {
    return { shouldContinue: true, reason: "yolo-permission-pause" };
  }

  // 3. Genuine questions to the user must yield back to the user.
  if (/[?？]["')\]*_`]*\s*$/.test(lastPara)) {
    return { shouldContinue: false, reason: null };
  }

  // 4. Polite invitations / confirmations asking the user for input or follow-up.
  const trailingWindow = stripSentenceMarkdown(nonDisclaimerText.slice(-450));
  if (DEFERRED_INVITATION_RE.test(cleanLastPara) || DEFERRED_INVITATION_RE.test(trailingWindow)) {
    return { shouldContinue: false, reason: null };
  }

  // Evaluate sentences in the trailing non-disclaimer paragraph, skipping conditionals/hypotheticals.
  const rawSentences = lastPara.split(/(?<=[.!…])\s+|\n+/).map(stripSentenceMarkdown).filter(Boolean);
  const candidateSentences = rawSentences.length > 0 ? rawSentences : [cleanLastPara];

  for (const sentence of candidateSentences) {
    if (CONDITIONAL_SENTENCE_RE.test(sentence) || HYPOTHETICAL_MODAL_RE.test(sentence)) {
      continue;
    }
    if (
      EN_FUTURE_ACTION_RE.test(sentence) ||
      (cleanLastPara.length <= 280 && EN_SHORT_START_ACTION_RE.test(sentence)) ||
      EN_LET_ME_ACTION_RE.test(sentence) ||
      EN_TRANSITION_OPENER_RE.test(sentence) ||
      PT_ES_FUTURE_ACTION_RE.test(sentence)
    ) {
      return { shouldContinue: true, reason: "deferred-narration" };
    }
  }

  // 5. Short truncated/dangling colon lead-in (e.g. "Inspecting serie-01:")
  if (
    nonDisclaimerText.length <= 400 &&
    !CONDITIONAL_SENTENCE_RE.test(cleanLastPara) &&
    /:["')\]*_`]*\s*$/.test(lastPara) &&
    COLON_LEAD_IN_RE.test(cleanLastPara)
  ) {
    return { shouldContinue: true, reason: "deferred-narration" };
  }

  return { shouldContinue: false, reason: null };
}
