import { spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  API_CAPABILITIES,
  CanonicalSessionRuntime,
  PROVIDER_CATALOG,
  projectWorkingMemoryPacket,
  renderWorkingMemoryPacket,
  type AgentHost,
  type AgentHostStartResult,
  type ApiProviderKind,
  type ApprovalMode,
  type CanonicalSessionState,
  type CanonicalTurnContext,
  type CommandConnection,
  type ProviderCapabilities,
  type ReasoningEffort,
  type ServeExit,
  type SessionJournal,
} from "@ancilla/daemon";
import { isProtectedProjectPath } from "../assistant/brain-step.js";
import { extractModelMetadataFromOpenAiPayload, isLocalOrTailscaleUrl, type FleetModelDetails } from "../companion/fleet.js";
import { FileError, listFolder, readProjectFile, resolveInRoot, searchProjectFiles, writeProjectFile } from "../files.js";
import {
  AnthropicProvider,
  extractInlineToolCalls,
  GoogleGenAiProvider,
  OpenAiCompatibleProvider,
  parseContextLimitFromError,
  repairToolCallArguments,
  withToolFallback,
  type BrainProvider,
  type BrainTokenLogprob,
  type ChatImage,
  type ChatMessage,
  type ToolCall,
  type ToolSpec,
} from "../voice/brain.js";
import { CapabilityGuard, sanitizeQuarantinedOutput } from "../security/capabilityGuard.js";
import {
  clampRoundMaxTokens,
  computeHarnessBudget,
  computeTokenCertainty,
  estimateConversationTokens,
  estimateHistoryTokens,
  estimateMessageTokens,
  evaluateCertaintyGate,
  findSafeCompactionSplit,
  isReadOnlyAgentTool,
  preparePrefixForSummarizer,
  pruneStaleToolResults,
  stripResidualThinkTags,
  ToolLoopGuard,
  truncateToolOutput,
  type CertaintyGateDecision,
  type HarnessBudget,
  type TokenCertaintyMetrics,
} from "./localHarness.js";

const MAX_TOOL_ROUNDS = 40;
const MAX_COMPACTIONS_PER_TURN = 3;
const MAX_READ_CHARS = 20_000;
const MAX_CMD_OUTPUT_CHARS = 24_000;
const MAX_RAW_CMD_BUFFER_CHARS = 256_000;
const MAX_WRITE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_WRITE_BYTES = 20 * 1024 * 1024;
const CMD_TIMEOUT_MS = 90_000;
const VISUAL_TOOL_TIMEOUT_MS = 600_000;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 64_000;

const VISUAL_MODEL_CAPABILITY_DEFAULTS: Record<string, readonly string[]> = {
  "nemotron-image": ["image-generation"],
  "nvidia/nemotron-labs-image-30b-a3b": ["image-generation"],
  "sensenova-u1.6": ["image-generation", "image-editing"],
  "sensenova/sensenova-u1.6-8b-mot": ["image-generation", "image-editing"],
  "kandinsky-imagesr": ["image-upscaling"],
  "kandinskylab/kandinsky-imagesr-2.0": ["image-upscaling"],
  "flux-1-dev": ["image-generation"],
  "black-forest-labs/flux.1-dev": ["image-generation"],
};

function inferVisualCapabilities(entry: { modelId?: string; capabilities?: readonly string[] }): string[] {
  if (Array.isArray(entry.capabilities) && entry.capabilities.length > 0) {
    return [...entry.capabilities];
  }
  const key = entry.modelId?.trim().toLowerCase() ?? "";
  return key && VISUAL_MODEL_CAPABILITY_DEFAULTS[key] ? [...VISUAL_MODEL_CAPABILITY_DEFAULTS[key]!] : [];
}

function isVisualOnlyModelEntry(modelId: string, remoteModels: readonly Record<string, unknown>[] | null): boolean {
  const norm = modelId.trim().toLowerCase();
  const matched = remoteModels?.find((m) => String(m["modelId"] ?? "").trim().toLowerCase() === norm);
  const rawCaps = Array.isArray(matched?.["capabilities"])
    ? (matched["capabilities"] as unknown[]).filter((c): c is string => typeof c === "string")
    : undefined;
  const caps = inferVisualCapabilities({ modelId, ...(rawCaps ? { capabilities: rawCaps } : {}) });
  if (caps.length === 0) return false;
  const hasVisual = caps.some((c) => c === "image-generation" || c === "image-editing" || c === "image-upscaling");
  const hasChat = caps.some((c) => c === "chat" || c === "text-generation");
  return hasVisual && !hasChat;
}

const API_AGENT_TOOLS: ToolSpec[] = [
  {
    name: "list_folder",
    description: "List files and folders inside a directory relative to the workspace root (use '.' for root).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative directory path inside the workspace." },
      },
    },
  },
  {
    name: "read_file",
    description:
      "Read UTF-8 text from a file inside the workspace. Use optional 1-based start_line/end_line for large files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path inside the workspace." },
        start_line: { type: "integer", description: "Optional 1-based starting line number (inclusive)." },
        end_line: { type: "integer", description: "Optional 1-based ending line number (inclusive)." },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description: "Search for files in the workspace whose paths match all words in the query.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords matched against file paths." },
      },
      required: ["query"],
    },
  },
  {
    name: "grep_content",
    description:
      "Search file contents across the workspace (or a relative subpath) for a literal string or regular expression, returning matching file:line: content lines.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Literal substring or regular expression pattern to search for." },
        path: { type: "string", description: "Optional relative file or directory path (defaults to workspace root '.')." },
        regex: { type: "boolean", description: "Interpret pattern as a regular expression when true (default false)." },
        case_sensitive: { type: "boolean", description: "Match case when true (default true)." },
        max_results: { type: "integer", description: "Maximum number of matching lines to return (default 50, max 200)." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a UTF-8 text file inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path inside the workspace." },
        content: { type: "string", description: "Complete UTF-8 file text." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Edit an existing UTF-8 file in the workspace using either (old_text, new_text) or a batched edits[] array, returning a unified diff.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path inside the workspace." },
        old_text: { type: "string", description: "Existing text block to replace (when not using edits[])." },
        new_text: { type: "string", description: "Replacement text (when not using edits[])." },
        replace_all: { type: "boolean", description: "Replace all occurrences when true." },
        edits: {
          type: "array",
          description: "Optional atomic sequence of { old_text, new_text, replace_all? } edits applied in order.",
          items: {
            type: "object",
            properties: {
              old_text: { type: "string" },
              new_text: { type: "string" },
              replace_all: { type: "boolean" },
            },
            required: ["old_text", "new_text"],
          },
        },
      },
      required: ["path"],
    },
  },
  {
    name: "shell",
    description: "Run a shell command inside the workspace root (for builds, tests, git status, or diagnostics).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute in the workspace root." },
      },
      required: ["command"],
    },
  },
  {
    name: "web_search",
    description: "Search the public web for a query and return matching titles and URLs.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query string." },
      },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    description: "Fetch a public HTTPS/HTTP web page and extract readable text.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http:// or https:// URL." },
      },
      required: ["url"],
    },
  },
];

const API_GENERAL_TOOLS: ToolSpec[] = API_AGENT_TOOLS.filter(
  (tool) => tool.name === "web_search" || tool.name === "web_fetch",
);

const VISUAL_GENERATE_TOOL: ToolSpec = {
  name: "generate_image",
  description:
    "Generate a new image from a text prompt using an available visual model on the workstation (e.g. sensenova-u1.6, nemotron-image, flux-1-dev). Returns a Markdown image link to embed directly in your response.",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "Detailed visual description of the image to generate." },
      model: {
        type: "string",
        description: "Optional visual model id (defaults to the best ready generator such as sensenova-u1.6 or nemotron-image).",
      },
      size: { type: "string", description: "Optional dimensions such as 1024x1024, 1184x880, or 1248x832." },
      seed: { type: "integer", description: "Optional integer seed for reproducibility." },
      steps: { type: "integer", description: "Optional sampling steps (e.g. 28-50 for diffusion models)." },
      output_path: { type: "string", description: "Optional relative workspace path to also save the generated PNG." },
    },
    required: ["prompt"],
  },
};

const VISUAL_EDIT_TOOL: ToolSpec = {
  name: "edit_image",
  description:
    "Edit or transform an existing image (either from a workspace image_path or an image attached to the user's message) according to a text prompt. Returns a Markdown image link to embed directly in your response.",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "Editing instruction describing how to modify the source image." },
      image_path: { type: "string", description: "Optional relative path to a source image in the workspace; defaults to the latest user-attached image." },
      model: { type: "string", description: "Optional image-editing model id (defaults to sensenova-u1.6)." },
      size: { type: "string", description: "Optional output resolution." },
      seed: { type: "integer", description: "Optional integer seed." },
      output_path: { type: "string", description: "Optional relative workspace path to also save the edited PNG." },
    },
    required: ["prompt"],
  },
};

const VISUAL_UPSCALE_TOOL: ToolSpec = {
  name: "upscale_image",
  description:
    "Enhance (1x) or super-resolve (2x / 4x) an image (from a workspace image_path or an image attached to the user's message) using Kandinsky-ImageSR-2.0. Returns a Markdown image link to embed directly in your response.",
  parameters: {
    type: "object",
    properties: {
      image_path: { type: "string", description: "Optional relative path to an input image in the workspace; defaults to the latest user-attached image." },
      scale: { type: "integer", description: "Upscale factor: 1 (enhance), 2 (default 2x), or 4 (4x)." },
      creativity: { type: "integer", description: "Detail creativity level from 0 to 8 (default 4)." },
      model: { type: "string", description: "Optional upscaler model id (defaults to kandinsky-imagesr)." },
      output_path: { type: "string", description: "Optional relative workspace path to also save the upscaled PNG." },
    },
  },
};

function selectVisualTools(
  remoteModels: readonly Record<string, unknown>[] | null,
  customModels?: readonly string[],
): { tools: ToolSpec[]; defaults: { generate?: string; edit?: string; upscale?: string } } {
  const candidates: Array<{ id: string; caps: string[]; ready: boolean }> = [];
  if (remoteModels && remoteModels.length > 0) {
    for (const entry of remoteModels) {
      const id = typeof entry["modelId"] === "string" ? entry["modelId"].trim() : "";
      if (!id) continue;
      const rawCaps = Array.isArray(entry["capabilities"])
        ? (entry["capabilities"] as unknown[]).filter((c): c is string => typeof c === "string")
        : undefined;
      const caps = inferVisualCapabilities({ modelId: id, ...(rawCaps ? { capabilities: rawCaps } : {}) });
      if (caps.length === 0) continue;
      const ready = entry["ready"] !== false;
      candidates.push({ id, caps, ready });
    }
  }
  for (const custom of customModels ?? []) {
    const id = custom.trim();
    if (!id || candidates.some((c) => c.id.toLowerCase() === id.toLowerCase())) continue;
    const caps = inferVisualCapabilities({ modelId: id });
    if (caps.length > 0) {
      candidates.push({ id, caps, ready: true });
    }
  }

  const pickPreferred = (cap: string, preferredOrder: readonly string[]): string | undefined => {
    const matching = candidates.filter((c) => c.caps.includes(cap));
    if (matching.length === 0) return undefined;
    const readyPool = matching.filter((c) => c.ready);
    const pool = readyPool.length > 0 ? readyPool : matching;
    for (const pref of preferredOrder) {
      const hit = pool.find((c) => c.id.toLowerCase() === pref);
      if (hit) return hit.id;
    }
    return pool[0]?.id;
  };

  const genDefault = pickPreferred("image-generation", ["sensenova-u1.6", "nemotron-image", "flux-1-dev"]);
  const editDefault = pickPreferred("image-editing", ["sensenova-u1.6"]);
  const upscaleDefault = pickPreferred("image-upscaling", ["kandinsky-imagesr"]);

  const tools: ToolSpec[] = [];
  if (genDefault) tools.push(VISUAL_GENERATE_TOOL);
  if (editDefault) tools.push(VISUAL_EDIT_TOOL);
  if (upscaleDefault) tools.push(VISUAL_UPSCALE_TOOL);
  return {
    tools,
    defaults: {
      ...(genDefault ? { generate: genDefault } : {}),
      ...(editDefault ? { edit: editDefault } : {}),
      ...(upscaleDefault ? { upscale: upscaleDefault } : {}),
    },
  };
}

const MAX_FETCH_REDIRECTS = 5;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const GREP_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
  ".cache",
]);

type ParsedToolArgsResult =
  | { ok: true; args: Record<string, unknown>; json: string; repaired: boolean }
  | { ok: false; error: string };

function parseToolArgs(raw: string): ParsedToolArgsResult {
  const repaired = repairToolCallArguments(raw);
  if (repaired.parsed !== null) {
    return { ok: true, args: repaired.parsed, json: repaired.json, repaired: repaired.repaired };
  }
  return { ok: false, error: "Malformed JSON in tool arguments; expected a valid JSON object." };
}

function stripAssistantMemoryBlock(text: string): string {
  if (!text || !text.includes("<assistant-memory>")) return text;
  return text.replace(/<assistant-memory>[\s\S]*?<\/assistant-memory>\s*/gi, "").trimStart();
}

export function extractKnownModelMeta(modelId: string): FleetModelDetails | null {
  const trimmed = modelId.trim();
  if (!trimmed) return null;
  const parsed = extractModelMetadataFromOpenAiPayload(JSON.stringify({ object: "list", data: [{ id: trimmed }] }));
  return parsed.modelDetails[trimmed] ?? null;
}

const EFFORT_ORDER: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

function clampEffortForModel(
  effort: ReasoningEffort | null | undefined,
  supported?: readonly ReasoningEffort[],
): ReasoningEffort | null {
  if (effort === null || effort === undefined) return null;
  if (effort === "none") return "none";
  if (!supported || supported.length === 0) return effort;
  if (supported.includes(effort)) return effort;
  const targetIdx = EFFORT_ORDER.indexOf(effort);
  let best: ReasoningEffort | null = null;
  let bestDist = Infinity;
  for (const cand of supported) {
    if (cand === "none") continue;
    const idx = EFFORT_ORDER.indexOf(cand);
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist || (dist === bestDist && idx < targetIdx)) {
      best = cand;
      bestDist = dist;
    }
  }
  return best ?? supported[0] ?? effort;
}

function parseIpv6Hextets(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  const dbl = ip.indexOf("::");
  const leftRaw = dbl === -1 ? ip : ip.slice(0, dbl);
  const rightRaw = dbl === -1 ? "" : ip.slice(dbl + 2);
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || isIP(tok) !== 4) return null;
        const octets = tok.split(".").map(Number);
        out.push(((octets[0]! << 8) | octets[1]!) >>> 0, ((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        const val = parseInt(tok, 16);
        if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
        out.push(val);
      }
    }
    return out;
  };
  const left = parsePart(leftRaw);
  const right = parsePart(rightRaw);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if ((dbl === -1 && missing !== 0) || (dbl !== -1 && missing < 0)) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function parseMappedIpv4(ip: string): string | null {
  const clean = ip.split("%")[0]!.trim().toLowerCase();
  const groups = parseIpv6Hextets(clean);
  if (!groups) return null;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const isMapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  const isCompat = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && !(g6 === 0 && (g7 === 0 || g7 === 1));
  const isTranslated = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0;
  if (!isMapped && !isCompat && !isTranslated) return null;
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
}

function isForbiddenPublicIp(rawIp: string): boolean {
  const ip = rawIp.split("%")[0]!.trim().toLowerCase();
  if (!ip) return true;
  const mappedV4 = parseMappedIpv4(ip);
  if (mappedV4) {
    return isForbiddenPublicIp(mappedV4);
  }
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    const [a = 0, b = 0, c = 0] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 127) return true; // Loopback 127.0.0.0/8
    if (a === 169 && b === 254) return true; // Link-local / cloud IMDS 169.254.0.0/16
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark 198.18.0.0/15
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  const groups = parseIpv6Hextets(ip);
  if (groups) {
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) return true; // ::
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true; // ::1
    if ((g0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((g0 & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if ((g0 & 0xff00) === 0xff00) return true; // Multicast ff00::/8
    if (g0 === 0x0064 && g1 === 0xff9b && (g2 === 0 || g2 === 1)) return true; // NAT64
    return false;
  }
  return true;
}

function isRestrictedHostnameSyntax(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
  if (!clean) return true;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".ts.net") ||
    clean.endsWith(".arpa")
  ) {
    return true;
  }
  if (isIP(clean.split("%")[0]!) !== 0) {
    return isForbiddenPublicIp(clean);
  }
  return false;
}

async function validatePublicFetchUrl(parsedUrl: URL, lookupFn: typeof dnsLookup): Promise<void> {
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are allowed.");
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("Refusing to fetch URLs containing embedded credentials.");
  }
  const cleanHost = parsedUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
  if (isRestrictedHostnameSyntax(cleanHost)) {
    throw new Error("Refusing to fetch private, local, or restricted network addresses.");
  }
  if (isIP(cleanHost.split("%")[0]!) !== 0) {
    return;
  }
  let records: Array<{ address: string }>;
  try {
    const looked = await lookupFn(cleanHost, { all: true });
    records = Array.isArray(looked) ? looked : [looked];
  } catch {
    throw new Error(`DNS resolution failed for host "${cleanHost}".`);
  }
  if (records.length === 0) {
    throw new Error(`Host "${cleanHost}" did not resolve to any IP address.`);
  }
  for (const rec of records) {
    if (isForbiddenPublicIp(rec.address)) {
      throw new Error(`Refusing to fetch host "${cleanHost}" resolving to private or restricted IP.`);
    }
  }
}

async function readResponseWithByteCap(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) {
    const txt = await resp.text();
    return Buffer.byteLength(txt, "utf8") > maxBytes ? Buffer.from(txt, "utf8").subarray(0, maxBytes).toString("utf8") : txt;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength >= maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number.parseInt(num, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

const HTML_TAG_ATTRS = String.raw`(?:"[^"]*"|'[^']*'|[^>"'])*`;

function stripHtmlTagsAttrSafe(html: string, replacement = ""): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    if (html[i] === "<" && (html.startsWith("<!--", i) || /^<\/?[A-Za-z]/.test(html.slice(i, i + 3)))) {
      if (html.startsWith("<!--", i)) {
        const end = html.indexOf("-->", i + 4);
        i = end >= 0 ? end + 3 : html.length;
        if (replacement) out += replacement;
        continue;
      }
      let quote: '"' | "'" | null = null;
      let j = i + 1;
      while (j < html.length) {
        const ch = html[j]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          break;
        }
        j += 1;
      }
      if (j < html.length && html[j] === ">") {
        i = j + 1;
        if (replacement) out += replacement;
        continue;
      }
    }
    out += html[i]!;
    i += 1;
  }
  return out;
}

function formatInlineHtmlAndStripTags(html: string): string {
  type Token =
    | { kind: "text"; value: string }
    | { kind: "open" | "close"; style: "**" | "*" };
  const tokens: Token[] = [];
  const pushText = (value: string): void => {
    if (!value) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === "text") {
      prev.value += value;
    } else {
      tokens.push({ kind: "text", value });
    }
  };

  let boldDepth = 0;
  let emDepth = 0;
  let i = 0;
  while (i < html.length) {
    if (html[i] === "<" && (html.startsWith("<!--", i) || /^<\/?[A-Za-z]/.test(html.slice(i, i + 3)))) {
      if (html.startsWith("<!--", i)) {
        const end = html.indexOf("-->", i + 4);
        i = end >= 0 ? end + 3 : html.length;
        continue;
      }
      let quote: '"' | "'" | null = null;
      let j = i + 1;
      while (j < html.length) {
        const ch = html[j]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          break;
        }
        j += 1;
      }
      if (j < html.length && html[j] === ">") {
        const rawInner = html.slice(i + 1, j).trim();
        const isClosing = rawInner.startsWith("/");
        const selfClosing = rawInner.endsWith("/");
        const tagMatch = /^\/?([A-Za-z][A-Za-z0-9:-]*)/.exec(rawInner);
        const tagName = tagMatch ? tagMatch[1]!.toLowerCase() : "";
        i = j + 1;

        if (tagName === "hr") {
          pushText("\n\n---\n\n");
        } else if (tagName === "br") {
          pushText("\n");
        } else if ((tagName === "td" || tagName === "th") && !isClosing) {
          pushText(" | ");
        } else if (isClosing && /^(?:p|div|section|article|header|footer|main|tr|ul|ol|table)$/.test(tagName)) {
          pushText("\n\n");
        } else if (tagName === "strong" || tagName === "b") {
          if (!isClosing && !selfClosing) {
            boldDepth += 1;
            if (boldDepth === 1) tokens.push({ kind: "open", style: "**" });
          } else if (isClosing && boldDepth > 0) {
            boldDepth -= 1;
            if (boldDepth === 0) tokens.push({ kind: "close", style: "**" });
          }
        } else if (tagName === "em" || tagName === "i") {
          if (!isClosing && !selfClosing) {
            emDepth += 1;
            if (emDepth === 1) tokens.push({ kind: "open", style: "*" });
          } else if (isClosing && emDepth > 0) {
            emDepth -= 1;
            if (emDepth === 0) tokens.push({ kind: "close", style: "*" });
          }
        }
        continue;
      }
    }
    pushText(html[i]!);
    i += 1;
  }
  if (emDepth > 0) tokens.push({ kind: "close", style: "*" });
  if (boldDepth > 0) tokens.push({ kind: "close", style: "**" });

  // Drop empty or whitespace-only marker pairs (including nested empty wrappers).
  let changed = true;
  while (changed) {
    changed = false;
    for (let k = 0; k < tokens.length - 1; k += 1) {
      const a = tokens[k]!;
      const b = tokens[k + 1]!;
      if (a.kind === "open" && b.kind === "close" && a.style === b.style) {
        tokens.splice(k, 2);
        changed = true;
        break;
      }
      if (
        k + 2 < tokens.length &&
        a.kind === "open" &&
        b.kind === "text" &&
        b.value.trim() === ""
      ) {
        const c = tokens[k + 2]!;
        if (c.kind === "close" && c.style === a.style) {
          const ws = b.value;
          tokens.splice(k, 3, { kind: "text", value: ws });
          changed = true;
          break;
        }
      }
    }
  }

  // Hoist leading/trailing whitespace outside contiguous open/close formatting markers.
  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k]!;
    if (tok.kind !== "text") continue;
    const leadMatch = /^(\s+)([\s\S]*)$/.exec(tok.value);
    if (leadMatch && k > 0 && tokens[k - 1]!.kind === "open") {
      let openStart = k - 1;
      while (openStart > 0 && tokens[openStart - 1]!.kind === "open") openStart -= 1;
      tok.value = leadMatch[2]!;
      tokens.splice(openStart, 0, { kind: "text", value: leadMatch[1]! });
      k += 1;
    }
    const trailMatch = /^([\s\S]*?)(\s+)$/.exec(tok.value);
    if (trailMatch && k + 1 < tokens.length && tokens[k + 1]!.kind === "close") {
      let closeEnd = k + 1;
      while (closeEnd + 1 < tokens.length && tokens[closeEnd + 1]!.kind === "close") closeEnd += 1;
      tok.value = trailMatch[1]!;
      tokens.splice(closeEnd + 1, 0, { kind: "text", value: trailMatch[2]! });
    }
  }

  return tokens.map((t) => (t.kind === "text" ? t.value : t.style)).join("");
}

function htmlToMarkdown(html: string, baseUrl: string): string {
  let s = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "");

  const preRe = new RegExp(`<pre(?=>|\\s)${HTML_TAG_ATTRS}>([\\s\\S]*?)<\\/pre>`, "gi");
  const codeRe = new RegExp(`<code(?=>|\\s)${HTML_TAG_ATTRS}>([\\s\\S]*?)<\\/code>`, "gi");
  const headingRe = new RegExp(`<h([1-6])(?=>|\\s)${HTML_TAG_ATTRS}>([\\s\\S]*?)<\\/h\\1>`, "gi");
  const linkRe = new RegExp(`<a(?=\\s)(${HTML_TAG_ATTRS})>([\\s\\S]*?)<\\/a>`, "gi");
  const quoteRe = new RegExp(`<blockquote(?=>|\\s)${HTML_TAG_ATTRS}>([\\s\\S]*?)<\\/blockquote>`, "gi");
  const liRe = new RegExp(`<li(?=>|\\s)${HTML_TAG_ATTRS}>([\\s\\S]*?)<\\/li>`, "gi");

  s = s.replace(preRe, (_m, inner: string) => {
    const code = decodeHtmlEntities(stripHtmlTagsAttrSafe(inner)).trim();
    return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
  });
  s = s.replace(codeRe, (_m, inner: string) => {
    const code = decodeHtmlEntities(stripHtmlTagsAttrSafe(inner)).trim();
    return code ? `\`${code}\`` : "";
  });
  s = s.replace(headingRe, (_m, lvl: string, inner: string) => {
    const text = decodeHtmlEntities(stripHtmlTagsAttrSafe(inner, " ")).replace(/\s+/g, " ").trim();
    return text ? `\n\n${"#".repeat(Number(lvl))} ${text}\n\n` : "";
  });
  s = s.replace(linkRe, (_m, attrs: string, inner: string) => {
    const label = decodeHtmlEntities(stripHtmlTagsAttrSafe(inner, " ")).replace(/\s+/g, " ").trim();
    if (!label) return "";
    const hrefMatch = /(?:^|\s)href=(["'])([\s\S]*?)\1/i.exec(attrs);
    if (!hrefMatch) return label;
    try {
      const resolved = new URL(hrefMatch[2]!, baseUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        return `[${label}](${resolved.toString()})`;
      }
    } catch {
      /* ignore invalid href */
    }
    return label;
  });
  s = s.replace(quoteRe, (_m, inner: string) => {
    const txt = decodeHtmlEntities(stripHtmlTagsAttrSafe(inner, " ")).replace(/\s+/g, " ").trim();
    return txt ? `\n\n> ${txt}\n\n` : "";
  });
  s = s.replace(liRe, (_m, inner: string) => {
    const txt = decodeHtmlEntities(stripHtmlTagsAttrSafe(inner, " ")).replace(/\s+/g, " ").trim();
    return txt ? `\n- ${txt}` : "";
  });
  s = formatInlineHtmlAndStripTags(s);
  s = decodeHtmlEntities(s);
  return s
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function formatLineNumbered(content: string, startLine = 1): string {
  const lines = content.split(/\r?\n/);
  if (lines.length === 1 && lines[0] === "") return "";
  return lines.map((line, idx) => `${startLine + idx}: ${line}`).join("\n");
}

function applySingleEdit(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): { updated: string; replacements: number } {
  let exactCount = 0;
  let searchIdx = 0;
  while ((searchIdx = content.indexOf(oldText, searchIdx)) !== -1) {
    exactCount += 1;
    searchIdx += Math.max(1, oldText.length);
  }
  if (exactCount > 0) {
    if (exactCount > 1 && !replaceAll) {
      throw new Error(`old_text matched ${exactCount} times; pass replace_all: true or add context.`);
    }
    const firstIdx = content.indexOf(oldText);
    const updated = replaceAll
      ? content.split(oldText).join(newText)
      : `${content.slice(0, firstIdx)}${newText}${content.slice(firstIdx + oldText.length)}`;
    return { updated, replacements: exactCount };
  }

  // Fallback 1: line-trimmed block match, Fallback 2: indentation-normalized match.
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const contentLines = content.split(/\r?\n/);
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  if (oldLines.length === 0) {
    throw new Error("old_text cannot be empty.");
  }

  const findWindowMatches = (mode: "trimmed" | "dedent"): number[] => {
    const matches: number[] = [];
    if (oldLines.length > contentLines.length) return matches;
    const minIndent = (lines: string[]): number => {
      let min = Infinity;
      for (const l of lines) {
        if (!l.trim()) continue;
        const m = /^[ \t]*/.exec(l);
        min = Math.min(min, m ? m[0].length : 0);
      }
      return Number.isFinite(min) ? min : 0;
    };
    const oldIndent = minIndent(oldLines);
    const normOld =
      mode === "trimmed"
        ? oldLines.map((l) => l.trim())
        : oldLines.map((l) => (l.trim() ? l.slice(Math.min(oldIndent, l.search(/\S|$/) )) : ""));
    for (let i = 0; i <= contentLines.length - oldLines.length; i += 1) {
      const slice = contentLines.slice(i, i + oldLines.length);
      const sliceIndent = mode === "dedent" ? minIndent(slice) : 0;
      let ok = true;
      for (let j = 0; j < oldLines.length; j += 1) {
        const line = slice[j]!;
        const cand =
          mode === "trimmed"
            ? line.trim()
            : line.trim()
              ? line.slice(Math.min(sliceIndent, line.search(/\S|$/)))
              : "";
        if (cand !== normOld[j]) {
          ok = false;
          break;
        }
      }
      if (ok) matches.push(i);
    }
    return matches;
  };

  let matchedStarts = findWindowMatches("dedent");
  let matchMode: "trimmed" | "dedent" = "dedent";
  if (matchedStarts.length === 0) {
    matchedStarts = findWindowMatches("trimmed");
    matchMode = "trimmed";
  }
  if (matchedStarts.length === 0) {
    throw new Error("old_text not found.");
  }
  if (matchedStarts.length > 1 && !replaceAll) {
    throw new Error(`old_text matched ${matchedStarts.length} times (${matchMode}); pass replace_all: true or add context.`);
  }
  // Ensure non-overlapping when replace_all is true
  const nonOverlapping: number[] = [];
  let minAllowed = 0;
  for (const start of matchedStarts) {
    if (start >= minAllowed) {
      nonOverlapping.push(start);
      minAllowed = start + oldLines.length;
    }
  }
  const resultLines = [...contentLines];
  for (let k = nonOverlapping.length - 1; k >= 0; k -= 1) {
    const start = nonOverlapping[k]!;
    const slice = resultLines.slice(start, start + oldLines.length);
    let replacement = [...newLines];
    let baseWs = "";
    let bestWsLen = Infinity;
    for (const l of slice) {
      if (!l.trim()) continue;
      const ws = /^[ \t]*/.exec(l)?.[0] ?? "";
      if (ws.length < bestWsLen) {
        bestWsLen = ws.length;
        baseWs = ws;
      }
    }
    const newMinIndent = (() => {
      let min = Infinity;
      for (const l of newLines) {
        if (!l.trim()) continue;
        min = Math.min(min, /^[ \t]*/.exec(l)?.[0].length ?? 0);
      }
      return Number.isFinite(min) ? min : 0;
    })();
    if (baseWs.length > 0 && newMinIndent === 0) {
      replacement = newLines.map((l) => (l.trim() ? `${baseWs}${l}` : l));
    }
    resultLines.splice(start, oldLines.length, ...replacement);
  }
  return { updated: resultLines.join(eol), replacements: nonOverlapping.length };
}

function buildCompactUnifiedDiff(relPath: string, before: string, after: string): string {
  if (before === after) return `--- a/${relPath}\n+++ b/${relPath}\n(no changes)`;
  const aLines = before.split(/\r?\n/);
  const bLines = after.split(/\r?\n/);
  let prefix = 0;
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ctx = 3;
  const aStart = Math.max(0, prefix - ctx);
  const aEnd = Math.min(aLines.length, aLines.length - suffix + ctx);
  const bStart = Math.max(0, prefix - ctx);
  const bEnd = Math.min(bLines.length, bLines.length - suffix + ctx);
  const out: string[] = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${aStart + 1},${Math.max(0, aEnd - aStart)} +${bStart + 1},${Math.max(0, bEnd - bStart)} @@`,
  ];
  for (let i = aStart; i < prefix; i += 1) out.push(` ${aLines[i]}`);
  for (let i = prefix; i < aLines.length - suffix; i += 1) out.push(`-${aLines[i]}`);
  for (let i = prefix; i < bLines.length - suffix; i += 1) out.push(`+${bLines[i]}`);
  for (let i = aLines.length - suffix; i < aEnd; i += 1) out.push(` ${aLines[i]}`);
  const text = out.join("\n");
  return text.length > 8_000 ? `${text.slice(0, 8_000)}\n... [diff truncated]` : text;
}

function isNestedQuantifierRegex(pattern: string): boolean {
  return /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern);
}

async function grepWorkspaceContent(
  root: string,
  requestedPath: string,
  pattern: string,
  opts: { isRegex: boolean; caseSensitive: boolean; maxResults: number },
): Promise<string[]> {
  if (!pattern || pattern.length > 500) {
    throw new Error("pattern is required and must be at most 500 characters.");
  }
  let matcher: ((line: string) => boolean) | null = null;
  if (opts.isRegex) {
    if (isNestedQuantifierRegex(pattern)) {
      throw new Error("Regex pattern rejected due to nested quantifiers.");
    }
    try {
      const re = new RegExp(pattern, opts.caseSensitive ? "" : "i");
      matcher = (line) => re.test(line);
    } catch (err) {
      throw new Error(`Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    const needle = opts.caseSensitive ? pattern : pattern.toLowerCase();
    matcher = (line) => (opts.caseSensitive ? line : line.toLowerCase()).includes(needle);
  }

  const canonicalRoot = await realpath(root).catch(() => {
    throw new FileError(404, "Workspace folder does not exist.");
  });
  const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  const { abs: startAbs } = await resolveInRoot(root, requestedPath || ".", root);
  const startStat = await stat(startAbs);
  const matches: string[] = [];
  const queue: string[] = [];
  if (startStat.isFile()) {
    const rel = relative(canonicalRoot, startAbs).split(sep).join("/");
    const text = await readFile(startAbs).catch(() => null);
    if (text && !text.subarray(0, 8192).includes(0)) {
      const lines = text.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < opts.maxResults; i += 1) {
        if (matcher(lines[i]!)) {
          matches.push(`${rel}:${i + 1}: ${lines[i]!.slice(0, 300)}`);
        }
      }
    }
    return matches;
  }
  queue.push(startAbs);
  let visitedDirs = 0;
  while (queue.length > 0 && matches.length < opts.maxResults && visitedDirs < 10_000) {
    const dir = queue.shift()!;
    visitedDirs += 1;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (matches.length >= opts.maxResults) break;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const real = await realpath(full).catch(() => null);
        if (!real || (real !== canonicalRoot && !real.startsWith(rootPrefix))) continue;
      }
      if (entry.isDirectory()) {
        if (!GREP_SKIP_DIRS.has(entry.name)) queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const st = await stat(full).catch(() => null);
      if (!st || st.size > 1_024_000) continue;
      const buf = await readFile(full).catch(() => null);
      if (!buf || buf.subarray(0, 8192).includes(0)) continue;
      const rel = relative(canonicalRoot, full).split(sep).join("/");
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < opts.maxResults; i += 1) {
        if (matcher(lines[i]!)) {
          matches.push(`${rel}:${i + 1}: ${lines[i]!.slice(0, 300)}`);
        }
      }
    }
  }
  return matches;
}

async function resolveSafeWritePath(root: string, requested: string): Promise<{ realRoot: string; abs: string; rel: string }> {
  if (/[\u0000-\u001f\u007f]/.test(requested)) {
    throw new FileError(400, "File path contains invalid control characters.");
  }
  let value = requested.trim().replace(/\\/g, "/");
  const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normRoot && (value === normRoot || value.startsWith(`${normRoot}/`))) {
    value = value.slice(normRoot.length);
  }
  value = value.replace(/^\/+/, "").replace(/^\.\//, "").replace(/\/+$/, "");
  const segments = value.split("/");
  if (!value || value === "." || /^[A-Za-z]:/.test(value) || segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new FileError(403, "Path is outside the workspace.");
  }
  const rel = segments.join("/");
  const protectedReason = isProtectedProjectPath(rel);
  if (protectedReason) throw new FileError(403, protectedReason);

  const realRoot = await realpath(root).catch(() => {
    throw new FileError(404, "Workspace folder does not exist.");
  });
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = resolve(cursor, segments[i] as string);
    const info = await lstat(cursor).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      throw new FileError(403, "Refusing to write through a symbolic link.");
    }
    if (i < segments.length - 1 && !info.isDirectory()) {
      throw new FileError(400, `Parent segment '${segments.slice(0, i + 1).join("/")}' is not a directory.`);
    }
    if (i === segments.length - 1 && info.isDirectory()) {
      throw new FileError(400, "Target path is a directory, not a file.");
    }
  }
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (!cursor.startsWith(rootPrefix)) {
    throw new FileError(403, "Path resolved outside the workspace.");
  }
  return { realRoot, abs: cursor, rel: relative(realRoot, cursor).split(sep).join("/") };
}

async function atomicWriteWorkspaceFile(
  root: string,
  requested: string,
  content: string | Buffer,
  maxBytes = MAX_WRITE_BYTES,
): Promise<{ path: string; size: number }> {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  if (bytes.length > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    throw new FileError(413, `File exceeds ${mb} MB limit.`);
  }
  const { realRoot, abs, rel } = await resolveSafeWritePath(root, requested);
  const parent = dirname(abs);
  await mkdir(parent, { recursive: true });
  const realParent = await realpath(parent);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (realParent !== realRoot && !realParent.startsWith(rootPrefix)) {
    throw new FileError(403, "Parent directory resolved outside the workspace.");
  }
  const existing = await lstat(abs).catch(() => null);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new FileError(400, "Only regular files can be written.");
  }
  const temp = join(parent, `.${basename(abs)}.ancilla-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    await writeFile(temp, bytes, existing ? { mode: existing.mode } : undefined);
    await rename(temp, abs);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  return { path: rel, size: bytes.length };
}

function scrubbedWorkspaceEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper.startsWith("ANCILLA_")) {
      continue;
    }
    clean[k] = v;
  }
  clean["CI"] = "1";
  return clean;
}

function defaultModelForKind(kind: ApiProviderKind, baseUrl: string): string {
  if (/openrouter\.ai/i.test(baseUrl)) return "openrouter/auto";
  if (/localhost:11434|127\.0\.0\.1:11434/i.test(baseUrl)) return "qwen2.5-coder:7b";
  if (kind === "anthropic") return "claude-sonnet-4-6";
  if (kind === "google") return "gemini-2.5-pro";
  return "gpt-5.4";
}

export interface ApiAgentHostConfig {
  accountName?: string;
  apiKind: ApiProviderKind;
  baseUrl: string;
  resolveApiKey: () => string | null;
  defaultModelId?: string | null;
  customModels?: readonly string[];
  local?: boolean;
  journal?: SessionJournal;
  fetchImpl?: typeof fetch;
  /** Optional DNS lookup override for deterministic SSRF unit tests. */
  lookupImpl?: typeof dnsLookup;
  /** Optional shell overrides for deterministic PGID/timeout unit tests. */
  shellTimeoutMs?: number;
  killEscalationMs?: number;
  shellBin?: string;
  /** Optional check marking research control sessions that must execute without tools. */
  isControlSession?: (sessionId: string) => boolean;
  /** Optional BrainProvider factory override for deterministic unit tests. */
  brainFactory?: (modelId: string) => BrainProvider;
  /** Optional portable WorkingMemoryPacket compactor invoked on explicit or 75% auto-compaction. */
  workingMemoryCompactor?: (session: CanonicalSessionState, history: readonly ChatMessage[], project: string) => string | null;
  projectForSession?: (sessionId: string) => string;
}

/**
 * Built-in Direct HTTP API / BYOK / Aggregator / Local AgentHost (`api`).
 * Supports OpenRouter, Venice, OpenAI API keys, Anthropic API keys, Google Gemini API keys,
 * Ollama, LM Studio, llama.cpp, and vLLM with approval-gated workspace coding tools.
 */
export class ApiAgentHost implements AgentHost {
  readonly providerId = "api" as const;
  readonly capabilities: ProviderCapabilities = API_CAPABILITIES;
  private readonly runtime: CanonicalSessionRuntime;
  private readonly histories = new Map<string, ChatMessage[]>();
  private readonly resolvedContextModels = new Map<string, string>();
  private readonly ewmaTokenScale = new Map<string, number>();
  private readonly countTokensUnsupported = new Set<string>();
  private readonly liveSlotCounts = new Map<string, number>();
  private readonly sessionSlotOverrides = new Map<string, number>();
  private forkSlotCursor = 0;
  private readonly pendingForkRestores = new Map<string, { filename: string; modelId: string }>();
  private readonly lastRoundCertainty = new Map<string, TokenCertaintyMetrics>();
  private readonly lastCertaintyGate = new Map<string, CertaintyGateDecision>();
  private readonly sessionBootstrapCache = new Map<string, string>();
  private readonly turnVisualContext = new Map<
    string,
    { chatImages: ChatImage[]; defaults: { generate?: string; edit?: string; upscale?: string }; hasWorkspace: boolean }
  >();
  private cachedRemoteModels: { models: Record<string, unknown>[]; fetchedAtMs: number } | null = null;
  private remoteInFlight: Promise<Record<string, unknown>[] | null> | null = null;
  private closed = false;

  constructor(private readonly config: ApiAgentHostConfig) {
    this.runtime = new CanonicalSessionRuntime({
      providerId: this.providerId,
      capabilities: this.capabilities,
      journal: config.journal,
      onStartSession: async (opts) => {
        const chosen = opts.modelId ?? config.defaultModelId ?? defaultModelForKind(config.apiKind, config.baseUrl);
        this.histories.set(opts.sessionId, []);
        const contextWindowTokens = await this.resolveInitialContextWindow(opts.sessionId, chosen);
        return {
          externalSessionId: opts.sessionId,
          modelId: chosen,
          ...(contextWindowTokens !== null ? { contextWindowTokens } : {}),
        };
      },
      onResumeSession: async (session) => {
        if (!this.histories.has(session.sessionId)) {
          this.histories.set(session.sessionId, this.rebuildHistoryFromItems(session));
        }
        const modelId = session.modelId ?? config.defaultModelId ?? defaultModelForKind(config.apiKind, config.baseUrl);
        const contextWindowTokens =
          session.contextWindowTokens !== null && session.contextWindowTokens > 0
            ? session.contextWindowTokens
            : await this.resolveInitialContextWindow(session.sessionId, modelId);
        return {
          externalSessionId: session.sessionId,
          modelId,
          ...(contextWindowTokens !== null ? { contextWindowTokens } : {}),
        };
      },
      onSetModel: async (session, modelId) => {
        await this.resolveContextWindowTokens(session, modelId);
        this.runtime.emitContextUsage(session, session.lastUsedTokens);
      },
      onRunTurn: (ctx) => this.handleRunTurn(ctx),
      onInterruptTurn: async () => undefined,
      onListModels: () => this.handleListModels(),
      onCompactSession: (session) => this.handleCompactSession(session),
      onForkSession: (source, newSessionId) => this.handleForkSession(source, newSessionId),
    });
  }

  private async resolveInitialContextWindow(sessionId: string, modelId: string): Promise<number | null> {
    if (!this.config.brainFactory || Boolean(this.config.fetchImpl)) {
      const models = await this.getRemoteModels();
      const matched = models ? this.findModelEntry(models, modelId) : null;
      const remoteLimit =
        typeof matched?.["contextLimit"] === "number" && Number.isFinite(matched["contextLimit"]) && matched["contextLimit"] > 0
          ? Math.trunc(matched["contextLimit"])
          : null;
      if (remoteLimit !== null) {
        this.resolvedContextModels.set(sessionId, modelId);
        return remoteLimit;
      }
    }
    const knownLimit = extractKnownModelMeta(modelId)?.contextLength ?? null;
    if (knownLimit !== null && knownLimit > 0) {
      this.resolvedContextModels.set(sessionId, modelId);
      return knownLimit;
    }
    const catalogSeed = PROVIDER_CATALOG.api.fallbackModels.find((m) => m.modelId === modelId);
    if (catalogSeed?.contextWindowTokens) {
      this.resolvedContextModels.set(sessionId, modelId);
      return catalogSeed.contextWindowTokens;
    }
    return null;
  }

  private findModelEntry(models: readonly Record<string, unknown>[], modelId: string): Record<string, unknown> | null {
    const stripVariant = (id: string): string => {
      if (/^[A-Za-z]:[\\/]/.test(id)) return id;
      const idx = id.indexOf(":");
      return idx > 0 ? id.slice(0, idx).trim() : id;
    };
    const normTarget = modelId.trim().toLowerCase();
    const bareTarget = stripVariant(modelId).toLowerCase();
    return (
      models.find((entry) => entry["modelId"] === modelId) ??
      models.find((entry) => String(entry["modelId"] ?? "").trim().toLowerCase() === normTarget) ??
      models.find((entry) => stripVariant(String(entry["modelId"] ?? "")).toLowerCase() === bareTarget) ??
      null
    );
  }

  private resolveModelMeta(modelId: string, remoteModels: readonly Record<string, unknown>[] | null): FleetModelDetails | null {
    const known = extractKnownModelMeta(modelId);
    const matched = remoteModels ? this.findModelEntry(remoteModels, modelId) : null;
    if (!matched) return known;
    const out: FleetModelDetails = { ...(known ?? {}) };
    if (typeof matched["contextLimit"] === "number") out.contextLength = matched["contextLimit"];
    if (Array.isArray(matched["supportedReasoningEfforts"])) {
      out.supportedReasoningEfforts = matched["supportedReasoningEfforts"] as ReasoningEffort[];
    }
    if ("defaultReasoningEffort" in matched) {
      out.defaultReasoningEffort = (matched["defaultReasoningEffort"] as ReasoningEffort | null | undefined) ?? null;
    }
    if (typeof matched["supportsTools"] === "boolean") out.supportsTools = matched["supportsTools"];
    if (typeof matched["isConversational"] === "boolean") out.isConversational = matched["isConversational"];
    if (typeof matched["modelFamily"] === "string") out.modelFamily = matched["modelFamily"];
    if (Array.isArray(matched["capabilities"])) out.capabilities = matched["capabilities"] as string[];
    return out;
  }

  private async resolveContextWindowTokens(session: CanonicalSessionState, modelId: string): Promise<number> {
    const previousResolvedModel = this.resolvedContextModels.get(session.sessionId);
    const modelChanged = previousResolvedModel !== undefined && previousResolvedModel !== modelId;
    if (!modelChanged && session.contextWindowTokens !== null && session.contextWindowTokens > 0) {
      return session.contextWindowTokens;
    }
    if (this.config.brainFactory && !this.config.fetchImpl) {
      const known = extractKnownModelMeta(modelId)?.contextLength ?? null;
      if (known !== null && (modelChanged || session.contextWindowTokens == null)) {
        session.contextWindowTokens = known;
        this.resolvedContextModels.set(session.sessionId, modelId);
      }
      return session.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    }
    const models = await this.getRemoteModels();
    const matched = models ? this.findModelEntry(models, modelId) : null;
    const remoteLimit =
      typeof matched?.["contextLimit"] === "number" && Number.isFinite(matched["contextLimit"]) && matched["contextLimit"] > 0
        ? Math.trunc(matched["contextLimit"])
        : null;
    const limit = remoteLimit ?? extractKnownModelMeta(modelId)?.contextLength ?? null;
    if (limit !== null) {
      session.contextWindowTokens = limit;
    } else if (modelChanged) {
      session.contextWindowTokens = null;
    }
    this.resolvedContextModels.set(session.sessionId, modelId);
    return session.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  }

  get connection(): CommandConnection {
    return this.runtime;
  }

  async start(_clientVersion: string): Promise<AgentHostStartResult> {
    if (this.closed) {
      throw new Error("ApiAgentHost is closed.");
    }
    return {
      initializeResult: {
        serverInfo: {
          name: `api-${this.config.apiKind}`,
          version: "built-in",
        },
      },
      fingerprintWarning: null,
    };
  }

  async close(): Promise<ServeExit> {
    this.closed = true;
    return { code: 0, signal: null };
  }

  forgetSession(sessionId: string): void {
    this.histories.delete(sessionId);
    this.resolvedContextModels.delete(sessionId);
    this.ewmaTokenScale.delete(sessionId);
    this.sessionSlotOverrides.delete(sessionId);
    this.pendingForkRestores.delete(sessionId);
    this.lastRoundCertainty.delete(sessionId);
    this.lastCertaintyGate.delete(sessionId);
    this.sessionBootstrapCache.delete(sessionId);
    this.runtime.forgetSession(sessionId);
  }

  clearModelCache(): void {
    this.cachedRemoteModels = null;
  }

  private makeBrainFor(
    modelId: string,
    effort?: ReasoningEffort | null,
    modelMeta?: FleetModelDetails | null,
  ): BrainProvider {
    if (this.config.brainFactory) {
      return this.config.brainFactory(modelId);
    }
    const apiKey = this.config.resolveApiKey();
    const baseUrl = this.config.baseUrl;
    const local = this.config.local ?? isLocalOrTailscaleUrl(baseUrl);
    const meta = modelMeta ?? this.resolveModelMeta(modelId, this.cachedRemoteModels?.models ?? null);
    const supportsThinking = meta?.supportedReasoningEfforts ? meta.supportedReasoningEfforts.length > 0 : true;
    const clampedEffort: ReasoningEffort | null = !supportsThinking
      ? "none"
      : clampEffortForModel(effort, meta?.supportedReasoningEfforts);
    const enableThinking: boolean | null = !supportsThinking
      ? false
      : clampedEffort === "none"
        ? false
        : clampedEffort
          ? true
          : null;

    if (this.config.apiKind === "anthropic") {
      const inner = new AnthropicProvider({
        baseUrl,
        model: modelId,
        apiKey,
        local,
        enableThinking,
        reasoningEffort: clampedEffort,
        fetchImpl: this.config.fetchImpl,
        defaultMaxTokens: 4096,
      });
      return withToolFallback(inner, { key: `anthropic:${baseUrl}|${modelId}` });
    }

    if (this.config.apiKind === "google") {
      const inner = new GoogleGenAiProvider({
        baseUrl,
        model: modelId,
        apiKey,
        local,
        enableThinking,
        reasoningEffort: clampedEffort,
        fetchImpl: this.config.fetchImpl,
        defaultMaxTokens: 4096,
      });
      return withToolFallback(inner, { key: `google:${baseUrl}|${modelId}` });
    }

    const headers: Record<string, string> = {};
    if (/openrouter\.ai/i.test(baseUrl)) {
      headers["HTTP-Referer"] = "https://github.com/aleff-ferreira/ancilla";
      headers["X-Title"] = "Ancilla";
    }
    const localReasoningEffort = !supportsThinking
      ? null
      : clampedEffort ?? (modelId === "ancilla-inkling" ? "medium" : null);
    const inner = new OpenAiCompatibleProvider({
      baseUrl,
      model: modelId,
      apiKey,
      local,
      headers,
      enableThinking,
      localReasoningEffort,
      reasoningEffort: clampedEffort,
      preserveThinking: true,
      fetchImpl: this.config.fetchImpl,
    });
    return withToolFallback(inner, { key: `openai:${baseUrl}|${modelId}` });
  }

  private rebuildHistoryFromItems(session: CanonicalSessionState, excludeUserTurnId?: string): ChatMessage[] {
    const items = [...session.items.values()];
    let lastCompactionIdx = -1;
    let compactionSummary = "";
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i]!;
      if (
        it["kind"] === "compaction" &&
        it["outcome"] === "compacted" &&
        typeof it["text"] === "string" &&
        it["text"].trim() !== ""
      ) {
        lastCompactionIdx = i;
        compactionSummary = it["text"].trim();
        break;
      }
    }

    const tailHistory: ChatMessage[] = [];
    let pendingCalls: ToolCall[] = [];
    let pendingResults: Extract<ChatMessage, { role: "tool" }>[] = [];
    const flushToolGroup = (): void => {
      if (pendingCalls.length === 0) return;
      tailHistory.push({ role: "assistant", content: "", toolCalls: pendingCalls });
      tailHistory.push(...pendingResults);
      pendingCalls = [];
      pendingResults = [];
    };

    const startIdx = lastCompactionIdx >= 0 ? lastCompactionIdx + 1 : 0;
    for (let i = startIdx; i < items.length; i += 1) {
      const item = items[i]!;
      if (item["kind"] === "compaction") continue;
      if (item["kind"] === "toolCall") {
        const toolName = typeof item["tool"] === "string" ? item["tool"] : "";
        if (!toolName) continue;
        const callId = typeof item["itemId"] === "string" && item["itemId"] ? item["itemId"] : `call_${pendingCalls.length + 1}`;
        const rawArgs =
          typeof item["args"] === "string"
            ? item["args"]
            : item["args"] && typeof item["args"] === "object"
              ? JSON.stringify(item["args"])
              : "{}";
        const outText =
          typeof item["visibleOutput"] === "string" && item["visibleOutput"].length > 0
            ? item["visibleOutput"]
            : typeof item["failureReason"] === "string" && item["failureReason"].length > 0
              ? item["failureReason"]
              : "(completed)";
        pendingCalls.push({ id: callId, name: toolName, arguments: rawArgs });
        pendingResults.push({ role: "tool", toolCallId: callId, name: toolName, content: outText });
        continue;
      }

      flushToolGroup();

      if (item["kind"] === "userMessage") {
        if (excludeUserTurnId && item["turnId"] === excludeUserTurnId) continue;
        const content = Array.isArray(item["content"]) ? item["content"] : [];
        const texts: string[] = [];
        const images: ChatImage[] = [];
        for (const p of content) {
          if (typeof p !== "object" || p === null) continue;
          const rec = p as Record<string, unknown>;
          if (typeof rec["text"] === "string" && rec["text"].length > 0) {
            texts.push(rec["text"]);
          } else if (rec["type"] === "image" && typeof rec["base64Data"] === "string" && typeof rec["mediaType"] === "string") {
            images.push({ base64Data: rec["base64Data"], mediaType: rec["mediaType"] });
          }
        }
        if (texts.length === 0 && typeof item["text"] === "string") texts.push(item["text"]);
        const text = texts.join("\n");
        if (text || images.length > 0) {
          tailHistory.push({ role: "user", content: text, ...(images.length > 0 ? { images } : {}) });
        }
      } else if (item["kind"] === "agentMessage" && typeof item["text"] === "string" && item["text"].trim() !== "") {
        tailHistory.push({ role: "assistant", content: stripResidualThinkTags(item["text"]) });
      }
    }
    flushToolGroup();

    // Strip stale `<assistant-memory>` blocks from prior user turns to avoid O(N^2) prompt bloat.
    let lastUserIdx = -1;
    for (let i = tailHistory.length - 1; i >= 0; i -= 1) {
      if (tailHistory[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    for (let i = 0; i < tailHistory.length; i += 1) {
      const msg = tailHistory[i]!;
      if (msg.role === "user" && (excludeUserTurnId || i !== lastUserIdx)) {
        const cleaned = stripAssistantMemoryBlock(msg.content);
        if (cleaned !== msg.content) {
          tailHistory[i] = { ...msg, content: cleaned || "[User turn]" };
        }
      }
    }

    if (lastCompactionIdx >= 0 && compactionSummary) {
      if (tailHistory[0]?.role === "assistant") {
        return [{ role: "user", content: `[Compacted prior context]\n\n${compactionSummary}` }, ...tailHistory];
      }
      return [
        { role: "user", content: "[Compacted prior context]" },
        { role: "assistant", content: compactionSummary },
        ...tailHistory,
      ];
    }
    return tailHistory;
  }

  private enrichModelEntry(entry: Record<string, unknown>): Record<string, unknown> {
    const id = typeof entry["modelId"] === "string" ? entry["modelId"] : "";
    const meta = id ? extractKnownModelMeta(id) : null;
    if (!meta) return entry;
    const out: Record<string, unknown> = { ...entry };
    if (out["contextLimit"] === undefined && meta.contextLength !== undefined) {
      out["contextLimit"] = meta.contextLength;
      out["contextWindowTokens"] = meta.contextLength;
    }
    if (out["supportedReasoningEfforts"] === undefined && meta.supportedReasoningEfforts !== undefined) {
      out["supportedReasoningEfforts"] = [...meta.supportedReasoningEfforts];
    }
    if (out["defaultReasoningEffort"] === undefined && meta.defaultReasoningEffort !== undefined) {
      out["defaultReasoningEffort"] = meta.defaultReasoningEffort;
    }
    if (out["supportsTools"] === undefined && meta.supportsTools !== undefined) {
      out["supportsTools"] = meta.supportsTools;
    }
    if (out["isConversational"] === undefined && meta.isConversational !== undefined) {
      out["isConversational"] = meta.isConversational;
    }
    if (out["modelFamily"] === undefined && meta.modelFamily !== undefined) {
      out["modelFamily"] = meta.modelFamily;
    }
    if (out["capabilities"] === undefined && meta.capabilities !== undefined) {
      out["capabilities"] = meta.capabilities;
    }
    return out;
  }

  private async handleListModels(): Promise<{ models: Record<string, unknown>[]; source?: string } | null> {
    const models = new Map<string, Record<string, unknown>>();
    const defaultId = this.config.defaultModelId?.trim() || null;
    if (defaultId) {
      models.set(defaultId, {
        modelId: defaultId,
        displayLabel: defaultId,
        providerId: "api",
        isDefault: true,
      });
    }
    for (const custom of this.config.customModels ?? []) {
      const trimmed = custom.trim();
      if (trimmed && !models.has(trimmed)) {
        models.set(trimmed, {
          modelId: trimmed,
          displayLabel: trimmed,
          providerId: "api",
          isDefault: trimmed === defaultId,
        });
      }
    }

    const remote = await this.getRemoteModels();
    if (remote && remote.length > 0) {
      for (const item of remote) {
        const id = typeof item["modelId"] === "string" ? item["modelId"] : "";
        if (!id) continue;
        const existing = models.get(id);
        if (existing) {
          models.set(
            id,
            this.enrichModelEntry({
              ...item,
              ...existing,
              displayLabel:
                existing["displayLabel"] === id && typeof item["displayLabel"] === "string"
                  ? item["displayLabel"]
                  : existing["displayLabel"],
              isDefault: existing["isDefault"] === true,
            }),
          );
        } else {
          models.set(id, this.enrichModelEntry({ ...item, isDefault: id === defaultId }));
        }
      }
      const list = [...models.values()].map((m) => this.enrichModelEntry(m));
      if (list.length > 0 && !list.some((m) => m["isDefault"] === true)) {
        list[0]!["isDefault"] = true;
      }
      return { source: "providerCatalog", models: list };
    }

    if (models.size === 0) {
      for (const seed of PROVIDER_CATALOG.api.fallbackModels) {
        if (!models.has(seed.modelId)) {
          models.set(seed.modelId, { ...seed, providerId: "api", isDefault: seed.modelId === defaultId });
        }
      }
    }
    if (models.size === 0) {
      const fallback = defaultModelForKind(this.config.apiKind, this.config.baseUrl);
      models.set(fallback, { modelId: fallback, displayLabel: fallback, providerId: "api", isDefault: true });
    }
    const list = [...models.values()].map((m) => this.enrichModelEntry(m));
    if (list.length > 0 && !list.some((m) => m["isDefault"] === true)) {
      list[0]!["isDefault"] = true;
    }
    const hasCustom = Boolean(defaultId || (this.config.customModels && this.config.customModels.length > 0));
    return { source: hasCustom ? "providerCatalog" : "bundledCatalog", models: list };
  }

  private async getRemoteModels(): Promise<Record<string, unknown>[] | null> {
    if (this.cachedRemoteModels && Date.now() - this.cachedRemoteModels.fetchedAtMs < 5 * 60_000) {
      return this.cachedRemoteModels.models;
    }
    if (this.remoteInFlight) {
      return this.remoteInFlight;
    }
    const task = this.fetchRemoteModels().finally(() => {
      this.remoteInFlight = null;
    });
    this.remoteInFlight = task;
    return task;
  }

  private async fetchRemoteModels(): Promise<Record<string, unknown>[] | null> {
    if (this.closed) {
      return null;
    }
    const apiKey = this.config.resolveApiKey();
    const baseUrl = this.config.baseUrl.replace(/\/+$/, "");
    const local = this.config.local ?? isLocalOrTailscaleUrl(baseUrl);
    if (!apiKey && !local) {
      return null;
    }
    const fetchFn = this.config.fetchImpl ?? fetch;
    const asRec = (val: unknown): Record<string, unknown> | null =>
      typeof val === "object" && val !== null && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
    const strVal = (val: unknown): string | null => (typeof val === "string" && val.trim().length > 0 ? val.trim() : null);
    const numVal = (val: unknown): number | null => (typeof val === "number" && Number.isFinite(val) ? val : null);

    try {
      if (this.config.apiKind === "anthropic") {
        const url = /\/v1$/i.test(baseUrl) ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
        const headers: Record<string, string> = {
          accept: "application/json",
          "anthropic-version": "2023-06-01",
          ...(apiKey ? { "x-api-key": apiKey } : {}),
        };
        const res = await fetchFn(url, { method: "GET", headers, signal: AbortSignal.timeout(5_000) });
        if (!res.ok) return null;
        const body = asRec(await res.json());
        const data = Array.isArray(body?.["data"]) ? body["data"] : null;
        if (!data) return null;
        const out: Record<string, unknown>[] = [];
        for (const item of data) {
          const m = asRec(item);
          const id = strVal(m?.["id"]);
          if (!m || !id) continue;
          out.push({
            modelId: id,
            displayLabel: strVal(m["display_name"]) ?? id,
            description: "",
            providerId: "api",
          });
        }
        if (out.length > 0) {
          this.cachedRemoteModels = { models: out, fetchedAtMs: Date.now() };
          return out;
        }
        return null;
      }

      if (this.config.apiKind === "google") {
        const url = /\/v1beta$/i.test(baseUrl) ? `${baseUrl}/models` : `${baseUrl}/v1beta/models`;
        const headers: Record<string, string> = {
          accept: "application/json",
          ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
        };
        const res = await fetchFn(url, { method: "GET", headers, signal: AbortSignal.timeout(5_000) });
        if (!res.ok) return null;
        const body = asRec(await res.json());
        const items = Array.isArray(body?.["models"]) ? body["models"] : null;
        if (!items) return null;
        const out: Record<string, unknown>[] = [];
        for (const item of items) {
          const m = asRec(item);
          const rawName = strVal(m?.["name"]);
          if (!m || !rawName) continue;
          const methods = Array.isArray(m["supportedGenerationMethods"]) ? m["supportedGenerationMethods"] : null;
          if (methods && !methods.includes("generateContent")) continue;
          const id = rawName.replace(/^models\//i, "");
          const contextLimit = numVal(m["inputTokenLimit"]);
          const outputLimit = numVal(m["outputTokenLimit"]);
          out.push({
            modelId: id,
            displayLabel: strVal(m["displayName"]) ?? id,
            description: strVal(m["description"]) ?? "",
            providerId: "api",
            ...(contextLimit !== null ? { contextLimit, contextWindowTokens: contextLimit } : {}),
            ...(outputLimit !== null ? { outputLimit } : {}),
          });
        }
        if (out.length > 0) {
          this.cachedRemoteModels = { models: out, fetchedAtMs: Date.now() };
          return out;
        }
        return null;
      }

      // OpenAI-compatible (OpenAI, OpenRouter, Venice, Ollama, LM Studio, vLLM)
      const headers: Record<string, string> = {
        accept: "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      };
      const candidateUrls = [`${baseUrl}/models`];
      if (!/\/v\d+[a-z0-9-]*$/i.test(baseUrl)) {
        candidateUrls.push(`${baseUrl}/v1/models`);
      }
      if (local && !/\/v1$/i.test(baseUrl)) {
        candidateUrls.push(`${baseUrl}/api/tags`);
      }
      const nonChatPattern =
        /^(whisper|tts-|dall-e|gpt-image|text-embedding|embedding-|omni-moderation|text-moderation|babbage-|davinci-|canary-)/i;
      for (const url of candidateUrls) {
        const res = await fetchFn(url, { method: "GET", headers, signal: AbortSignal.timeout(5_000) }).catch(() => null);
        if (!res || !res.ok) continue;
        const body = asRec(await res.json().catch(() => null));
        const items = Array.isArray(body?.["data"])
          ? body["data"]
          : Array.isArray(body?.["models"])
            ? body["models"]
            : null;
        if (!items) continue;
        const parsedMeta = Array.isArray(body?.["data"])
          ? extractModelMetadataFromOpenAiPayload(JSON.stringify({ data: items }))
          : null;
        const out: Record<string, unknown>[] = [];
        for (const item of items) {
          const m = asRec(item);
          const id = strVal(m?.["id"]) ?? strVal(m?.["name"]);
          if (!m || !id || nonChatPattern.test(id)) continue;
          const topProvider = asRec(m["top_provider"]);
          const loadSettings = asRec(m["load_settings"]);
          const metaDetail = parsedMeta?.modelDetails[id];
          const contextLimit =
            numVal(m["context_length"]) ??
            numVal(topProvider?.["context_length"]) ??
            numVal(m["contextWindow"]) ??
            numVal(m["max_model_len"]) ??
            numVal(m["n_ctx"]) ??
            numVal(loadSettings?.["max_seq_length"]) ??
            metaDetail?.contextLength ??
            null;
          const outputLimit =
            numVal(topProvider?.["max_completion_tokens"]) ?? numVal(m["max_output_tokens"]);
          out.push({
            modelId: id,
            displayLabel: strVal(m["name"]) ?? strVal(m["display_name"]) ?? metaDetail?.displayName ?? id,
            description: strVal(m["description"]) ?? metaDetail?.description ?? "",
            providerId: "api",
            ...(contextLimit !== null ? { contextLimit, contextWindowTokens: contextLimit } : {}),
            ...(outputLimit !== null ? { outputLimit } : {}),
            ...(metaDetail?.capabilities ? { capabilities: metaDetail.capabilities } : {}),
            ...(metaDetail?.ready !== undefined ? { ready: metaDetail.ready } : {}),
            ...(metaDetail?.supportedReasoningEfforts !== undefined
              ? { supportedReasoningEfforts: metaDetail.supportedReasoningEfforts }
              : {}),
            ...(metaDetail?.defaultReasoningEffort !== undefined
              ? { defaultReasoningEffort: metaDetail.defaultReasoningEffort }
              : {}),
            ...(metaDetail?.supportsTools !== undefined ? { supportsTools: metaDetail.supportsTools } : {}),
            ...(metaDetail?.isConversational !== undefined ? { isConversational: metaDetail.isConversational } : {}),
            ...(metaDetail?.modelFamily !== undefined ? { modelFamily: metaDetail.modelFamily } : {}),
          });
        }
        if (out.length > 0) {
          this.cachedRemoteModels = { models: out, fetchedAtMs: Date.now() };
          return out;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  private deterministicSlotForSession(sessionId: string, slotCount = 2): number {
    let hash = 2166136261;
    for (let i = 0; i < sessionId.length; i += 1) {
      hash ^= sessionId.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) % Math.max(1, slotCount);
  }

  private slotForSession(sessionId: string, slotCount = 2): number {
    const count = Math.max(1, slotCount);
    const override = this.sessionSlotOverrides.get(sessionId);
    if (override !== undefined) {
      return ((override % count) + count) % count;
    }
    return this.deterministicSlotForSession(sessionId, count);
  }

  private async handleForkSession(
    source: CanonicalSessionState,
    newSessionId: string,
  ): Promise<{ externalSessionId?: string | null }> {
    const existing = this.histories.get(source.sessionId) ?? this.rebuildHistoryFromItems(source);
    this.histories.set(newSessionId, existing.map((m) => ({ ...m })));
    const resolvedModel = this.resolvedContextModels.get(source.sessionId);
    if (resolvedModel) {
      this.resolvedContextModels.set(newSessionId, resolvedModel);
    }
    const targetModel = resolvedModel ?? source.modelId ?? this.config.defaultModelId ?? null;
    // Best-effort KV-cache checkpoint on local Ancilla mesh / llama.cpp backends for zero-prefill branching.
    if (
      targetModel &&
      this.config.apiKind === "openai" &&
      !this.config.brainFactory &&
      (this.config.local ?? isLocalOrTailscaleUrl(this.config.baseUrl))
    ) {
      const rawBase = this.config.baseUrl.replace(/\/+$/, "");
      if (/\/api\/mesh\/v1$/i.test(rawBase)) {
        const slotCount = this.liveSlotCounts.get(targetModel) ?? 2;
        const sourceSlot = this.slotForSession(source.sessionId, slotCount);
        // Place the forked branch onto a distinct KV slot when parallel slots >= 2 so both parent
        // and fork stay warm in VRAM simultaneously without evicting each other's prefix cache.
        if (slotCount >= 2 && this.slotForSession(newSessionId, slotCount) === sourceSlot) {
          const offset = 1 + (this.forkSlotCursor % (slotCount - 1));
          this.forkSlotCursor += 1;
          this.sessionSlotOverrides.set(newSessionId, (sourceSlot + offset) % slotCount);
        }
        const safeName = `fork_${newSessionId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64)}.bin`;
        const apiKey = this.config.resolveApiKey();
        const doFetch = this.config.fetchImpl ?? fetch;
        try {
          const saveRes = await doFetch(
            `${rawBase}/slots/${sourceSlot}?action=save&model=${encodeURIComponent(targetModel)}`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
              },
              body: JSON.stringify({ filename: safeName }),
              signal: AbortSignal.timeout(3000),
            },
          );
          if (saveRes.ok) {
            this.pendingForkRestores.set(newSessionId, { filename: safeName, modelId: targetModel });
          }
        } catch {
          /* best-effort KV checkpoint save */
        }
      }
    }
    return { externalSessionId: newSessionId };
  }

  private async compactHistory(
    session: CanonicalSessionState,
    history: ChatMessage[],
    options: {
      trigger: "auto" | "manual";
      turnId?: string | null;
      keepTail: number;
      emergency?: boolean;
      forMidTurnContinuation?: boolean;
      systemPrompt?: string;
      tools?: readonly ToolSpec[];
      windowTokens?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ history: ChatMessage[]; outcome: "compacted" | "noop" | "failed"; reason: string | null; tokensBefore: number; tokensAfter: number }> {
    const sys = options.systemPrompt ?? "";
    const tools = options.tools ?? [];
    const tokensBefore = estimateConversationTokens(sys, tools, history);
    const winTokens = options.windowTokens ?? session.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;

    if (options.trigger === "manual" && (history.length < 2 || (history.length <= 2 && estimateHistoryTokens(history) < 200))) {
      const reason = "Not enough conversation history to compact yet.";
      const compactItemId = this.runtime.startCompaction(session, {
        turnId: options.turnId,
        trigger: options.trigger,
        tokensBefore,
      });
      this.runtime.completeCompaction(session, compactItemId, {
        turnId: options.turnId,
        trigger: options.trigger,
        outcome: "noop",
        tokensBefore,
        tokensAfter: tokensBefore,
        reason,
      });
      return { history, outcome: "noop", reason, tokensBefore, tokensAfter: tokensBefore };
    }

    const split = findSafeCompactionSplit(history, options.keepTail, Boolean(options.emergency));
    if (!split || split.prefix.length === 0) {
      const reason = "Not enough conversation history to compact yet.";
      return { history, outcome: "noop", reason, tokensBefore, tokensAfter: tokensBefore };
    }

    const compactItemId = this.runtime.startCompaction(session, {
      turnId: options.turnId,
      trigger: options.trigger,
      tokensBefore,
    });

    try {
      const { prefix, tail } = split;
      const project = this.config.projectForSession?.(session.sessionId) ?? session.workspaceRoot;
      const customPacket = this.config.workingMemoryCompactor?.(session, prefix, project) ?? null;
      const structured =
        customPacket ??
        renderWorkingMemoryPacket(
          projectWorkingMemoryPacket({
            sessionId: session.sessionId,
            project,
            providerId: "api",
            reason: options.trigger === "auto" ? "compaction_75pct" : "manual",
            messages: prefix
              .filter((m) => m.role === "user" || m.role === "assistant" || m.role === "tool")
              .map((m) => ({
                role: m.role as "user" | "assistant" | "tool",
                text:
                  m.role === "assistant" && m.toolCalls?.length
                    ? [m.content, ...m.toolCalls.map((tc) => `${tc.name}(${tc.arguments.slice(0, 120)})`)].filter(Boolean).join("\n")
                    : m.content,
              })),
          }),
        );

      let summary = "";
      const prefixTokens = estimateHistoryTokens(prefix);
      const summarizerSysPrompt =
        "Summarize the active objective, pinned constraints, verified file paths, command results, modified files, and key decisions concisely so work can continue seamlessly. Do not call tools or output JSON tool calls.";
      const summarizerUserPrompt =
        "Write a concise, factual continuation summary covering key findings, verified facts, and next steps. Do not invoke any tools.";
      if (prefixTokens >= 120) {
        const modelId = session.modelId ?? this.config.defaultModelId ?? defaultModelForKind(this.config.apiKind, this.config.baseUrl);
        const summaryBrain = this.makeBrainFor(modelId, "none");
        const maxSummaryTokens = Math.min(1200, Math.max(384, Math.floor(winTokens * 0.12)));
        const promptOverheadTokens =
          estimateMessageTokens({ role: "system", content: summarizerSysPrompt }) +
          estimateMessageTokens({ role: "user", content: summarizerUserPrompt });
        const prefixBudget = Math.max(
          256,
          Math.min(Math.floor(winTokens * 0.55), winTokens - maxSummaryTokens - promptOverheadTokens - 256),
        );
        const preparedPrefix = preparePrefixForSummarizer(prefix, prefixBudget);
        try {
          for await (const ev of summaryBrain.stream({
            messages: [
              { role: "system", content: summarizerSysPrompt },
              ...preparedPrefix,
              { role: "user", content: summarizerUserPrompt },
            ],
            tools: [],
            enableThinking: false,
            signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
            maxTokens: maxSummaryTokens,
            temperature: 0.2,
          })) {
            if (ev.type === "text") summary += ev.delta;
          }
        } catch {
          /* deterministic WorkingMemoryPacket below preserves constraints, files, and verifiers */
        }
      }

      const cleanSummary = stripResidualThinkTags(summary).trim();
      let packet = cleanSummary
        ? `${structured}\n\nSummary:\n${cleanSummary}`
        : structured;
      if (!packet) {
        const lines = prefix
          .filter((m) => m.content.trim().length > 0)
          .slice(-12)
          .map((m) => `[${m.role}] ${m.content.replace(/\s+/g, " ").slice(0, 320)}`);
        packet = lines.join("\n") || "[Compacted prior session state]";
      }

      const buildCompacted = (pkt: string): ChatMessage[] => {
        if (tail.length === 0) {
          return options.forMidTurnContinuation
            ? [
                { role: "user", content: `[Compacted prior context]\n\n${pkt}` },
                { role: "assistant", content: "Understood. Continuing with the compacted working context." },
                { role: "user", content: "Continue the task from the compacted context above without repeating already-completed work." },
              ]
            : [
                { role: "user", content: "[Compacted prior context]" },
                { role: "assistant", content: pkt },
              ];
        }
        if (tail[0]?.role === "assistant") {
          return [{ role: "user", content: `[Compacted prior context]\n\n${pkt}` }, ...tail];
        }
        return [
          { role: "user", content: "[Compacted prior context]" },
          { role: "assistant", content: pkt },
          ...tail,
        ];
      };

      const sysToolsTokens = estimateConversationTokens(sys, tools, []);
      const tailTokens = estimateHistoryTokens(tail);
      const compactTrigger = computeHarnessBudget(winTokens, { thinkingEnabled: false }).compactTriggerTokens;
      const maxAllowedHistoryTokens = Math.max(32, tokensBefore - sysToolsTokens - 1);
      const maxPacketChars = Math.max(
        120,
        Math.min(
          Math.floor(winTokens * 0.28 * 3.4),
          Math.floor(Math.max(32, maxAllowedHistoryTokens - tailTokens - 48) * 3.4),
        ),
      );
      if (packet.length > maxPacketChars) {
        packet =
          maxPacketChars >= 400
            ? truncateToolOutput(packet, maxPacketChars, "file", "packet compacted")
            : packet.slice(0, maxPacketChars);
      }

      let compacted = buildCompacted(packet);
      let tokensAfter = estimateConversationTokens(sys, tools, compacted);
      for (let trimAttempt = 0; trimAttempt < 4 && (tokensAfter >= tokensBefore || (tokensAfter >= compactTrigger && packet.length > 160)); trimAttempt += 1) {
        const nextCap = Math.max(80, Math.floor(packet.length * 0.55));
        if (nextCap >= packet.length) break;
        packet =
          nextCap >= 400
            ? truncateToolOutput(packet, nextCap, "file", "packet compacted")
            : packet.slice(0, nextCap);
        compacted = buildCompacted(packet);
        tokensAfter = estimateConversationTokens(sys, tools, compacted);
      }

      if (tokensAfter >= tokensBefore && tail.length === 0) {
        const singleCap = Math.max(32, Math.floor(Math.max(16, tokensBefore - sysToolsTokens - 12) * 3.4) - 24);
        const compactPkt = packet.slice(0, Math.min(packet.length, singleCap));
        const singleCompacted: ChatMessage[] = [
          { role: "user", content: compactPkt ? `[Compacted] ${compactPkt}\nContinue.` : "[Compacted] Continue." },
        ];
        const singleTokens = estimateConversationTokens(sys, tools, singleCompacted);
        if (singleTokens < tokensBefore) {
          compacted = singleCompacted;
          tokensAfter = singleTokens;
          packet = compactPkt || "[Compacted]";
        }
      }

      if (tokensAfter >= tokensBefore) {
        const reason = "Compaction would not reduce context size; keeping existing history.";
        this.runtime.completeCompaction(session, compactItemId, {
          turnId: options.turnId,
          trigger: options.trigger,
          outcome: "noop",
          tokensBefore,
          tokensAfter: tokensBefore,
          reason,
        });
        return { history, outcome: "noop", reason, tokensBefore, tokensAfter: tokensBefore };
      }

      this.histories.set(session.sessionId, compacted);
      this.runtime.completeCompaction(session, compactItemId, {
        turnId: options.turnId,
        trigger: options.trigger,
        outcome: "compacted",
        tokensBefore,
        tokensAfter,
        summaryText: packet,
      });
      return { history: compacted, outcome: "compacted", reason: null, tokensBefore, tokensAfter };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.runtime.completeCompaction(session, compactItemId, {
        turnId: options.turnId,
        trigger: options.trigger,
        outcome: "failed",
        tokensBefore,
        reason,
      });
      return { history, outcome: "failed", reason, tokensBefore, tokensAfter: tokensBefore };
    }
  }

  private async handleCompactSession(session: CanonicalSessionState): Promise<unknown> {
    const history = this.histories.get(session.sessionId) ?? this.rebuildHistoryFromItems(session);
    const result = await this.compactHistory(session, history, {
      trigger: "manual",
      keepTail: 0,
      windowTokens: session.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
    });
    return {
      ok: result.outcome !== "failed",
      outcome: result.outcome,
      status: result.outcome,
      reason: result.reason,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
    };
  }

  private async countTokensExact(
    modelId: string,
    messages: readonly ChatMessage[],
    signal: AbortSignal,
  ): Promise<number | null> {
    if (this.config.apiKind !== "openai") return null;
    if (this.config.brainFactory && !this.config.fetchImpl) return null;
    const rawBase = this.config.baseUrl.replace(/\/+$/, "");
    const v1Base = /\/v\d+[a-z0-9-]*$/i.test(rawBase) ? rawBase : `${rawBase}/v1`;
    const cacheKey = `${v1Base}|${modelId}`;
    if (this.countTokensUnsupported.has(cacheKey)) return null;
    const fetchFn = this.config.fetchImpl ?? fetch;
    const apiKey = this.config.resolveApiKey();
    try {
      const wireMsgs = messages.map((m) => ({
        role: m.role,
        content: m.content,
      }));
      const resp = await fetchFn(`${v1Base}/chat/count_tokens`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model: modelId, messages: wireMsgs }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_500)]),
      });
      const ct = resp.headers?.get?.("content-type") ?? "";
      if (!resp.ok || (ct && !/json/i.test(ct))) {
        if (resp.status === 404 || resp.status === 400 || resp.status === 405 || resp.status === 501 || (ct && !/json/i.test(ct))) {
          this.countTokensUnsupported.add(cacheKey);
        }
        return null;
      }
      const data = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
      const rawCount = data?.["count"] ?? data?.["tokens"] ?? data?.["total_tokens"] ?? data?.["input_tokens"];
      return typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : null;
    } catch {
      return null;
    }
  }

  private async ensureContextBudgetBeforeRound(params: {
    session: CanonicalSessionState;
    modelId: string;
    turnId: string;
    history: ChatMessage[];
    systemPrompt: string;
    activeTools: readonly ToolSpec[];
    windowTokens: number;
    budget: HarnessBudget;
    measuredEstimate: number;
    autoCompactionsThisTurn: number;
    signal: AbortSignal;
  }): Promise<{
    history: ChatMessage[];
    effectiveTokens: number;
    compacted: boolean;
    pruned: boolean;
    savedTokens: number;
    adjustedMeasured: number;
  }> {
    let history = params.history;
    const ewmaScale = this.ewmaTokenScale.get(params.session.sessionId) ?? 1.0;
    const rawEstimate = estimateConversationTokens(params.systemPrompt, params.activeTools, history);
    const calibratedEstimate = Math.ceil(rawEstimate * ewmaScale);
    let adjustedMeasured = params.measuredEstimate;
    let effectiveTokens = Math.max(rawEstimate, calibratedEstimate, adjustedMeasured);
    let pruned = false;
    let compacted = false;
    let savedTokens = 0;

    if (effectiveTokens >= params.budget.pruneTriggerTokens) {
      const targetSavedTokens = Math.max(1, effectiveTokens - params.budget.pruneTargetTokens);
      const pruneRes = pruneStaleToolResults(history, {
        keepRecentToolMessages: params.budget.keepRecentToolMessages,
        minChars: params.budget.pruneMinToolChars,
        targetSavedTokens,
      });
      if (pruneRes.prunedCount > 0) {
        history = pruneRes.history;
        this.histories.set(params.session.sessionId, history);
        pruned = true;
        savedTokens = pruneRes.savedTokens;
        adjustedMeasured = adjustedMeasured > 0 ? Math.max(0, adjustedMeasured - pruneRes.savedTokens) : 0;
        const postPruneRaw = estimateConversationTokens(params.systemPrompt, params.activeTools, history);
        const postPruneCalibrated = Math.ceil(postPruneRaw * ewmaScale);
        effectiveTokens = Math.max(postPruneRaw, postPruneCalibrated, adjustedMeasured);
      }
    }

    const isLocalEndpoint = this.config.local ?? isLocalOrTailscaleUrl(this.config.baseUrl);
    if (isLocalEndpoint && effectiveTokens >= Math.floor(params.budget.compactTriggerTokens * 0.9)) {
      const exactMsgTokens = await this.countTokensExact(
        params.modelId,
        [{ role: "system", content: params.systemPrompt }, ...history],
        params.signal,
      );
      if (exactMsgTokens !== null) {
        const toolSchemaTokens = estimateConversationTokens("", params.activeTools, []);
        effectiveTokens = Math.max(effectiveTokens, exactMsgTokens + toolSchemaTokens);
      }
    }

    if (effectiveTokens >= params.budget.compactTriggerTokens && params.autoCompactionsThisTurn < MAX_COMPACTIONS_PER_TURN) {
      const compactRes = await this.compactHistory(params.session, history, {
        trigger: "auto",
        turnId: params.turnId,
        keepTail: params.budget.keepRecentToolMessages,
        emergency: false,
        forMidTurnContinuation: true,
        systemPrompt: params.systemPrompt,
        tools: params.activeTools,
        windowTokens: params.windowTokens,
        signal: params.signal,
      });
      if (compactRes.outcome === "compacted") {
        history = compactRes.history;
        compacted = true;
        effectiveTokens = compactRes.tokensAfter;
        adjustedMeasured = 0;
      }
    }

    return { history, effectiveTokens, compacted, pruned, savedTokens, adjustedMeasured };
  }

  getLastRoundCertainty(sessionId: string): TokenCertaintyMetrics | null {
    return this.lastRoundCertainty.get(sessionId) ?? null;
  }

  getLastCertaintyGate(sessionId: string): CertaintyGateDecision | null {
    return this.lastCertaintyGate.get(sessionId) ?? null;
  }

  private async streamSingleModelRound(params: {
    brain: BrainProvider;
    modelId: string;
    session: CanonicalSessionState;
    turnId: string;
    messages: ChatMessage[];
    tools: readonly ToolSpec[];
    knownTools: ReadonlySet<string>;
    maxTokens: number;
    signal: AbortSignal;
    temperature?: number;
    enableThinking?: boolean | null;
    preserveThinking?: boolean;
    continueFinalMessage?: boolean;
    idSlot?: number;
    cachePrompt?: boolean;
    logprobs?: boolean;
    topLogprobs?: number;
  }): Promise<{
    assistantText: string;
    reasoningContent: string;
    toolCalls: ToolCall[];
    roundIn: number;
    roundOut: number;
    roundCached: number;
    roundReasoning: number;
    sawUsage: boolean;
    doneReason: "stop" | "tool" | "length";
    overflowError: string | null;
    certainty: TokenCertaintyMetrics | null;
  }> {
    let reasoningItemId: string | null = null;
    let msgItemId: string | null = null;
    let assistantText = "";
    let reasoningContent = "";
    const toolCalls: ToolCall[] = [];
    const answerLogprobs: BrainTokenLogprob[] = [];
    const thoughtLogprobs: BrainTokenLogprob[] = [];
    let pendingLogprobs: BrainTokenLogprob[] = [];
    const pushBoundedLogprobs = (target: BrainTokenLogprob[], tokens: readonly BrainTokenLogprob[]) => {
      for (const tok of tokens) {
        target.push(tok);
      }
      // Keep a bounded trailing window so long generations do not grow memory unboundedly.
      if (target.length > 2048) {
        target.splice(0, target.length - 1024);
      }
    };
    const flushPendingLogprobs = (target: BrainTokenLogprob[]) => {
      if (pendingLogprobs.length === 0) return;
      pushBoundedLogprobs(target, pendingLogprobs);
      pendingLogprobs = [];
    };
    let roundIn = 0;
    let roundOut = 0;
    let roundCached = 0;
    let roundReasoning = 0;
    let sawUsage = false;
    let doneReason: "stop" | "tool" | "length" = "stop";
    const roundStartedAt = Date.now();

    for await (const ev of params.brain.stream({
      messages: params.messages,
      tools: [...params.tools],
      signal: params.signal,
      maxTokens: params.maxTokens,
      ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
      ...(params.enableThinking !== undefined ? { enableThinking: params.enableThinking } : {}),
      ...(params.preserveThinking !== undefined ? { preserveThinking: params.preserveThinking } : {}),
      ...(params.continueFinalMessage !== undefined ? { continueFinalMessage: params.continueFinalMessage } : {}),
      ...(params.idSlot !== undefined ? { idSlot: params.idSlot } : {}),
      ...(params.cachePrompt !== undefined ? { cachePrompt: params.cachePrompt } : {}),
      ...(params.logprobs ? { logprobs: true } : {}),
      ...(params.topLogprobs !== undefined ? { topLogprobs: params.topLogprobs } : {}),
    })) {
      if (ev.type === "thought") {
        flushPendingLogprobs(thoughtLogprobs);
        reasoningContent += ev.delta;
        if (!reasoningItemId) {
          reasoningItemId = this.runtime.startReasoning(params.session, params.turnId);
        }
        this.runtime.deltaReasoning(params.session, params.turnId, reasoningItemId, ev.delta);
      } else if (ev.type === "text") {
        flushPendingLogprobs(answerLogprobs);
        if (reasoningItemId) {
          this.runtime.completeReasoning(params.session, params.turnId, reasoningItemId);
          reasoningItemId = null;
        }
        assistantText += ev.delta;
        if (!msgItemId) {
          msgItemId = this.runtime.startAgentMessage(params.session, params.turnId);
        }
        this.runtime.deltaAgentMessage(params.session, params.turnId, msgItemId, ev.delta);
      } else if (ev.type === "tool") {
        flushPendingLogprobs(reasoningItemId ? thoughtLogprobs : answerLogprobs);
        if (reasoningItemId) {
          this.runtime.completeReasoning(params.session, params.turnId, reasoningItemId);
          reasoningItemId = null;
        }
        toolCalls.push(ev.call);
      } else if (ev.type === "logprobs") {
        if (pendingLogprobs.length > 0) {
          flushPendingLogprobs(reasoningItemId ? thoughtLogprobs : answerLogprobs);
        }
        for (const tok of ev.tokens) {
          pendingLogprobs.push(tok);
        }
      } else if (ev.type === "usage") {
        roundIn = ev.inputTokens;
        roundOut = ev.outputTokens;
        roundCached = ev.cachedTokens ?? 0;
        roundReasoning = ev.reasoningTokens ?? 0;
        sawUsage = true;
      } else if (ev.type === "runtime_meta") {
        if (typeof ev.contextLength === "number" && Number.isFinite(ev.contextLength) && ev.contextLength > 0) {
          const liveCtx = Math.trunc(ev.contextLength);
          if (params.session.contextWindowTokens !== liveCtx) {
            params.session.contextWindowTokens = liveCtx;
            this.runtime.emitContextUsage(params.session, params.session.lastUsedTokens);
          }
        }
        if (typeof ev.parallelSlots === "number" && Number.isFinite(ev.parallelSlots) && ev.parallelSlots > 0) {
          this.liveSlotCounts.set(params.modelId, Math.trunc(ev.parallelSlots));
        }
      } else if (ev.type === "done") {
        doneReason = ev.reason;
      } else if (ev.type === "error") {
        flushPendingLogprobs(reasoningItemId ? thoughtLogprobs : answerLogprobs);
        if (reasoningItemId) {
          this.runtime.completeReasoning(params.session, params.turnId, reasoningItemId);
          reasoningItemId = null;
        }
        if (msgItemId) {
          this.runtime.completeAgentMessage(params.session, params.turnId, msgItemId, assistantText);
          msgItemId = null;
        }
        if (ev.code === "context-overflow") {
          return {
            assistantText,
            reasoningContent,
            toolCalls,
            roundIn,
            roundOut,
            roundCached,
            roundReasoning,
            sawUsage,
            doneReason,
            overflowError: ev.message,
            certainty: computeTokenCertainty(answerLogprobs.length > 0 ? answerLogprobs : thoughtLogprobs),
          };
        }
        throw new Error(ev.message);
      }
    }

    flushPendingLogprobs(reasoningItemId ? thoughtLogprobs : answerLogprobs);
    if (reasoningItemId) {
      this.runtime.completeReasoning(params.session, params.turnId, reasoningItemId);
      reasoningItemId = null;
    }

    let visibleText = assistantText;
    if (toolCalls.length > 0 && visibleText.includes("<tool_call>")) {
      visibleText = extractInlineToolCalls(visibleText, params.knownTools).cleanedText;
    }
    if (msgItemId) {
      this.runtime.completeAgentMessage(params.session, params.turnId, msgItemId, visibleText);
      msgItemId = null;
    }

    if (sawUsage && (roundIn > 0 || roundOut > 0)) {
      const clampedCached = Math.min(roundIn, roundCached);
      const uncachedInput = Math.max(0, roundIn - clampedCached);
      this.runtime.recordTokenUsage(params.session, params.turnId, {
        modelId: params.modelId,
        inputTokens: uncachedInput,
        outputTokens: roundOut,
        ...(clampedCached > 0 ? { cachedTokens: clampedCached, cacheReadTokens: clampedCached } : {}),
        ...(roundReasoning > 0 ? { reasoningTokens: roundReasoning } : {}),
        durationMs: Date.now() - roundStartedAt,
        contextWindowTokens: params.session.contextWindowTokens,
      });
    }

    // Score visible answer tokens separately from exploratory <think> tokens so reasoning
    // brainstorming neither false-triggers verification nor dilutes an uncertain final reply.
    const scoredLogprobs = answerLogprobs.length > 0 ? answerLogprobs : thoughtLogprobs;
    const certainty = computeTokenCertainty(scoredLogprobs);
    if (certainty) {
      this.lastRoundCertainty.set(params.session.sessionId, certainty);
    }

    return {
      assistantText: stripResidualThinkTags(visibleText),
      reasoningContent,
      toolCalls,
      roundIn,
      roundOut,
      roundCached,
      roundReasoning,
      sawUsage,
      doneReason,
      overflowError: null,
      certainty,
    };
  }

  private async getRepoBootstrapContext(sessionId: string, workspaceRoot: string): Promise<string> {
    const cached = this.sessionBootstrapCache.get(sessionId);
    if (cached !== undefined) return cached;
    if (!workspaceRoot || !workspaceRoot.trim()) {
      this.sessionBootstrapCache.set(sessionId, "");
      return "";
    }
    const parts: string[] = [];
    try {
      const listing = await listFolder(workspaceRoot, workspaceRoot, ".");
      const entries = listing.entries
        .slice(0, 40)
        .map((e) => (e.kind === "dir" ? `${e.path}/` : e.path));
      if (entries.length > 0) {
        parts.push(`Top-level entries: ${entries.join(", ")}${listing.entries.length > 40 ? ", ..." : ""}`);
      }
    } catch {
      /* ignore */
    }
    for (const manifest of ["package.json", "pyproject.toml", "Cargo.toml"]) {
      try {
        const file = await readProjectFile(workspaceRoot, workspaceRoot, manifest);
        if (file.content) {
          if (manifest === "package.json") {
            const parsed = JSON.parse(file.content) as { name?: unknown; scripts?: Record<string, unknown> };
            const scripts = parsed.scripts ? Object.keys(parsed.scripts).slice(0, 12).join(", ") : "";
            parts.push(`package.json: name=${String(parsed.name ?? "")}${scripts ? ` scripts=[${scripts}]` : ""}`);
          } else {
            parts.push(`${manifest}:\n${file.content.slice(0, 400)}`);
          }
          break;
        }
      } catch {
        /* ignore */
      }
    }
    try {
      const agents = await readProjectFile(workspaceRoot, workspaceRoot, "AGENTS.md");
      if (agents.content) {
        parts.push(`AGENTS.md:\n${agents.content.slice(0, 900)}`);
      }
    } catch {
      /* ignore */
    }
    const summary = parts.join("\n").slice(0, 2_000);
    this.sessionBootstrapCache.set(sessionId, summary);
    return summary;
  }

  private async handleRunTurn(ctx: CanonicalTurnContext): Promise<void> {
    const { session, turnId, prompt, images, signal } = ctx;
    if (!this.config.brainFactory) {
      const configuredKey = this.config.resolveApiKey();
      const isLocalEndpoint = this.config.local ?? isLocalOrTailscaleUrl(this.config.baseUrl);
      if (!configuredKey && !isLocalEndpoint) {
        throw new Error(
          `No API key is saved for "${this.config.accountName ?? "Direct API"}". Open Settings -> Providers -> Edit to save your API key.`,
        );
      }
    }
    const modelId = session.modelId ?? this.config.defaultModelId ?? defaultModelForKind(this.config.apiKind, this.config.baseUrl);
    await this.resolveContextWindowTokens(session, modelId);

    const existingHistory = this.histories.get(session.sessionId);
    let history: ChatMessage[];
    if (existingHistory) {
      history = existingHistory;
    } else {
      // The runtime already journaled this turn. Its prompt and attachments are appended below.
      history = this.rebuildHistoryFromItems(session, turnId);
      this.histories.set(session.sessionId, history);
    }
    // Strip stale `<assistant-memory>` blocks from prior user turns before appending this turn's prompt.
    for (let i = 0; i < history.length; i += 1) {
      const m = history[i]!;
      if (m.role === "user") {
        const cleaned = stripAssistantMemoryBlock(m.content);
        if (cleaned !== m.content) {
          history[i] = { ...m, content: cleaned || "[User turn]" };
        }
      }
    }
    const chatImages: ChatImage[] = (images ?? [])
      .filter((img) => typeof img.base64Data === "string" && img.base64Data.length > 0 && typeof img.mediaType === "string")
      .map((img) => ({ base64Data: img.base64Data, mediaType: img.mediaType }));
    history.push({
      role: "user",
      content: prompt,
      ...(chatImages.length > 0 ? { images: chatImages } : {}),
    });

    const resolvedWorkspace = this.config.projectForSession
      ? this.config.projectForSession(session.sessionId)
      : session.workspaceRoot;
    const hasWorkspace = Boolean(resolvedWorkspace && resolvedWorkspace.trim() !== "");
    const remoteCatalog =
      !this.config.brainFactory || Boolean(this.config.fetchImpl)
        ? (this.cachedRemoteModels?.models ?? (await this.getRemoteModels()))
        : null;
    const modelMeta = this.resolveModelMeta(modelId, remoteCatalog);
    const supportsThinking = modelMeta?.supportedReasoningEfforts ? modelMeta.supportedReasoningEfforts.length > 0 : true;
    const thinkingEnabled = supportsThinking && ctx.reasoningEffort !== "none";
    const brain = this.makeBrainFor(modelId, ctx.reasoningEffort, modelMeta);

    const isControlSession = this.config.isControlSession?.(session.sessionId) === true;
    const isVisualOnly = isVisualOnlyModelEntry(modelId, remoteCatalog);
    const supportsTools = modelMeta?.supportsTools !== false;
    const isConversational = modelMeta?.isConversational !== false;
    const toolsDisabled = isControlSession || isVisualOnly || !supportsTools;
    const visualSelection = toolsDisabled ? { tools: [], defaults: {} } : selectVisualTools(remoteCatalog, this.config.customModels);
    const activeTools = toolsDisabled
      ? []
      : [...(hasWorkspace ? API_AGENT_TOOLS : API_GENERAL_TOOLS), ...visualSelection.tools];
    const knownTools = new Set(activeTools.map((t) => t.name));
    const visualInstruction =
      visualSelection.tools.length > 0
        ? " You also have visual tools (generate_image, edit_image, upscale_image); when any returns a Markdown image link like ![...](/api/mesh/media/...), include that exact Markdown image link verbatim in your final response so the user sees the image inline."
        : "";
    const repoBootstrap =
      hasWorkspace && !toolsDisabled ? await this.getRepoBootstrapContext(session.sessionId, resolvedWorkspace) : "";
    const nonToolNote =
      !supportsTools && !isVisualOnly
        ? ` Note: model "${modelId}" does not support tool calling${!isConversational ? " and is not tuned for multi-turn conversational tool workflows" : ""}; answer directly from the prompt.`
        : "";
    const systemPrompt = isVisualOnly
      ? "Follow the user's visual request directly."
      : isControlSession
        ? "Follow the prompt instructions directly without invoking any tools."
        : hasWorkspace && supportsTools
          ? [
              `You are a coding agent working inside workspace "${resolvedWorkspace}".`,
              "Inspect existing files with list_folder, search_files, grep_content, and 1-based line-numbered read_file before editing.",
              "Use edit_file (supporting single or batched edits[] with unified diff verification) or write_file for targeted changes, shell to run builds/tests to verify edits, and web_fetch for public URLs.",
              "Be concise, accurate, and never fabricate command output, file paths, or file contents.",
            ].join(" ") +
            visualInstruction +
            (repoBootstrap ? `\n\nRepository context:\n${repoBootstrap}` : "")
          : "You are a helpful, direct AI assistant. Answer clearly and concisely. " +
            (supportsTools
              ? "Use web_search or web_fetch only when live public web information is needed, and never fabricate facts or outputs."
              : "Never fabricate facts or outputs.") +
            nonToolNote +
            visualInstruction;

    this.turnVisualContext.set(turnId, {
      chatImages,
      defaults: visualSelection.defaults,
      hasWorkspace,
    });
    try {
      await this.runTurnLoop({
        ctx,
        session,
        turnId,
        signal,
        modelId,
        modelMeta,
        thinkingEnabled,
        brain,
        history,
        activeTools,
        knownTools,
        systemPrompt,
      });
    } finally {
      this.turnVisualContext.delete(turnId);
    }
  }

  private async runTurnLoop(loopCtx: {
    ctx: CanonicalTurnContext;
    session: CanonicalSessionState;
    turnId: string;
    signal: AbortSignal;
    modelId: string;
    modelMeta: FleetModelDetails | null;
    thinkingEnabled: boolean;
    brain: BrainProvider;
    history: ChatMessage[];
    activeTools: readonly ToolSpec[];
    knownTools: ReadonlySet<string>;
    systemPrompt: string;
  }): Promise<void> {
    const { ctx, session, turnId, signal, modelId, modelMeta, thinkingEnabled, brain, activeTools, knownTools, systemPrompt } =
      loopCtx;
    let { history } = loopCtx;

    const loopGuard = new ToolLoopGuard();
    const isMultiTurn = history.length > 1;
    let lastMeasuredPromptTokens = isMultiTurn && session.lastUsedTokens > 0 ? session.lastUsedTokens : 0;
    let lastMeasuredOutputTokens = 0;
    let unmeasuredAddedTokens =
      lastMeasuredPromptTokens > 0 && history.length > 0 ? estimateMessageTokens(history[history.length - 1]!) : 0;
    let autoCompactionsThisTurn = 0;
    let lengthRecoveriesThisTurn = 0;
    let certaintyVerifiedThisTurn = false;
    let emittedVisibleAnswerThisTurn = false;
    let executedAnyTools = false;
    let didFinishWithoutTools = false;
    const isLocalOpenAi =
      (this.config.local ?? isLocalOrTailscaleUrl(this.config.baseUrl)) &&
      this.config.apiKind === "openai" &&
      !this.config.brainFactory;
    const isLocalMeshBase = isLocalOpenAi && /\/api\/mesh\/v1$/i.test(this.config.baseUrl.replace(/\/+$/, ""));
    const slotCount = this.liveSlotCounts.get(modelId) ?? 2;
    const pinnedSlot = isLocalOpenAi ? this.slotForSession(session.sessionId, slotCount) : undefined;

    // If this session was forked from a local KV-cache checkpoint, restore it into its pinned slot once.
    const pendingFork = this.pendingForkRestores.get(session.sessionId);
    if (pendingFork) {
      this.pendingForkRestores.delete(session.sessionId);
      const rawBase = this.config.baseUrl.replace(/\/+$/, "");
      if (isLocalOpenAi && pinnedSlot !== undefined && /\/api\/mesh\/v1$/i.test(rawBase) && pendingFork.modelId === modelId) {
        try {
          const apiKey = this.config.resolveApiKey();
          const doFetch = this.config.fetchImpl ?? fetch;
          await doFetch(
            `${rawBase}/slots/${pinnedSlot}?action=restore&model=${encodeURIComponent(modelId)}`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
              },
              body: JSON.stringify({ filename: pendingFork.filename }),
              signal: AbortSignal.timeout(4000),
            },
          );
        } catch {
          /* best-effort KV checkpoint restore */
        }
      }
    }

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        if (signal.aborted) return;

        let windowTokens = session.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
        let budget = computeHarnessBudget(windowTokens, { thinkingEnabled, effort: ctx.reasoningEffort });

        const measuredEstimate =
          lastMeasuredPromptTokens > 0 ? lastMeasuredPromptTokens + lastMeasuredOutputTokens + unmeasuredAddedTokens : 0;
        const preflight = await this.ensureContextBudgetBeforeRound({
          session,
          modelId,
          turnId,
          history,
          systemPrompt,
          activeTools,
          windowTokens,
          budget,
          measuredEstimate,
          autoCompactionsThisTurn,
          signal,
        });
        history = preflight.history;
        if (preflight.compacted) {
          lastMeasuredPromptTokens = 0;
          lastMeasuredOutputTokens = 0;
          unmeasuredAddedTokens = 0;
          autoCompactionsThisTurn += 1;
        } else if (preflight.pruned) {
          lastMeasuredPromptTokens = preflight.adjustedMeasured;
          lastMeasuredOutputTokens = 0;
          unmeasuredAddedTokens = 0;
        }
        let effectiveTokens = preflight.effectiveTokens;

        let roundOutcome: Awaited<ReturnType<ApiAgentHost["streamSingleModelRound"]>> | null = null;
        let roundLengthRecovered = false;
        for (let overflowAttempt = 0; overflowAttempt < 3; overflowAttempt += 1) {
          if (signal.aborted) return;
          windowTokens = session.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
          budget = computeHarnessBudget(windowTokens, { thinkingEnabled, effort: ctx.reasoningEffort });
          const targetRoundOut = modelMeta?.isConversational === false ? Math.min(budget.maxOutputTokens, 512) : budget.maxOutputTokens;
          const maxTokens = clampRoundMaxTokens(targetRoundOut, windowTokens, effectiveTokens);

          let attemptResult = await this.streamSingleModelRound({
            brain,
            modelId,
            session,
            turnId,
            messages: [{ role: "system", content: systemPrompt }, ...history],
            tools: activeTools,
            knownTools,
            maxTokens,
            signal,
            preserveThinking: true,
            ...(pinnedSlot !== undefined ? { idSlot: pinnedSlot, cachePrompt: true } : {}),
            ...(isLocalMeshBase ? { logprobs: true, topLogprobs: 4 } : {}),
          });

          if (
            !attemptResult.overflowError &&
            attemptResult.toolCalls.length === 0 &&
            attemptResult.doneReason === "length" &&
            attemptResult.assistantText.trim() === "" &&
            !roundLengthRecovered &&
            lengthRecoveriesThisTurn < 3
          ) {
            roundLengthRecovered = true;
            lengthRecoveriesThisTurn += 1;
            const fastBrain = this.makeBrainFor(modelId, "none", modelMeta);
            const recoveryMaxTokens = clampRoundMaxTokens(Math.min(4096, budget.maxOutputTokens), windowTokens, effectiveTokens);
            let recovery: Awaited<ReturnType<ApiAgentHost["streamSingleModelRound"]>> | null = null;
            if (isLocalOpenAi && (attemptResult.reasoningContent.length > 0 || attemptResult.assistantText.length > 0)) {
              const continued = await this.streamSingleModelRound({
                brain: fastBrain,
                modelId,
                session,
                turnId,
                messages: [
                  { role: "system", content: systemPrompt },
                  ...history,
                  {
                    role: "assistant",
                    content: attemptResult.assistantText,
                    ...(attemptResult.reasoningContent ? { reasoningContent: attemptResult.reasoningContent } : {}),
                  },
                ],
                tools: activeTools,
                knownTools,
                maxTokens: recoveryMaxTokens,
                signal,
                enableThinking: false,
                preserveThinking: true,
                continueFinalMessage: true,
                ...(pinnedSlot !== undefined ? { idSlot: pinnedSlot, cachePrompt: true } : {}),
                ...(isLocalMeshBase ? { logprobs: true, topLogprobs: 4 } : {}),
              });
              if (continued.overflowError || continued.assistantText.trim() !== "" || continued.toolCalls.length > 0) {
                recovery = continued;
              }
            }
            if (!recovery) {
              recovery = await this.streamSingleModelRound({
                brain: fastBrain,
                modelId,
                session,
                turnId,
                messages: [
                  { role: "system", content: systemPrompt },
                  ...history,
                  {
                    role: "user",
                    content:
                      "Your previous response exhausted the output token limit before emitting a visible reply. Provide the next tool call or your concise final answer directly now.",
                  },
                ],
                tools: activeTools,
                knownTools,
                maxTokens: recoveryMaxTokens,
                signal,
                enableThinking: false,
                ...(pinnedSlot !== undefined ? { idSlot: pinnedSlot, cachePrompt: true } : {}),
                ...(isLocalMeshBase ? { logprobs: true, topLogprobs: 4 } : {}),
              });
            }
            if (recovery.overflowError) {
              attemptResult = recovery;
            } else {
              attemptResult = recovery;
            }
          }

          if (!attemptResult.overflowError) {
            roundOutcome = attemptResult;
            break;
          }
          if (overflowAttempt >= 2) {
            throw new Error(attemptResult.overflowError);
          }

          const parsedLimit = parseContextLimitFromError(attemptResult.overflowError);
          if (parsedLimit && (!session.contextWindowTokens || parsedLimit < session.contextWindowTokens)) {
            session.contextWindowTokens = parsedLimit;
            windowTokens = parsedLimit;
          }
          const emergencyPrune = pruneStaleToolResults(history, {
            keepRecentToolMessages: overflowAttempt === 0 ? 1 : 0,
            minChars: 300,
          });
          if (emergencyPrune.prunedCount > 0) {
            history = emergencyPrune.history;
            this.histories.set(session.sessionId, history);
          }
          const emergencyRes = await this.compactHistory(session, history, {
            trigger: "auto",
            turnId,
            keepTail: overflowAttempt === 0 ? 2 : 0,
            emergency: true,
            forMidTurnContinuation: true,
            systemPrompt,
            tools: activeTools,
            windowTokens,
            signal,
          });
          if (emergencyRes.outcome === "compacted") {
            history = emergencyRes.history;
            autoCompactionsThisTurn += 1;
            effectiveTokens = emergencyRes.tokensAfter;
          } else if (overflowAttempt === 0) {
            const fullRes = await this.compactHistory(session, history, {
              trigger: "auto",
              turnId,
              keepTail: 0,
              emergency: true,
              forMidTurnContinuation: true,
              systemPrompt,
              tools: activeTools,
              windowTokens,
              signal,
            });
            if (fullRes.outcome !== "compacted") {
              throw new Error(attemptResult.overflowError);
            }
            history = fullRes.history;
            autoCompactionsThisTurn += 1;
            effectiveTokens = fullRes.tokensAfter;
          } else {
            throw new Error(attemptResult.overflowError);
          }
          lastMeasuredPromptTokens = 0;
          lastMeasuredOutputTokens = 0;
          unmeasuredAddedTokens = 0;
        }

        if (!roundOutcome) {
          break;
        }

        if (round === 0 && session.contextWindowTokens == null && (!this.config.brainFactory || Boolean(this.config.fetchImpl))) {
          this.clearModelCache();
          await this.resolveContextWindowTokens(session, modelId);
          if (session.contextWindowTokens !== null) {
            this.runtime.emitContextUsage(session, session.lastUsedTokens);
          }
        }

        const { assistantText, toolCalls, reasoningContent } = roundOutcome;
        if (roundOutcome.sawUsage && roundOutcome.roundIn > 0) {
          const rawSent = estimateConversationTokens(systemPrompt, activeTools, history);
          if (rawSent > 0) {
            const ratio = Math.max(0.5, Math.min(2.5, roundOutcome.roundIn / rawSent));
            const prevScale = this.ewmaTokenScale.get(session.sessionId) ?? 1.0;
            this.ewmaTokenScale.set(session.sessionId, prevScale * 0.6 + ratio * 0.4);
          }
          lastMeasuredPromptTokens = roundOutcome.roundIn;
          lastMeasuredOutputTokens = roundOutcome.roundOut;
          unmeasuredAddedTokens = 0;
        } else {
          unmeasuredAddedTokens += estimateMessageTokens({
            role: "assistant",
            content: assistantText,
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
          });
        }

        if (toolCalls.length === 0) {
          if (assistantText.trim() !== "") {
            history.push({ role: "assistant", content: assistantText });
            emittedVisibleAnswerThisTurn = true;
            if (roundOutcome.certainty) {
              const gate = evaluateCertaintyGate(roundOutcome.certainty);
              this.lastCertaintyGate.set(session.sessionId, gate);
              const postRoundTokens =
                roundOutcome.sawUsage && roundOutcome.roundIn > 0
                  ? roundOutcome.roundIn + roundOutcome.roundOut
                  : effectiveTokens + estimateMessageTokens({ role: "assistant", content: assistantText });
              if (
                gate.shouldVerify &&
                !certaintyVerifiedThisTurn &&
                roundOutcome.doneReason === "stop" &&
                ctx.reasoningEffort !== "none" &&
                modelMeta?.isConversational !== false &&
                postRoundTokens < budget.pruneTriggerTokens &&
                !signal.aborted &&
                round + 1 < MAX_TOOL_ROUNDS
              ) {
                certaintyVerifiedThisTurn = true;
                const verifyPrompt: ChatMessage = {
                  role: "user",
                  content:
                    `[Self-verification check: elevated token uncertainty detected (${gate.reasons.join("; ")}). ` +
                    `Double-check your previous reply for factual, mathematical, or code accuracy—` +
                    `${activeTools.length > 0 ? "use a tool to verify if needed, " : ""}` +
                    `correct any errors concisely, or confirm briefly if accurate.]`,
                };
                history.push(verifyPrompt);
                unmeasuredAddedTokens += estimateMessageTokens(verifyPrompt);
                continue;
              }
            }
          } else if (
            certaintyVerifiedThisTurn &&
            history.length > 0 &&
            history[history.length - 1]?.role === "user" &&
            history[history.length - 1]!.content.startsWith("[Self-verification check:")
          ) {
            // Avoid leaving a dangling synthetic verification prompt if the revision round emitted no text.
            history.pop();
          }
          didFinishWithoutTools = emittedVisibleAnswerThisTurn;
          break;
        }

        const parsedByCallId = new Map<string, ParsedToolArgsResult>();
        const normalizedCalls = toolCalls.map((call) => {
          const parsed = parseToolArgs(call.arguments);
          parsedByCallId.set(call.id, parsed);
          if (parsed.ok) {
            return parsed.repaired ? { ...call, arguments: parsed.json } : call;
          }
          return { ...call, arguments: "{}" };
        });
        history.push({
          role: "assistant",
          content: assistantText,
          toolCalls: normalizedCalls,
          ...(reasoningContent ? { reasoningContent } : {}),
        });
        executedAnyTools = true;

        const toolLimits = {
          maxReadChars: budget.maxReadChars,
          maxCmdOutputChars: budget.maxCmdOutputChars,
        };
        const appendToolResult = (call: ToolCall, rawOutput: string): void => {
          const isErr =
            rawOutput.startsWith("Error:") ||
            /^\[exit -?[1-9]\d*\]/.test(rawOutput) ||
            rawOutput.startsWith("[timed out]");
          const parsed = parsedByCallId.get(call.id);
          const argsObj = parsed && parsed.ok ? parsed.args : {};
          const warning = loopGuard.record(call.name, argsObj, isErr, {
            isUnknownTool: !knownTools.has(call.name),
          });
          const finalContent = warning ? `${rawOutput}\n\n${warning}` : rawOutput;
          const toolMsg: ChatMessage = {
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: finalContent,
          };
          history.push(toolMsg);
          unmeasuredAddedTokens += estimateMessageTokens(toolMsg);
        };

        let idx = 0;
        while (idx < normalizedCalls.length) {
          if (signal.aborted) return;
          const current = normalizedCalls[idx]!;
          if (isReadOnlyAgentTool(current.name)) {
            const batch: ToolCall[] = [];
            while (idx < normalizedCalls.length && isReadOnlyAgentTool(normalizedCalls[idx]!.name)) {
              batch.push(normalizedCalls[idx]!);
              idx += 1;
            }
            const outputs = await Promise.all(
              batch.map((c) => this.executeToolWithApproval(session, turnId, c, signal, toolLimits, parsedByCallId.get(c.id))),
            );
            for (let j = 0; j < batch.length; j += 1) {
              appendToolResult(batch[j]!, outputs[j]!);
            }
          } else {
            const output = await this.executeToolWithApproval(
              session,
              turnId,
              current,
              signal,
              toolLimits,
              parsedByCallId.get(current.id),
            );
            appendToolResult(current, output);
            idx += 1;
          }
        }
      }

      if (!didFinishWithoutTools && executedAnyTools && !signal.aborted) {
        const windowTokens = session.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
        const budget = computeHarnessBudget(windowTokens, { thinkingEnabled, effort: ctx.reasoningEffort });
        const measuredEstimate =
          lastMeasuredPromptTokens > 0 ? lastMeasuredPromptTokens + lastMeasuredOutputTokens + unmeasuredAddedTokens : 0;
        const preflight = await this.ensureContextBudgetBeforeRound({
          session,
          modelId,
          turnId,
          history,
          systemPrompt,
          activeTools: [],
          windowTokens,
          budget,
          measuredEstimate,
          autoCompactionsThisTurn,
          signal,
        });
        history = preflight.history;
        const synthesisPrompt: ChatMessage = {
          role: "user",
          content:
            "You have reached the tool step limit for this turn. Using only the verified files and command outputs already in context above, present a clear, accurate final answer summarizing your findings and any remaining gaps.",
        };
        const finalMaxTokens = clampRoundMaxTokens(
          budget.maxOutputTokens,
          windowTokens,
          preflight.effectiveTokens + estimateMessageTokens(synthesisPrompt),
        );
        const finalOutcome = await this.streamSingleModelRound({
          brain,
          modelId,
          session,
          turnId,
          messages: [{ role: "system", content: systemPrompt }, ...history, synthesisPrompt],
          tools: [],
          knownTools,
          maxTokens: finalMaxTokens,
          signal,
          ...(pinnedSlot !== undefined ? { idSlot: pinnedSlot, cachePrompt: true } : {}),
        });
        if (finalOutcome.assistantText.trim() !== "") {
          history.push(synthesisPrompt, { role: "assistant", content: finalOutcome.assistantText });
        }
      }
    } finally {
      // Strip intra-turn `reasoningContent` at turn end so multi-turn history stays lean.
      for (let i = 0; i < history.length; i += 1) {
        const m = history[i]!;
        if (m.role === "assistant" && "reasoningContent" in m && m.reasoningContent !== undefined) {
          const { reasoningContent: _dropped, ...rest } = m;
          history[i] = rest;
        }
      }
    }
  }

  private async executeToolWithApproval(
    session: CanonicalSessionState,
    turnId: string,
    call: ToolCall,
    signal: AbortSignal,
    limits: { maxReadChars: number; maxCmdOutputChars: number } = {
      maxReadChars: MAX_READ_CHARS,
      maxCmdOutputChars: MAX_CMD_OUTPUT_CHARS,
    },
    preParsedArgs?: ParsedToolArgsResult,
  ): Promise<string> {
    const parsedArgs = preParsedArgs ?? parseToolArgs(call.arguments);
    if (!parsedArgs.ok) {
      const errMsg = `Malformed JSON in tool arguments for "${call.name}": ${parsedArgs.error}`;
      const itemId = this.runtime.startToolCall(session, turnId, {
        tool: call.name,
        args: "{}",
      });
      this.runtime.completeToolCall(session, turnId, itemId, {
        status: "failed",
        output: errMsg,
        failureReason: errMsg,
      });
      return `Error: ${errMsg}`;
    }
    const args = parsedArgs.args;
    const cmdText = call.name === "shell" && typeof args["command"] === "string" ? args["command"] : undefined;
    const isTaintedReader = call.name === "web_fetch" || call.name === "web_search";
    const itemId = this.runtime.startToolCall(session, turnId, {
      tool: call.name,
      args: call.arguments,
      commandText: cmdText,
      tainted: isTaintedReader,
    });

    const outputPath = typeof args["output_path"] === "string" ? args["output_path"].trim() : "";
    const isVisualWrite =
      (call.name === "generate_image" || call.name === "edit_image" || call.name === "upscale_image") &&
      outputPath.length > 0;
    const isMutating = call.name === "write_file" || call.name === "edit_file" || call.name === "shell" || isVisualWrite;
    if (isMutating) {
      if (session.approvalMode === "denyUnmatched") {
        const msg = "Denied by session approval mode (denyUnmatched).";
        this.runtime.completeToolCall(session, turnId, itemId, { status: "failed", output: msg, failureReason: msg });
        return `Error: ${msg}`;
      }
      const hasSessionTaint = this.runtime.hasTaintedToolCalls(session);
      const guard = new CapabilityGuard();
      const guardDecision = hasSessionTaint
        ? guard.evaluateSink({
            sink: call.name === "shell" ? "shell_exec" : "file_write",
            target: call.name,
            args,
            taintTags: ["external:session_context"],
            yoloEnabled: session.approvalMode === "allowAll",
          })
        : null;
      if (session.approvalMode !== "allowAll" || guardDecision?.requiresHumanApproval) {
        const targetPath = outputPath || (typeof args["path"] === "string" ? args["path"] : "");
        const decision = await this.runtime.requestApproval(session, turnId, {
          itemId,
          toolName: call.name,
          rawArgs: call.arguments,
          forcePrompt: Boolean(hasSessionTaint || (session.approvalMode === "allowAll" && guardDecision?.requiresHumanApproval)),
          subject:
            call.name === "shell"
              ? { kind: "command", command: cmdText ?? "", toolName: "shell" }
              : {
                  kind: "fileWrite",
                  path: targetPath,
                  toolName: call.name,
                },
        });
        if (!decision.allow) {
          const reason = decision.feedback ? `Denied by user: ${decision.feedback}` : "Denied by user.";
          this.runtime.completeToolCall(session, turnId, itemId, {
            status: "failed",
            output: reason,
            failureReason: reason,
          });
          return `Error: ${reason}`;
        }
      }
    }

    try {
      const output = await this.runToolBody(session, turnId, itemId, call.name, args, signal, limits);
      this.runtime.completeToolCall(session, turnId, itemId, {
        status: "completed",
        output,
      });
      return output;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.runtime.completeToolCall(session, turnId, itemId, {
        status: "failed",
        output: msg,
        failureReason: msg,
      });
      return `Error: ${msg}`;
    }
  }

  private async runToolBody(
    session: CanonicalSessionState,
    turnId: string,
    itemId: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    limits: { maxReadChars: number; maxCmdOutputChars: number } = {
      maxReadChars: MAX_READ_CHARS,
      maxCmdOutputChars: MAX_CMD_OUTPUT_CHARS,
    },
  ): Promise<string> {
    const root = session.workspaceRoot || process.cwd();

    if (name === "list_folder") {
      const requested = typeof args["path"] === "string" && args["path"].trim() !== "" ? args["path"] : ".";
      const listing = await listFolder(root, root, requested);
      const lines = listing.entries
        .slice(0, 200)
        .map((e) => `${e.kind === "dir" ? "[dir]" : "[file]"} ${e.path}${e.kind === "file" ? ` (${e.size} B)` : ""}`);
      if (listing.entries.length > 200 || listing.truncated) lines.push("... (truncated)");
      return lines.length > 0 ? lines.join("\n") : "(empty folder)";
    }

    if (name === "read_file") {
      const requested = typeof args["path"] === "string" ? args["path"] : "";
      if (!requested.trim()) throw new Error("path is required.");
      const file = await readProjectFile(root, root, requested);
      if (file.content === undefined) {
        return `[${file.kind}: ${file.path}, ${file.size} bytes — binary/media file]`;
      }
      const parseLineParam = (raw: unknown): number | null => {
        const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
        return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : null;
      };
      const startLine = parseLineParam(args["start_line"]);
      const endLine = parseLineParam(args["end_line"]);
      if (startLine !== null || endLine !== null) {
        const lines = file.content.split(/\r?\n/);
        const totalLines = lines.length;
        const start = startLine !== null ? Math.max(1, Math.min(startLine, Math.max(1, totalLines))) : 1;
        const end = endLine !== null ? Math.max(start, Math.min(endLine, totalLines)) : totalLines;
        const sliced = totalLines === 0 ? "" : formatLineNumbered(lines.slice(start - 1, end).join("\n"), start);
        const body = truncateToolOutput(
          sliced,
          limits.maxReadChars,
          "file",
          `narrow start_line/end_line range (total ${totalLines} lines)`,
        );
        return `[${file.path} lines ${start}-${end} of ${totalLines}]\n${body}`;
      }
      const numbered = formatLineNumbered(file.content, 1);
      if (numbered.length <= limits.maxReadChars) {
        return numbered;
      }
      const totalLines = file.content.split(/\r?\n/).length;
      return truncateToolOutput(
        numbered,
        limits.maxReadChars,
        "file",
        `use read_file with start_line/end_line (${totalLines} lines total)`,
      );
    }

    if (name === "search_files") {
      const query = typeof args["query"] === "string" ? args["query"] : "";
      if (!query.trim()) throw new Error("query is required.");
      const matches = await searchProjectFiles(root, query, 50);
      return matches.length > 0 ? matches.map((m) => m.path).join("\n") : "(no matching files)";
    }

    if (name === "grep_content") {
      const pattern = typeof args["pattern"] === "string" ? args["pattern"] : "";
      const requestedPath = typeof args["path"] === "string" && args["path"].trim() ? args["path"].trim() : ".";
      const isRegex = args["regex"] === true;
      const caseSensitive = args["case_sensitive"] !== false;
      const rawMax = typeof args["max_results"] === "number" && Number.isFinite(args["max_results"]) ? Math.trunc(args["max_results"]) : 50;
      const maxResults = Math.max(1, Math.min(200, rawMax));
      const hits = await grepWorkspaceContent(root, requestedPath, pattern, {
        isRegex,
        caseSensitive,
        maxResults,
      });
      if (hits.length === 0) return "(no matches)";
      return truncateToolOutput(hits.join("\n"), limits.maxReadChars, "file", "narrow path or pattern");
    }

    if (name === "write_file") {
      const requested = typeof args["path"] === "string" ? args["path"] : "";
      const content = typeof args["content"] === "string" ? args["content"] : null;
      if (!requested.trim() || content === null) throw new Error("path and content are required.");
      const saved = await atomicWriteWorkspaceFile(root, requested, content);
      return `Wrote ${saved.path} (${saved.size} bytes).`;
    }

    if (name === "edit_file") {
      const requested = typeof args["path"] === "string" ? args["path"] : "";
      if (!requested.trim()) {
        throw new Error("path is required.");
      }
      const batchEdits: Array<{ oldText: string; newText: string; replaceAll: boolean }> = [];
      if (Array.isArray(args["edits"]) && args["edits"].length > 0) {
        for (const rawEdit of args["edits"]) {
          if (typeof rawEdit !== "object" || rawEdit === null || Array.isArray(rawEdit)) {
            throw new Error("Each entry in edits[] must be an object with old_text and new_text.");
          }
          const rec = rawEdit as Record<string, unknown>;
          const oldText = typeof rec["old_text"] === "string" ? rec["old_text"] : "";
          const newText = typeof rec["new_text"] === "string" ? rec["new_text"] : null;
          if (!oldText || newText === null) {
            throw new Error("Each entry in edits[] requires non-empty old_text and new_text.");
          }
          batchEdits.push({ oldText, newText, replaceAll: rec["replace_all"] === true });
        }
      } else {
        const oldText = typeof args["old_text"] === "string" ? args["old_text"] : "";
        const newText = typeof args["new_text"] === "string" ? args["new_text"] : null;
        if (!oldText || newText === null) {
          throw new Error("path and either (old_text, new_text) or edits[] are required.");
        }
        batchEdits.push({ oldText, newText, replaceAll: args["replace_all"] === true });
      }
      const { rel } = await resolveSafeWritePath(root, requested);
      const current = await readProjectFile(root, root, rel);
      if (current.content === undefined) throw new Error(`${rel} is a binary file.`);
      let working = current.content;
      let totalReplacements = 0;
      for (let i = 0; i < batchEdits.length; i += 1) {
        const step = batchEdits[i]!;
        const applied = applySingleEdit(working, step.oldText, step.newText, step.replaceAll);
        working = applied.updated;
        totalReplacements += applied.replacements;
      }
      const saved = await writeProjectFile(root, root, rel, working, current.mtimeMs);
      const diff = buildCompactUnifiedDiff(rel, current.content, working);
      return `Edited ${saved.path} (${totalReplacements} replacement${totalReplacements === 1 ? "" : "s"}, ${saved.size} bytes).\n\n${diff}`;
    }

    if (name === "shell") {
      const command = typeof args["command"] === "string" ? args["command"].trim() : "";
      if (!command) throw new Error("command is required.");
      if (signal.aborted) {
        throw new Error("Command aborted before start.");
      }
      const isPosix = process.platform !== "win32";
      const shellBin =
        this.config.shellBin ?? (isPosix ? (existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh") : "powershell.exe");
      const shellArgs = isPosix ? ["-lc", command] : ["-NoProfile", "-Command", command];
      const timeoutMs = this.config.shellTimeoutMs ?? CMD_TIMEOUT_MS;
      const escalationMs = this.config.killEscalationMs ?? 2_000;
      return new Promise<string>((resolveCmd, rejectCmd) => {
        const child = spawn(shellBin, shellArgs, {
          cwd: root,
          env: scrubbedWorkspaceEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: isPosix,
        });
        let out = "";
        let streamSent = 0;
        let timedOut = false;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | null = null;

        const killGroupOrChild = (sig: NodeJS.Signals): void => {
          if (isPosix && child.pid) {
            try {
              process.kill(-child.pid, sig);
              return;
            } catch {
              /* fall through to child.kill */
            }
          }
          try {
            child.kill(sig);
          } catch {
            /* ignore */
          }
        };

        const terminateWithEscalation = (): void => {
          killGroupOrChild("SIGTERM");
          if (!killTimer) {
            killTimer = setTimeout(() => {
              killGroupOrChild("SIGKILL");
            }, escalationMs);
            killTimer.unref?.();
          }
        };

        const cleanupTimers = (): void => {
          clearTimeout(timer);
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = null;
          }
          signal.removeEventListener("abort", onAbort);
        };

        const append = (buf: Buffer): void => {
          const text = buf.toString("utf8");
          if (streamSent < 48_000) {
            const slice = text.slice(0, 48_000 - streamSent);
            streamSent += slice.length;
            this.runtime.deltaToolOutput(session, turnId, itemId, slice);
          }
          out += text;
          if (out.length > MAX_RAW_CMD_BUFFER_CHARS) {
            const keepHead = 48_000;
            const keepTail = MAX_RAW_CMD_BUFFER_CHARS - keepHead;
            out = `${out.slice(0, keepHead)}\n... [command stream clipped] ...\n${out.slice(-keepTail)}`;
          }
        };
        child.stdout.on("data", append);
        child.stderr.on("data", append);
        const timer = setTimeout(() => {
          timedOut = true;
          terminateWithEscalation();
        }, timeoutMs);
        timer.unref?.();
        const onAbort = (): void => {
          terminateWithEscalation();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          rejectCmd(err);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          const header = timedOut ? "[timed out]" : `[exit ${code ?? 0}]`;
          const trimmed = out.trim();
          const body = trimmed
            ? truncateToolOutput(trimmed, limits.maxCmdOutputChars, "command", "rerun targeted command if full output is needed")
            : "(no output)";
          resolveCmd(`${header}\n${body}`);
        });
      });
    }

    if (name === "web_search") {
      const query = typeof args["query"] === "string" ? args["query"].trim() : "";
      if (!query) {
        throw new Error("query is required.");
      }
      this.runtime.markToolCallTainted(session, itemId, "external:web_search");
      const doFetch = this.config.fetchImpl ?? fetch;
      const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const resp = await doFetch(ddgUrl, {
        headers: { "user-agent": "Ancilla/1.0 (+https://github.com/aleff-ferreira/ancilla)" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!resp.ok) {
        throw new Error(`Search HTTP ${resp.status}`);
      }
      const html = await readResponseWithByteCap(resp, MAX_FETCH_BYTES);
      const rawResults: { title: string; url: string; snippet?: string }[] = [];
      const snippetMatches = [...html.matchAll(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi)].map((m) =>
        decodeHtmlEntities((m[1] ?? "").replace(/<[^>]+>/g, " "))
          .replace(/\s+/g, " ")
          .trim(),
      );
      let linkIdx = 0;
      for (const match of html.matchAll(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
        let rawHref = match[1] ?? "";
        const uddg = /[?&]uddg=([^&]+)/.exec(rawHref);
        if (uddg?.[1]) {
          try {
            rawHref = decodeURIComponent(uddg[1]);
          } catch {
            /* keep raw */
          }
        }
        const title = decodeHtmlEntities((match[2] ?? "").replace(/<[^>]+>/g, " "))
          .replace(/\s+/g, " ")
          .trim();
        const snippet = snippetMatches[linkIdx] ?? "";
        linkIdx += 1;
        if (/^https?:\/\//i.test(rawHref) && title && !rawResults.some((r) => r.url === rawHref)) {
          rawResults.push({ title, url: rawHref, ...(snippet ? { snippet } : {}) });
        }
        if (rawResults.length >= 10) break;
      }
      const sanitized = sanitizeQuarantinedOutput(
        { query, results: rawResults },
        "web_search",
        { allowedKeys: ["query", "results"], maxStringLength: 1_000 },
      );
      return JSON.stringify(sanitized.data, null, 2);
    }

    if (name === "web_fetch") {
      const urlStr = typeof args["url"] === "string" ? args["url"].trim() : "";
      let currentUrl: URL;
      try {
        currentUrl = new URL(urlStr);
      } catch {
        throw new Error("Invalid URL.");
      }
      const lookupFn = this.config.lookupImpl ?? dnsLookup;
      const doFetch = this.config.fetchImpl ?? fetch;
      const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);

      let resp: Response | null = null;
      for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop += 1) {
        await validatePublicFetchUrl(currentUrl, lookupFn);
        const attemptResp = await doFetch(currentUrl.toString(), {
          headers: { "user-agent": "Ancilla/1.0 (+https://github.com/aleff-ferreira/ancilla)" },
          redirect: "manual",
          signal: timeoutSignal,
        });
        if (attemptResp.status >= 300 && attemptResp.status < 400) {
          void attemptResp.body?.cancel?.().catch(() => undefined);
          if (hop >= MAX_FETCH_REDIRECTS) {
            throw new Error(`Too many redirects (>${MAX_FETCH_REDIRECTS}) while fetching ${currentUrl.hostname}.`);
          }
          const location = attemptResp.headers?.get?.("location");
          if (!location) {
            throw new Error(`HTTP ${attemptResp.status} redirect without Location header from ${currentUrl.hostname}.`);
          }
          try {
            currentUrl = new URL(location, currentUrl);
          } catch {
            throw new Error("Invalid redirect Location URL.");
          }
          continue;
        }
        resp = attemptResp;
        break;
      }
      if (!resp) {
        throw new Error("Fetch failed without a response.");
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} from ${currentUrl.hostname}`);
      }
      this.runtime.markToolCallTainted(session, itemId, `external:${currentUrl.hostname}`);
      const rawText = await readResponseWithByteCap(resp, MAX_FETCH_BYTES);
      const contentType = (resp.headers?.get?.("content-type") ?? "").toLowerCase();
      const isPlainOrJson =
        contentType.includes("text/plain") ||
        contentType.includes("text/markdown") ||
        contentType.includes("application/json");
      const formatted = isPlainOrJson ? rawText.trim() : htmlToMarkdown(rawText, currentUrl.toString());
      const sanitized = sanitizeQuarantinedOutput(formatted, currentUrl.hostname, {
        maxStringLength: limits.maxReadChars,
      });
      const safeBody =
        typeof sanitized.data["summary"] === "string"
          ? sanitized.data["summary"]
          : formatted.slice(0, limits.maxReadChars);
      return `URL: ${currentUrl.toString()}\n\n${truncateToolOutput(safeBody, limits.maxReadChars, "file")}`;
    }

    if (name === "generate_image" || name === "edit_image" || name === "upscale_image") {
      return this.executeVisualMediaTool(turnId, root, name, args, signal);
    }

    throw new Error(`Unknown tool "${name}".`);
  }

  private async executeVisualMediaTool(
    turnId: string,
    root: string,
    name: "generate_image" | "edit_image" | "upscale_image",
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<string> {
    const turnCtx = this.turnVisualContext.get(turnId);
    const rawBase = this.config.baseUrl.replace(/\/+$/, "");
    const v1Base = /\/v\d+[a-z0-9-]*$/i.test(rawBase) ? rawBase : `${rawBase}/v1`;
    const apiKey = this.config.resolveApiKey();
    const doFetch = this.config.fetchImpl ?? fetch;

    const outputPath = typeof args["output_path"] === "string" ? args["output_path"].trim() : "";
    if (outputPath && !turnCtx?.hasWorkspace) {
      throw new Error("output_path is only available inside a workspace project.");
    }

    let endpoint: string;
    let payload: Record<string, unknown>;

    const resolveInputImageB64 = async (): Promise<string> => {
      const requestedPath = typeof args["image_path"] === "string" ? args["image_path"].trim() : "";
      if (requestedPath) {
        if (!turnCtx?.hasWorkspace) {
          throw new Error("image_path is only available inside a workspace project; attach an image to the message instead.");
        }
        const resolved = await resolveInRoot(root, requestedPath, root, { mustExist: true });
        const bytes = await readFile(resolved.abs);
        if (bytes.length === 0) {
          throw new Error(`Image file '${resolved.rel}' is empty.`);
        }
        if (bytes.length > MAX_IMAGE_WRITE_BYTES) {
          throw new Error(`Image file '${resolved.rel}' exceeds the 20 MB limit.`);
        }
        return bytes.toString("base64");
      }
      const attached = turnCtx?.chatImages;
      if (attached && attached.length > 0) {
        return attached[attached.length - 1]!.base64Data;
      }
      throw new Error("No input image available: provide image_path or attach an image to your message.");
    };

    const requestedModel = typeof args["model"] === "string" && args["model"].trim() ? args["model"].trim() : undefined;
    if (name === "generate_image") {
      const prompt = typeof args["prompt"] === "string" ? args["prompt"].trim() : "";
      if (!prompt) throw new Error("prompt is required.");
      const model = requestedModel ?? turnCtx?.defaults.generate ?? "sensenova-u1.6";
      endpoint = `${v1Base}/images/generations`;
      payload = {
        model,
        prompt,
        ...(typeof args["size"] === "string" && args["size"].trim() ? { size: args["size"].trim() } : {}),
        ...(typeof args["seed"] === "number" && Number.isFinite(args["seed"]) ? { seed: Math.trunc(args["seed"]) } : {}),
        ...(typeof args["steps"] === "number" && Number.isFinite(args["steps"]) ? { steps: Math.trunc(args["steps"]) } : {}),
        ...(outputPath ? { include_b64: true } : {}),
      };
    } else if (name === "edit_image") {
      const prompt = typeof args["prompt"] === "string" ? args["prompt"].trim() : "";
      if (!prompt) throw new Error("prompt is required.");
      const imageB64 = await resolveInputImageB64();
      const model = requestedModel ?? turnCtx?.defaults.edit ?? "sensenova-u1.6";
      endpoint = `${v1Base}/images/edits`;
      payload = {
        model,
        prompt,
        image_b64: imageB64,
        ...(typeof args["size"] === "string" && args["size"].trim() ? { size: args["size"].trim() } : {}),
        ...(typeof args["seed"] === "number" && Number.isFinite(args["seed"]) ? { seed: Math.trunc(args["seed"]) } : {}),
        ...(outputPath ? { include_b64: true } : {}),
      };
    } else {
      const imageB64 = await resolveInputImageB64();
      const model = requestedModel ?? turnCtx?.defaults.upscale ?? "kandinsky-imagesr";
      const scaleRaw = typeof args["scale"] === "number" && Number.isFinite(args["scale"]) ? Math.trunc(args["scale"]) : 2;
      const scale = scaleRaw === 1 || scaleRaw === 2 || scaleRaw === 4 ? scaleRaw : 2;
      const creativityRaw =
        typeof args["creativity"] === "number" && Number.isFinite(args["creativity"])
          ? Math.max(0, Math.min(8, Math.trunc(args["creativity"])))
          : 4;
      endpoint = `${v1Base}/images/edits`;
      payload = {
        model,
        image_b64: imageB64,
        upscale_factor: scale,
        creativity: creativityRaw,
        ...(outputPath ? { include_b64: true } : {}),
      };
    }

    const resp = await doFetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([signal, AbortSignal.timeout(VISUAL_TOOL_TIMEOUT_MS)]),
    });
    const rawText = await resp.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    if (!resp.ok) {
      const detail =
        (parsed?.["error"] && typeof (parsed["error"] as { message?: unknown }).message === "string"
          ? (parsed["error"] as { message: string }).message
          : null) ??
        (typeof parsed?.["detail"] === "string" ? parsed["detail"] : null) ??
        rawText.slice(0, 400);
      throw new Error(`Visual endpoint HTTP ${resp.status}: ${detail}`);
    }

    const items = Array.isArray(parsed?.["data"]) ? (parsed["data"] as Record<string, unknown>[]) : [];
    const first = items[0];
    if (!first) {
      throw new Error("Visual endpoint returned no image items.");
    }
    const imageUrl = typeof first["url"] === "string" ? first["url"].trim() : "";
    const b64 = typeof first["b64_json"] === "string" ? first["b64_json"].trim() : "";
    const width = typeof first["width"] === "number" ? first["width"] : undefined;
    const height = typeof first["height"] === "number" ? first["height"] : undefined;
    const usedModel = typeof first["model"] === "string" ? first["model"] : String(payload["model"]);
    const elapsed = typeof first["elapsed_s"] === "number" ? first["elapsed_s"] : undefined;

    let savedNote = "";
    if (outputPath && b64) {
      const saved = await atomicWriteWorkspaceFile(root, outputPath, Buffer.from(b64, "base64"), MAX_IMAGE_WRITE_BYTES);
      savedNote = ` Saved to ${saved.path} (${saved.size} bytes).`;
    }

    const markdownSrc = imageUrl || (b64 ? `data:image/png;base64,${b64}` : "");
    if (!markdownSrc) {
      throw new Error("Visual endpoint returned neither URL nor base64 image data.");
    }
    const label = name === "upscale_image" ? "Upscaled image" : name === "edit_image" ? "Edited image" : "Generated image";
    const metaParts = [usedModel];
    if (width && height) metaParts.push(`${width}×${height}`);
    if (elapsed !== undefined) metaParts.push(`${elapsed}s`);
    return `![${label}](${markdownSrc})\n\n(${metaParts.join(" · ")})${savedNote}`;
  }
}
