import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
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
  type ServeExit,
  type SessionJournal,
} from "@ancilla/daemon";
import { isProtectedProjectPath } from "../assistant/brain-step.js";
import { extractModelMetadataFromOpenAiPayload, isLocalOrTailscaleUrl } from "../companion/fleet.js";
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
  type ChatImage,
  type ChatMessage,
  type ToolCall,
  type ToolSpec,
} from "../voice/brain.js";
import { CapabilityGuard } from "../security/capabilityGuard.js";
import {
  clampRoundMaxTokens,
  computeHarnessBudget,
  detectDeferredContinuation,
  estimateConversationTokens,
  estimateHistoryTokens,
  estimateMessageTokens,
  findSafeCompactionSplit,
  inferModelContextWindowTokens,
  inspectRasterImageBytes,
  isReadOnlyAgentTool,
  preparePrefixForSummarizer,
  pruneStaleToolImages,
  pruneStaleToolResults,
  stripResidualThinkTags,
  ToolLoopGuard,
  truncateToolOutput,
  WORKSPACE_IMAGES_PREFIX,
  type HarnessBudget,
} from "./localHarness.js";

const MAX_TOOL_ROUNDS = 120;
const MAX_COMPACTIONS_PER_TURN = 6;
const MAX_READ_CHARS = 32_000;
const MAX_CMD_OUTPUT_CHARS = 32_000;
const MAX_RAW_CMD_BUFFER_CHARS = 512_000;
const MAX_WRITE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_WRITE_BYTES = 20 * 1024 * 1024;
const MAX_SINGLE_READ_IMAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_BATCH_READ_IMAGE_BYTES = 32 * 1024 * 1024;
const DEFAULT_READ_IMAGES_PER_CALL = 16;
const MAX_CONSECUTIVE_CONTINUATION_NUDGES = 2;
const MAX_TOTAL_CONTINUATION_NUDGES = 16;
const CMD_TIMEOUT_MS = 90_000;
const VISUAL_TOOL_TIMEOUT_MS = 600_000;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 64_000;
const SUPPORTED_RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const VISION_UNSUPPORTED_RE =
  /(?:does\s+not\s+support|unsupported|cannot\s+(?:process|load|handle)|not\s+supported)[^.\n]{0,50}(?:image|vision|multimodal)|image_url[^.\n]{0,50}(?:not\s+supported|unsupported|invalid|only\s+supported)|mmproj|multimodal\s+projector|missing\s+projector/i;

interface LoadedWorkspaceImage {
  path: string;
  mediaType: string;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  image: ChatImage;
}

interface ExecutedToolOutcome {
  output: string;
  loadedImages?: LoadedWorkspaceImage[];
}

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

function buildApiAgentTools(maxImagesPerCall = DEFAULT_READ_IMAGES_PER_CALL): ToolSpec[] {
  const imageCap = Math.max(1, Math.trunc(maxImagesPerCall));
  return [
    {
      name: "list_folder",
      description:
        "List files and folders inside a directory relative to the workspace root (use '.' for root). Supports pagination via offset and limit for large folders.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative directory path inside the workspace." },
          offset: { type: "integer", description: "Optional 0-based entry offset for pagination (default 0)." },
          limit: { type: "integer", description: "Optional maximum entries to return per page (default 1000, max 2000)." },
        },
      },
    },
    {
      name: "read_file",
      description:
        "Read UTF-8 text from a file inside the workspace (use optional 1-based start_line/end_line for large text files). Supported raster images (PNG, JPEG, WebP, GIF) are loaded for visual inspection automatically.",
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
      name: "read_image",
      description:
        `Load one or more raster image files (.png, .jpg, .jpeg, .webp, .gif) from inside the workspace so you can visually inspect their contents. Accepts \`path\`, \`paths\` (up to ${imageCap} images per call), or \`directory\`/\`folder\` with optional \`offset\`, \`limit\`, and \`sample_every\` pagination to inspect large folders and multi-slice series sequentially.`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to a single workspace image file." },
          paths: {
            type: "array",
            items: { type: "string" },
            description: `Array of up to ${imageCap} relative workspace image paths to inspect together in one call.`,
          },
          directory: {
            type: "string",
            description:
              "Relative workspace directory containing images to load in natural filename order (supports offset, limit, and sample_every pagination).",
          },
          folder: {
            type: "string",
            description: "Alias for directory.",
          },
          offset: {
            type: "integer",
            description: "0-based starting index into the directory's sorted image files (default 0).",
          },
          limit: {
            type: "integer",
            description: `Maximum images to load from the directory in this call (default and max ${imageCap}).`,
          },
          sample_every: {
            type: "integer",
            description: "Optional stride when reading a directory (e.g. 2 inspects every 2nd slice; default 1).",
          },
        },
      },
    },
    {
      name: "search_files",
      description: "Search for files in the workspace whose paths match all words in the query.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search keywords matched against file paths." },
          limit: { type: "integer", description: "Optional maximum number of matching paths to return (default 200, max 500)." },
        },
        required: ["query"],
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
      description: "Replace an exact substring inside an existing UTF-8 file in the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the workspace." },
          old_text: { type: "string", description: "Exact existing text to replace." },
          new_text: { type: "string", description: "Replacement text." },
          replace_all: { type: "boolean", description: "Replace all occurrences when true." },
        },
        required: ["path", "old_text", "new_text"],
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
}

const API_GENERAL_TOOLS: ToolSpec[] = buildApiAgentTools().filter(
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

function parseToolArgs(raw: string): Record<string, unknown> {
  return repairToolCallArguments(raw).parsed ?? {};
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean === "0.0.0.0" ||
    clean === "::1"
  ) {
    return true;
  }
  const ipKind = isIP(clean);
  if (ipKind === 4) {
    const parts = clean.split(".").map(Number);
    const [a = 0, b = 0] = parts;
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (ipKind === 6) {
    return clean === "::1" || clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe80:");
  }
  return false;
}

function normalizeWorkspaceCandidatePath(root: string, requested: string): string {
  const raw = requested.trim();
  if (process.platform !== "win32") return raw;
  const normReq = raw.replace(/\\/g, "/");
  const normRoot = root.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normRoot) return raw;
  const lowerReq = normReq.toLowerCase();
  const lowerRoot = normRoot.toLowerCase();
  if (lowerReq === lowerRoot) return ".";
  if (lowerReq.startsWith(`${lowerRoot}/`)) {
    return normReq.slice(normRoot.length + 1) || ".";
  }
  return raw;
}

async function loadWorkspaceImageFile(root: string, requestedPath: string): Promise<LoadedWorkspaceImage> {
  const candidate = normalizeWorkspaceCandidatePath(root, requestedPath);
  if (!candidate.trim()) {
    throw new Error("image path is required.");
  }
  const resolved = await resolveInRoot(root, candidate, root, { mustExist: true });
  const info = await stat(resolved.abs);
  if (!info.isFile()) {
    throw new Error(`'${resolved.rel}' is not a regular file.`);
  }
  if (info.size === 0) {
    throw new Error(`Image file '${resolved.rel}' is empty.`);
  }
  if (info.size > MAX_SINGLE_READ_IMAGE_BYTES) {
    const mb = Math.round(MAX_SINGLE_READ_IMAGE_BYTES / (1024 * 1024));
    throw new Error(`Image file '${resolved.rel}' exceeds the ${mb} MB per-image limit.`);
  }
  const bytes = await readFile(resolved.abs);
  if (bytes.length === 0) {
    throw new Error(`Image file '${resolved.rel}' is empty.`);
  }
  if (bytes.length > MAX_SINGLE_READ_IMAGE_BYTES) {
    const mb = Math.round(MAX_SINGLE_READ_IMAGE_BYTES / (1024 * 1024));
    throw new Error(`Image file '${resolved.rel}' exceeds the ${mb} MB per-image limit.`);
  }
  const inspected = inspectRasterImageBytes(bytes);
  if (!inspected) {
    throw new Error(`'${resolved.rel}' is not a supported raster image (PNG, JPEG, WebP, or GIF).`);
  }
  return {
    path: resolved.rel,
    mediaType: inspected.mediaType,
    width: inspected.width,
    height: inspected.height,
    sizeBytes: bytes.length,
    image: {
      base64Data: bytes.toString("base64"),
      mediaType: inspected.mediaType,
    },
  };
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
    if (upper.startsWith("ANCILLA_TOKEN") || upper.startsWith("ANCILLA_AUTH") || upper.startsWith("ANCILLA_SECRET")) {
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
        return { externalSessionId: opts.sessionId, modelId: chosen };
      },
      onResumeSession: async (session) => {
        if (!this.histories.has(session.sessionId)) {
          this.histories.set(session.sessionId, this.rebuildHistoryFromItems(session));
        }
        return {
          externalSessionId: session.sessionId,
          modelId: session.modelId ?? config.defaultModelId ?? defaultModelForKind(config.apiKind, config.baseUrl),
        };
      },
      onSetModel: async (session, modelId) => {
        await this.resolveContextWindowTokens(session, modelId, { commitInferred: !this.config.local });
        this.runtime.emitContextUsage(session, session.lastUsedTokens);
      },
      onRunTurn: (ctx) => this.handleRunTurn(ctx),
      onInterruptTurn: async () => undefined,
      onListModels: () => this.handleListModels(),
      onCompactSession: (session) => this.handleCompactSession(session),
      onForkSession: (source, newSessionId) => this.handleForkSession(source, newSessionId),
    });
  }

  private async resolveContextWindowTokens(
    session: CanonicalSessionState,
    modelId: string,
    options?: { commitInferred?: boolean },
  ): Promise<number> {
    const previousResolvedModel = this.resolvedContextModels.get(session.sessionId);
    const modelChanged = previousResolvedModel !== undefined && previousResolvedModel !== modelId;
    if (!modelChanged && session.contextWindowTokens !== null && session.contextWindowTokens > 0) {
      return session.contextWindowTokens;
    }
    const inferredLimit = inferModelContextWindowTokens(modelId);
    if (this.config.brainFactory && !this.config.fetchImpl) {
      const preserved = !modelChanged ? session.contextWindowTokens : null;
      return preserved ?? inferredLimit ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    }
    const models = await this.getRemoteModels();
    if (!models) {
      if (modelChanged) {
        session.contextWindowTokens = null;
        this.resolvedContextModels.set(session.sessionId, modelId);
      }
      if (options?.commitInferred && session.contextWindowTokens == null && inferredLimit !== null) {
        session.contextWindowTokens = inferredLimit;
      }
      return session.contextWindowTokens ?? inferredLimit ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    }
    const stripVariant = (id: string): string => {
      if (/^[A-Za-z]:[\\/]/.test(id)) return id;
      const idx = id.indexOf(":");
      return idx > 0 ? id.slice(0, idx).trim() : id;
    };
    const normTarget = modelId.trim().toLowerCase();
    const bareTarget = stripVariant(modelId).toLowerCase();
    const matched =
      models.find((entry) => entry["modelId"] === modelId) ??
      models.find((entry) => String(entry["modelId"] ?? "").trim().toLowerCase() === normTarget) ??
      models.find((entry) => stripVariant(String(entry["modelId"] ?? "")).toLowerCase() === bareTarget);
    const limit =
      typeof matched?.["contextLimit"] === "number" && Number.isFinite(matched["contextLimit"]) && matched["contextLimit"] > 0
        ? Math.trunc(matched["contextLimit"])
        : null;
    if (limit !== null) {
      session.contextWindowTokens = limit;
    } else if (modelChanged) {
      session.contextWindowTokens = null;
    }
    if (options?.commitInferred && session.contextWindowTokens == null && inferredLimit !== null) {
      session.contextWindowTokens = inferredLimit;
    }
    this.resolvedContextModels.set(session.sessionId, modelId);
    return session.contextWindowTokens ?? inferredLimit ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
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

  clearModelCache(): void {
    this.cachedRemoteModels = null;
  }

  private makeBrainFor(modelId: string, effort?: string | null): BrainProvider {
    if (this.config.brainFactory) {
      return this.config.brainFactory(modelId);
    }
    const apiKey = this.config.resolveApiKey();
    const baseUrl = this.config.baseUrl;
    const local = this.config.local ?? isLocalOrTailscaleUrl(baseUrl);

    if (this.config.apiKind === "anthropic") {
      const inner = new AnthropicProvider({
        baseUrl,
        model: modelId,
        apiKey,
        local,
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
    const inner = new OpenAiCompatibleProvider({
      baseUrl,
      model: modelId,
      apiKey,
      local,
      headers,
      enableThinking: !!effort && effort !== "none",
      localReasoningEffort: effort ?? (modelId === "ancilla-inkling" ? "medium" : null),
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
          models.set(id, {
            ...item,
            ...existing,
            displayLabel:
              existing["displayLabel"] === id && typeof item["displayLabel"] === "string"
                ? item["displayLabel"]
                : existing["displayLabel"],
            isDefault: existing["isDefault"] === true,
          });
        } else {
          models.set(id, { ...item, isDefault: id === defaultId });
        }
      }
      const list = [...models.values()];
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
    const list = [...models.values()];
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
          const contextLimit = numVal(m["input_token_limit"]) ?? inferModelContextWindowTokens(id);
          const outputLimit = numVal(m["max_tokens"]) ?? numVal(m["output_token_limit"]);
          out.push({
            modelId: id,
            displayLabel: strVal(m["display_name"]) ?? id,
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
            (!local ? inferModelContextWindowTokens(id) : null);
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
  ): Promise<{ history: ChatMessage[]; outcome: "compacted" | "noop" | "failed"; tokensBefore: number; tokensAfter: number }> {
    const sys = options.systemPrompt ?? "";
    const tools = options.tools ?? [];
    const tokensBefore = estimateConversationTokens(sys, tools, history);
    const winTokens = options.windowTokens ?? session.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;

    if (options.trigger === "manual" && (history.length < 2 || (history.length <= 2 && estimateHistoryTokens(history) < 200))) {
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
        reason: "Not enough conversation history to compact yet.",
      });
      return { history, outcome: "noop", tokensBefore, tokensAfter: tokensBefore };
    }

    const split = findSafeCompactionSplit(history, options.keepTail, Boolean(options.emergency));
    if (!split || split.prefix.length === 0) {
      return { history, outcome: "noop", tokensBefore, tokensAfter: tokensBefore };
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
      if (prefixTokens >= 120) {
        const modelId = session.modelId ?? this.config.defaultModelId ?? defaultModelForKind(this.config.apiKind, this.config.baseUrl);
        const summaryBrain = this.makeBrainFor(modelId, "none");
        const preparedPrefix = preparePrefixForSummarizer(prefix, Math.floor(winTokens * 0.55));
        const maxSummaryTokens = Math.min(1200, Math.max(384, Math.floor(winTokens * 0.12)));
        try {
          for await (const ev of summaryBrain.stream({
            messages: [
              {
                role: "system",
                content:
                  "Summarize the active objective, pinned constraints, verified file paths, command results, modified files, and key decisions concisely so work can continue seamlessly. Do not call tools or output JSON tool calls.",
              },
              ...preparedPrefix,
              {
                role: "user",
                content: "Write a concise, factual continuation summary covering key findings, verified facts, and next steps. Do not invoke any tools.",
              },
            ],
            tools: [],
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

      const maxPacketChars = Math.max(2400, Math.floor(winTokens * 0.28 * 3.4));
      if (packet.length > maxPacketChars) {
        packet = truncateToolOutput(packet, maxPacketChars, "file", "packet compacted");
      }

      let compacted: ChatMessage[];
      if (tail.length === 0) {
        compacted = options.forMidTurnContinuation
          ? [
              { role: "user", content: `[Compacted prior context]\n\n${packet}` },
              { role: "assistant", content: "Understood. Continuing with the compacted working context." },
              { role: "user", content: "Continue the task from the compacted context above without repeating already-completed work." },
            ]
          : [
              { role: "user", content: "[Compacted prior context]" },
              { role: "assistant", content: packet },
            ];
      } else if (tail[0]?.role === "assistant") {
        compacted = [{ role: "user", content: `[Compacted prior context]\n\n${packet}` }, ...tail];
      } else {
        compacted = [
          { role: "user", content: "[Compacted prior context]" },
          { role: "assistant", content: packet },
          ...tail,
        ];
      }

      this.histories.set(session.sessionId, compacted);
      const tokensAfter = estimateConversationTokens(sys, tools, compacted);
      this.runtime.completeCompaction(session, compactItemId, {
        turnId: options.turnId,
        trigger: options.trigger,
        outcome: "compacted",
        tokensBefore,
        tokensAfter,
        summaryText: packet,
      });
      return { history: compacted, outcome: "compacted", tokensBefore, tokensAfter };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.runtime.completeCompaction(session, compactItemId, {
        turnId: options.turnId,
        trigger: options.trigger,
        outcome: "failed",
        tokensBefore,
        reason,
      });
      return { history, outcome: "failed", tokensBefore, tokensAfter: tokensBefore };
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
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
    };
  }

  private async ensureContextBudgetBeforeRound(params: {
    session: CanonicalSessionState;
    turnId: string;
    history: ChatMessage[];
    systemPrompt: string;
    activeTools: readonly ToolSpec[];
    windowTokens: number;
    budget: HarnessBudget;
    measuredEstimate: number;
    autoCompactionsThisTurn: number;
    signal: AbortSignal;
  }): Promise<{ history: ChatMessage[]; effectiveTokens: number; compacted: boolean; pruned: boolean }> {
    let history = params.history;
    let pruned = false;
    let compacted = false;

    const slidingImgPrune = pruneStaleToolImages(history, {
      maxRecentBatches: params.budget.maxActiveToolImageBatches,
      maxTotalImages: params.budget.maxActiveToolImages,
      maxTotalBase64Chars: params.budget.maxActiveToolBase64Chars,
    });
    if (slidingImgPrune.prunedBatches > 0) {
      history = slidingImgPrune.history;
      this.histories.set(params.session.sessionId, history);
      pruned = true;
    }

    let effectiveTokens = pruned
      ? estimateConversationTokens(params.systemPrompt, params.activeTools, history)
      : Math.max(estimateConversationTokens(params.systemPrompt, params.activeTools, history), params.measuredEstimate);

    if (effectiveTokens >= params.budget.pruneTriggerTokens) {
      const tightImgPrune = pruneStaleToolImages(history, {
        maxRecentBatches: Math.max(1, Math.floor(params.budget.maxActiveToolImageBatches / 2)),
        maxTotalImages: Math.max(4, Math.floor(params.budget.maxActiveToolImages / 2)),
        maxTotalBase64Chars: Math.max(10_000_000, Math.floor(params.budget.maxActiveToolBase64Chars / 2)),
      });
      if (tightImgPrune.prunedBatches > 0) {
        history = tightImgPrune.history;
        this.histories.set(params.session.sessionId, history);
        pruned = true;
      }
      const pruneRes = pruneStaleToolResults(history, {
        keepRecentToolMessages: params.budget.keepRecentToolMessages,
        minChars: params.budget.pruneMinToolChars,
      });
      if (pruneRes.prunedCount > 0) {
        history = pruneRes.history;
        this.histories.set(params.session.sessionId, history);
        pruned = true;
      }
      if (pruned) {
        effectiveTokens = estimateConversationTokens(params.systemPrompt, params.activeTools, history);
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
      }
    }

    return { history, effectiveTokens, compacted, pruned };
  }

  private async streamSingleModelRound(params: {
    brain: BrainProvider;
    modelId: string;
    session: CanonicalSessionState;
    turnId: string;
    messages: ChatMessage[];
    tools: readonly ToolSpec[];
    knownTools: ReadonlySet<string>;
    hasToolLoadedImages?: boolean;
    maxTokens: number;
    signal: AbortSignal;
    temperature?: number;
  }): Promise<{
    assistantText: string;
    toolCalls: ToolCall[];
    roundIn: number;
    roundOut: number;
    roundCached: number;
    roundReasoning: number;
    sawUsage: boolean;
    doneReason: "stop" | "tool" | "length";
    overflowError: string | null;
    visionUnsupportedError: string | null;
  }> {
    let reasoningItemId: string | null = null;
    let msgItemId: string | null = null;
    let assistantText = "";
    const toolCalls: ToolCall[] = [];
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
    })) {
      if (ev.type === "thought") {
        if (!reasoningItemId) {
          reasoningItemId = this.runtime.startReasoning(params.session, params.turnId);
        }
        this.runtime.deltaReasoning(params.session, params.turnId, reasoningItemId, ev.delta);
      } else if (ev.type === "text") {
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
        if (reasoningItemId) {
          this.runtime.completeReasoning(params.session, params.turnId, reasoningItemId);
          reasoningItemId = null;
        }
        toolCalls.push(ev.call);
      } else if (ev.type === "usage") {
        roundIn = ev.inputTokens;
        roundOut = ev.outputTokens;
        roundCached = ev.cachedTokens ?? 0;
        roundReasoning = ev.reasoningTokens ?? 0;
        sawUsage = true;
      } else if (ev.type === "done") {
        doneReason = ev.reason;
      } else if (ev.type === "error") {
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
            toolCalls,
            roundIn,
            roundOut,
            roundCached,
            roundReasoning,
            sawUsage,
            doneReason,
            overflowError: ev.message,
            visionUnsupportedError: null,
          };
        }
        if (
          params.hasToolLoadedImages &&
          (VISION_UNSUPPORTED_RE.test(ev.message) ||
            (/image_url/i.test(ev.message) && /\b(?:unsupported|invalid|not\s+supported|cannot|only\s+supported)\b/i.test(ev.message)))
        ) {
          return {
            assistantText,
            toolCalls,
            roundIn,
            roundOut,
            roundCached,
            roundReasoning,
            sawUsage,
            doneReason,
            overflowError: null,
            visionUnsupportedError: ev.message,
          };
        }
        throw new Error(ev.message);
      }
    }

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

    return {
      assistantText: stripResidualThinkTags(visibleText),
      toolCalls,
      roundIn,
      roundOut,
      roundCached,
      roundReasoning,
      sawUsage,
      doneReason,
      overflowError: null,
      visionUnsupportedError: null,
    };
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
    const thinkingEnabled = Boolean(ctx.reasoningEffort && ctx.reasoningEffort !== "none");
    const brain = this.makeBrainFor(modelId, ctx.reasoningEffort);
    const resolvedWindowTokens = await this.resolveContextWindowTokens(session, modelId, {
      commitInferred: !this.config.local,
    });
    const turnBudget = computeHarnessBudget(resolvedWindowTokens, {
      thinkingEnabled,
      effort: ctx.reasoningEffort,
    });

    const existingHistory = this.histories.get(session.sessionId);
    let history: ChatMessage[];
    if (existingHistory) {
      history = existingHistory;
    } else {
      // The runtime already journaled this turn. Its prompt and attachments are appended below.
      history = this.rebuildHistoryFromItems(session, turnId);
      this.histories.set(session.sessionId, history);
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
    const yoloMode = session.approvalMode === "allowAll";
    const remoteCatalog =
      !this.config.brainFactory || Boolean(this.config.fetchImpl)
        ? (this.cachedRemoteModels?.models ?? (await this.getRemoteModels()))
        : null;
    const isVisualOnly = isVisualOnlyModelEntry(modelId, remoteCatalog);
    const visualSelection = isVisualOnly ? { tools: [], defaults: {} } : selectVisualTools(remoteCatalog, this.config.customModels);
    const activeTools = isVisualOnly
      ? []
      : [...(hasWorkspace ? buildApiAgentTools(turnBudget.maxImagesPerCall) : API_GENERAL_TOOLS), ...visualSelection.tools];
    const knownTools = new Set(activeTools.map((t) => t.name));
    const visualInstruction =
      visualSelection.tools.length > 0
        ? " You also have visual tools (generate_image, edit_image, upscale_image); when any returns a Markdown image link like ![...](/api/mesh/media/...), include that exact Markdown image link verbatim in your final response so the user sees the image inline."
        : "";
    const yoloInstruction = yoloMode
      ? " YOLO auto-approval mode is active: you already have full permission to explore all accessible project subdirectories and complete multi-step reads or analyses without asking the user for confirmation to continue."
      : "";
    const systemPrompt = isVisualOnly
      ? "Follow the user's visual request directly."
      : hasWorkspace
        ? [
            `You are an autonomous coding and analysis agent working inside workspace "${resolvedWorkspace}".`,
            `Explore the accessible workspace directory thoroughly with list_folder, search_files, read_file, and read_image (for up to ${turnBudget.maxImagesPerCall} PNG/JPEG/WebP/GIF images per call via \`paths\` or \`directory\`+\`offset\`+\`limit\`) before answering or editing.`,
            "When viewing local workspace images, call read_image directly (never claim you cannot view local images or ask the user to upload attachments unless a non-vision model explicitly rejects image inputs).",
            "Execute multi-step investigations and tasks autonomously to completion in a single turn: immediately invoke the next tool rather than stopping to narrate what you will inspect next or ask whether to proceed with remaining batches/slices, never let a trailing disclaimer interrupt incomplete work, and only finish once the full requested analysis or task is complete (or a genuine blocker requires user input).",
            yoloInstruction.trim(),
            "Use edit_file or write_file for targeted changes, shell to run builds/tests when needed, and web_fetch for public URLs.",
            "Be concise, accurate, and never fabricate command output or file contents.",
          ]
            .filter(Boolean)
            .join(" ") + visualInstruction
        : [
            "You are a helpful, autonomous AI assistant.",
            "Answer clearly, accurately, and concisely.",
            "When tools are needed, execute multi-step investigations through completion in a single turn without stopping to announce future tool calls.",
            "Use web_search or web_fetch only when live public web information is needed, and never fabricate facts or outputs.",
          ].join(" ") + visualInstruction;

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
    thinkingEnabled: boolean;
    brain: BrainProvider;
    history: ChatMessage[];
    activeTools: readonly ToolSpec[];
    knownTools: ReadonlySet<string>;
    systemPrompt: string;
  }): Promise<void> {
    const { ctx, session, turnId, signal, modelId, thinkingEnabled, brain, activeTools, knownTools, systemPrompt } = loopCtx;
    let { history } = loopCtx;

    const loopGuard = new ToolLoopGuard();
    let lastMeasuredPromptTokens = 0;
    let lastMeasuredOutputTokens = 0;
    let unmeasuredAddedTokens = 0;
    let autoCompactionsThisTurn = 0;
    let lengthRecoveryUsed = false;
    let consecutiveContinuationNudges = 0;
    let totalContinuationNudges = 0;
    let executedAnyTools = false;
    let didFinishWithoutTools = false;

    const getEffectiveWindowTokens = (): number =>
      session.contextWindowTokens ?? inferModelContextWindowTokens(modelId) ?? DEFAULT_CONTEXT_WINDOW_TOKENS;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      if (signal.aborted) return;

      let windowTokens = getEffectiveWindowTokens();
      let budget = computeHarnessBudget(windowTokens, { thinkingEnabled, effort: ctx.reasoningEffort });

      const measuredEstimate =
        lastMeasuredPromptTokens > 0 ? lastMeasuredPromptTokens + lastMeasuredOutputTokens + unmeasuredAddedTokens : 0;
      const preflight = await this.ensureContextBudgetBeforeRound({
        session,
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
      if (preflight.pruned || preflight.compacted) {
        lastMeasuredPromptTokens = 0;
        lastMeasuredOutputTokens = 0;
        unmeasuredAddedTokens = 0;
      }
      if (preflight.compacted) {
        autoCompactionsThisTurn += 1;
      }
      let effectiveTokens = preflight.effectiveTokens;

      let roundOutcome: Awaited<ReturnType<ApiAgentHost["streamSingleModelRound"]>> | null = null;
      let overflowAttempts = 0;
      let visionStripUsed = false;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (signal.aborted) return;
        windowTokens = getEffectiveWindowTokens();
        budget = computeHarnessBudget(windowTokens, { thinkingEnabled, effort: ctx.reasoningEffort });
        const hasToolLoadedImages = history.some(
          (m) => m.role === "user" && m.content.startsWith(WORKSPACE_IMAGES_PREFIX) && Boolean(m.images && m.images.length > 0),
        );
        const maxTokens = clampRoundMaxTokens(budget.maxOutputTokens, windowTokens, effectiveTokens);

        const attemptResult = await this.streamSingleModelRound({
          brain,
          modelId,
          session,
          turnId,
          messages: [{ role: "system", content: systemPrompt }, ...history],
          tools: activeTools,
          knownTools,
          hasToolLoadedImages,
          maxTokens,
          signal,
        });
        if (attemptResult.visionUnsupportedError && !visionStripUsed) {
          visionStripUsed = true;
          const stripped = pruneStaleToolImages(history, {
            maxRecentBatches: 0,
            maxTotalImages: 0,
            maxTotalBase64Chars: 0,
          });
          history = stripped.history.map((m) =>
            m.role === "user" && m.content.startsWith("[Previously inspected workspace image(s) omitted")
              ? {
                  role: "user",
                  content:
                    "[This model endpoint does not support visual image inputs. Inform the user clearly that a vision-capable model is required to inspect local images.]",
                }
              : m,
          );
          this.histories.set(session.sessionId, history);
          lastMeasuredPromptTokens = 0;
          lastMeasuredOutputTokens = 0;
          unmeasuredAddedTokens = 0;
          effectiveTokens = estimateConversationTokens(systemPrompt, activeTools, history);
          continue;
        }
        if (attemptResult.visionUnsupportedError) {
          throw new Error(attemptResult.visionUnsupportedError);
        }
        if (!attemptResult.overflowError) {
          roundOutcome = attemptResult;
          break;
        }
        if (overflowAttempts >= 2) {
          throw new Error(attemptResult.overflowError);
        }
        const overflowIdx = overflowAttempts;
        overflowAttempts += 1;

        const parsedLimit = parseContextLimitFromError(attemptResult.overflowError);
        if (parsedLimit && (!session.contextWindowTokens || parsedLimit < session.contextWindowTokens)) {
          session.contextWindowTokens = parsedLimit;
          windowTokens = parsedLimit;
        }
        const emergencyImagePrune = pruneStaleToolImages(history, {
          maxRecentBatches: overflowIdx === 0 ? 1 : 0,
          maxTotalImages: overflowIdx === 0 ? 4 : 0,
        });
        if (emergencyImagePrune.prunedBatches > 0) {
          history = emergencyImagePrune.history;
          this.histories.set(session.sessionId, history);
        }
        const emergencyPrune = pruneStaleToolResults(history, {
          keepRecentToolMessages: overflowIdx === 0 ? 1 : 0,
          minChars: 300,
        });
        if (emergencyPrune.prunedCount > 0) {
          history = emergencyPrune.history;
          this.histories.set(session.sessionId, history);
        }
        const emergencyRes = await this.compactHistory(session, history, {
          trigger: "auto",
          turnId,
          keepTail: overflowIdx === 0 ? 2 : 0,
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
        } else if (overflowIdx === 0) {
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
        await this.resolveContextWindowTokens(session, modelId, { commitInferred: true });
        if (session.contextWindowTokens !== null) {
          this.runtime.emitContextUsage(session, session.lastUsedTokens);
        }
      }

      let { assistantText, toolCalls } = roundOutcome;
      let effectiveDoneReason = roundOutcome.doneReason;
      if (roundOutcome.sawUsage && roundOutcome.roundIn > 0) {
        lastMeasuredPromptTokens = roundOutcome.roundIn;
        lastMeasuredOutputTokens = roundOutcome.roundOut;
        unmeasuredAddedTokens = 0;
      } else {
        unmeasuredAddedTokens += estimateMessageTokens({ role: "assistant", content: assistantText, ...(toolCalls.length > 0 ? { toolCalls } : {}) });
      }

      if (toolCalls.length === 0 && effectiveDoneReason === "length" && assistantText.trim() === "" && !lengthRecoveryUsed) {
        lengthRecoveryUsed = true;
        const fastBrain = this.makeBrainFor(modelId, "none");
        const recoveryMaxTokens = clampRoundMaxTokens(Math.min(4096, budget.maxOutputTokens), windowTokens, effectiveTokens);
        const recovery = await this.streamSingleModelRound({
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
        });
        assistantText = recovery.assistantText;
        toolCalls = recovery.toolCalls;
        effectiveDoneReason = recovery.doneReason;
        if (recovery.sawUsage && recovery.roundIn > 0) {
          lastMeasuredPromptTokens = recovery.roundIn;
          lastMeasuredOutputTokens = recovery.roundOut;
          unmeasuredAddedTokens = 0;
        }
      }

      if (toolCalls.length === 0) {
        const trimmedReply = assistantText.trim();
        if (
          trimmedReply === "" &&
          effectiveDoneReason === "stop" &&
          round < MAX_TOOL_ROUNDS - 1 &&
          consecutiveContinuationNudges < MAX_CONSECUTIVE_CONTINUATION_NUDGES &&
          totalContinuationNudges < MAX_TOTAL_CONTINUATION_NUDGES
        ) {
          consecutiveContinuationNudges += 1;
          totalContinuationNudges += 1;
          const nudgeMsg: ChatMessage = {
            role: "user",
            content:
              "Your previous response contained no visible reply or tool call. Either invoke the next required tool now or provide your complete final answer directly.",
          };
          history.push(nudgeMsg);
          unmeasuredAddedTokens += estimateMessageTokens(nudgeMsg);
          continue;
        }

        const continuation =
          trimmedReply !== "" && effectiveDoneReason !== "length" && activeTools.length > 0
            ? detectDeferredContinuation(trimmedReply, {
                hasTools: true,
                executedAnyTools,
                yoloMode: session.approvalMode === "allowAll",
              })
            : { shouldContinue: false, reason: null };
        if (
          round < MAX_TOOL_ROUNDS - 1 &&
          consecutiveContinuationNudges < MAX_CONSECUTIVE_CONTINUATION_NUDGES &&
          totalContinuationNudges < MAX_TOTAL_CONTINUATION_NUDGES &&
          continuation.shouldContinue
        ) {
          consecutiveContinuationNudges += 1;
          totalContinuationNudges += 1;
          const prevAssistantMsg: ChatMessage = { role: "assistant", content: assistantText };
          const nudgeContent =
            continuation.reason === "yolo-permission-pause"
              ? "YOLO auto-approval mode is enabled: you already have full permission to explore all accessible subdirectories and process remaining batches without asking the user. Invoke the next tool(s) immediately now (use read_image with `paths` or `directory`/`offset`/`limit`, list_folder, search_files, or read_file) and continue until the entire task or series is complete."
              : "Do not pause to announce future steps without calling a tool. Execute the next step immediately by invoking the appropriate tool(s) now (use read_image to inspect local image files, list_folder to browse folders, or read_file for text files). Continue autonomously until the entire requested task or analysis is finished, then provide one complete consolidated final response covering all findings.";
          const nudgeMsg: ChatMessage = {
            role: "user",
            content: nudgeContent,
          };
          history.push(prevAssistantMsg, nudgeMsg);
          unmeasuredAddedTokens += estimateMessageTokens(prevAssistantMsg) + estimateMessageTokens(nudgeMsg);
          continue;
        }

        if (trimmedReply !== "") {
          history.push({ role: "assistant", content: assistantText });
          didFinishWithoutTools = true;
        }
        break;
      }

      consecutiveContinuationNudges = 0;

      const normalizedCalls = toolCalls.map((call) => {
        const repaired = repairToolCallArguments(call.arguments);
        return repaired.repaired ? { ...call, arguments: repaired.json } : call;
      });
      history.push({ role: "assistant", content: assistantText, toolCalls: normalizedCalls });
      executedAnyTools = true;

      const toolLimits = {
        maxReadChars: budget.maxReadChars,
        maxCmdOutputChars: budget.maxCmdOutputChars,
        maxImagesPerCall: budget.maxImagesPerCall,
        maxBatchImageBytes: budget.maxBatchImageBytes,
      };
      const roundCandidateImages: LoadedWorkspaceImage[] = [];
      const appendToolResult = (call: ToolCall, outcome: ExecutedToolOutcome): void => {
        const rawOutput = outcome.output;
        const isErr = rawOutput.startsWith("Error:");
        const warning = loopGuard.record(call.name, parseToolArgs(call.arguments), isErr);
        const finalContent = warning ? `${rawOutput}\n\n${warning}` : rawOutput;
        const toolMsg: ChatMessage = {
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: finalContent,
        };
        history.push(toolMsg);
        unmeasuredAddedTokens += estimateMessageTokens(toolMsg);
        if (outcome.loadedImages && outcome.loadedImages.length > 0) {
          roundCandidateImages.push(...outcome.loadedImages);
        }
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
          const outcomes = await Promise.all(
            batch.map((c) => this.executeToolWithApproval(session, turnId, c, signal, toolLimits)),
          );
          for (let j = 0; j < batch.length; j += 1) {
            appendToolResult(batch[j]!, outcomes[j]!);
          }
        } else {
          const outcome = await this.executeToolWithApproval(session, turnId, current, signal, toolLimits);
          appendToolResult(current, outcome);
          idx += 1;
        }
      }

      if (roundCandidateImages.length > 0) {
        const roundLoadedImages: LoadedWorkspaceImage[] = [];
        const skippedRoundPaths: string[] = [];
        let roundBytes = 0;
        for (const item of roundCandidateImages) {
          if (
            roundLoadedImages.length >= budget.maxImagesPerCall ||
            (roundLoadedImages.length > 0 && roundBytes + item.sizeBytes > budget.maxBatchImageBytes)
          ) {
            skippedRoundPaths.push(item.path);
            continue;
          }
          roundLoadedImages.push(item);
          roundBytes += item.sizeBytes;
        }
        if (roundLoadedImages.length > 0) {
          const pathsList = roundLoadedImages.map((i) => i.path).join(", ");
          const skippedNote =
            skippedRoundPaths.length > 0
              ? `\n(Omitted ${skippedRoundPaths.length} additional image(s) from this round to stay within the ${budget.maxImagesPerCall}-image / ${Math.round(budget.maxBatchImageBytes / (1024 * 1024))} MB per-round budget: ${skippedRoundPaths.join(", ")}. Call read_image again to inspect them next.)`
              : "";
          const imageMsg: ChatMessage = {
            role: "user",
            content: `${WORKSPACE_IMAGES_PREFIX} ${pathsList}]\nInspect the attached image(s) and continue executing the user's request.${skippedNote}`,
            images: roundLoadedImages.map((i) => i.image),
          };
          history.push(imageMsg);
          unmeasuredAddedTokens += estimateMessageTokens(imageMsg);
        }
      }
    }

    if (!didFinishWithoutTools && executedAnyTools && !signal.aborted) {
      const windowTokens = getEffectiveWindowTokens();
      const budget = computeHarnessBudget(windowTokens, { thinkingEnabled, effort: ctx.reasoningEffort });
      const measuredEstimate =
        lastMeasuredPromptTokens > 0 ? lastMeasuredPromptTokens + lastMeasuredOutputTokens + unmeasuredAddedTokens : 0;
      const preflight = await this.ensureContextBudgetBeforeRound({
        session,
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
      });
      if (finalOutcome.assistantText.trim() !== "") {
        history.push(synthesisPrompt, { role: "assistant", content: finalOutcome.assistantText });
      }
    }
  }

  private async executeToolWithApproval(
    session: CanonicalSessionState,
    turnId: string,
    call: ToolCall,
    signal: AbortSignal,
    limits: {
      maxReadChars: number;
      maxCmdOutputChars: number;
      maxImagesPerCall?: number;
      maxBatchImageBytes?: number;
    } = {
      maxReadChars: MAX_READ_CHARS,
      maxCmdOutputChars: MAX_CMD_OUTPUT_CHARS,
      maxImagesPerCall: DEFAULT_READ_IMAGES_PER_CALL,
      maxBatchImageBytes: DEFAULT_BATCH_READ_IMAGE_BYTES,
    },
  ): Promise<ExecutedToolOutcome> {
    const args = parseToolArgs(call.arguments);
    const cmdText = call.name === "shell" && typeof args["command"] === "string" ? args["command"] : undefined;
    const itemId = this.runtime.startToolCall(session, turnId, {
      tool: call.name,
      args: call.arguments,
      commandText: cmdText,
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
        return { output: `Error: ${msg}` };
      }
      const hist = this.histories.get(session.sessionId) ?? [];
      const hasExternalTaint = hist.some(
        (m) =>
          m.content.includes("[quarantined-directive-removed]") ||
          m.content.includes("Upstream step outputs (reference data only") ||
          m.content.includes("external:"),
      );
      const guard = new CapabilityGuard();
      const guardDecision = hasExternalTaint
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
          return { output: `Error: ${reason}` };
        }
      }
    }

    try {
      const outcome = await this.runToolBody(session, turnId, itemId, call.name, args, signal, limits);
      this.runtime.completeToolCall(session, turnId, itemId, {
        status: "completed",
        output: outcome.output,
      });
      return outcome;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.runtime.completeToolCall(session, turnId, itemId, {
        status: "failed",
        output: msg,
        failureReason: msg,
      });
      return { output: `Error: ${msg}` };
    }
  }

  private async runToolBody(
    session: CanonicalSessionState,
    turnId: string,
    itemId: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    limits: {
      maxReadChars: number;
      maxCmdOutputChars: number;
      maxImagesPerCall?: number;
      maxBatchImageBytes?: number;
    } = {
      maxReadChars: MAX_READ_CHARS,
      maxCmdOutputChars: MAX_CMD_OUTPUT_CHARS,
      maxImagesPerCall: DEFAULT_READ_IMAGES_PER_CALL,
      maxBatchImageBytes: DEFAULT_BATCH_READ_IMAGE_BYTES,
    },
  ): Promise<ExecutedToolOutcome> {
    const root = session.workspaceRoot || process.cwd();
    const maxImagesPerCall = Math.max(1, limits.maxImagesPerCall ?? DEFAULT_READ_IMAGES_PER_CALL);
    const maxBatchImageBytes = Math.max(MAX_SINGLE_READ_IMAGE_BYTES, limits.maxBatchImageBytes ?? DEFAULT_BATCH_READ_IMAGE_BYTES);
    const parseIntParam = (raw: unknown, min: number): number | null => {
      const n =
        typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
      return Number.isFinite(n) && n >= min ? Math.trunc(n) : null;
    };

    if (name === "list_folder") {
      const rawReq = typeof args["path"] === "string" && args["path"].trim() !== "" ? args["path"] : ".";
      const requested = normalizeWorkspaceCandidatePath(root, rawReq);
      const listing = await listFolder(root, root, requested);
      const offset = parseIntParam(args["offset"], 0) ?? 0;
      const limit = Math.min(2000, parseIntParam(args["limit"], 1) ?? 1000);
      const page = listing.entries.slice(offset, offset + limit);
      const lines = page.map(
        (e) => `${e.kind === "dir" ? "[dir]" : "[file]"} ${e.path}${e.kind === "file" ? ` (${e.size} B)` : ""}`,
      );
      if (listing.entries.length === 0) {
        return { output: "(empty folder)" };
      }
      const startNum = page.length > 0 ? offset + 1 : 0;
      const endNum = offset + page.length;
      if (endNum < listing.entries.length || offset > 0 || listing.truncated) {
        const nextHint = endNum < listing.entries.length ? `; pass offset: ${endNum} for more` : "";
        lines.push(`... (showing entries ${startNum}-${endNum} of ${listing.entries.length}${listing.truncated ? "+" : ""}${nextHint})`);
      }
      return { output: lines.join("\n") };
    }

    if (name === "read_file") {
      const rawReq = typeof args["path"] === "string" ? args["path"] : "";
      if (!rawReq.trim()) throw new Error("path is required.");
      const requested = normalizeWorkspaceCandidatePath(root, rawReq);
      const file = await readProjectFile(root, root, requested);
      if (file.content === undefined) {
        if (file.kind === "image") {
          try {
            const loaded = await loadWorkspaceImageFile(root, file.path || requested);
            const dims = loaded.width && loaded.height ? `, ${loaded.width}×${loaded.height}` : "";
            const kb = Math.max(1, Math.round(loaded.sizeBytes / 1024));
            return {
              output: `Loaded image ${loaded.path} (${loaded.mediaType}${dims}, ${kb} KB). The image is attached in the following message for direct visual inspection. (Tip: use read_image with \`paths\` or \`directory\` to inspect up to ${maxImagesPerCall} images in one call.)`,
              loadedImages: [loaded],
            };
          } catch (imgErr) {
            const detail = imgErr instanceof Error ? imgErr.message : String(imgErr);
            return { output: `[${file.kind}: ${file.path}, ${file.size} bytes — ${detail}]` };
          }
        }
        return { output: `[${file.kind}: ${file.path}, ${file.size} bytes — binary/media file]` };
      }
      const startLine = parseIntParam(args["start_line"], 1);
      const endLine = parseIntParam(args["end_line"], 1);
      if (startLine !== null || endLine !== null) {
        const lines = file.content.split(/\r?\n/);
        const totalLines = lines.length;
        const start = startLine !== null ? Math.max(1, Math.min(startLine, Math.max(1, totalLines))) : 1;
        const end = endLine !== null ? Math.max(start, Math.min(endLine, totalLines)) : totalLines;
        const sliced = totalLines === 0 ? "" : lines.slice(start - 1, end).join("\n");
        const body = truncateToolOutput(
          sliced,
          limits.maxReadChars,
          "file",
          `narrow start_line/end_line range (total ${totalLines} lines)`,
        );
        return { output: `[${file.path} lines ${start}-${end} of ${totalLines}]\n${body}` };
      }
      if (file.content.length <= limits.maxReadChars) {
        return { output: file.content };
      }
      const totalLines = file.content.split(/\r?\n/).length;
      return {
        output: truncateToolOutput(
          file.content,
          limits.maxReadChars,
          "file",
          `use read_file with start_line/end_line (${totalLines} lines total)`,
        ),
      };
    }

    if (name === "read_image") {
      const candidateItems: Array<{ path: string; dirIndex: number | null }> = [];
      const seenPaths = new Set<string>();
      const pushCandidate = (raw: unknown, dirIndex: number | null = null): void => {
        if (typeof raw !== "string") return;
        const trimmed = raw.trim();
        if (!trimmed || seenPaths.has(trimmed)) return;
        seenPaths.add(trimmed);
        candidateItems.push({ path: trimmed, dirIndex });
      };
      if (Array.isArray(args["paths"])) {
        for (const entry of args["paths"]) {
          pushCandidate(entry);
        }
      }
      pushCandidate(args["path"]);

      const rawDir =
        typeof args["directory"] === "string" && args["directory"].trim() !== ""
          ? args["directory"]
          : typeof args["folder"] === "string" && args["folder"].trim() !== ""
            ? args["folder"]
            : "";
      let dirMeta: {
        label: string;
        totalImages: number;
        startOffset: number;
        sampleEvery: number;
        nextCursor: number;
        selectedCount: number;
      } | null = null;
      if (rawDir) {
        const dirReq = normalizeWorkspaceCandidatePath(root, rawDir);
        const listing = await listFolder(root, root, dirReq);
        const imageEntries = listing.entries.filter(
          (e) => e.kind === "file" && SUPPORTED_RASTER_IMAGE_EXT_RE.test(e.name),
        );
        const dirLabel = listing.path || ".";
        if (imageEntries.length === 0) {
          const hasSubdirs = listing.entries.some((e) => e.kind === "dir");
          const hint = hasSubdirs ? " (subdirectories present — call read_image on a subdirectory or list_folder first)" : "";
          throw new Error(`No supported image files (.png, .jpg, .jpeg, .webp, .gif) found in '${dirLabel}'${hint}.`);
        }
        const offset = parseIntParam(args["offset"], 0) ?? 0;
        if (offset >= imageEntries.length) {
          return {
            output: `No remaining image files in ${dirLabel} at offset ${offset} (${imageEntries.length} total image(s)).`,
          };
        }
        const sampleEvery = parseIntParam(args["sample_every"], 1) ?? 1;
        const reqLimit = Math.min(maxImagesPerCall, parseIntParam(args["limit"], 1) ?? maxImagesPerCall);
        let cursor = offset;
        let selectedCount = 0;
        while (cursor < imageEntries.length && selectedCount < reqLimit) {
          pushCandidate(imageEntries[cursor]!.path, cursor);
          selectedCount += 1;
          cursor += sampleEvery;
        }
        dirMeta = {
          label: dirLabel,
          totalImages: imageEntries.length,
          startOffset: offset,
          sampleEvery,
          nextCursor: cursor,
          selectedCount,
        };
      }

      if (candidateItems.length === 0) {
        throw new Error("path, paths, or directory is required.");
      }

      const loadedImages: LoadedWorkspaceImage[] = [];
      const summaryLines: string[] = [];
      const errors: string[] = [];
      const deferred: string[] = [];
      let firstDeferredDirIdx: number | null = null;
      let totalBytes = 0;

      for (const item of candidateItems) {
        if (loadedImages.length >= maxImagesPerCall) {
          deferred.push(item.path);
          if (item.dirIndex !== null && firstDeferredDirIdx === null) {
            firstDeferredDirIdx = item.dirIndex;
          }
          continue;
        }
        try {
          const loaded = await loadWorkspaceImageFile(root, item.path);
          if (loadedImages.length > 0 && totalBytes + loaded.sizeBytes > maxBatchImageBytes) {
            deferred.push(item.path);
            if (item.dirIndex !== null) {
              firstDeferredDirIdx = item.dirIndex;
              break;
            }
            continue;
          }
          loadedImages.push(loaded);
          totalBytes += loaded.sizeBytes;
          const dims = loaded.width && loaded.height ? `, ${loaded.width}×${loaded.height}` : "";
          const kb = Math.max(1, Math.round(loaded.sizeBytes / 1024));
          summaryLines.push(`- ${loaded.path} (${loaded.mediaType}${dims}, ${kb} KB)`);
        } catch (err) {
          errors.push(`${item.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (loadedImages.length === 0) {
        if (errors.length > 0) {
          throw new Error(errors.join("; "));
        }
        throw new Error("No valid workspace images could be loaded.");
      }

      const header = dirMeta
        ? `Loaded ${loadedImages.length} image${loadedImages.length === 1 ? "" : "s"} from ${dirMeta.label} (offset ${dirMeta.startOffset}, ${dirMeta.totalImages} total matching images${dirMeta.sampleEvery > 1 ? `, sample_every=${dirMeta.sampleEvery}` : ""}):`
        : `Loaded ${loadedImages.length} image${loadedImages.length === 1 ? "" : "s"}:`;
      const outParts = [
        header,
        ...summaryLines,
        "The image(s) are attached in the following message for direct visual inspection.",
      ];
      if (dirMeta) {
        const resumeCursor = firstDeferredDirIdx ?? dirMeta.nextCursor;
        if (resumeCursor < dirMeta.totalImages) {
          const remaining = dirMeta.totalImages - resumeCursor;
          const strideArg = dirMeta.sampleEvery > 1 ? ` and sample_every=${dirMeta.sampleEvery}` : "";
          outParts.push(
            `Remaining ${remaining} image index position(s) in ${dirMeta.label}; call read_image with directory="${dirMeta.label}", offset=${resumeCursor}${strideArg} to inspect next.`,
          );
        }
      } else if (deferred.length > 0) {
        outParts.push(
          `Deferred ${deferred.length} additional path(s) (max ${maxImagesPerCall} images / ${Math.round(maxBatchImageBytes / (1024 * 1024))} MB per call): ${deferred.join(", ")}. Call read_image again to inspect them next.`,
        );
      }
      if (errors.length > 0) {
        outParts.push(`Skipped ${errors.length} path(s): ${errors.join("; ")}`);
      }
      return {
        output: outParts.join("\n"),
        loadedImages,
      };
    }

    if (name === "search_files") {
      const query = typeof args["query"] === "string" ? args["query"] : "";
      if (!query.trim()) throw new Error("query is required.");
      const limit = Math.min(500, parseIntParam(args["limit"], 1) ?? 200);
      const matches = await searchProjectFiles(root, query, limit);
      return { output: matches.length > 0 ? matches.map((m) => m.path).join("\n") : "(no matching files)" };
    }

    if (name === "write_file") {
      const requested = typeof args["path"] === "string" ? args["path"] : "";
      const content = typeof args["content"] === "string" ? args["content"] : null;
      if (!requested.trim() || content === null) throw new Error("path and content are required.");
      const saved = await atomicWriteWorkspaceFile(root, requested, content);
      return { output: `Wrote ${saved.path} (${saved.size} bytes).` };
    }

    if (name === "edit_file") {
      const requested = typeof args["path"] === "string" ? args["path"] : "";
      const oldText = typeof args["old_text"] === "string" ? args["old_text"] : "";
      const newText = typeof args["new_text"] === "string" ? args["new_text"] : null;
      const replaceAll = args["replace_all"] === true;
      if (!requested.trim() || !oldText || newText === null) {
        throw new Error("path, old_text, and new_text are required.");
      }
      const { rel } = await resolveSafeWritePath(root, requested);
      const current = await readProjectFile(root, root, rel);
      if (current.content === undefined) throw new Error(`${rel} is a binary file.`);
      let count = 0;
      let idx = 0;
      while ((idx = current.content.indexOf(oldText, idx)) !== -1) {
        count += 1;
        idx += oldText.length;
      }
      if (count === 0) throw new Error(`old_text not found in ${rel}.`);
      if (count > 1 && !replaceAll) {
        throw new Error(`old_text matched ${count} times in ${rel}; pass replace_all: true or add context.`);
      }
      const firstIdx = current.content.indexOf(oldText);
      const updated = replaceAll
        ? current.content.split(oldText).join(newText)
        : `${current.content.slice(0, firstIdx)}${newText}${current.content.slice(firstIdx + oldText.length)}`;
      const saved = await writeProjectFile(root, root, rel, updated, current.mtimeMs);
      return { output: `Edited ${saved.path} (${count} replacement${count === 1 ? "" : "s"}, ${saved.size} bytes).` };
    }

    if (name === "shell") {
      const command = typeof args["command"] === "string" ? args["command"].trim() : "";
      if (!command) throw new Error("command is required.");
      const shellBin = process.platform === "win32" ? "powershell.exe" : "/bin/sh";
      const shellArgs = process.platform === "win32" ? ["-NoProfile", "-Command", command] : ["-lc", command];
      return new Promise<ExecutedToolOutcome>((resolveCmd, rejectCmd) => {
        const child = spawn(shellBin, shellArgs, {
          cwd: root,
          env: scrubbedWorkspaceEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let out = "";
        let streamSent = 0;
        let timedOut = false;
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
          try {
            child.kill("SIGTERM");
          } catch {
            /* ignore */
          }
        }, CMD_TIMEOUT_MS);
        timer.unref?.();
        const onAbort = (): void => {
          try {
            child.kill("SIGTERM");
          } catch {
            /* ignore */
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          rejectCmd(err);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          const header = timedOut ? "[timed out]" : `[exit ${code ?? 0}]`;
          const trimmed = out.trim();
          const body = trimmed
            ? truncateToolOutput(trimmed, limits.maxCmdOutputChars, "command", "rerun targeted command if full output is needed")
            : "(no output)";
          resolveCmd({ output: `${header}\n${body}` });
        });
      });
    }

    if (name === "web_search") {
      const query = typeof args["query"] === "string" ? args["query"].trim() : "";
      if (!query) {
        throw new Error("query is required.");
      }
      const doFetch = this.config.fetchImpl ?? fetch;
      const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const resp = await doFetch(ddgUrl, {
        headers: { "user-agent": "Ancilla/1.0 (+https://github.com/aleff-ferreira/ancilla)" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!resp.ok) {
        throw new Error(`Search HTTP ${resp.status}`);
      }
      const html = await resp.text();
      const results: { title: string; url: string }[] = [];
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
        const title = (match[2] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        if (/^https?:\/\//i.test(rawHref) && title && !results.some((r) => r.url === rawHref)) {
          results.push({ title, url: rawHref });
        }
        if (results.length >= 10) break;
      }
      return { output: JSON.stringify({ query, results }, null, 2) };
    }

    if (name === "web_fetch") {
      const urlStr = typeof args["url"] === "string" ? args["url"].trim() : "";
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlStr);
      } catch {
        throw new Error("Invalid URL.");
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error("Only http:// and https:// URLs are allowed.");
      }
      if (isPrivateOrLoopbackHost(parsedUrl.hostname)) {
        throw new Error("Refusing to fetch private or loopback network addresses.");
      }
      const doFetch = this.config.fetchImpl ?? fetch;
      const resp = await doFetch(parsedUrl.toString(), {
        headers: { "user-agent": "Ancilla/1.0 (+https://github.com/aleff-ferreira/ancilla)" },
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} from ${parsedUrl.hostname}`);
      }
      const rawText = await resp.text();
      const stripped = rawText
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return { output: `URL: ${parsedUrl.toString()}\n\n${truncateToolOutput(stripped, limits.maxReadChars, "file")}` };
    }

    if (name === "generate_image" || name === "edit_image" || name === "upscale_image") {
      return { output: await this.executeVisualMediaTool(turnId, root, name, args, signal) };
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
