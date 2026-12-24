import { spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { constants as osConstants } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  API_CAPABILITIES,
  CanonicalSessionRuntime,
  PROVIDER_CATALOG,
  buildBwrapArgs,
  killProcessTree,
  probeBwrapAvailability,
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
  type SessionExecutionPolicy,
  type SessionJournal,
} from "@ancilla/daemon";
import { isProtectedProjectPath } from "../assistant/brain-step.js";
import { extractModelMetadataFromOpenAiPayload, isLocalOrPrivateNetworkUrl, type FleetModelDetails } from "../companion/fleet.js";
import { FileError, listFolder, readProjectFile, resolveInRoot, searchProjectFiles, writeProjectFile } from "../files.js";
import {
  AnthropicProvider,
  extractInlineToolCalls,
  GoogleGenAiProvider,
  OpenAiCompatibleProvider,
  isNonRetryable409Body,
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
  BATCH_ACTION_KINDS,
  MACHINE_TOOL_NAMES,
  OPEN_TARGET_KEYS,
  buildMachineSafetyCheckInput,
  computeSafetyHash,
  createThreadMachineContext,
  executeMachineTool,
  getMachineToolDefinitions,
  mapMachineTierToSink,
  mapSessionPolicyToMachinePolicy,
  resolveAxAction,
  resolveMachineToolAlias,
  toBrainToolSpecs,
  validateOpenTargetArgs,
  type AxSnapshot,
  type MachineCallerContext,
  type MachineControlService,
  type MachineControlTier,
  type MachinePolicy,
  type MachineToolResult,
} from "../machine/index.js";
import {
  clampRoundMaxTokens,
  computeHarnessBudget,
  computeTokenCertainty,
  detectDeferredContinuation,
  estimateConversationTokens,
  estimateHistoryTokens,
  estimateMessageTokens,
  evaluateCertaintyGate,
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
  type CertaintyGateDecision,
  type HarnessBudget,
  type TokenCertaintyMetrics,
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
/** How long output may keep arriving once the shell has exited, while something else still holds its pipes. */
const SHELL_DRAIN_GRACE_MS = 250;
const VISUAL_TOOL_TIMEOUT_MS = 600_000;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 64_000;
export const DEFAULT_RESTART_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 5_000, 9_000];
const DEFAULT_GENERIC_RETRY_DELAYS_MS: readonly number[] = [400, 1_200];
const MAX_PARTIAL_TEXT_RETRIES_PER_ROUND = 2;
const RESTART_OR_BUSY_ERROR_RE =
  /shutting down|loading model|runtime_busy|all gpus are busy|actively serving|temporarily unavailable|service unavailable|overloaded|could not be reached|fetch failed|econnrefused|econnreset|socket hang up|other side closed|terminated|premature close|\b50[234]\b|\b409\b/i;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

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
  isError?: boolean;
}

const READ_ONLY_MACHINE_FS_ACTIONS = new Set(["list", "stat", "read", "grep", "find"]);

function resolveAxActionForThread(args: Record<string, unknown>): string {
  const raw = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  if (raw) {
    if (raw === "ax_query" || raw === "query" || raw === "inspect" || raw === "list") return "ax_query";
    if (raw === "ax_type" || raw === "type" || raw === "set_value" || raw === "input") return "ax_type";
    if (raw === "ax_focus" || raw === "focus") return "ax_focus";
    if (raw === "ax_press" || raw === "press" || raw === "click" || raw === "activate") return "ax_press";
    return raw;
  }
  const hasTarget =
    args["ref"] !== undefined ||
    args["elementRef"] !== undefined ||
    args["targetRef"] !== undefined ||
    args["id"] !== undefined ||
    args["elementId"] !== undefined ||
    args["label"] !== undefined ||
    args["targetName"] !== undefined ||
    args["elementName"] !== undefined ||
    args["target"] !== undefined;
  if (args["text"] !== undefined || hasTarget) {
    return args["text"] !== undefined ? "ax_type" : "ax_press";
  }
  return "ax_query";
}

function isMutatingMachineToolCall(name: string, args: Record<string, unknown>): boolean {
  const actRaw = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  switch (name) {
    case "machine_observe":
    case "machine_inspect":
    case "machine_list_displays":
    case "machine_system_info":
    case "machine_wait_for":
      return false;
    case "machine_ax":
      return resolveAxActionForThread(args) !== "ax_query";
    case "machine_windows":
      return actRaw !== "list_windows" && actRaw !== "list" && actRaw !== "";
    case "machine_clipboard":
      return actRaw === "write" || actRaw === "clipboard_write" || actRaw === "set";
    case "machine_process":
      return actRaw === "signal" || actRaw === "process_signal" || actRaw === "kill";
    case "machine_terminal_session":
      return actRaw !== "list" && actRaw !== "read";
    case "machine_fs_ops": {
      const fsAct = (
        actRaw ||
        (typeof args["op"] === "string" ? args["op"] : typeof args["operation"] === "string" ? args["operation"] : "")
      )
        .trim()
        .toLowerCase();
      return !READ_ONLY_MACHINE_FS_ACTIONS.has(fsAct);
    }
    case "machine_emergency_stop":
      return actRaw === "reset" || actRaw === "clear";
    case "machine_mouse":
    case "machine_keyboard":
      return actRaw !== "release_all";
    case "machine_terminal_exec":
    case "machine_batch":
      return true;
    default:
      return true;
  }
}

function isReadOnlyToolCall(call: ToolCall, parsed?: ParsedToolArgsResult): boolean {
  if (isReadOnlyAgentTool(call.name)) return true;
  if (!MACHINE_TOOL_NAMES.has(call.name)) return false;
  if (!parsed || !parsed.ok) return false;
  if (call.name === "machine_emergency_stop") {
    const actRaw = typeof parsed.args["action"] === "string" ? parsed.args["action"].trim().toLowerCase() : "";
    return actRaw === "status" || actRaw === "";
  }
  return !isMutatingMachineToolCall(call.name, parsed.args);
}

function inferMachineTierForTool(name: string, args: Record<string, unknown>): MachineControlTier {
  switch (name) {
    case "machine_observe":
    case "machine_inspect":
    case "machine_list_displays":
    case "machine_mouse":
    case "machine_keyboard":
      return "hid";
    case "machine_ax":
    case "machine_windows":
    case "machine_wait_for":
      return "ax";
    default:
      return name === "machine_batch" && Array.isArray(args["steps"]) ? "hid" : "os";
  }
}

function serializeMachineToolResult(
  callName: string,
  res: MachineToolResult,
): { output: string; isError: boolean; loadedImages?: LoadedWorkspaceImage[] } {
  const payload: Record<string, unknown> = {
    ok: res.ok,
    data: res.data,
    ...(res.text !== undefined ? { text: res.text } : {}),
    ...(res.receipt !== undefined ? { receipt: res.receipt } : {}),
    ...(res.error !== undefined ? { error: res.error } : {}),
    ...(res.images?.length
      ? {
          imagesCount: res.images.length,
          images: res.images.map((i) => ({
            mimeType: i.mimeType,
            width: i.width,
            height: i.height,
            ...(i.displayId ? { displayId: i.displayId } : {}),
            base64Bytes: i.base64.length,
          })),
        }
      : {}),
  };
  const loadedImages: LoadedWorkspaceImage[] | undefined =
    res.images && res.images.length > 0
      ? res.images.map((img, idx) => ({
          path: img.displayId ? `${callName}:${img.displayId}#${idx + 1}` : `${callName}#${idx + 1}`,
          mediaType: img.mimeType,
          width: img.width > 0 ? img.width : null,
          height: img.height > 0 ? img.height : null,
          sizeBytes: Buffer.byteLength(img.base64, "base64"),
          image: {
            base64Data: img.base64,
            mediaType: img.mimeType,
          },
        }))
      : undefined;
  return {
    output: JSON.stringify(payload),
    isError: !res.ok,
    ...(loadedImages ? { loadedImages } : {}),
  };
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

const MAX_FETCH_REDIRECTS = 5;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const GREP_SKIP_DIRS = new Set([
  ".git",
  ".ancilla",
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

function normalizeWorkspaceCandidatePath(root: string, requested: string): string {
  let raw = requested.trim();
  while (raw.startsWith("./")) {
    raw = raw.slice(2);
  }
  if (!raw) return ".";
  if (process.platform !== "win32") return raw;
  const wslMatch = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(raw.replace(/\\/g, "/"));
  if (wslMatch) {
    raw = `${wslMatch[1]!.toUpperCase()}:/${wslMatch[2] ?? ""}`;
  }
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

async function loadWorkspaceImageFile(
  root: string,
  requestedPath: string,
  readLinkOptions?: { allowedReadOnlyLinkRoots?: readonly string[] },
): Promise<LoadedWorkspaceImage> {
  const candidate = normalizeWorkspaceCandidatePath(root, requestedPath);
  if (!candidate.trim()) {
    throw new Error("image path is required.");
  }
  const resolved = await resolveInRoot(root, candidate, root, {
    mustExist: true,
    ...(readLinkOptions?.allowedReadOnlyLinkRoots
      ? { allowedReadOnlyLinkRoots: readLinkOptions.allowedReadOnlyLinkRoots }
      : {}),
  });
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

const SENSITIVE_WORKSPACE_ENV_RE =
  /(?:^ANCILLA_|_API_KEY$|_API_TOKEN$|_SECRET$|_SECRET_ACCESS_KEY$|_SESSION_TOKEN$|_AUTH_TOKEN$|_ACCESS_TOKEN$|_REFRESH_TOKEN$|_PRIVATE_KEY$|_PASSWORD$|^AWS_|^GH_TOKEN$|^GITHUB_TOKEN$|^COPILOT_GITHUB_TOKEN$|^HF_TOKEN$|^NPM_TOKEN$|^GOOGLE_APPLICATION_CREDENTIALS$|^OPENAI_|^ANTHROPIC_)/i;

function scrubbedWorkspaceEnv(policy?: SessionExecutionPolicy): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_WORKSPACE_ENV_RE.test(k)) {
      continue;
    }
    clean[k] = v;
  }
  clean["CI"] = "1";
  if (policy?.preserveSymlinks) {
    clean["NODE_PRESERVE_SYMLINKS"] = "1";
  }
  if (policy?.worktreeTmpDir) {
    clean["TMPDIR"] = policy.worktreeTmpDir;
    clean["TEMP"] = policy.worktreeTmpDir;
    clean["TMP"] = policy.worktreeTmpDir;
    const prevCount = Number(clean["GIT_CONFIG_COUNT"] ?? 0);
    const idx = Number.isInteger(prevCount) && prevCount >= 0 ? prevCount : 0;
    clean["GIT_CONFIG_COUNT"] = String(idx + 1);
    clean[`GIT_CONFIG_KEY_${idx}`] = "core.fsmonitor";
    clean[`GIT_CONFIG_VALUE_${idx}`] = "false";
  }
  if (policy?.disableNetwork || policy?.worktreeTmpDir) {
    clean["npm_config_offline"] = "true";
  }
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
  peerHostname?: string | null;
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
  /** Optional transient retry backoff schedule override (for deterministic unit tests). */
  transientRetryDelaysMs?: readonly number[];
  /** Optional max tool rounds per turn override (for deterministic unit tests; defaults to MAX_TOOL_ROUNDS). */
  maxToolRounds?: number;
  /** Optional portable WorkingMemoryPacket compactor invoked on explicit or 75% auto-compaction. */
  workingMemoryCompactor?: (session: CanonicalSessionState, history: readonly ChatMessage[], project: string) => string | null;
  projectForSession?: (sessionId: string) => string;
  /** Optional shared MachineControlService (or lazy resolver) exposing built-in machine_* tools to threads. */
  machineControl?: MachineControlService | (() => MachineControlService | null) | null;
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
  private readonly activeModelSlots = new Map<string, Map<number, number>>();
  private forkSlotCursor = 0;
  private readonly pendingForkRestores = new Map<string, { filename: string; modelId: string }>();
  private readonly lastRoundCertainty = new Map<string, TokenCertaintyMetrics>();
  private readonly lastCertaintyGate = new Map<string, CertaintyGateDecision>();
  private readonly sessionBootstrapCache = new Map<string, string>();
  private readonly approvedMachineHashes = new Map<string, Set<string>>();
  private readonly sessionGpuIds = new Map<string, number[]>();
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
    if (!this.config.local) {
      const inferred = inferModelContextWindowTokens(modelId);
      if (inferred !== null && inferred > 0) {
        this.resolvedContextModels.set(sessionId, modelId);
        return inferred;
      }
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
    if (typeof matched["canonicalId"] === "string") out.canonicalId = matched["canonicalId"];
    if (typeof matched["aliasFor"] === "string") out.aliasFor = matched["aliasFor"];
    if (Array.isArray(matched["supportedReasoningEfforts"])) {
      out.supportedReasoningEfforts = matched["supportedReasoningEfforts"] as ReasoningEffort[];
    }
    if ("defaultReasoningEffort" in matched) {
      out.defaultReasoningEffort = (matched["defaultReasoningEffort"] as ReasoningEffort | null | undefined) ?? null;
    }
    if (typeof matched["supportsTools"] === "boolean") out.supportsTools = matched["supportsTools"];
    if (typeof matched["isConversational"] === "boolean") out.isConversational = matched["isConversational"];
    if (typeof matched["modelFamily"] === "string") out.modelFamily = matched["modelFamily"];
    if (typeof matched["hasVision"] === "boolean") out.hasVision = matched["hasVision"];
    if (typeof matched["parallelSlots"] === "number" && Number.isFinite(matched["parallelSlots"])) {
      out.parallelSlots = Math.trunc(matched["parallelSlots"]);
    }
    if (Array.isArray(matched["capabilities"])) out.capabilities = matched["capabilities"] as string[];
    return out;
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
    const knownLimit = extractKnownModelMeta(modelId)?.contextLength ?? null;
    if (this.config.brainFactory && !this.config.fetchImpl) {
      if (knownLimit !== null && (modelChanged || session.contextWindowTokens == null)) {
        session.contextWindowTokens = knownLimit;
        this.resolvedContextModels.set(session.sessionId, modelId);
      } else {
        const preserved = !modelChanged ? session.contextWindowTokens : null;
        if (options?.commitInferred && preserved == null && inferredLimit !== null) {
          session.contextWindowTokens = inferredLimit;
          this.resolvedContextModels.set(session.sessionId, modelId);
        }
        return preserved ?? inferredLimit ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
      }
      return session.contextWindowTokens ?? inferredLimit ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    }
    const models = await this.getRemoteModels();
    const matched = models ? this.findModelEntry(models, modelId) : null;
    const remoteLimit =
      typeof matched?.["contextLimit"] === "number" && Number.isFinite(matched["contextLimit"]) && matched["contextLimit"] > 0
        ? Math.trunc(matched["contextLimit"])
        : null;
    const limit = remoteLimit ?? knownLimit ?? null;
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

  /** Cleanly interrupts every active turn on this host (invoked early during server shutdown). */
  async interruptActiveTurns(reason = "Server shutting down."): Promise<void> {
    await this.runtime.interruptAllActiveTurns(reason).catch(() => undefined);
  }

  async close(): Promise<ServeExit> {
    this.closed = true;
    await this.interruptActiveTurns("Server shutting down.");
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
    this.approvedMachineHashes.delete(sessionId);
    this.sessionGpuIds.delete(sessionId);
    this.runtime.forgetSession(sessionId);
  }

  setSessionGpuIds(sessionId: string, gpuIds: readonly number[] | null | undefined): void {
    const clean = (gpuIds ?? [])
      .filter((n) => typeof n === "number" && Number.isInteger(n) && n >= 0);
    if (clean.length > 0) {
      this.sessionGpuIds.set(sessionId, [...clean]);
    } else {
      this.sessionGpuIds.delete(sessionId);
    }
  }

  private resolveMachineControl(): MachineControlService | null {
    if (this.closed) return null;
    const mc = this.config.machineControl;
    if (!mc) return null;
    return typeof mc === "function" ? (mc() ?? null) : mc;
  }

  async forgetSessionAsync(sessionId: string): Promise<void> {
    this.forgetSession(sessionId);
  }

  clearModelCache(): void {
    this.cachedRemoteModels = null;
  }

  private makeBrainFor(
    modelId: string,
    effort?: ReasoningEffort | null,
    modelMeta?: FleetModelDetails | null,
    sessionId?: string,
  ): BrainProvider {
    if (this.config.brainFactory) {
      return this.config.brainFactory(modelId);
    }
    const apiKey = this.config.resolveApiKey();
    const baseUrl = this.config.baseUrl;
    const local = this.config.local ?? isLocalOrPrivateNetworkUrl(baseUrl);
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

    const providerRetryDelays = this.config.transientRetryDelaysMs
      ? this.config.transientRetryDelaysMs.slice(0, 2)
      : undefined;

    if (this.config.apiKind === "anthropic") {
      const inner = new AnthropicProvider({
        baseUrl,
        model: modelId,
        apiKey,
        local,
        enableThinking,
        reasoningEffort: clampedEffort,
        fetchImpl: this.config.fetchImpl,
        ...(providerRetryDelays ? { retryDelaysMs: providerRetryDelays } : {}),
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
        ...(providerRetryDelays ? { retryDelaysMs: providerRetryDelays } : {}),
        defaultMaxTokens: 4096,
      });
      return withToolFallback(inner, { key: `google:${baseUrl}|${modelId}` });
    }

    const headers: Record<string, string> = {};
    const gpuIds = sessionId ? this.sessionGpuIds.get(sessionId) : undefined;
    if (gpuIds && gpuIds.length > 0) {
      headers["x-ancilla-gpu-ids"] = gpuIds.join(",");
    }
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
      ...(providerRetryDelays ? { retryDelaysMs: providerRetryDelays } : {}),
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
    if (!meta && !this.config.peerHostname) return entry;
    const out: Record<string, unknown> = { ...entry };
    if (out["peerHostname"] === undefined && this.config.peerHostname) {
      out["peerHostname"] = this.config.peerHostname;
    }
    if (!meta) return out;
    if (out["contextLimit"] === undefined && meta.contextLength !== undefined) {
      out["contextLimit"] = meta.contextLength;
      out["contextWindowTokens"] = meta.contextLength;
    }
    if (out["canonicalId"] === undefined && meta.canonicalId !== undefined) {
      out["canonicalId"] = meta.canonicalId;
    }
    if (out["aliasFor"] === undefined && meta.aliasFor !== undefined) {
      out["aliasFor"] = meta.aliasFor;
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
    if (out["hasVision"] === undefined && meta.hasVision !== undefined) {
      out["hasVision"] = meta.hasVision;
    }
    if (out["isMoe"] === undefined && meta.isMoe !== undefined) {
      out["isMoe"] = meta.isMoe;
    }
    if (out["parallelSlots"] === undefined && meta.parallelSlots !== undefined) {
      out["parallelSlots"] = meta.parallelSlots;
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
    const local = this.config.local ?? isLocalOrPrivateNetworkUrl(baseUrl);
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
          const canonicalId = strVal(m["canonical_id"]) ?? strVal(m["canonicalId"]) ?? metaDetail?.canonicalId ?? null;
          const aliasFor = strVal(m["alias_for"]) ?? strVal(m["aliasFor"]) ?? metaDetail?.aliasFor ?? null;
          const isMoe =
            typeof m["is_moe"] === "boolean"
              ? m["is_moe"]
              : typeof m["isMoe"] === "boolean"
                ? m["isMoe"]
                : metaDetail?.isMoe;
          out.push({
            modelId: id,
            displayLabel: strVal(m["name"]) ?? strVal(m["display_name"]) ?? metaDetail?.displayName ?? id,
            description: strVal(m["description"]) ?? metaDetail?.description ?? "",
            providerId: "api",
            ...(contextLimit !== null ? { contextLimit, contextWindowTokens: contextLimit } : {}),
            ...(outputLimit !== null ? { outputLimit } : {}),
            ...(canonicalId ? { canonicalId } : {}),
            ...(aliasFor ? { aliasFor } : {}),
            ...(metaDetail?.capabilities ? { capabilities: metaDetail.capabilities } : {}),
            ...(metaDetail?.ready !== undefined ? { ready: metaDetail.ready } : {}),
            ...(metaDetail?.loadable !== undefined ? { loadable: metaDetail.loadable } : {}),
            ...(metaDetail?.onDemand !== undefined ? { onDemand: metaDetail.onDemand } : {}),
            ...(metaDetail?.resident !== undefined ? { resident: metaDetail.resident } : {}),
            ...(metaDetail?.residentGpus ? { residentGpus: metaDetail.residentGpus } : {}),
            ...(metaDetail?.activeRequests !== undefined ? { activeRequests: metaDetail.activeRequests } : {}),
            ...(metaDetail?.loading !== undefined ? { loading: metaDetail.loading } : {}),
            ...(metaDetail?.queueDepth !== undefined ? { queueDepth: metaDetail.queueDepth } : {}),
            ...(metaDetail?.effectiveContextLength !== undefined
              ? { effectiveContextLength: metaDetail.effectiveContextLength }
              : {}),
            ...(metaDetail?.supportedReasoningEfforts !== undefined
              ? { supportedReasoningEfforts: metaDetail.supportedReasoningEfforts }
              : {}),
            ...(metaDetail?.defaultReasoningEffort !== undefined
              ? { defaultReasoningEffort: metaDetail.defaultReasoningEffort }
              : {}),
            ...(metaDetail?.supportsTools !== undefined ? { supportsTools: metaDetail.supportsTools } : {}),
            ...(metaDetail?.isConversational !== undefined ? { isConversational: metaDetail.isConversational } : {}),
            ...(metaDetail?.modelFamily !== undefined ? { modelFamily: metaDetail.modelFamily } : {}),
            ...(metaDetail?.hasVision !== undefined ? { hasVision: metaDetail.hasVision } : {}),
            ...(isMoe !== undefined ? { isMoe } : {}),
            ...(metaDetail?.parallelSlots !== undefined ? { parallelSlots: metaDetail.parallelSlots } : {}),
            ...(metaDetail?.estimatedVramMiB !== undefined ? { estimatedVramMiB: metaDetail.estimatedVramMiB } : {}),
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

  private acquireLocalSlot(modelId: string, sessionId: string, slotCount = 2): number {
    const count = Math.max(1, slotCount);
    let slotMap = this.activeModelSlots.get(modelId);
    if (!slotMap) {
      slotMap = new Map<number, number>();
      this.activeModelSlots.set(modelId, slotMap);
    }
    const preferred = this.slotForSession(sessionId, count);
    let chosen = preferred;
    const preferredBusy = slotMap.get(preferred) ?? 0;
    if (preferredBusy > 0 && count > 1) {
      let bestSlot = preferred;
      let bestLoad = preferredBusy;
      for (let offset = 1; offset < count; offset += 1) {
        const candidate = (preferred + offset) % count;
        const load = slotMap.get(candidate) ?? 0;
        if (load < bestLoad) {
          bestLoad = load;
          bestSlot = candidate;
          if (load === 0) break;
        }
      }
      chosen = bestSlot;
      if (chosen !== preferred) {
        this.sessionSlotOverrides.set(sessionId, chosen);
      }
    }
    slotMap.set(chosen, (slotMap.get(chosen) ?? 0) + 1);
    return chosen;
  }

  private releaseLocalSlot(modelId: string, slot: number): void {
    const slotMap = this.activeModelSlots.get(modelId);
    if (!slotMap) return;
    const next = (slotMap.get(slot) ?? 0) - 1;
    if (next <= 0) {
      slotMap.delete(slot);
      if (slotMap.size === 0) {
        this.activeModelSlots.delete(modelId);
      }
    } else {
      slotMap.set(slot, next);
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
    const targetModel = resolvedModel ?? source.modelId ?? this.config.defaultModelId ?? null;
    // Best-effort KV-cache checkpoint on local Ancilla mesh / llama.cpp backends for zero-prefill branching.
    if (
      targetModel &&
      this.config.apiKind === "openai" &&
      !this.config.brainFactory &&
      (this.config.local ?? isLocalOrPrivateNetworkUrl(this.config.baseUrl))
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
    const prefixTokens = split ? estimateHistoryTokens(split.prefix) : 0;
    if (!split || split.prefix.length === 0 || (options.trigger === "auto" && !options.emergency && prefixTokens < 120)) {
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
      const project =
        session.sessionPolicy?.explicitWorkspaceRoot !== undefined
          ? session.sessionPolicy.explicitWorkspaceRoot
          : (this.config.projectForSession?.(session.sessionId) ?? session.workspaceRoot);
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
    const computeEffective = (currHistory: ChatMessage[], measured: number): number => {
      const raw = estimateConversationTokens(params.systemPrompt, params.activeTools, currHistory);
      const calibrated = Math.ceil(raw * ewmaScale);
      return Math.max(raw, calibrated, measured);
    };
    let adjustedMeasured = params.measuredEstimate;
    let pruned = false;
    let compacted = false;
    let savedTokens = 0;

    const slidingImgPrune = pruneStaleToolImages(history, {
      maxRecentBatches: params.budget.maxActiveToolImageBatches,
      maxTotalImages: params.budget.maxActiveToolImages,
      maxTotalBase64Chars: params.budget.maxActiveToolBase64Chars,
    });
    if (slidingImgPrune.prunedBatches > 0) {
      history = slidingImgPrune.history;
      this.histories.set(params.session.sessionId, history);
      pruned = true;
      savedTokens += slidingImgPrune.savedTokens;
      adjustedMeasured = adjustedMeasured > 0 ? Math.max(0, adjustedMeasured - slidingImgPrune.savedTokens) : 0;
    }

    let effectiveTokens = computeEffective(history, adjustedMeasured);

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
        savedTokens += tightImgPrune.savedTokens;
        adjustedMeasured = adjustedMeasured > 0 ? Math.max(0, adjustedMeasured - tightImgPrune.savedTokens) : 0;
        effectiveTokens = computeEffective(history, adjustedMeasured);
      }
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
        savedTokens += pruneRes.savedTokens;
        adjustedMeasured = adjustedMeasured > 0 ? Math.max(0, adjustedMeasured - pruneRes.savedTokens) : 0;
        effectiveTokens = computeEffective(history, adjustedMeasured);
      }
    }

    const isLocalEndpoint = this.config.local ?? isLocalOrPrivateNetworkUrl(this.config.baseUrl);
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
    hasToolLoadedImages?: boolean;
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
    existingMsgItemId?: string | null;
    priorAssistantText?: string;
  }): Promise<{
    assistantText: string;
    newlyEmittedText: string;
    openMsgItemId: string | null;
    reasoningContent: string;
    toolCalls: ToolCall[];
    roundIn: number;
    roundOut: number;
    roundCached: number;
    roundReasoning: number;
    sawUsage: boolean;
    doneReason: "stop" | "tool" | "length";
    overflowError: string | null;
    visionUnsupportedError: string | null;
    retryableStallError: string | null;
    certainty: TokenCertaintyMetrics | null;
  }> {
    let reasoningItemId: string | null = null;
    let msgItemId: string | null = params.existingMsgItemId ?? null;
    const priorText = params.priorAssistantText ?? "";
    let assistantText = priorText;
    let newlyEmittedText = "";
    const priorCore = priorText.trim();
    const priorEndsWithSpace = /\s$/.test(priorText);
    const priorTargets: string[] = [];
    if (priorCore.length > 0) {
      priorTargets.push(priorCore);
      // Also strip a repeated trailing sentence/line if a retried model echoes only the end of its prior narration.
      const segments = priorCore
        .split(/(?<=[.!?]["')\]]?)\s+|\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const lastSeg = segments.length >= 2 ? segments[segments.length - 1]! : "";
      if (lastSeg.length >= 16 && lastSeg !== priorCore) {
        priorTargets.push(lastSeg);
      }
    }
    let dedupPending = priorTargets.length > 0;
    let dedupBuf = "";
    let needsSentenceSep = priorText.length > 0 && /[.!?]["')\]]?$/.test(priorText) && !priorEndsWithSpace;
    let stripLeadingHorizontalSpace = priorEndsWithSpace;
    const emitNewText = (rawChunk: string): void => {
      if (!rawChunk) return;
      let chunk = rawChunk;
      if (stripLeadingHorizontalSpace) {
        chunk = chunk.replace(/^[ \t]+/, "");
        if (!chunk) return;
        stripLeadingHorizontalSpace = false;
      }
      if (needsSentenceSep && /^[A-Za-z0-9]/.test(chunk)) {
        chunk = ` ${chunk}`;
      }
      needsSentenceSep = false;
      newlyEmittedText += chunk;
      assistantText += chunk;
      if (!msgItemId) {
        msgItemId = this.runtime.startAgentMessage(params.session, params.turnId);
      }
      this.runtime.deltaAgentMessage(params.session, params.turnId, msgItemId, chunk);
    };
    const pushTextDelta = (delta: string): void => {
      if (!delta) return;
      if (!dedupPending) {
        emitNewText(delta);
        return;
      }
      dedupBuf += delta;
      const trimmed = dedupBuf.trimStart();
      if (trimmed === "") return;
      for (const target of priorTargets) {
        if (trimmed.startsWith(target)) {
          const remainder = trimmed.slice(target.length);
          dedupBuf = "";
          dedupPending = false;
          if (remainder.length > 0) emitNewText(remainder);
          return;
        }
      }
      if (priorTargets.some((target) => target.startsWith(trimmed))) {
        return;
      }
      const toEmit = dedupBuf;
      dedupBuf = "";
      dedupPending = false;
      emitNewText(toEmit);
    };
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

    try {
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
          pushTextDelta(ev.delta);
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
          dedupBuf = "";
          dedupPending = false;
          if (reasoningItemId) {
            this.runtime.completeReasoning(params.session, params.turnId, reasoningItemId);
            reasoningItemId = null;
          }
          if (ev.code === "context-overflow") {
            if (msgItemId) {
              this.runtime.completeAgentMessage(params.session, params.turnId, msgItemId, assistantText);
              msgItemId = null;
            }
            return {
              assistantText: stripResidualThinkTags(assistantText),
              newlyEmittedText,
              openMsgItemId: null,
              reasoningContent,
              toolCalls,
              roundIn,
              roundOut,
              roundCached,
              roundReasoning,
              sawUsage,
              doneReason,
              overflowError: ev.message,
              visionUnsupportedError: null,
              retryableStallError: null,
              certainty: computeTokenCertainty(answerLogprobs.length > 0 ? answerLogprobs : thoughtLogprobs),
            };
          }
          if (
            params.hasToolLoadedImages &&
            (VISION_UNSUPPORTED_RE.test(ev.message) ||
              (/image_url/i.test(ev.message) && /\b(?:unsupported|invalid|not\s+supported|cannot|only\s+supported)\b/i.test(ev.message)))
          ) {
            if (msgItemId) {
              this.runtime.completeAgentMessage(params.session, params.turnId, msgItemId, assistantText);
              msgItemId = null;
            }
            return {
              assistantText: stripResidualThinkTags(assistantText),
              newlyEmittedText,
              openMsgItemId: null,
              reasoningContent,
              toolCalls,
              roundIn,
              roundOut,
              roundCached,
              roundReasoning,
              sawUsage,
              doneReason,
              overflowError: null,
              visionUnsupportedError: ev.message,
              retryableStallError: null,
              certainty: computeTokenCertainty(answerLogprobs.length > 0 ? answerLogprobs : thoughtLogprobs),
            };
          }
          if (ev.retryable && !isNonRetryable409Body(ev.message) && ev.code !== "tools-unsupported" && toolCalls.length === 0) {
            return {
              assistantText: stripResidualThinkTags(assistantText),
              newlyEmittedText,
              openMsgItemId: msgItemId,
              reasoningContent,
              toolCalls,
              roundIn,
              roundOut,
              roundCached,
              roundReasoning,
              sawUsage,
              doneReason,
              overflowError: null,
              visionUnsupportedError: null,
              retryableStallError: ev.message,
              certainty: computeTokenCertainty(answerLogprobs.length > 0 ? answerLogprobs : thoughtLogprobs),
            };
          }
          if (msgItemId) {
            this.runtime.completeAgentMessage(params.session, params.turnId, msgItemId, assistantText);
            msgItemId = null;
          }
          throw new Error(ev.message);
        }
      }
    } catch (err) {
      if (reasoningItemId) {
        this.runtime.completeReasoning(params.session, params.turnId, reasoningItemId);
        reasoningItemId = null;
      }
      if (msgItemId) {
        this.runtime.completeAgentMessage(params.session, params.turnId, msgItemId, stripResidualThinkTags(assistantText));
        msgItemId = null;
      }
      throw err;
    }

    if (dedupPending) {
      const trimmed = dedupBuf.trimStart();
      const isDuplicatePrefix =
        trimmed !== "" &&
        priorTargets.some((target) => target === trimmed || (trimmed.length >= 4 && target.startsWith(trimmed)));
      if (trimmed !== "" && !isDuplicatePrefix) {
        emitNewText(dedupBuf);
      }
      dedupBuf = "";
      dedupPending = false;
    }

    flushPendingLogprobs(reasoningItemId ? thoughtLogprobs : answerLogprobs);
    if (reasoningItemId) {
      this.runtime.completeReasoning(params.session, params.turnId, reasoningItemId);
      reasoningItemId = null;
    }

    let visibleText = assistantText;
    if (
      toolCalls.length > 0 &&
      (visibleText.includes("<tool_call>") ||
        visibleText.includes("<|tool_call>") ||
        visibleText.includes("<|call:") ||
        visibleText.includes("<function="))
    ) {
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
      newlyEmittedText,
      openMsgItemId: null,
      reasoningContent,
      toolCalls,
      roundIn,
      roundOut,
      roundCached,
      roundReasoning,
      sawUsage,
      doneReason,
      overflowError: null,
      visionUnsupportedError: null,
      retryableStallError: null,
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
      const isLocalEndpoint = this.config.local ?? isLocalOrPrivateNetworkUrl(this.config.baseUrl);
      if (!configuredKey && !isLocalEndpoint) {
        throw new Error(
          `No API key is saved for "${this.config.accountName ?? "Direct API"}". Open Settings -> Providers -> Edit to save your API key.`,
        );
      }
    }
    const modelId = session.modelId ?? this.config.defaultModelId ?? defaultModelForKind(this.config.apiKind, this.config.baseUrl);
    const remoteCatalog =
      !this.config.brainFactory || Boolean(this.config.fetchImpl)
        ? (this.cachedRemoteModels?.models ?? (await this.getRemoteModels()))
        : null;
    const modelMeta = this.resolveModelMeta(modelId, remoteCatalog);
    const supportsThinking = modelMeta?.supportedReasoningEfforts ? modelMeta.supportedReasoningEfforts.length > 0 : true;
    const thinkingEnabled = supportsThinking && ctx.reasoningEffort !== "none";
    const resolvedWindowTokens = await this.resolveContextWindowTokens(session, modelId, {
      commitInferred: !this.config.local,
    });
    const turnBudget = computeHarnessBudget(resolvedWindowTokens, {
      thinkingEnabled,
      effort: ctx.reasoningEffort,
    });
    const brain = this.makeBrainFor(modelId, ctx.reasoningEffort, modelMeta, session.sessionId);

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

    const sessionPolicy = session.sessionPolicy;
    const projectScope = this.config.projectForSession?.(session.sessionId);
    const resolvedWorkspace =
      sessionPolicy?.explicitWorkspaceRoot !== undefined
        ? sessionPolicy.explicitWorkspaceRoot
        : projectScope !== undefined
          ? projectScope
          : session.workspaceRoot;
    const hasWorkspace = Boolean(resolvedWorkspace && resolvedWorkspace.trim() !== "");
    const yoloMode = session.approvalMode === "allowAll";
    const isControlSession =
      this.config.isControlSession?.(session.sessionId) === true || sessionPolicy?.mode === "pure-inference";
    const isVisualOnly = isVisualOnlyModelEntry(modelId, remoteCatalog);
    const supportsTools = modelMeta?.supportsTools !== false;
    const isConversational = modelMeta?.isConversational !== false;
    const toolsDisabled = isControlSession || isVisualOnly || !supportsTools || sessionPolicy?.mode === "pure-inference";
    const visualSelection =
      toolsDisabled || sessionPolicy?.mode === "read-only"
        ? { tools: [], defaults: {} }
        : selectVisualTools(remoteCatalog, this.config.customModels);
    const baseWorkspaceTools = hasWorkspace ? buildApiAgentTools(turnBudget.maxImagesPerCall) : API_GENERAL_TOOLS;
    const filteredWorkspaceTools = sessionPolicy
      ? baseWorkspaceTools.filter((tool) => {
          if (sessionPolicy.disableWeb && (tool.name === "web_fetch" || tool.name === "web_search")) {
            return false;
          }
          if (sessionPolicy.mode === "read-only") {
            return (
              tool.name === "list_folder" ||
              tool.name === "read_file" ||
              tool.name === "read_image" ||
              tool.name === "search_files" ||
              tool.name === "grep_content" ||
              (!sessionPolicy.disableWeb && (tool.name === "web_fetch" || tool.name === "web_search"))
            );
          }
          return true;
        })
      : baseWorkspaceTools;
    const isReadOnlyPolicy = sessionPolicy?.mode === "read-only";
    const machineService = toolsDisabled ? null : this.resolveMachineControl();
    const machineTools: ToolSpec[] = machineService
      ? toBrainToolSpecs(
          getMachineToolDefinitions({
            surface: "thread",
            readOnly: isReadOnlyPolicy,
            allowGui: true,
            allowShell: !isReadOnlyPolicy,
            allowProcessSignal: !isReadOnlyPolicy,
          }),
        ).map((spec) => ({
          name: spec.name,
          description: spec.description,
          parameters: { ...spec.parameters },
        }))
      : [];
    const activeTools = toolsDisabled ? [] : [...filteredWorkspaceTools, ...visualSelection.tools, ...machineTools];
    const knownTools = new Set(activeTools.map((t) => t.name));
    const visualInstruction =
      visualSelection.tools.length > 0
        ? " You also have visual tools (generate_image, edit_image, upscale_image); when any returns a Markdown image link like ![...](/api/mesh/media/...), include that exact Markdown image link verbatim in your final response so the user sees the image inline."
        : "";
    const machineInstruction =
      machineTools.length > 0
        ? isReadOnlyPolicy
          ? " You also have read-only machine inspection tools (machine_observe, machine_inspect, machine_list_displays, machine_ax [ax_query], machine_windows [list_windows], machine_clipboard [read], machine_process [list/inspect], machine_system_info, machine_fs_ops [read-only], machine_wait_for) — mutating machine actions are blocked in read-only mode."
          : " You also have built-in 4-tier machine-control tools: prefer Tier 1 OS tools (machine_terminal_exec, machine_terminal_session, machine_fs_ops, machine_process, machine_system_info, machine_clipboard) before GUI automation; use Tier 3 semantic accessibility & window tools (machine_windows, machine_ax ax_query -> #ref ax_press/ax_type/ax_focus) before Tier 4 pixel HID (machine_observe/inspect, machine_mouse, machine_keyboard, machine_wait_for, machine_batch, machine_emergency_stop). Mutating machine actions obey session approval and safety gates."
        : "";
    const repoBootstrap =
      hasWorkspace && !toolsDisabled ? await this.getRepoBootstrapContext(session.sessionId, resolvedWorkspace) : "";
    const yoloInstruction = yoloMode
      ? " YOLO auto-approval mode is active: you already have full permission to explore all accessible project subdirectories and complete multi-step reads or analyses without asking the user for confirmation to continue."
      : "";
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
              `You are an autonomous coding and analysis agent working inside workspace "${resolvedWorkspace}".`,
              `Explore the accessible workspace directory thoroughly with list_folder, search_files, grep_content, 1-based line-numbered read_file, and read_image (for up to ${turnBudget.maxImagesPerCall} PNG/JPEG/WebP/GIF images per call via \`paths\` or \`directory\`+\`offset\`+\`limit\`) before answering or editing.`,
              "When viewing local workspace images, call read_image directly (never claim you cannot view local images or ask the user to upload attachments unless a non-vision model explicitly rejects image inputs).",
              "Execute multi-step investigations and tasks autonomously to completion in a single turn: immediately invoke the next tool rather than stopping to narrate what you will inspect next or ask whether to proceed with remaining batches/slices, never let a trailing disclaimer interrupt incomplete work, and only finish once the full requested analysis or task is complete (or a genuine blocker requires user input).",
              yoloInstruction.trim(),
              "Use edit_file (supporting single or batched edits[] with unified diff verification) or write_file for targeted changes, shell to run builds/tests to verify edits, and web_fetch for public URLs.",
              "Be concise, accurate, and never fabricate command output, file paths, or file contents.",
            ]
              .filter(Boolean)
              .join(" ") +
            visualInstruction +
            machineInstruction +
            (repoBootstrap ? `\n\nRepository context:\n${repoBootstrap}` : "")
          : [
              "You are a helpful, autonomous AI assistant.",
              "Answer clearly, accurately, and concisely.",
              supportsTools
                ? "When tools are needed, execute multi-step investigations through completion in a single turn without stopping to announce future tool calls. Use web_search or web_fetch only when live public web information is needed, and never fabricate facts or outputs."
                : "Never fabricate facts or outputs.",
            ].join(" ") +
            nonToolNote +
            visualInstruction +
            machineInstruction;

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
    let consecutiveContinuationNudges = 0;
    let totalContinuationNudges = 0;
    let executedAnyTools = false;
    let didFinishWithoutTools = false;
    const isLocalOpenAi =
      (this.config.local ?? isLocalOrPrivateNetworkUrl(this.config.baseUrl)) &&
      this.config.apiKind === "openai" &&
      !this.config.brainFactory;
    const isLocalMeshBase = isLocalOpenAi && /\/api\/mesh\/v1$/i.test(this.config.baseUrl.replace(/\/+$/, ""));
    const slotCount = this.liveSlotCounts.get(modelId) ?? modelMeta?.parallelSlots ?? 2;
    const pinnedSlot = isLocalOpenAi ? this.acquireLocalSlot(modelId, session.sessionId, slotCount) : undefined;
    let releasedPinnedSlot = false;
    const releaseSlotOnce = (): void => {
      if (pinnedSlot !== undefined && !releasedPinnedSlot) {
        releasedPinnedSlot = true;
        this.releaseLocalSlot(modelId, pinnedSlot);
      }
    };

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

    const getEffectiveWindowTokens = (): number =>
      session.contextWindowTokens ?? inferModelContextWindowTokens(modelId) ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    const maxToolRounds = Math.max(1, Math.trunc(this.config.maxToolRounds ?? MAX_TOOL_ROUNDS));

    try {
      for (let round = 0; round < maxToolRounds; round += 1) {
        if (signal.aborted) return;

        let windowTokens = getEffectiveWindowTokens();
        let budget = computeHarnessBudget(windowTokens, {
          thinkingEnabled,
          effort: ctx.reasoningEffort,
        });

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

        const restartRetryDelays = this.config.transientRetryDelaysMs ?? DEFAULT_RESTART_RETRY_DELAYS_MS;
        const genericRetryDelays = this.config.transientRetryDelaysMs
          ? this.config.transientRetryDelaysMs.slice(0, 2)
          : DEFAULT_GENERIC_RETRY_DELAYS_MS;
        const buildContinuationTail = (partialText: string, partialThink: string): ChatMessage[] =>
          partialText.trim() !== ""
            ? [
                {
                  role: "assistant",
                  content: partialText,
                  ...(partialThink ? { reasoningContent: partialThink } : {}),
                },
                {
                  role: "user",
                  content:
                    "[The previous response stream was interrupted by a transient backend restart. Continue immediately from where your last message left off—invoke the next tool call or finish your response without repeating what you already wrote.]",
                },
              ]
            : [];

        let roundOutcome: Awaited<ReturnType<ApiAgentHost["streamSingleModelRound"]>> | null = null;
        let roundLengthRecovered = false;
        let overflowAttempts = 0;
        let stallRetries = 0;
        let partialTextRetries = 0;
        let sawRestartOrBusy = false;
        let visionStripUsed = false;
        let partialAssistantText = "";
        let partialReasoning = "";
        let openMsgItemId: string | null = null;
        const finalizeOpenPartialForHistory = (): void => {
          if (openMsgItemId) {
            this.runtime.completeAgentMessage(session, turnId, openMsgItemId, partialAssistantText);
            openMsgItemId = null;
          }
          if (partialAssistantText.trim() !== "") {
            history.push(
              { role: "assistant", content: partialAssistantText },
              {
                role: "user",
                content: "[Continue from your partial response above without repeating what you already wrote.]",
              },
            );
            partialAssistantText = "";
            partialReasoning = "";
          }
        };
        try {
          for (let attempt = 0; attempt < 10; attempt += 1) {
            if (signal.aborted) return;
            windowTokens = getEffectiveWindowTokens();
            budget = computeHarnessBudget(windowTokens, {
              thinkingEnabled,
              effort: ctx.reasoningEffort,
            });
            const hasToolLoadedImages = history.some(
              (m) => m.role === "user" && m.content.startsWith(WORKSPACE_IMAGES_PREFIX) && Boolean(m.images && m.images.length > 0),
            );
            const targetRoundOut = modelMeta?.isConversational === false ? Math.min(budget.maxOutputTokens, 512) : budget.maxOutputTokens;
            const retryTail = buildContinuationTail(partialAssistantText, partialReasoning);
            const retryTailTokens = retryTail.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
            const maxTokens = clampRoundMaxTokens(targetRoundOut, windowTokens, effectiveTokens + retryTailTokens);

            // Transfer single-owner responsibility for openMsgItemId into streamSingleModelRound:
            // every exit path except retryableStallError completes it exactly once inside streamSingleModelRound.
            const activeMsgItemId = openMsgItemId;
            openMsgItemId = null;
            let attemptResult = await this.streamSingleModelRound({
              brain,
              modelId,
              session,
              turnId,
              messages: [{ role: "system", content: systemPrompt }, ...history, ...retryTail],
              tools: activeTools,
              knownTools,
              hasToolLoadedImages,
              maxTokens,
              signal,
              preserveThinking: true,
              ...(activeMsgItemId ? { existingMsgItemId: activeMsgItemId } : {}),
              ...(partialAssistantText !== "" ? { priorAssistantText: partialAssistantText } : {}),
              ...(pinnedSlot !== undefined ? { idSlot: pinnedSlot, cachePrompt: true } : {}),
              ...(isLocalMeshBase ? { logprobs: true, topLogprobs: 4 } : {}),
            });

            if (
              !attemptResult.overflowError &&
              !attemptResult.visionUnsupportedError &&
              !attemptResult.retryableStallError &&
              attemptResult.toolCalls.length === 0 &&
              attemptResult.doneReason === "length" &&
              attemptResult.assistantText.trim() === "" &&
              !roundLengthRecovered &&
              lengthRecoveriesThisTurn < 3
            ) {
              roundLengthRecovered = true;
              lengthRecoveriesThisTurn += 1;
              const fastBrain = this.makeBrainFor(modelId, "none", modelMeta, session.sessionId);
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
                  hasToolLoadedImages,
                  maxTokens: recoveryMaxTokens,
                  signal,
                  enableThinking: false,
                  preserveThinking: true,
                  continueFinalMessage: true,
                  ...(pinnedSlot !== undefined ? { idSlot: pinnedSlot, cachePrompt: true } : {}),
                  ...(isLocalMeshBase ? { logprobs: true, topLogprobs: 4 } : {}),
                });
                if (
                  continued.overflowError ||
                  continued.visionUnsupportedError ||
                  continued.assistantText.trim() !== "" ||
                  continued.toolCalls.length > 0
                ) {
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
                  hasToolLoadedImages,
                  maxTokens: recoveryMaxTokens,
                  signal,
                  enableThinking: false,
                  ...(pinnedSlot !== undefined ? { idSlot: pinnedSlot, cachePrompt: true } : {}),
                  ...(isLocalMeshBase ? { logprobs: true, topLogprobs: 4 } : {}),
                });
              }
              attemptResult = recovery;
            }

            if (attemptResult.retryableStallError) {
              openMsgItemId = attemptResult.openMsgItemId;
              if (attemptResult.newlyEmittedText !== "") {
                partialAssistantText = attemptResult.assistantText;
                if (attemptResult.newlyEmittedText.trim() !== "") {
                  partialTextRetries += 1;
                }
              }
              if (attemptResult.reasoningContent) {
                partialReasoning = attemptResult.reasoningContent;
              }
              const isRestartOrBusy =
                sawRestartOrBusy || RESTART_OR_BUSY_ERROR_RE.test(attemptResult.retryableStallError);
              if (isRestartOrBusy) sawRestartOrBusy = true;
              const retryDelays = isRestartOrBusy ? restartRetryDelays : genericRetryDelays;
              if (
                partialTextRetries > MAX_PARTIAL_TEXT_RETRIES_PER_ROUND ||
                stallRetries >= retryDelays.length ||
                signal.aborted
              ) {
                throw new Error(attemptResult.retryableStallError);
              }
              const delayMs = retryDelays[stallRetries] ?? retryDelays[retryDelays.length - 1] ?? 1_000;
              stallRetries += 1;
              if (!(await sleepWithAbort(delayMs, signal))) return;
              continue;
            }
            if (attemptResult.visionUnsupportedError && !visionStripUsed) {
              visionStripUsed = true;
              finalizeOpenPartialForHistory();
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
              openMsgItemId = null;
              roundOutcome = attemptResult;
              break;
            }
            if (overflowAttempts >= 2) {
              throw new Error(attemptResult.overflowError);
            }
            finalizeOpenPartialForHistory();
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
        } finally {
          if (openMsgItemId) {
            this.runtime.completeAgentMessage(session, turnId, openMsgItemId, partialAssistantText);
            openMsgItemId = null;
          }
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
          const trimmedReply = assistantText.trim();
          const hasDanglingVerifyPrompt =
            certaintyVerifiedThisTurn &&
            history.length > 0 &&
            history[history.length - 1]?.role === "user" &&
            history[history.length - 1]!.content.startsWith("[Self-verification check:");

          if (
            trimmedReply === "" &&
            !hasDanglingVerifyPrompt &&
            roundOutcome.doneReason === "stop" &&
            round < maxToolRounds - 1 &&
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
            trimmedReply !== "" && roundOutcome.doneReason !== "length" && activeTools.length > 0
              ? detectDeferredContinuation(trimmedReply, {
                  hasTools: true,
                  executedAnyTools,
                  yoloMode: session.approvalMode === "allowAll",
                })
              : { shouldContinue: false, reason: null };
          if (
            round < maxToolRounds - 1 &&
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
                !session.sessionPolicy?.suppressSelfVerification &&
                !certaintyVerifiedThisTurn &&
                roundOutcome.doneReason === "stop" &&
                ctx.reasoningEffort !== "none" &&
                modelMeta?.isConversational !== false &&
                postRoundTokens < budget.pruneTriggerTokens &&
                !signal.aborted &&
                round + 1 < maxToolRounds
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
          } else if (hasDanglingVerifyPrompt) {
            // Avoid leaving a dangling synthetic verification prompt if the revision round emitted no text.
            history.pop();
          }
          didFinishWithoutTools = emittedVisibleAnswerThisTurn;
          break;
        }

        consecutiveContinuationNudges = 0;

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
          maxImagesPerCall: budget.maxImagesPerCall,
          maxBatchImageBytes: budget.maxBatchImageBytes,
        };
        const roundCandidateImages: LoadedWorkspaceImage[] = [];
        const appendToolResult = (call: ToolCall, outcome: ExecutedToolOutcome): void => {
          const rawOutput = outcome.output;
          const isErr =
            outcome.isError === true ||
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
          if (outcome.loadedImages && outcome.loadedImages.length > 0) {
            roundCandidateImages.push(...outcome.loadedImages);
          }
        };

        let idx = 0;
        while (idx < normalizedCalls.length) {
          if (signal.aborted) return;
          const current = normalizedCalls[idx]!;
          if (isReadOnlyToolCall(current, parsedByCallId.get(current.id))) {
            const batch: ToolCall[] = [];
            while (
              idx < normalizedCalls.length &&
              isReadOnlyToolCall(normalizedCalls[idx]!, parsedByCallId.get(normalizedCalls[idx]!.id))
            ) {
              batch.push(normalizedCalls[idx]!);
              idx += 1;
            }
            const outcomes = await Promise.all(
              batch.map((c) => this.executeToolWithApproval(session, turnId, c, signal, toolLimits, parsedByCallId.get(c.id))),
            );
            for (let j = 0; j < batch.length; j += 1) {
              appendToolResult(batch[j]!, outcomes[j]!);
            }
          } else {
            const outcome = await this.executeToolWithApproval(
              session,
              turnId,
              current,
              signal,
              toolLimits,
              parsedByCallId.get(current.id),
            );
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
        const budget = computeHarnessBudget(windowTokens, {
          thinkingEnabled,
          effort: ctx.reasoningEffort,
        });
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
        const finalRestartDelays = this.config.transientRetryDelaysMs ?? DEFAULT_RESTART_RETRY_DELAYS_MS;
        const finalGenericDelays = this.config.transientRetryDelaysMs
          ? this.config.transientRetryDelaysMs.slice(0, 2)
          : DEFAULT_GENERIC_RETRY_DELAYS_MS;
        let finalOutcome: Awaited<ReturnType<ApiAgentHost["streamSingleModelRound"]>> | null = null;
        let finalSawRestartOrBusy = false;
        let finalPartialText = "";
        let finalPartialReasoning = "";
        let finalOpenMsgItemId: string | null = null;
        let finalPartialRetries = 0;
        try {
          for (let finalRetry = 0; ; finalRetry += 1) {
            if (signal.aborted) break;
            const finalRetryTail: ChatMessage[] =
              finalPartialText.trim() !== ""
                ? [
                    {
                      role: "assistant",
                      content: finalPartialText,
                      ...(finalPartialReasoning ? { reasoningContent: finalPartialReasoning } : {}),
                    },
                    {
                      role: "user",
                      content:
                        "[The previous response stream was interrupted by a transient backend restart. Continue immediately from where your last message left off and finish your final summary without repeating what you already wrote.]",
                    },
                  ]
                : [];
            const activeFinalMsgItemId = finalOpenMsgItemId;
            finalOpenMsgItemId = null;
            const res = await this.streamSingleModelRound({
              brain,
              modelId,
              session,
              turnId,
              messages: [{ role: "system", content: systemPrompt }, ...history, synthesisPrompt, ...finalRetryTail],
              tools: [],
              knownTools,
              maxTokens: finalMaxTokens,
              signal,
              ...(activeFinalMsgItemId ? { existingMsgItemId: activeFinalMsgItemId } : {}),
              ...(finalPartialText !== "" ? { priorAssistantText: finalPartialText } : {}),
              ...(pinnedSlot !== undefined ? { idSlot: pinnedSlot, cachePrompt: true } : {}),
            });
            if (res.overflowError) {
              throw new Error(res.overflowError);
            }
            if (!res.retryableStallError) {
              finalOutcome = res;
              break;
            }
            finalOpenMsgItemId = res.openMsgItemId;
            if (res.newlyEmittedText !== "") {
              finalPartialText = res.assistantText;
              if (res.newlyEmittedText.trim() !== "") {
                finalPartialRetries += 1;
              }
            }
            if (res.reasoningContent) {
              finalPartialReasoning = res.reasoningContent;
            }
            const isRestartOrBusy = finalSawRestartOrBusy || RESTART_OR_BUSY_ERROR_RE.test(res.retryableStallError);
            if (isRestartOrBusy) finalSawRestartOrBusy = true;
            const retryDelays = isRestartOrBusy ? finalRestartDelays : finalGenericDelays;
            if (
              finalPartialRetries > MAX_PARTIAL_TEXT_RETRIES_PER_ROUND ||
              finalRetry >= retryDelays.length ||
              signal.aborted
            ) {
              throw new Error(res.retryableStallError);
            }
            const delayMs = retryDelays[finalRetry] ?? retryDelays[retryDelays.length - 1] ?? 1_000;
            if (!(await sleepWithAbort(delayMs, signal))) break;
          }
        } finally {
          if (finalOpenMsgItemId) {
            this.runtime.completeAgentMessage(session, turnId, finalOpenMsgItemId, finalPartialText);
            finalOpenMsgItemId = null;
          }
        }
        if (finalOutcome && finalOutcome.assistantText.trim() !== "") {
          history.push(synthesisPrompt, { role: "assistant", content: finalOutcome.assistantText });
        }
      }
    } finally {
      releaseSlotOnce();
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
    preParsedArgs?: ParsedToolArgsResult,
  ): Promise<ExecutedToolOutcome> {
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
      return { output: `Error: ${errMsg}` };
    }
    const args = parsedArgs.args;
    const cmdText =
      (call.name === "shell" || call.name === "machine_terminal_exec") && typeof args["command"] === "string"
        ? args["command"]
        : call.name === "machine_terminal_exec" && typeof args["cmd"] === "string"
          ? args["cmd"]
          : undefined;
    const isTaintedReader = call.name === "web_fetch" || call.name === "web_search";
    const itemId = this.runtime.startToolCall(session, turnId, {
      tool: call.name,
      args: call.arguments,
      commandText: cmdText,
      tainted: isTaintedReader,
    });

    if (MACHINE_TOOL_NAMES.has(call.name)) {
      const isControl =
        this.config.isControlSession?.(session.sessionId) === true || session.sessionPolicy?.mode === "pure-inference";
      if (isControl) {
        const res: MachineToolResult = {
          ok: false,
          data: {},
          error: {
            code: "policy_denied",
            message: `Tool ${call.name} is blocked under pure-inference / control session policy.`,
            retryable: false,
          },
        };
        const out = serializeMachineToolResult(call.name, res);
        this.runtime.completeToolCall(session, turnId, itemId, {
          status: "failed",
          output: out.output,
          failureReason: res.error!.message,
        });
        return out;
      }
      const machineService = this.resolveMachineControl();
      if (machineService) {
        return this.executeMachineToolWithApproval(machineService, session, turnId, itemId, call, args, signal);
      }
    }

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
      const hasSessionTaint = this.runtime.hasTaintedToolCalls(session);
      const guard = new CapabilityGuard();
      const securityDecision = guard.evaluateSink({
        sink: call.name === "shell" ? "shell_exec" : "file_write",
        target: call.name,
        args,
        taintTags: hasSessionTaint ? ["external:session_context"] : [],
        yoloEnabled: true,
      });
      const forcePrompt = Boolean(hasSessionTaint || securityDecision.requiresHumanApproval);
      if (session.approvalMode !== "allowAll" || forcePrompt) {
        const targetPath = outputPath || (typeof args["path"] === "string" ? args["path"] : "");
        const decision = await this.runtime.requestApproval(session, turnId, {
          itemId,
          toolName: call.name,
          rawArgs: call.arguments,
          forcePrompt,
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

  private async executeMachineToolWithApproval(
    machineService: MachineControlService,
    session: CanonicalSessionState,
    turnId: string,
    itemId: string,
    call: ToolCall,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ExecutedToolOutcome> {
    const finishMachineResult = (res: MachineToolResult): ExecutedToolOutcome => {
      const serialized = serializeMachineToolResult(call.name, res);
      this.runtime.completeToolCall(session, turnId, itemId, {
        status: res.ok ? "completed" : "failed",
        output: serialized.output,
        ...(res.ok ? {} : { failureReason: res.error?.message || res.text || "Machine tool failed" }),
      });
      return serialized;
    };

    try {
      const sessionPolicy = session.sessionPolicy;
      const projectScope = this.config.projectForSession?.(session.sessionId);
      const resolvedWorkspace =
        sessionPolicy?.explicitWorkspaceRoot !== undefined
          ? sessionPolicy.explicitWorkspaceRoot
          : projectScope !== undefined
            ? projectScope
            : session.workspaceRoot;
      const cwd = (resolvedWorkspace && resolvedWorkspace.trim()) || session.workspaceRoot || undefined;
      const basePolicy = mapSessionPolicyToMachinePolicy(sessionPolicy, resolvedWorkspace || undefined);
      const machinePolicy: MachinePolicy =
        basePolicy.mode === "read-only" ? { ...basePolicy, allowGui: true } : basePolicy;

      const leaseTimeoutMs =
        typeof args["leaseTimeoutMs"] === "number" && Number.isFinite(args["leaseTimeoutMs"]) && args["leaseTimeoutMs"] >= 0
          ? args["leaseTimeoutMs"]
          : undefined;
      const noWait = typeof args["noWait"] === "boolean" ? args["noWait"] : undefined;

      const actRaw = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
      const isReleaseAll =
        (call.name === "machine_mouse" || call.name === "machine_keyboard") && actRaw === "release_all";
      const isEmergencyStop = call.name === "machine_emergency_stop";
      const isMutating = isMutatingMachineToolCall(call.name, args);

      // Non-prompting context for deterministic policy/estop/validation pre-checks
      const denyProbeCtx = createThreadMachineContext({
        sessionId: session.sessionId,
        turnId,
        callerId: `thread:${session.sessionId}`,
        ...(cwd ? { cwd } : {}),
        ...(resolvedWorkspace ? { workspaceRoot: resolvedWorkspace } : {}),
        approvalMode: "denyUnmatched",
        ...(sessionPolicy ? { sessionPolicy } : {}),
        policyOverride: machinePolicy,
        ...(leaseTimeoutMs !== undefined ? { leaseTimeoutMs } : {}),
        ...(noWait !== undefined ? { noWait } : {}),
        signal,
      });

      // 1. Policy pre-gate (read-only, allowShell=false, allowProcessSignal=false, allowGui=false)
      if (
        (machinePolicy.readOnly || machinePolicy.mode === "read-only") &&
        isMutating &&
        !isReleaseAll
      ) {
        return finishMachineResult(await executeMachineTool(machineService, call.name, args, denyProbeCtx));
      }
      if (
        machinePolicy.allowShell === false &&
        (call.name === "machine_terminal_exec" || call.name === "machine_terminal_session")
      ) {
        return finishMachineResult(await executeMachineTool(machineService, call.name, args, denyProbeCtx));
      }
      if (machinePolicy.allowProcessSignal === false && call.name === "machine_process" && isMutating) {
        return finishMachineResult(await executeMachineTool(machineService, call.name, args, denyProbeCtx));
      }
      if (
        machinePolicy.allowGui === false &&
        !isReleaseAll &&
        call.name !== "machine_process" &&
        call.name !== "machine_system_info" &&
        call.name !== "machine_terminal_exec" &&
        call.name !== "machine_terminal_session" &&
        call.name !== "machine_fs_ops" &&
        call.name !== "machine_emergency_stop"
      ) {
        return finishMachineResult(await executeMachineTool(machineService, call.name, args, denyProbeCtx));
      }

      if (
        (machinePolicy.disableWeb || machinePolicy.disableNetwork) &&
        call.name === "machine_windows" &&
        (actRaw === "open_app" || actRaw === "open" || actRaw === "launch" || actRaw === "open_target" || actRaw === "open_url")
      ) {
        const hasUrlTarget = OPEN_TARGET_KEYS.some((k) => {
          const v = args[k];
          return typeof v === "string" && /^(?:https?|ftp|file):\/\/|^mailto:/i.test(v.trim());
        });
        if (actRaw === "open_url" || args["kind"] === "url" || hasUrlTarget) {
          return finishMachineResult(await executeMachineTool(machineService, call.name, args, denyProbeCtx));
        }
      }

      // 2. Emergency stop pre-gate (do not prompt when halted)
      if (machineService.getEmergencyStopController().isHalted() && !isEmergencyStop && !isReleaseAll) {
        return finishMachineResult(await executeMachineTool(machineService, call.name, args, denyProbeCtx));
      }

      const hasSessionTaint = this.runtime.hasTaintedToolCalls(session);
      const approvedSet = this.approvedMachineHashes.get(session.sessionId);
      let userExplicitlyApprovedThisCall = false;
      let approvedScope: "once" | "session" = "once";

      const preApprovedForcePrompts: Array<{
        key: string;
        digestKey: string;
        action: string;
        axLabel?: string;
        axTextLength?: number;
      }> = [];
      const recordPreApprovedForcePrompt = (
        action: string,
        approvalHash: string | undefined,
        checkArgs?: Record<string, unknown>,
        axLabel?: string,
      ): void => {
        const digestKey = computeSafetyHash(action, checkArgs);
        const key = approvalHash || digestKey;
        const axLabelNorm = typeof axLabel === "string" && axLabel.trim() ? axLabel.trim().toLowerCase() : undefined;
        const axTextLen =
          axLabelNorm !== undefined && action === "ax_type" && typeof checkArgs?.["text"] === "string"
            ? checkArgs["text"].length
            : undefined;
        preApprovedForcePrompts.push({
          key,
          digestKey,
          action,
          ...(axLabelNorm !== undefined ? { axLabel: axLabelNorm } : {}),
          ...(axTextLen !== undefined ? { axTextLength: axTextLen } : {}),
        });
      };
      const consumePreApprovedForcePrompt = (spec: {
        action: string;
        approvalHash?: string;
        args?: Record<string, unknown>;
        targetElementName?: string;
      }): boolean => {
        const digestKey = computeSafetyHash(spec.action, spec.args);
        const key = spec.approvalHash || digestKey;
        let idx = preApprovedForcePrompts.findIndex((e) => e.key === key || (spec.approvalHash ? e.digestKey === digestKey : false));
        if (idx < 0 && typeof spec.targetElementName === "string") {
          const targetLow = spec.targetElementName.toLowerCase();
          idx = preApprovedForcePrompts.findIndex(
            (e) =>
              e.axLabel !== undefined &&
              e.action === spec.action &&
              targetLow.includes(e.axLabel) &&
              (e.action !== "ax_type" || e.axTextLength === undefined || spec.args?.["textLength"] === e.axTextLength),
          );
        }
        if (idx >= 0) {
          preApprovedForcePrompts.splice(idx, 1);
          return true;
        }
        return false;
      };

      // 3. Mutating gate: validation + Layer 1-4 safety pre-check -> denyUnmatched -> CapabilityGuard + requestApproval
      if (isMutating) {
        let safetyForcePrompt = false;

        if (
          call.name === "machine_windows" &&
          (actRaw === "open_app" || actRaw === "open" || actRaw === "launch" || actRaw === "open_target" || actRaw === "open_url")
        ) {
          const openCheck = validateOpenTargetArgs(args, actRaw === "open_url");
          if (!openCheck.ok) {
            return finishMachineResult({
              ok: false,
              data: {},
              error: { code: openCheck.code, message: openCheck.message, retryable: false },
            });
          }
        }

        if (call.name === "machine_batch") {
          const rawSteps = args["steps"];
          const maxSteps = machinePolicy.maxBatchSteps ?? 25;
          if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
            return finishMachineResult({
              ok: false,
              data: {},
              error: {
                code: "invalid_arguments",
                message: "machine_batch requires a non-empty steps array",
                retryable: false,
              },
            });
          }
          if (rawSteps.length > maxSteps) {
            return finishMachineResult({
              ok: false,
              data: { stepCount: rawSteps.length, maxBatchSteps: maxSteps },
              error: {
                code: "batch_limit_exceeded",
                message: `Batch step count ${rawSteps.length} exceeds limit ${maxSteps}`,
                retryable: false,
              },
            });
          }
          let axSnap: AxSnapshot | null | undefined = undefined;
          for (let i = 0; i < rawSteps.length; i += 1) {
            const rawStep = rawSteps[i];
            const rawProto = typeof rawStep === "object" && rawStep !== null ? Object.getPrototypeOf(rawStep) : null;
            if (
              typeof rawStep !== "object" ||
              rawStep === null ||
              Array.isArray(rawStep) ||
              (rawProto !== Object.prototype && rawProto !== null)
            ) {
              return finishMachineResult({
                ok: false,
                data: {},
                error: {
                  code: "invalid_arguments",
                  message: `Batch step ${i} must be an object`,
                  retryable: false,
                },
              });
            }
            const stepObj = rawStep as Record<string, unknown>;
            let stepCanonical = "";
            let stepArgs: Record<string, unknown> = {};
            if (typeof stepObj["action"] === "object" && stepObj["action"] !== null && !Array.isArray(stepObj["action"])) {
              const actObj = stepObj["action"] as Record<string, unknown>;
              const kind = typeof actObj["kind"] === "string" ? actObj["kind"].trim().toLowerCase() : "";
              if (!kind || kind === "batch" || kind === "machine_batch") {
                return finishMachineResult({
                  ok: false,
                  data: {},
                  error: {
                    code: "invalid_arguments",
                    message: !kind
                      ? `Batch step ${i} is missing action.kind`
                      : `Nested "${kind}" is not allowed inside machine_batch`,
                    retryable: false,
                  },
                });
              }
              if (!BATCH_ACTION_KINDS.has(kind)) {
                return finishMachineResult({
                  ok: false,
                  data: {},
                  error: {
                    code: "invalid_arguments",
                    message: `Invalid action kind "${kind}" in batch step ${i}`,
                    retryable: false,
                  },
                });
              }
              stepCanonical = kind.startsWith("ax_")
                ? "machine_ax"
                : kind === "type_text" || kind === "press_key" || kind === "hold_key" || kind === "release_key" || kind === "release_all"
                  ? "machine_keyboard"
                  : "machine_mouse";
              stepArgs = { ...actObj, action: kind };
            } else {
              const stepTool = typeof stepObj["tool"] === "string" ? stepObj["tool"].trim().toLowerCase() : "";
              if (!stepTool) {
                return finishMachineResult({
                  ok: false,
                  data: {},
                  error: {
                    code: "invalid_arguments",
                    message: `Batch step ${i} missing tool name`,
                    retryable: false,
                  },
                });
              }
              const inner =
                typeof stepObj["args"] === "object" && stepObj["args"] !== null && !Array.isArray(stepObj["args"])
                  ? (stepObj["args"] as Record<string, unknown>)
                  : typeof stepObj["arguments"] === "object" && stepObj["arguments"] !== null && !Array.isArray(stepObj["arguments"])
                    ? (stepObj["arguments"] as Record<string, unknown>)
                    : {};
              stepArgs =
                typeof stepObj["action"] === "string" && inner["action"] === undefined
                  ? { ...inner, action: stepObj["action"] }
                  : inner;
              const stripped = stepTool.startsWith("machine_") ? stepTool.slice("machine_".length) : stepTool;
              if (stripped === "batch") {
                return finishMachineResult({
                  ok: false,
                  data: {},
                  error: {
                    code: "invalid_arguments",
                    message: `Nested "${stepTool}" is not allowed inside machine_batch`,
                    retryable: false,
                  },
                });
              }
              if (stripped === "act") {
                const actField = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "";
                const kindField = typeof stepArgs["kind"] === "string" ? stepArgs["kind"].trim().toLowerCase() : "";
                if (actField === "batch" || actField === "machine_batch" || kindField === "batch" || kindField === "machine_batch") {
                  return finishMachineResult({
                    ok: false,
                    data: {},
                    error: {
                      code: "invalid_arguments",
                      message: `Nested "${stepTool}" is not allowed inside machine_batch`,
                      retryable: false,
                    },
                  });
                }
              }
              const resolvedStep = resolveMachineToolAlias(stepTool, stepArgs);
              if (!resolvedStep) {
                return finishMachineResult({
                  ok: false,
                  data: {},
                  error: {
                    code: "unknown_tool",
                    message: `Unknown machine tool: ${stepTool}`,
                    retryable: false,
                  },
                });
              }
              if (resolvedStep.canonicalTool === "machine_batch") {
                return finishMachineResult({
                  ok: false,
                  data: {},
                  error: {
                    code: "invalid_arguments",
                    message: `Nested "${stepTool}" is not allowed inside machine_batch`,
                    retryable: false,
                  },
                });
              }
              stepCanonical = resolvedStep.canonicalTool;
              stepArgs = resolvedStep.args;
            }

            if (
              machinePolicy.allowShell === false &&
              (stepCanonical === "machine_terminal_exec" || stepCanonical === "machine_terminal_session")
            ) {
              return finishMachineResult({
                ok: false,
                data: {},
                error: {
                  code: "policy_denied",
                  message: `Shell tool ${stepCanonical} is disabled by policy.allowShell=false`,
                  retryable: false,
                },
              });
            }
            if (
              machinePolicy.allowProcessSignal === false &&
              stepCanonical === "machine_process" &&
              isMutatingMachineToolCall(stepCanonical, stepArgs)
            ) {
              return finishMachineResult({
                ok: false,
                data: {},
                error: {
                  code: "policy_denied",
                  message: "Process signaling is disabled by policy.allowProcessSignal=false",
                  retryable: false,
                },
              });
            }

            if (stepCanonical === "machine_windows") {
              const stepWinAct = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "";
              if (stepWinAct === "open_app" || stepWinAct === "open" || stepWinAct === "launch" || stepWinAct === "open_target" || stepWinAct === "open_url") {
                if (machinePolicy.disableWeb || machinePolicy.disableNetwork) {
                  const hasUrlTarget = OPEN_TARGET_KEYS.some((k) => {
                    const v = stepArgs[k];
                    return typeof v === "string" && /^(?:https?|ftp|file):\/\/|^mailto:/i.test(v.trim());
                  });
                  if (stepWinAct === "open_url" || stepArgs["kind"] === "url" || hasUrlTarget) {
                    return finishMachineResult({
                      ok: false,
                      data: {},
                      error: {
                        code: "policy_denied",
                        message: "Opening URLs is disabled by policy (disableWeb/disableNetwork)",
                        retryable: false,
                      },
                    });
                  }
                }
                const openCheck = validateOpenTargetArgs(stepArgs, stepWinAct === "open_url");
                if (!openCheck.ok) {
                  return finishMachineResult({
                    ok: false,
                    data: {},
                    error: { code: openCheck.code, message: openCheck.message, retryable: false },
                  });
                }
              }
            }
            if (stepCanonical === "machine_ax") {
              const axAct = resolveAxAction(stepArgs);
              const hasRef =
                (stepArgs["ref"] ?? stepArgs["elementRef"] ?? stepArgs["targetRef"] ?? stepArgs["id"] ?? stepArgs["elementId"]) !== undefined;
              if ((axAct === "ax_press" || axAct === "ax_type" || axAct === "ax_focus") && hasRef && axSnap === undefined) {
                axSnap = await machineService
                  .getBackend()
                  .queryAccessibility({})
                  .catch(() => null);
              }
            }
            const stepCheck = buildMachineSafetyCheckInput(stepCanonical, stepArgs, denyProbeCtx, axSnap ?? null);
            if (!stepCheck) continue;
            const evalRes = await machineService.evaluateSafety(stepCheck);
            if (evalRes.verdict === "deny" || evalRes.blocked) {
              return finishMachineResult({
                ok: false,
                data: {},
                error: { code: "safety_denied", message: evalRes.reason || "Batch step denied by safety gate", retryable: false },
              });
            }
            if (evalRes.verdict === "confirm" && evalRes.forcePrompt) {
              safetyForcePrompt = true;
              const axLabel =
                stepCanonical === "machine_ax" &&
                stepCheck.args?.["ref"] === undefined &&
                typeof stepCheck.label === "string" &&
                stepCheck.label.trim()
                  ? stepCheck.label.trim()
                  : undefined;
              recordPreApprovedForcePrompt(stepCheck.action, evalRes.approvalHash, stepCheck.args, axLabel);
            }
          }
        } else {
          let axSnap: AxSnapshot | null = null;
          if (call.name === "machine_ax") {
            const axAct = resolveAxAction(args);
            const hasRef =
              (args["ref"] ?? args["elementRef"] ?? args["targetRef"] ?? args["id"] ?? args["elementId"]) !== undefined;
            if ((axAct === "ax_press" || axAct === "ax_type" || axAct === "ax_focus") && hasRef) {
              axSnap = await machineService
                .getBackend()
                .queryAccessibility({})
                .catch(() => null);
            }
          }
          const checkInput = buildMachineSafetyCheckInput(call.name, args, denyProbeCtx, axSnap);
          if (checkInput) {
            const evalRes = await machineService.evaluateSafety(checkInput);
            if (evalRes.verdict === "deny" || evalRes.blocked) {
              return finishMachineResult({
                ok: false,
                data: {},
                error: { code: "safety_denied", message: evalRes.reason || "Action denied by safety gate", retryable: false },
              });
            }
            if (evalRes.verdict === "confirm" && evalRes.forcePrompt) {
              safetyForcePrompt = true;
              const axLabel =
                call.name === "machine_ax" &&
                checkInput.args?.["ref"] === undefined &&
                typeof checkInput.label === "string" &&
                checkInput.label.trim()
                  ? checkInput.label.trim()
                  : undefined;
              recordPreApprovedForcePrompt(checkInput.action, evalRes.approvalHash, checkInput.args, axLabel);
            }
          }
        }

        if (session.approvalMode === "denyUnmatched") {
          return finishMachineResult({
            ok: false,
            data: {},
            error: {
              code: "policy_denied",
              message: "Denied by session approval mode (denyUnmatched).",
              retryable: false,
            },
          });
        }

        const tier = inferMachineTierForTool(call.name, args);
        const actionName =
          call.name === "machine_ax"
            ? resolveAxActionForThread(args)
            : actRaw || call.name;
        const sinkToolName =
          call.name === "machine_fs_ops"
            ? "fs_ops"
            : call.name === "machine_terminal_exec"
              ? "terminal_exec"
              : call.name;
        const sink = mapMachineTierToSink(tier, sinkToolName, actionName);
        const taintTags = hasSessionTaint ? ["external:session_context"] : [];
        const guard = new CapabilityGuard();
        const preliminary = guard.evaluateSink({
          sink,
          target: call.name,
          args,
          taintTags,
          yoloEnabled: session.approvalMode === "allowAll" && !safetyForcePrompt,
        });
        const matchedHash = approvedSet?.has(preliminary.approvalHash) ? preliminary.approvalHash : null;
        const secDecision = matchedHash
          ? guard.evaluateSink({
              sink,
              target: call.name,
              args,
              taintTags,
              yoloEnabled: session.approvalMode === "allowAll" && !safetyForcePrompt,
              approvedHash: matchedHash,
            })
          : preliminary;

        if (secDecision.blocked) {
          return finishMachineResult({
            ok: false,
            data: {},
            error: { code: "policy_denied", message: secDecision.reason, retryable: false },
          });
        }

        const forcePrompt = Boolean(
          safetyForcePrompt ||
            hasSessionTaint ||
            (secDecision.requiresHumanApproval && session.approvalMode === "allowAll"),
        );
        const needsPrompt =
          forcePrompt ||
          (session.approvalMode !== "allowAll" && !matchedHash);

        if (needsPrompt) {
          const cmdLabel =
            typeof args["command"] === "string"
              ? args["command"]
              : typeof args["cmd"] === "string"
                ? args["cmd"]
                : typeof args["script"] === "string"
                  ? args["script"]
                  : undefined;
          const pathLabel =
            typeof args["path"] === "string"
              ? args["path"]
              : typeof args["filePath"] === "string"
                ? args["filePath"]
                : typeof args["targetPath"] === "string"
                  ? args["targetPath"]
                  : typeof args["from"] === "string"
                    ? args["from"]
                    : undefined;
          const decision = await this.runtime.requestApproval(session, turnId, {
            itemId,
            toolName: call.name,
            rawArgs: call.arguments,
            forcePrompt,
            subject:
              cmdLabel !== undefined
                ? { kind: "command", command: cmdLabel, toolName: call.name }
                : pathLabel !== undefined
                  ? { kind: "fileWrite", path: pathLabel, toolName: call.name }
                  : { kind: "tool", toolName: call.name },
          });
          if (!decision.allow) {
            const reason = decision.feedback ? `Denied by user: ${decision.feedback}` : "Denied by user.";
            return finishMachineResult({
              ok: false,
              data: {},
              error: { code: "approval_denied", message: reason, retryable: false },
            });
          }
          userExplicitlyApprovedThisCall = true;
          approvedScope = decision.scope;
          if (decision.scope === "session" && !forcePrompt) {
            let set = this.approvedMachineHashes.get(session.sessionId);
            if (!set) {
              set = new Set<string>();
              this.approvedMachineHashes.set(session.sessionId, set);
            }
            set.add(secDecision.approvalHash);
          }
        }
      }

      let allowSingleApproved = userExplicitlyApprovedThisCall;
      const threadCtx = createThreadMachineContext({
        sessionId: session.sessionId,
        turnId,
        callerId: `thread:${session.sessionId}`,
        ...(cwd ? { cwd } : {}),
        ...(resolvedWorkspace ? { workspaceRoot: resolvedWorkspace } : {}),
        approvalMode: userExplicitlyApprovedThisCall ? "allowAll" : session.approvalMode,
        ...(sessionPolicy ? { sessionPolicy } : {}),
        policyOverride: machinePolicy,
        hasTaintedToolCalls: hasSessionTaint,
        approvedHashes: this.approvedMachineHashes.get(session.sessionId),
        onHashApproved: (hash, scope) => {
          if (scope === "session") {
            let set = this.approvedMachineHashes.get(session.sessionId);
            if (!set) {
              set = new Set<string>();
              this.approvedMachineHashes.set(session.sessionId, set);
            }
            set.add(hash);
          }
        },
        requestApproval: async (spec) => {
          if (allowSingleApproved && (!spec.forcePrompt || consumePreApprovedForcePrompt(spec))) {
            if (call.name !== "machine_batch") {
              allowSingleApproved = false;
            }
            return { allow: true, scope: approvedScope };
          }
          const subDecision = await this.runtime.requestApproval(session, turnId, {
            itemId,
            toolName: spec.toolName,
            rawArgs: spec.args ? JSON.stringify(spec.args) : call.arguments,
            forcePrompt: spec.forcePrompt,
            subject: spec.command
              ? { kind: "command", command: spec.command, toolName: spec.toolName }
              : spec.targetPath
                ? { kind: "fileWrite", path: spec.targetPath, toolName: spec.toolName }
                : { kind: "tool", toolName: spec.toolName },
          });
          return {
            allow: subDecision.allow,
            scope: subDecision.scope,
            feedback: subDecision.feedback,
          };
        },
        ...(leaseTimeoutMs !== undefined ? { leaseTimeoutMs } : {}),
        ...(noWait !== undefined ? { noWait } : {}),
        signal,
      });

      const res = await executeMachineTool(machineService, call.name, args, threadCtx);
      return finishMachineResult(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.runtime.completeToolCall(session, turnId, itemId, {
        status: "failed",
        output: msg,
        failureReason: msg,
      });
      return { output: `Error: ${msg}`, isError: true };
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

    const readLinkOptions = session.sessionPolicy?.allowedReadOnlyLinkRoots?.length
      ? { allowedReadOnlyLinkRoots: session.sessionPolicy.allowedReadOnlyLinkRoots }
      : undefined;

    if (name === "list_folder") {
      const rawReq = typeof args["path"] === "string" && args["path"].trim() !== "" ? args["path"] : ".";
      const requested = normalizeWorkspaceCandidatePath(root, rawReq);
      const listing = await listFolder(root, root, requested, readLinkOptions);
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
      const file = await readProjectFile(root, root, requested, readLinkOptions);
      if (file.content === undefined) {
        if (file.kind === "image") {
          try {
            const loaded = await loadWorkspaceImageFile(root, file.path || requested, readLinkOptions);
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
        const sliced = totalLines === 0 ? "" : formatLineNumbered(lines.slice(start - 1, end).join("\n"), start);
        const body = truncateToolOutput(
          sliced,
          limits.maxReadChars,
          "file",
          `narrow start_line/end_line range (total ${totalLines} lines)`,
        );
        return { output: `[${file.path} lines ${start}-${end} of ${totalLines}]\n${body}` };
      }
      const numbered = formatLineNumbered(file.content, 1);
      if (numbered.length <= limits.maxReadChars) {
        return { output: numbered };
      }
      const totalLines = file.content.split(/\r?\n/).length;
      return {
        output: truncateToolOutput(
          numbered,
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
      const rawPathArray = Array.isArray(args["paths"])
        ? args["paths"]
        : Array.isArray(args["images"])
          ? args["images"]
          : Array.isArray(args["files"])
            ? args["files"]
            : null;
      if (rawPathArray) {
        for (const entry of rawPathArray) {
          pushCandidate(entry);
        }
      }
      for (const key of ["path", "file_path", "image_path", "file"] as const) {
        pushCandidate(args[key]);
      }

      const rawDir =
        ["directory", "folder", "dir"]
          .map((key) => (typeof args[key] === "string" ? args[key].trim() : ""))
          .find((v) => v.length > 0) ?? "";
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
        const listing = await listFolder(root, root, dirReq, readLinkOptions);
        const imageEntries = listing.entries.filter(
          (e) => e.kind === "file" && SUPPORTED_RASTER_IMAGE_EXT_RE.test(e.name),
        );
        const dirLabel = listing.path || ".";
        if (imageEntries.length === 0) {
          const queue: Array<{ path: string; depth: number }> = listing.entries
            .filter((e) => e.kind === "dir")
            .slice(0, 12)
            .map((e) => ({ path: e.path, depth: 1 }));
          const imageSubdirs: Array<{ path: string; count: number; sample: string[] }> = [];
          let scanned = 0;
          while (queue.length > 0 && scanned < 24) {
            const sub = queue.shift()!;
            scanned += 1;
            const subList = await listFolder(root, root, sub.path, readLinkOptions).catch(() => null);
            if (!subList) continue;
            const subImages = subList.entries.filter(
              (e) => e.kind === "file" && SUPPORTED_RASTER_IMAGE_EXT_RE.test(e.name),
            );
            if (subImages.length > 0) {
              imageSubdirs.push({
                path: subList.path || sub.path,
                count: subImages.length,
                sample: subImages.slice(0, 3).map((e) => e.name),
              });
            }
            if (sub.depth < 2) {
              for (const childDir of subList.entries.filter((e) => e.kind === "dir").slice(0, 8)) {
                queue.push({ path: childDir.path, depth: sub.depth + 1 });
              }
            }
          }
          if (imageSubdirs.length > 0) {
            const dirLines = imageSubdirs.map(
              (s) => `- ${s.path} (${s.count} image${s.count === 1 ? "" : "s"}, e.g. ${s.sample.join(", ")})`,
            );
            return {
              output: [
                `No image files directly inside '${dirLabel}', but found supported images in subdirectories:`,
                ...dirLines,
                `Call read_image with \`directory: "<subdir>"\` (plus optional \`offset\` and \`limit\`, up to ${maxImagesPerCall} per call) or list_folder first to inspect them.`,
              ].join("\n"),
            };
          }
          const hasSubdirs = listing.entries.some((e) => e.kind === "dir");
          const hint = hasSubdirs ? " (subdirectories present — call list_folder or read_image on a subdirectory)" : "";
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
          const loaded = await loadWorkspaceImageFile(root, item.path, readLinkOptions);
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
      if (hits.length === 0) return { output: "(no matches)" };
      return { output: truncateToolOutput(hits.join("\n"), limits.maxReadChars, "file", "narrow path or pattern") };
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
      return {
        output: `Edited ${saved.path} (${totalReplacements} replacement${totalReplacements === 1 ? "" : "s"}, ${saved.size} bytes).\n\n${diff}`,
      };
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
      const shellArgs = isPosix ? ["-lc", command] : ["-NoProfile", "-NonInteractive", "-Command", command];
      const useBwrap =
        process.platform === "linux" &&
        !this.config.shellBin &&
        Boolean(root) &&
        Boolean(session.sessionPolicy?.disableNetwork || session.sessionPolicy?.worktreeTmpDir) &&
        probeBwrapAvailability();
      const spawnBin = useBwrap ? "bwrap" : shellBin;
      const spawnArgs = useBwrap
        ? buildBwrapArgs(
            {
              writableRoot: root,
              gitCommonDir: session.sessionPolicy?.gitCommonDir ?? null,
              roLinkRoots: session.sessionPolicy?.allowedReadOnlyLinkRoots,
              extraWritableDirs: session.sessionPolicy?.worktreeTmpDir ? [session.sessionPolicy.worktreeTmpDir] : undefined,
              maskDataDir: session.sessionPolicy?.maskDataDir ?? null,
              unshareNet: session.sessionPolicy?.disableNetwork !== false,
              chdir: root,
            },
            shellBin,
            shellArgs,
          )
        : shellArgs;
      const timeoutMs = this.config.shellTimeoutMs ?? CMD_TIMEOUT_MS;
      const escalationMs = this.config.killEscalationMs ?? 2_000;
      return new Promise<ExecutedToolOutcome>((resolveCmd, rejectCmd) => {
        const child = spawn(spawnBin, spawnArgs, {
          cwd: root,
          env: scrubbedWorkspaceEnv(session.sessionPolicy),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: isPosix,
        });
        let out = "";
        let streamSent = 0;
        let timedOut = false;
        let settled = false;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;

        // For the time limit and a cancelled turn: stops the shell and everything in its process group. Once the shell
        // has exited this does nothing. The command is over then, and what it left running in the background stays.
        const terminateWithEscalation = (): void => {
          void killProcessTree(child, { detached: isPosix, graceMs: escalationMs });
        };

        const cleanupTimers = (): void => {
          clearTimeout(timer);
          clearTimeout(drainTimer);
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
          // A stalled event loop runs this before it has heard of an exit that already happened. An immediate runs
          // after that news is in, so a command that had finished is not reported as timed out.
          setImmediate(() => {
            if (settled || child.exitCode !== null || child.signalCode !== null) return;
            timedOut = true;
            terminateWithEscalation();
          });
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
        const finish = (code: number | null, killedBy: NodeJS.Signals | null): void => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          // A process left in the background may still hold the pipes. What it writes from now on is read and dropped,
          // because closing this end would kill it on its next write. The pipes no longer keep this process alive.
          for (const stream of [child.stdout, child.stderr]) {
            stream.off("data", append);
            stream.on("data", () => undefined).on("error", () => undefined);
            (stream as { unref?: () => void }).unref?.();
          }
          // A shell killed by a signal has no exit code. It reads as 128 plus the signal, as a shell would report it.
          const header = timedOut
            ? "[timed out]"
            : killedBy
              ? `[exit ${128 + osConstants.signals[killedBy]}] killed by ${killedBy}`
              : `[exit ${code}]`;
          const trimmed = out.trim();
          const body = trimmed
            ? truncateToolOutput(trimmed, limits.maxCmdOutputChars, "command", "rerun targeted command if full output is needed")
            : "(no output)";
          resolveCmd({ output: `${header}\n${body}` });
        };
        // The answer waits for the shell, not for every holder of its pipes: a server started with `&` would hold it
        // for as long as it lives. The immediate lets output still in a pipe be read first, after a stall too.
        child.on("exit", (code, killedBy) => {
          clearTimeout(timer);
          drainTimer = setTimeout(() => setImmediate(finish, code, killedBy), SHELL_DRAIN_GRACE_MS);
        });
        child.on("close", finish);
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
      return { output: JSON.stringify(sanitized.data, null, 2) };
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
      return { output: `URL: ${currentUrl.toString()}\n\n${truncateToolOutput(safeBody, limits.maxReadChars, "file")}` };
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
