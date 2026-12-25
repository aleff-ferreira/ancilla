import { spawn } from "node:child_process";
import { lstat, mkdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { FileError, listFolder, readProjectFile, searchProjectFiles, writeProjectFile } from "../files.js";
import type { BrainEvent, BrainProvider, ChatMessage, ToolCall, ToolSpec } from "../voice/brain.js";

/**
 * Runs project steps directly on a `BrainProvider` (cloud or local) when Muse CLI is not installed or reachable.
 * - `runBrainReadStep` exposes read-only workspace tools (`list_folder`, `read_file`, `search_files`).
 * - `runBrainWriteStep` additionally exposes workspace-confined file mutation (`write_file`, `edit_file`) and
 *   non-shell verification checks (`run_check`) for tasks where the user explicitly enabled/approved `allowWrites`.
 */

const MAX_ROUNDS = 8;
const MAX_WRITE_ROUNDS = 12;
const MAX_READ_CHARS = 16_000;
const MAX_CHECK_CHARS = 16_000;
const MAX_WRITE_BYTES = 5 * 1024 * 1024;
const DEFAULT_CHECK_TIMEOUT_MS = 60_000;
/** How long output may keep arriving once a check has exited, while something else still holds its pipes. */
const CHECK_DRAIN_GRACE_MS = 250;
/** How long a check, or what it left running, gets to stop once asked before it is killed. */
const CHECK_KILL_GRACE_MS = 2_000;
const DEFAULT_READ_STEP_TIMEOUT_MS = 180_000;
const DEFAULT_WRITE_STEP_TIMEOUT_MS = 300_000;
const DEFAULT_ROUND_TIMEOUT_MS = 90_000;
const DEFAULT_STREAM_STALL_MS = 45_000;
const DEFAULT_LOCAL_CONTEXT_WINDOW = 16_384;
const DEFAULT_CLOUD_CONTEXT_WINDOW = 64_000;
const CONSERVATIVE_CHARS_PER_TOKEN = 3.4;
const PRUNED_TOOL_MARKER = "[Pruned older ";

export const ALLOWED_CHECK_PROGRAMS: ReadonlySet<string> = new Set([
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "tsc",
  "pytest",
  "python",
  "python3",
  "cargo",
  "go",
  "dotnet",
  "git",
]);

const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set(["status", "diff", "log", "show", "rev-parse"]);
const ALLOWED_ENV_TEMPLATES: ReadonlySet<string> = new Set([".env.example", ".env.sample", ".env.template"]);

const READ_TOOLS: ToolSpec[] = [
  {
    name: "list_folder",
    description: "List files and folders inside a project directory (relative to the project root, or '.' for the root).",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Relative folder path, such as '.' or 'src'." } },
    },
  },
  {
    name: "read_file",
    description: "Read the text of a file inside the project.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Relative file path inside the project." } },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description: "Find files in the project whose path matches all words in the query.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Words to match in file paths." } },
      required: ["query"],
    },
  },
];

const WRITE_TOOLS: ToolSpec[] = [
  ...READ_TOOLS,
  {
    name: "write_file",
    description: "Create a new UTF-8 text file or overwrite an existing file inside the project root.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path inside the project, such as 'docs/NOTES.md' or 'src/util.ts'." },
        content: { type: "string", description: "Complete UTF-8 file text to write." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "Replace exact text inside an existing UTF-8 file in the project.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path inside the project." },
        old_text: { type: "string", description: "Exact existing substring to replace (must match whitespace)." },
        new_text: { type: "string", description: "Replacement substring." },
        replace_all: { type: "boolean", description: "Set true to replace every occurrence when old_text appears multiple times." },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "run_check",
    description: "Run an allowlisted non-shell build, test, lint, or read-only git command inside the project root to verify changes.",
    parameters: {
      type: "object",
      properties: {
        program: {
          type: "string",
          description: "Program name (one of: node, npm, pnpm, yarn, bun, tsc, pytest, python, python3, cargo, go, dotnet, git).",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Command arguments, such as ['test'] or ['status', '--short'].",
        },
      },
      required: ["program"],
    },
  },
];

function parseArgs(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, args: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> };
    }
    return { ok: false, error: "Error: tool arguments must be a JSON object." };
  } catch (error) {
    return {
      ok: false,
      error: `Error: malformed JSON in tool arguments (${error instanceof Error ? error.message : String(error)}). Retry with valid JSON.`,
    };
  }
}

function stripThinkTags(text: string): string {
  if (!text || !/<\/?think>/i.test(text)) return text;
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  cleaned = cleaned.replace(/<think>[\s\S]*$/gi, "");
  cleaned = cleaned.replace(/<\/think>/gi, "");
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

function estimatePromptTokens(messages: readonly ChatMessage[], tools: readonly ToolSpec[]): number {
  let chars = tools.length > 0 ? JSON.stringify(tools).length + tools.length * 24 : 0;
  let imageTokens = 0;
  for (const m of messages) {
    chars += (m.content?.length ?? 0) + 24;
    if (m.role === "assistant" && m.toolCalls) {
      for (const tc of m.toolCalls) {
        chars += tc.name.length + tc.arguments.length + 32;
      }
    }
    if (m.role === "user" && m.images && m.images.length > 0) {
      imageTokens += m.images.length * 1400;
    }
  }
  return Math.ceil(chars / CONSERVATIVE_CHARS_PER_TOKEN) + imageTokens;
}

function clampRoundMaxTokens(desiredMaxTokens: number, windowTokens: number, estimatedInputTokens: number): number {
  const win = Math.max(2048, Math.trunc(windowTokens));
  const available = Math.max(512, win - Math.max(0, Math.trunc(estimatedInputTokens)) - 512);
  return Math.max(512, Math.min(Math.trunc(desiredMaxTokens), available));
}

function pruneOldToolOutputs(
  messages: ChatMessage[],
  opts: { keepRecentToolMessages: number; minChars: number },
): number {
  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "tool") {
      toolIndices.push(i);
    }
  }
  const keepRecent = Math.max(0, opts.keepRecentToolMessages);
  if (toolIndices.length <= keepRecent) return 0;

  let pruned = 0;
  const cutoff = toolIndices.length - keepRecent;
  for (let k = 0; k < cutoff; k += 1) {
    const idx = toolIndices[k]!;
    const msg = messages[idx];
    if (!msg || msg.role !== "tool") continue;
    if (msg.content.length <= opts.minChars || msg.content.startsWith(PRUNED_TOOL_MARKER)) continue;
    const trimmed = msg.content.trim();
    const head = trimmed.slice(0, 120).replace(/\s+/g, " ");
    const tail = trimmed.length > 240 ? trimmed.slice(-120).replace(/\s+/g, " ") : "";
    const preview = tail ? `${head}\n...\n${tail}` : head;
    const replacement = `${PRUNED_TOOL_MARKER}${msg.name} output (${msg.content.length} chars); re-run if needed]\n${preview}`;
    messages[idx] = { ...msg, content: replacement };
    pruned += 1;
  }
  return pruned;
}

function stableArgsKey(args: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    sorted[key] = args[key];
  }
  try {
    return JSON.stringify(sorted);
  } catch {
    return "{}";
  }
}

class ToolLoopGuard {
  private readonly counts = new Map<string, { total: number; errors: number }>();
  private readonly recentKeys: string[] = [];

  record(name: string, args: Record<string, unknown>, isError: boolean): string | null {
    if (!isError && (name === "write_file" || name === "edit_file")) {
      this.counts.clear();
      this.recentKeys.length = 0;
      return null;
    }
    const key = `${name}:${stableArgsKey(args)}`;
    const prev = this.counts.get(key) ?? { total: 0, errors: 0 };
    const next = { total: prev.total + 1, errors: prev.errors + (isError ? 1 : 0) };
    this.counts.set(key, next);
    this.recentKeys.push(key);
    if (this.recentKeys.length > 8) this.recentKeys.shift();

    if (isError && next.errors >= 2) {
      return `[Loop warning: ${name} with identical arguments failed ${next.errors} times. Change the arguments or try a different approach.]`;
    }
    if (!isError && next.total >= 3) {
      return `[Loop warning: ${name} with identical arguments already ran ${next.total} times without edits. Use existing context and proceed.]`;
    }
    const n = this.recentKeys.length;
    if (
      n >= 4 &&
      this.recentKeys[n - 1] === this.recentKeys[n - 3] &&
      this.recentKeys[n - 2] === this.recentKeys[n - 4] &&
      this.recentKeys[n - 1] !== this.recentKeys[n - 2]
    ) {
      return `[Loop warning: alternating tool cycle detected between ${this.recentKeys[n - 2]} and ${this.recentKeys[n - 1]}. Break the loop or finalize your response.]`;
    }
    return null;
  }
}

function extractModelIdFromBrain(brain: BrainProvider): string | null {
  const match = /^(?:openai|anthropic|google|local):(.+)$/i.exec(brain.id);
  const candidate = match ? match[1]!.trim() : brain.id.trim();
  return candidate.length > 0 ? candidate : null;
}

async function resolveSafeBrain(
  activeBrain: BrainProvider,
  input: {
    residentModelId?: string | null;
    resolveResidentModelId?: () => string | null | Promise<string | null>;
    switchToResidentBrain?: (modelId: string) => BrainProvider | null;
  },
): Promise<{ ok: true; brain: BrainProvider } | { ok: false; error: string }> {
  const residentRaw = input.resolveResidentModelId ? await input.resolveResidentModelId() : input.residentModelId;
  const resident = typeof residentRaw === "string" && residentRaw.trim().length > 0 ? residentRaw.trim() : null;
  if (!resident || !activeBrain.capabilities.local) {
    return { ok: true, brain: activeBrain };
  }
  const activeModel = extractModelIdFromBrain(activeBrain);
  if (!activeModel || activeModel === resident) {
    return { ok: true, brain: activeBrain };
  }
  const switched = input.switchToResidentBrain?.(resident) ?? null;
  if (switched) {
    const switchedModel = extractModelIdFromBrain(switched);
    if (!switchedModel || switchedModel === resident) {
      return { ok: true, brain: switched };
    }
  }
  return {
    ok: false,
    error: `Refusing to switch local model from resident '${resident}' to '${activeModel}' to avoid evicting the active model.`,
  };
}

/** Rejects `.git/`, `.githooks/`, and secret `.env` files (while permitting `.env.example` templates). */
export function isProtectedProjectPath(relPath: string): string | null {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length === 0) return "A file path is required.";
  const lowerParts = parts.map((p) => p.toLowerCase());
  if (lowerParts.includes(".git")) return "Files inside .git cannot be modified.";
  if (lowerParts.includes(".githooks")) return "Files inside .githooks cannot be modified.";
  const leaf = lowerParts[lowerParts.length - 1] ?? "";
  if ((leaf === ".env" || leaf.startsWith(".env.")) && !ALLOWED_ENV_TEMPLATES.has(leaf)) {
    return "Environment secret files (.env*) cannot be modified automatically.";
  }
  return null;
}

/**
 * Resolves a relative write target strictly inside `root`, refusing `..`, drive prefixes, protected paths, and any
 * symbolic link along existing parent directories or at the destination itself.
 */
async function resolveWriteTarget(root: string, displayRoot: string, requested: string): Promise<{ realRoot: string; abs: string; rel: string }> {
  if (/[\u0000-\u001f\u007f]/.test(requested)) {
    throw new FileError(400, "File path contains invalid control characters.");
  }
  let value = requested.trim().replace(/\\/g, "/");
  const display = displayRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  if (display && (value === display || value.startsWith(`${display}/`))) {
    value = value.slice(display.length);
  }
  value = value.replace(/^\/+/, "").replace(/^\.\//, "").replace(/\/+$/, "");
  const segments = value.split("/");
  if (!value || value === "." || /^[A-Za-z]:/.test(value) || segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new FileError(403, "That file path is outside this project.");
  }
  const rel = segments.join("/");
  const protectedReason = isProtectedProjectPath(rel);
  if (protectedReason) throw new FileError(403, protectedReason);

  const realRoot = await realpath(root).catch(() => {
    throw new FileError(404, "This project's folder is not there anymore.");
  });

  // Walk every segment from realRoot to refuse symbolic links at any directory level or at the target file.
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = resolve(cursor, segments[i] as string);
    const info = await lstat(cursor).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      throw new FileError(403, "Refusing to write through a symbolic link.");
    }
    if (i < segments.length - 1 && !info.isDirectory()) {
      throw new FileError(400, `Parent segment '${segments.slice(0, i + 1).join("/")}' is a file, not a folder.`);
    }
    if (i === segments.length - 1 && info.isDirectory()) {
      throw new FileError(400, "Target path is a folder, not a file.");
    }
  }

  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (!cursor.startsWith(rootPrefix)) {
    throw new FileError(403, "That file path is outside this project.");
  }
  return { realRoot, abs: cursor, rel: relative(realRoot, cursor).split(sep).join("/") };
}

async function writeNewOrExistingProjectFile(root: string, displayRoot: string, requested: string, content: string): Promise<{ path: string; size: number }> {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_WRITE_BYTES) {
    throw new FileError(413, "That file is too large to write (limit 5 MB).");
  }
  const { realRoot, abs, rel } = await resolveWriteTarget(root, displayRoot, requested);
  const parent = dirname(abs);
  await mkdir(parent, { recursive: true });
  const realParent = await realpath(parent);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (realParent !== realRoot && !realParent.startsWith(rootPrefix)) {
    throw new FileError(403, "Parent folder resolved outside the project.");
  }
  const existing = await lstat(abs).catch(() => null);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new FileError(400, "Only a regular file can be written.");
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

/** `exitCode` is null when the check was killed, by the signal in `killedBy`, or did not run at all. */
export type CheckExecResult = { exitCode: number | null; output: string; timedOut: boolean; killedBy?: NodeJS.Signals | null };
export type CheckExecFn = (program: string, args: string[], cwd: string, signal: AbortSignal, timeoutMs: number) => Promise<CheckExecResult>;

const SENSITIVE_CHECK_ENV_RE =
  /^ANCILLA_|_API_KEY$|_API_TOKEN$|_SECRET$|_SECRET_ACCESS_KEY$|_SESSION_TOKEN$|_AUTH_TOKEN$|_ACCESS_TOKEN$|_REFRESH_TOKEN$|_PRIVATE_KEY$|_PASSWORD$|^GH_TOKEN$|^GITHUB_TOKEN$|^COPILOT_GITHUB_TOKEN$|^HF_TOKEN$|^NPM_TOKEN$|^DATABASE_URL$|^NODE_OPTIONS$|^NODE_REPL_EXTERNAL_MODULE$|^PYTHONSTARTUP$|^PYTHONPATH$|^LD_PRELOAD$|^LD_LIBRARY_PATH$/i;

export function scrubbedCheckEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SENSITIVE_CHECK_ENV_RE.test(key)) continue;
    clean[key] = value;
  }
  clean["CI"] = "1";
  return clean;
}

/**
 * Runs one `run_check` command. It answers when the check itself has exited, with that exit as the verdict, not when
 * every holder of its output pipes is gone. A check verifies and then is over, so what it leaves in its process group
 * is stopped. A process that moved to a group of its own, and on Windows anything the check started, is not stopped
 * here, and the answer does not wait for it either.
 */
export const defaultCheckExec: CheckExecFn = (program, args, cwd, signal, timeoutMs) =>
  new Promise((resolveExec) => {
    if (signal.aborted) {
      resolveExec({ exitCode: null, output: "Cancelled.", timedOut: false });
      return;
    }
    const isPosix = process.platform !== "win32";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, args, {
        cwd,
        env: scrubbedCheckEnv(),
        shell: false,
        detached: isPosix,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolveExec({ exitCode: null, output: error instanceof Error ? error.message : String(error), timedOut: false });
      return;
    }
    let out = "";
    let timedOut = false;
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const append = (chunk: Buffer): void => {
      if (out.length >= MAX_CHECK_CHARS) return;
      out += chunk.toString("utf8").slice(0, MAX_CHECK_CHARS - out.length);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    /** Signals the check's process group, or else the check alone. False when there was nothing left to signal. */
    const signalCheck = (sig: NodeJS.Signals): boolean => {
      if (isPosix && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return true;
        } catch {
          /* no group left: try the check itself */
        }
      }
      return child.kill(sig);
    };
    // For the time limit, a cancel, and what an exited check left running. The answer does not call the kill off: a
    // process that ignores the request can outlast the check, and need not hold its pipes.
    const stopCheck = (): void => {
      if (signalCheck("SIGTERM")) killTimer ??= setTimeout(() => signalCheck("SIGKILL"), CHECK_KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      // A stalled event loop runs this before it has heard of an exit that already happened. An immediate runs after
      // that news is in, so a check that had exited is not reported as timed out.
      setImmediate(() => {
        if (settled || child.exitCode !== null || child.signalCode !== null) return;
        timedOut = true;
        stopCheck();
      });
    }, timeoutMs);
    timer.unref?.();
    const onAbort = (): void => stopCheck();
    signal.addEventListener("abort", onAbort, { once: true });
    const finish = (exitCode: number | null, extraError?: string, killedBy?: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      signal.removeEventListener("abort", onAbort);
      // Something out of reach may still hold the pipes. What it writes now is read and dropped, because closing this
      // end would kill it on its next write. The pipes no longer keep this process alive.
      for (const stream of [child.stdout, child.stderr]) {
        stream?.off("data", append);
        stream?.on("data", () => undefined).on("error", () => undefined);
        (stream as { unref?: () => void } | null)?.unref?.();
      }
      const text = extraError && out.trim() === "" ? extraError : out;
      resolveExec({ exitCode, output: text, timedOut, killedBy });
    };
    child.on("error", (err) => finish(null, err.message));
    child.on("exit", (code, killedBy) => {
      clearTimeout(timer);
      stopCheck();
      // The immediate lets output still in a pipe be read first, after a stall too.
      drainTimer = setTimeout(() => setImmediate(finish, code, undefined, killedBy), CHECK_DRAIN_GRACE_MS);
    });
    child.on("close", (code, killedBy) => finish(code, undefined, killedBy));
  });

const CHECK_SHELL_CHAIN_RE = /[;&|`\r\n]|\$\(/;

function isEscapingPathArg(t: string): boolean {
  return /^([A-Za-z]:|[\\/~])/.test(t) || t.split(/[\\/]/).includes("..");
}

function isUnsafeOptionValue(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return false;
  return isEscapingPathArg(trimmed) || isProtectedProjectPath(trimmed.replace(/\\/g, "/")) !== null;
}

function hasUnsafeKeyValueArg(t: string, allowColon = false): boolean {
  const eqIdx = t.indexOf("=");
  if (eqIdx !== -1 && isUnsafeOptionValue(t.slice(eqIdx + 1))) return true;
  if (allowColon) {
    const colonIdx = t.indexOf(":");
    if (colonIdx !== -1 && isUnsafeOptionValue(t.slice(colonIdx + 1))) return true;
  }
  return false;
}

function hasUnsafeAttachedValue(t: string): boolean {
  if (!t.startsWith("-") && !t.startsWith("/")) return false;
  return hasUnsafeKeyValueArg(t, true);
}

function isSafeRelativeArgPath(
  raw: string,
  opts: { allowPytestNodeId?: boolean; allowDot?: boolean } = {},
): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return false;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith("-") || trimmed.startsWith("@") || trimmed.startsWith("~")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) return false;
  if (trimmed.includes("\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;

  let pathPart = trimmed;
  if (opts.allowPytestNodeId) {
    const nodeIdx = trimmed.indexOf("::");
    if (nodeIdx !== -1) {
      pathPart = trimmed.slice(0, nodeIdx);
      const nodeSuffix = trimmed.slice(nodeIdx + 2);
      if (!pathPart || !nodeSuffix || /[\u0000-\u001f\u007f]/.test(nodeSuffix)) return false;
    }
  }

  if (pathPart === ".") return Boolean(opts.allowDot);
  const normalized = pathPart.replace(/^\.\//, "");
  if (!normalized || normalized === ".") return Boolean(opts.allowDot);
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((s) => s === "..")) return false;
  if (isProtectedProjectPath(segments.join("/")) !== null) return false;
  return true;
}

function matchesFlag(t: string, flag: string, allowColon = false): boolean {
  return t === flag || t.startsWith(`${flag}=`) || (allowColon && t.startsWith(`${flag}:`));
}

interface SubcommandPolicy {
  leadingFlags: ReadonlySet<string>;
  safeSubcommands: ReadonlySet<string>;
  lowercaseSubcommand?: boolean;
  validateTail: (sub: string, tail: readonly string[]) => string | null;
}

const SAFE_PKG_SUBCOMMANDS = new Set([
  "test",
  "run",
  "lint",
  "typecheck",
  "check",
  "build",
  "t",
  "tst",
  "list",
  "ls",
  "why",
  "outdated",
  "audit",
]);

const BLOCKED_PKG_SUBCOMMANDS = new Set([
  "exec",
  "x",
  "dlx",
  "install",
  "i",
  "add",
  "ci",
  "init",
  "create",
  "uninstall",
  "remove",
  "rm",
  "update",
  "up",
  "upgrade",
  "publish",
  "unpublish",
  "login",
  "logout",
  "adduser",
  "token",
  "config",
  "set",
  "get",
  "eval",
  "explore",
  "start",
  "restart",
  "stop",
  "node",
  "deploy",
  "rebuild",
  "link",
  "unlink",
  "pack",
  "prune",
  "edit",
  "fix",
  "version",
  "patch",
  "patch-commit",
  "self-update",
  "completion",
  "hook",
  "pkg",
  "store",
  "cache",
  "prepare",
  "run-script",
]);

const BLOCKED_PKG_TAIL_LONG_FLAGS = new Set([
  "--prefix",
  "--cwd",
  "--dir",
  "--filter",
  "--workspace",
  "--workspaces",
  "--workspace-root",
  "--recursive",
  "--global",
  "--root",
  "--store-dir",
  "--virtual-store-dir",
  "--lockfile-dir",
  "--modules-folder",
  "--cache",
  "--cache-folder",
  "--global-folder",
  "--script-shell",
  "--shell",
  "--shell-emulator",
  "--userconfig",
  "--globalconfig",
  "--use-yarnrc",
  "--rc",
  "--config",
  "--node-options",
  "--onload-script",
  "--init-module",
  "--preload",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--experimental-config-file",
  "--experimental-default-config-file",
  "--tsconfig-override",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--eval",
  "--print",
  "--exec",
  "--toolexec",
  "--call",
  "--package",
  "--editor",
  "--browser",
  "--viewer",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--inspect-port",
  "--debug-port",
  "--watch",
  "--watch-path",
  "--hot",
  "--force",
  "--fix",
  "--registry",
  "--run",
  "--logs-dir",
  "--ws",
  "--outfile",
  "--outdir",
]);

const BLOCKED_POST_DASH_FLAGS = new Set([
  "--eval",
  "-e",
  "--print",
  "-p",
  "--require",
  "-r",
  "--import",
  "--loader",
  "--experimental-loader",
  "--experimental-config-file",
  "--experimental-default-config-file",
  "--preload",
  "--node-options",
  "--onload-script",
  "--env-file",
  "--env-file-if-exists",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--inspect-port",
  "--debug-port",
  "--script-shell",
  "--shell",
  "--exec",
  "-exec",
  "--toolexec",
  "-toolexec",
  "--run",
  "--openssl-config",
  "--entry-url",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-update-snapshots",
  "--watch",
  "--watch-path",
  "--cpu-prof",
  "--cpu-prof-dir",
  "--heap-prof",
  "--heap-prof-dir",
  "--diagnostic-dir",
  "--report-on-fatalerror",
  "--report-uncaught-exception",
]);

const SAFE_PKG_RUN_FLAGS = new Set(["--silent", "-s", "--quiet", "-q", "--if-present", "--bun", "--smol"]);

const BUN_SCRIPT_PATH_RE = /[\\/~]|\.\.|^[A-Za-z]:|\.(?:[cm]?[jt]sx?|[cm]ts|wasm)$/i;

function validatePkgTail(program: string, sub: string, tail: readonly string[]): string | null {
  const dashDashIdx = tail.findIndex((a) => a.trim() === "--");
  const preDash = dashDashIdx === -1 ? tail : tail.slice(0, dashDashIdx);
  const postDash = dashDashIdx === -1 ? [] : tail.slice(dashDashIdx + 1);
  let runScriptSeen = false;
  for (const arg of preDash) {
    const t = arg.trim();
    if (t === "" || (t !== arg && t.startsWith("-"))) {
      return `Argument '${arg}' is not allowed for ${program} check commands.`;
    }
    const lower = t.toLowerCase();
    for (const blocked of BLOCKED_PKG_TAIL_LONG_FLAGS) {
      if (lower === blocked || lower.startsWith(`${blocked}=`)) {
        return `Option '${t}' is not allowed for ${program} check commands.`;
      }
    }
    if (
      t === "-C" || t.startsWith("-C=") || (t.startsWith("-C") && !t.startsWith("--")) ||
      t === "-F" || t.startsWith("-F=") || (t.startsWith("-F") && !t.startsWith("--")) ||
      t === "-w" || t.startsWith("-w=") || t === "-ws" ||
      t === "-g" || t.startsWith("-g=") ||
      t === "-r" || t.startsWith("-r=") || (t.startsWith("-r") && !t.startsWith("--")) ||
      t === "-c" || t.startsWith("-c=") || (t.startsWith("-c") && !t.startsWith("--")) ||
      t === "-e" || t.startsWith("-e=") || (t.startsWith("-e") && !t.startsWith("--")) ||
      t === "-p" || t.startsWith("-p=") || (t.startsWith("-p") && !t.startsWith("--")) ||
      t === "-f" || t.startsWith("-f=") ||
      t === "-"
    ) {
      return `Option '${t}' is not allowed for ${program} check commands.`;
    }
    if (t.startsWith("-") && hasUnsafeAttachedValue(t)) {
      return `Option '${t}' contains a path that is not allowed for ${program} check commands.`;
    }
    if (!t.startsWith("-")) {
      if (sub === "audit" && lower === "fix") {
        return `${program} audit fix is not allowed in check commands.`;
      }
      if (isEscapingPathArg(t) || isProtectedProjectPath(t.replace(/\\/g, "/")) !== null) {
        return `Path '${t}' must stay inside the project and is not allowed for ${program} check commands.`;
      }
      if (sub === "run") {
        if (program === "bun" && BUN_SCRIPT_PATH_RE.test(t)) {
          return `Direct script file path '${t}' is not allowed for bun run check commands.`;
        }
        if (BLOCKED_PKG_SUBCOMMANDS.has(lower) || runScriptSeen) {
          return `${program} run argument '${t}' is not allowed in check commands.`;
        }
        runScriptSeen = true;
      } else if (BLOCKED_PKG_SUBCOMMANDS.has(lower)) {
        return `${program} subcommand '${t}' is not allowed in check commands.`;
      }
    } else if (sub === "run" && !SAFE_PKG_RUN_FLAGS.has(t)) {
      return `Option '${t}' is not allowed before '--' in ${program} run check commands.`;
    }
  }
  for (const arg of postDash) {
    const t = arg.trim();
    if (t !== arg && t.startsWith("-")) {
      return `Argument '${arg}' is not allowed for ${program} check commands.`;
    }
    const lower = t.toLowerCase();
    for (const blocked of BLOCKED_POST_DASH_FLAGS) {
      if (lower === blocked || lower.startsWith(`${blocked}=`)) {
        return `Option '${t}' is not allowed after '--' in ${program} check commands.`;
      }
    }
    if (!t.startsWith("--") && (t.startsWith("-r") || t.startsWith("-e") || t.startsWith("-p"))) {
      return `Option '${t}' is not allowed after '--' in ${program} check commands.`;
    }
    if (t.startsWith("-") && hasUnsafeAttachedValue(t)) {
      return `Option '${t}' contains a path that is not allowed after '--' in ${program} check commands.`;
    }
    if (!t.startsWith("-") && t !== "" && hasUnsafeKeyValueArg(t)) {
      return `Option '${t}' contains a path that is not allowed after '--' in ${program} check commands.`;
    }
    if (!t.startsWith("-") && t !== "" && (isEscapingPathArg(t) || isProtectedProjectPath(t.replace(/\\/g, "/")) !== null)) {
      return `Path '${t}' is not allowed after '--' in ${program} check commands.`;
    }
  }
  return null;
}

const SAFE_GO_SUBCOMMANDS = new Set(["test", "vet", "build", "list", "version"]);
const SAFE_CARGO_SUBCOMMANDS = new Set(["test", "check", "clippy", "fmt", "build", "metadata"]);
const SAFE_DOTNET_SUBCOMMANDS = new Set(["test", "build", "format", "list"]);
const RUST_TARGET_TRIPLE_RE = /^[a-z0-9_-]+$/i;
const SAFE_DOTNET_MSBUILD_PROPERTIES = new Set([
  "configuration",
  "platform",
  "verbosity",
  "norestore",
  "treatwarningsaserrors",
]);

function validateDotnetMsbuildProperty(spec: string): string | null {
  const eqIdx = spec.indexOf("=");
  if (eqIdx <= 0) {
    return `MSBuild property '${spec}' is not valid and is not allowed for dotnet check commands.`;
  }
  const propName = spec.slice(0, eqIdx).trim().toLowerCase();
  const propVal = spec.slice(eqIdx + 1);
  if (!SAFE_DOTNET_MSBUILD_PROPERTIES.has(propName)) {
    return `MSBuild property '${spec.slice(0, eqIdx)}' is not allowed for dotnet check commands.`;
  }
  if (!propVal || propVal.trim() !== propVal || propVal === "." || propVal === ".." || !/^[a-zA-Z0-9._-]+$/.test(propVal)) {
    return `MSBuild property value '${propVal}' is not allowed for dotnet check commands.`;
  }
  return null;
}

const SUBCOMMAND_POLICIES: Readonly<Record<string, SubcommandPolicy>> = {
  npm: {
    leadingFlags: new Set(["--silent", "-s", "--quiet", "-q", "--json", "--offline"]),
    safeSubcommands: SAFE_PKG_SUBCOMMANDS,
    lowercaseSubcommand: true,
    validateTail: (sub, tail) => validatePkgTail("npm", sub, tail),
  },
  pnpm: {
    leadingFlags: new Set(["--silent", "-s", "--offline", "--frozen-lockfile"]),
    safeSubcommands: SAFE_PKG_SUBCOMMANDS,
    lowercaseSubcommand: true,
    validateTail: (sub, tail) => validatePkgTail("pnpm", sub, tail),
  },
  yarn: {
    leadingFlags: new Set(["--silent", "-s", "--json", "--offline", "--frozen-lockfile"]),
    safeSubcommands: SAFE_PKG_SUBCOMMANDS,
    lowercaseSubcommand: true,
    validateTail: (sub, tail) => validatePkgTail("yarn", sub, tail),
  },
  bun: {
    leadingFlags: new Set(["--silent", "--smol"]),
    safeSubcommands: SAFE_PKG_SUBCOMMANDS,
    lowercaseSubcommand: true,
    validateTail: (sub, tail) => validatePkgTail("bun", sub, tail),
  },
  cargo: {
    leadingFlags: new Set(["--quiet", "-q", "--verbose", "-v", "--offline", "--locked", "--frozen"]),
    safeSubcommands: SAFE_CARGO_SUBCOMMANDS,
    validateTail: (_sub, tail) => {
      const dashDashIdx = tail.findIndex((a) => a.trim() === "--");
      const preDash = dashDashIdx === -1 ? tail : tail.slice(0, dashDashIdx);
      const postDash = dashDashIdx === -1 ? [] : tail.slice(dashDashIdx + 1);
      for (let i = 0; i < preDash.length; i += 1) {
        const arg = preDash[i]!;
        const t = arg.trim();
        if (t === "" || (t !== arg && t.startsWith("-"))) {
          return `Argument '${arg}' is not allowed for cargo check commands.`;
        }
        const lower = t.toLowerCase();
        if (
          t === "-C" || (t.startsWith("-C") && !t.startsWith("--")) ||
          t === "-Z" || (t.startsWith("-Z") && !t.startsWith("--")) ||
          matchesFlag(lower, "--config") ||
          matchesFlag(lower, "--manifest-path") ||
          matchesFlag(lower, "--target-dir") ||
          matchesFlag(lower, "--out-dir") ||
          matchesFlag(lower, "--artifact-dir") ||
          matchesFlag(lower, "--lockfile-path") ||
          matchesFlag(lower, "--rustc-wrapper")
        ) {
          return `Option '${t}' is not allowed for cargo check commands.`;
        }
        if (lower === "--target") {
          const next = preDash[i + 1];
          const nextTrimmed = next?.trim() ?? "";
          if (!next || nextTrimmed !== next || !RUST_TARGET_TRIPLE_RE.test(nextTrimmed)) {
            return `Target '${next ?? "(none)"}' is not allowed for cargo --target check commands.`;
          }
          i += 1;
          continue;
        }
        if (lower.startsWith("--target=")) {
          const val = t.slice("--target=".length);
          if (!RUST_TARGET_TRIPLE_RE.test(val)) {
            return `Target '${val}' is not allowed for cargo --target check commands.`;
          }
          continue;
        }
        if (hasUnsafeAttachedValue(t)) {
          return `Option '${t}' contains a path that is not allowed for cargo check commands.`;
        }
        if (!t.startsWith("-") && (isEscapingPathArg(t) || isProtectedProjectPath(t.replace(/\\/g, "/")) !== null)) {
          return `Path '${t}' must stay inside the project and is not allowed for cargo check commands.`;
        }
      }
      for (const arg of postDash) {
        const t = arg.trim();
        if (t !== arg && t.startsWith("-")) {
          return `Argument '${arg}' is not allowed for cargo check commands.`;
        }
        if (hasUnsafeAttachedValue(t) || (!t.startsWith("-") && t !== "" && hasUnsafeKeyValueArg(t))) {
          return `Option '${t}' contains a path that is not allowed after '--' for cargo check commands.`;
        }
        if (!t.startsWith("-") && t !== "" && (isEscapingPathArg(t) || isProtectedProjectPath(t.replace(/\\/g, "/")) !== null)) {
          return `Path '${t}' is not allowed after '--' for cargo check commands.`;
        }
      }
      return null;
    },
  },
  go: {
    leadingFlags: new Set(),
    safeSubcommands: SAFE_GO_SUBCOMMANDS,
    validateTail: (sub, tail) => {
      const argsIdx =
        sub === "test"
          ? tail.findIndex((a) => {
              const t = a.trim();
              return t === "-args" || t === "--args";
            })
          : -1;
      const preArgs = argsIdx === -1 ? tail : tail.slice(0, argsIdx);
      const postArgs = argsIdx === -1 ? [] : tail.slice(argsIdx + 1);
      const blockedGoFlags = [
        "-exec", "--exec",
        "-toolexec", "--toolexec",
        "-vettool", "--vettool",
        "-overlay", "--overlay",
        "-modfile", "--modfile",
        "-pkgdir", "--pkgdir",
        "-o", "--o",
        "-ldflags", "--ldflags",
        "-gcflags", "--gcflags",
        "-asmflags", "--asmflags",
        "-gccgoflags", "--gccgoflags",
        "-coverprofile", "--coverprofile",
        "-cpuprofile", "--cpuprofile",
        "-memprofile", "--memprofile",
        "-blockprofile", "--blockprofile",
        "-mutexprofile", "--mutexprofile",
        "-trace", "--trace",
        "-outputdir", "--outputdir",
      ];
      for (const arg of preArgs) {
        const t = arg.trim();
        if (t === "" || (t !== arg && t.startsWith("-"))) {
          return `Argument '${arg}' is not allowed for go check commands.`;
        }
        if (
          t === "-C" || t === "--C" || t.startsWith("-C=") || t.startsWith("--C=") || (t.startsWith("-C") && !t.startsWith("--")) ||
          t === "-c" || t === "--c" || t.startsWith("-c=") || t.startsWith("--c=")
        ) {
          return `Option '${t}' is not allowed for go check commands.`;
        }
        const lower = t.toLowerCase();
        if (sub !== "test" && (lower === "-args" || lower === "--args")) {
          return `Option '${t}' is not allowed for go ${sub} check commands.`;
        }
        for (const flag of blockedGoFlags) {
          if (matchesFlag(lower, flag)) {
            return `Option '${t}' is not allowed for go check commands.`;
          }
        }
        if (hasUnsafeAttachedValue(t)) {
          return `Option '${t}' contains a path that is not allowed for go check commands.`;
        }
        if (!t.startsWith("-") && (isEscapingPathArg(t) || isProtectedProjectPath(t.replace(/\\/g, "/")) !== null)) {
          return `Path '${t}' must stay inside the project and is not allowed for go check commands.`;
        }
      }
      const blockedGoTestPostArgsFlags = [
        "-test.cpuprofile", "--test.cpuprofile",
        "-test.memprofile", "--test.memprofile",
        "-test.blockprofile", "--test.blockprofile",
        "-test.mutexprofile", "--test.mutexprofile",
        "-test.trace", "--test.trace",
        "-test.coverprofile", "--test.coverprofile",
        "-test.outputdir", "--test.outputdir",
      ];
      for (const arg of postArgs) {
        const t = arg.trim();
        if (t === "" || (t !== arg && t.startsWith("-"))) {
          return `Argument '${arg}' is not allowed after '-args' for go test check commands.`;
        }
        const lower = t.toLowerCase();
        for (const flag of blockedGoTestPostArgsFlags) {
          if (matchesFlag(lower, flag)) {
            return `Option '${t}' is not allowed after '-args' for go test check commands.`;
          }
        }
        if (hasUnsafeAttachedValue(t) || (!t.startsWith("-") && hasUnsafeKeyValueArg(t))) {
          return `Option '${t}' contains a path that is not allowed after '-args' for go test check commands.`;
        }
        if (!t.startsWith("-") && (isEscapingPathArg(t) || isProtectedProjectPath(t.replace(/\\/g, "/")) !== null)) {
          return `Path '${t}' is not allowed after '-args' for go test check commands.`;
        }
      }
      return null;
    },
  },
  dotnet: {
    leadingFlags: new Set(),
    safeSubcommands: SAFE_DOTNET_SUBCOMMANDS,
    lowercaseSubcommand: true,
    validateTail: (_sub, tail) => {
      const dashDashIdx = tail.findIndex((a) => a.trim() === "--");
      const preDash = dashDashIdx === -1 ? tail : tail.slice(0, dashDashIdx);
      const postDash = dashDashIdx === -1 ? [] : tail.slice(dashDashIdx + 1);
      const blockedDotnetFlags = [
        "--additionalprobingpath",
        "--fx-version",
        "--depsfile",
        "--runtimeconfig",
        "--roll-forward",
        "--test-adapter-path",
        "--settings",
        "-s",
        "--vstest",
        "--output",
        "-o",
        "/o",
        "/output",
        "--artifacts-path",
        "--logger",
        "-l",
        "/l",
        "/logger",
        "--distributedlogger",
        "-dl",
        "/dl",
        "--binarylogger",
        "-bl",
        "/bl",
        "/binarylogger",
        "--target",
        "-t",
        "/t",
        "/target",
        "--results-directory",
        "--diag",
        "-d",
        "/diag",
        "/d",
      ];
      for (let i = 0; i < preDash.length; i += 1) {
        const arg = preDash[i]!;
        const t = arg.trim();
        if (t === "" || (t !== arg && t.startsWith("-"))) {
          return `Argument '${arg}' is not allowed for dotnet check commands.`;
        }
        if (t.startsWith("@")) {
          return `Response file '${t}' is not allowed for dotnet check commands.`;
        }
        const lower = t.toLowerCase();
        if (
          lower === "-p" ||
          lower === "--property" ||
          lower === "-property" ||
          lower === "/p" ||
          lower === "/property"
        ) {
          const next = preDash[i + 1];
          if (!next || next.trim() !== next) {
            return `Option '${t}' requires a safe MSBuild property and is not allowed without a valid value.`;
          }
          const propReason = validateDotnetMsbuildProperty(next);
          if (propReason) return propReason;
          i += 1;
          continue;
        }
        const propPrefix = [
          "-p:",
          "-p=",
          "--property:",
          "--property=",
          "-property:",
          "-property=",
          "/p:",
          "/p=",
          "/property:",
          "/property=",
        ].find((prefix) => lower.startsWith(prefix));
        if (propPrefix) {
          const propReason = validateDotnetMsbuildProperty(t.slice(propPrefix.length));
          if (propReason) return propReason;
          continue;
        }
        for (const flag of blockedDotnetFlags) {
          if (matchesFlag(lower, flag, true)) {
            return `Option '${t}' is not allowed for dotnet check commands.`;
          }
        }
        if (hasUnsafeAttachedValue(t)) {
          return `Option '${t}' contains a path that is not allowed for dotnet check commands.`;
        }
        if (!t.startsWith("-") && (isEscapingPathArg(t) || isProtectedProjectPath(t.replace(/\\/g, "/")) !== null)) {
          return `Path '${t}' must stay inside the project and is not allowed for dotnet check commands.`;
        }
      }
      for (const arg of postDash) {
        const t = arg.trim();
        if (t !== arg && t.startsWith("-")) {
          return `Argument '${arg}' is not allowed for dotnet check commands.`;
        }
        if (hasUnsafeAttachedValue(t) || (!t.startsWith("-") && t !== "" && hasUnsafeKeyValueArg(t, true))) {
          return `Option '${t}' contains a path that is not allowed after '--' for dotnet check commands.`;
        }
        if (!t.startsWith("-") && t !== "" && (isEscapingPathArg(t) || isProtectedProjectPath(t.replace(/\\/g, "/")) !== null)) {
          return `Path '${t}' is not allowed after '--' for dotnet check commands.`;
        }
      }
      return null;
    },
  },
  git: {
    leadingFlags: new Set(["--no-pager", "--no-optional-locks"]),
    safeSubcommands: SAFE_GIT_SUBCOMMANDS,
    validateTail: (sub, tail) => {
      const dashDashIdx = tail.findIndex((a) => a.trim() === "--");
      const preDash = dashDashIdx === -1 ? tail : tail.slice(0, dashDashIdx);
      for (const arg of preDash) {
        const t = arg.trim();
        if (t === "" || (t !== arg && t.startsWith("-"))) {
          return `Argument '${arg}' is not allowed in run_check.`;
        }
        if (
          t === "--output" ||
          t.startsWith("--output=") ||
          t === "--ext-diff" ||
          t === "--textconv" ||
          t === "--no-index" ||
          (sub === "rev-parse" && (t === "--resolve-git-dir" || t.startsWith("--resolve-git-dir=")))
        ) {
          return `git option '${t}' is not allowed in run_check.`;
        }
      }
      return null;
    },
  },
};

function validateSubcommandProgram(
  program: string,
  args: readonly string[],
  policy: SubcommandPolicy,
): { ok: true; program: string; args: string[] } | { ok: false; reason: string } {
  let idx = 0;
  while (idx < args.length) {
    const raw = args[idx]!;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("-")) break;
    if (trimmed !== raw || !policy.leadingFlags.has(trimmed)) {
      return {
        ok: false,
        reason: `Option '${trimmed}' is not allowed before ${program} subcommand.`,
      };
    }
    idx += 1;
  }
  const subRaw = args[idx];
  const subTrimmed = subRaw?.trim() ?? "";
  if (!subRaw || subTrimmed !== subRaw) {
    return {
      ok: false,
      reason: `${program} subcommand '${subTrimmed || "(none)"}' is not allowed in check commands.`,
    };
  }
  const sub = policy.lowercaseSubcommand ? subTrimmed.toLowerCase() : subTrimmed;
  if (!policy.safeSubcommands.has(sub)) {
    return {
      ok: false,
      reason: `${program} subcommand '${subTrimmed}' is not allowed in check commands.`,
    };
  }
  const tailReason = policy.validateTail(sub, args.slice(idx + 1));
  if (tailReason) {
    return { ok: false, reason: tailReason };
  }
  return { ok: true, program, args: [...args] };
}

const NODE_TEST_ZERO_FLAGS = new Set([
  "--test",
  "--test-only",
  "--test-force-exit",
  "--experimental-test-coverage",
  "--experimental-strip-types",
  "--no-warnings",
  "--enable-source-maps",
]);

const NODE_TEST_REPORTERS = new Set(["spec", "tap", "dot", "junit", "lcov"]);

const NODE_SCRIPT_SAFE_FLAGS = new Set([
  "--no-warnings",
  "--enable-source-maps",
  "--experimental-strip-types",
  "--no-addons",
  "--disallow-code-generation-from-strings",
]);

function validateNodeCommand(args: readonly string[]): string | null {
  if (args.length === 0) {
    return "node requires a mode or script path and is not allowed without arguments.";
  }
  for (const arg of args) {
    const t = arg.trim();
    if (t === "" || (t !== arg && t.startsWith("-"))) {
      return `Argument '${arg}' is not allowed for node check commands.`;
    }
  }
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    return null;
  }
  if (args[0] === "--check") {
    if (args.length < 2) {
      return "node --check requires at least one relative file path and is not allowed without targets.";
    }
    for (const target of args.slice(1)) {
      if (!isSafeRelativeArgPath(target)) {
        return `Target '${target}' is not allowed for node --check.`;
      }
    }
    return null;
  }
  const dashDashIdx = args.indexOf("--");
  const preDash = dashDashIdx === -1 ? args : args.slice(0, dashDashIdx);
  if (preDash.includes("--test")) {
    for (const arg of preDash) {
      if (arg.startsWith("-")) {
        if (NODE_TEST_ZERO_FLAGS.has(arg)) continue;
        if (arg.startsWith("--test-name-pattern=") && arg.length > "--test-name-pattern=".length) continue;
        if (arg.startsWith("--test-skip-pattern=") && arg.length > "--test-skip-pattern=".length) continue;
        if (/^--test-concurrency=\d+$/.test(arg)) continue;
        if (/^--test-timeout=\d+$/.test(arg)) continue;
        if (/^--test-shard=\d+\/\d+$/.test(arg)) continue;
        if (arg.startsWith("--test-reporter=") && NODE_TEST_REPORTERS.has(arg.slice("--test-reporter=".length))) continue;
        return `Option '${arg}' is not allowed for node --test check commands.`;
      }
      if (!isSafeRelativeArgPath(arg)) {
        return `Target '${arg}' is not allowed for node --test check commands.`;
      }
    }
    if (dashDashIdx !== -1) {
      for (const arg of args.slice(dashDashIdx + 1)) {
        if (!isSafeRelativeArgPath(arg)) {
          return `Target '${arg}' is not allowed after '--' for node --test check commands.`;
        }
      }
    }
    return null;
  }
  let idx = 0;
  while (idx < args.length && args[idx]!.startsWith("-")) {
    const flag = args[idx]!;
    if (!NODE_SCRIPT_SAFE_FLAGS.has(flag)) {
      return `Option '${flag}' is not allowed for node check commands.`;
    }
    idx += 1;
  }
  if (idx >= args.length) {
    return "node requires a relative script path and is not allowed without a target script.";
  }
  if (!isSafeRelativeArgPath(args[idx]!)) {
    return `Script path '${args[idx]}' is not allowed for node check commands.`;
  }
  return null;
}

const PYTHON_SAFE_SHORT_FLAGS = new Set(["-B", "-E", "-I", "-P", "-q", "-s", "-S", "-u", "-v"]);

function validatePythonCommand(program: string, args: readonly string[]): string | null {
  if (args.length === 0) {
    return `${program} requires a script path and is not allowed without arguments.`;
  }
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-V")) {
    return null;
  }
  let idx = 0;
  while (idx < args.length) {
    const raw = args[idx]!;
    const t = raw.trim();
    if (t === "" || (t !== raw && t.startsWith("-"))) {
      return `Argument '${raw}' is not allowed for ${program} check commands.`;
    }
    if (!t.startsWith("-")) break;
    if (!PYTHON_SAFE_SHORT_FLAGS.has(t) && !/^-[BEIPqsSuv]+$/.test(t)) {
      return `Option '${t}' is not allowed for ${program} check commands.`;
    }
    idx += 1;
  }
  if (idx >= args.length) {
    return `${program} requires a relative script path and is not allowed without a target script.`;
  }
  if (!isSafeRelativeArgPath(args[idx]!)) {
    return `Script path '${args[idx]}' is not allowed for ${program} check commands.`;
  }
  return null;
}

const PYTEST_ZERO_FLAGS = new Set([
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "-vv",
  "-vvv",
  "-x",
  "--exitfirst",
  "-s",
  "-l",
  "--showlocals",
  "--no-header",
  "--no-summary",
  "--collect-only",
  "--co",
  "--noconftest",
  "--disable-warnings",
  "--strict-markers",
  "--strict-config",
  "--ff",
  "--failed-first",
  "--nf",
  "--new-first",
  "--version",
  "-V",
]);

const PYTEST_TB_VALUES = new Set(["auto", "long", "short", "line", "native", "no"]);
const PYTEST_COLOR_VALUES = new Set(["yes", "no", "auto"]);

function validatePytestCommand(args: readonly string[]): string | null {
  let afterDashDash = false;
  let idx = 0;
  while (idx < args.length) {
    const raw = args[idx]!;
    const t = raw.trim();
    if (t === "" || (t !== raw && t.startsWith("-"))) {
      return `Argument '${raw}' is not allowed for pytest check commands.`;
    }
    if (!afterDashDash && t === "--") {
      afterDashDash = true;
      idx += 1;
      continue;
    }
    if (!afterDashDash && t.startsWith("-")) {
      if (PYTEST_ZERO_FLAGS.has(t) || /^-r[a-zA-Z]+$/.test(t)) {
        idx += 1;
        continue;
      }
      if (t === "-k" || t === "-m") {
        const next = args[idx + 1];
        if (!next || next.trim() === "" || next.trim().startsWith("-")) {
          return `Option '${t}' requires a non-flag selector value and is not allowed as given.`;
        }
        idx += 2;
        continue;
      }
      if ((t.startsWith("-k=") && t.length > 3) || (t.startsWith("-m=") && t.length > 3)) {
        idx += 1;
        continue;
      }
      if (t.startsWith("--tb=") && PYTEST_TB_VALUES.has(t.slice("--tb=".length))) {
        idx += 1;
        continue;
      }
      if (t.startsWith("--color=") && PYTEST_COLOR_VALUES.has(t.slice("--color=".length))) {
        idx += 1;
        continue;
      }
      if (/^--maxfail=\d+$/.test(t) || /^--durations=\d+$/.test(t)) {
        idx += 1;
        continue;
      }
      return `Option '${t}' is not allowed for pytest check commands.`;
    }
    if (!isSafeRelativeArgPath(raw, { allowPytestNodeId: true, allowDot: true })) {
      return `Target '${raw}' is not allowed for pytest check commands.`;
    }
    idx += 1;
  }
  return null;
}

const TSC_ZERO_FLAGS = new Set([
  "--version",
  "-v",
  "--showconfig",
  "--noemit",
  "--pretty",
  "--strict",
  "--skiplibcheck",
  "--skipdefaultlibcheck",
  "--nocheck",
  "--listfilesonly",
  "--explainfiles",
  "--diagnostics",
  "--extendeddiagnostics",
  "--composite",
  "--incremental",
  "--declaration",
  "--noemitonerror",
  "--isolatedmodules",
  "--verbatimmodulesyntax",
  "--allowjs",
  "--checkjs",
  "--esmoduleinterop",
  "--forceconsistentcasinginfilenames",
  "--nounusedlocals",
  "--nounusedparameters",
  "--noimplicitany",
  "--noimplicitreturns",
  "--nofallthroughcasesinswitch",
  "--exactoptionalpropertytypes",
  "--nouncheckedindexedaccess",
  "--build",
  "-b",
]);

function validateTscCommand(args: readonly string[]): string | null {
  let idx = 0;
  while (idx < args.length) {
    const raw = args[idx]!;
    const t = raw.trim();
    if (t === "" || (t !== raw && t.startsWith("-"))) {
      return `Argument '${raw}' is not allowed for tsc check commands.`;
    }
    if (t.startsWith("@")) {
      return `Response file '${t}' is not allowed for tsc check commands.`;
    }
    if (t.startsWith("-")) {
      const lower = t.toLowerCase();
      if (TSC_ZERO_FLAGS.has(lower)) {
        idx += 1;
        continue;
      }
      if (lower === "-p" || lower === "--project") {
        const next = args[idx + 1];
        if (!next || !isSafeRelativeArgPath(next, { allowDot: true })) {
          return `Project path '${next ?? "(none)"}' is not allowed for tsc check commands.`;
        }
        idx += 2;
        continue;
      }
      if (lower.startsWith("-p=") || lower.startsWith("--project=")) {
        const eqIdx = t.indexOf("=");
        const val = t.slice(eqIdx + 1);
        if (!isSafeRelativeArgPath(val, { allowDot: true })) {
          return `Project path '${val}' is not allowed for tsc check commands.`;
        }
        idx += 1;
        continue;
      }
      if (lower === "--pretty=true" || lower === "--pretty=false") {
        idx += 1;
        continue;
      }
      if (lower === "-t" || lower === "--target" || lower === "-m" || lower === "--module") {
        const next = args[idx + 1];
        if (!next || next.startsWith("-") || !/^[a-z0-9._-]+$/i.test(next)) {
          return `Option value '${next ?? "(none)"}' is not allowed for tsc ${t}.`;
        }
        idx += 2;
        continue;
      }
      if (
        lower.startsWith("-t=") ||
        lower.startsWith("--target=") ||
        lower.startsWith("-m=") ||
        lower.startsWith("--module=")
      ) {
        const eqIdx = t.indexOf("=");
        const val = t.slice(eqIdx + 1);
        if (!/^[a-z0-9._-]+$/i.test(val)) {
          return `Option value '${val}' is not allowed for tsc ${t}.`;
        }
        idx += 1;
        continue;
      }
      return `Option '${t}' is not allowed for tsc check commands.`;
    }
    if (!isSafeRelativeArgPath(raw, { allowDot: true })) {
      return `Target '${raw}' is not allowed for tsc check commands.`;
    }
    idx += 1;
  }
  return null;
}

export function validateCheckCommand(programRaw: string, argsRaw: unknown): { ok: true; program: string; args: string[] } | { ok: false; reason: string } {
  const program = programRaw.trim();
  if (!program || /[\\/]/.test(program) || !ALLOWED_CHECK_PROGRAMS.has(program)) {
    return {
      ok: false,
      reason: `Program '${program || "(empty)"}' is not allowed. Allowed programs: ${[...ALLOWED_CHECK_PROGRAMS].join(", ")}.`,
    };
  }
  const args: string[] = [];
  if (argsRaw !== undefined) {
    if (!Array.isArray(argsRaw) || argsRaw.length > 32 || argsRaw.some((a) => typeof a !== "string" || a.length > 500 || a.includes("\u0000"))) {
      return { ok: false, reason: "args is not valid: must be an array of up to 32 plain strings." };
    }
    for (const arg of argsRaw) args.push(arg as string);
  }
  for (const arg of args) {
    if (CHECK_SHELL_CHAIN_RE.test(arg)) {
      return { ok: false, reason: `Argument '${arg}' contains shell control characters that are not allowed.` };
    }
  }
  const subPolicy = SUBCOMMAND_POLICIES[program];
  if (subPolicy) {
    return validateSubcommandProgram(program, args, subPolicy);
  }
  let reason: string | null = null;
  if (program === "node") {
    reason = validateNodeCommand(args);
  } else if (program === "python" || program === "python3") {
    reason = validatePythonCommand(program, args);
  } else if (program === "pytest") {
    reason = validatePytestCommand(args);
  } else if (program === "tsc") {
    reason = validateTscCommand(args);
  } else {
    reason = `Program '${program}' is not allowed.`;
  }
  if (reason) {
    return { ok: false, reason };
  }
  return { ok: true, program, args };
}

async function runReadTool(
  root: string,
  displayRoot: string,
  call: ToolCall,
  loopGuard?: ToolLoopGuard,
): Promise<string> {
  const parsed = parseArgs(call.arguments);
  if (!parsed.ok) {
    const warn = loopGuard?.record(call.name, { raw: call.arguments }, true);
    return warn ? `${parsed.error}\n${warn}` : parsed.error;
  }
  const args = parsed.args;
  let result: string;
  let isError = false;
  try {
    if (call.name === "list_folder") {
      const requested = typeof args["path"] === "string" && args["path"].trim() !== "" ? args["path"] : ".";
      const listing = await listFolder(root, displayRoot, requested);
      const lines = listing.entries.slice(0, 150).map((e) => `${e.kind === "dir" ? "[dir]" : "[file]"} ${e.path}${e.kind === "file" ? ` (${e.size} B)` : ""}`);
      if (listing.entries.length > 150 || listing.truncated) lines.push("... (more entries omitted)");
      result = lines.length > 0 ? lines.join("\n") : "(empty folder)";
    } else if (call.name === "read_file") {
      const requested = typeof args["path"] === "string" ? args["path"] : "";
      if (requested.trim() === "") {
        isError = true;
        result = "Error: path is required.";
      } else {
        const file = await readProjectFile(root, displayRoot, requested);
        if (file.content === undefined) {
          result = `[${file.kind}: ${file.path}, ${file.size} bytes — binary or media file]`;
        } else {
          result = file.content.length > MAX_READ_CHARS ? `${file.content.slice(0, MAX_READ_CHARS)}\n... (truncated at ${MAX_READ_CHARS} characters)` : file.content;
        }
      }
    } else if (call.name === "search_files") {
      const query = typeof args["query"] === "string" ? args["query"] : "";
      if (query.trim() === "") {
        isError = true;
        result = "Error: query is required.";
      } else {
        const matches = await searchProjectFiles(root, query, 40);
        result = matches.length > 0 ? matches.map((m) => m.path).join("\n") : "(no matching files)";
      }
    } else {
      isError = true;
      result = `Error: unknown tool ${call.name}.`;
    }
  } catch (error) {
    isError = true;
    result = `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
  const warn = loopGuard?.record(call.name, args, isError);
  return warn ? `${result}\n${warn}` : result;
}

async function runWriteStepTool(
  root: string,
  displayRoot: string,
  call: ToolCall,
  signal: AbortSignal,
  execCheck: CheckExecFn,
  checkTimeoutMs: number,
  changedFiles: Set<string>,
  checksRun: string[],
  loopGuard?: ToolLoopGuard,
): Promise<string> {
  if (call.name === "list_folder" || call.name === "read_file" || call.name === "search_files") {
    return runReadTool(root, displayRoot, call, loopGuard);
  }
  const parsed = parseArgs(call.arguments);
  if (!parsed.ok) {
    const warn = loopGuard?.record(call.name, { raw: call.arguments }, true);
    return warn ? `${parsed.error}\n${warn}` : parsed.error;
  }
  const args = parsed.args;
  let result: string;
  let isError = false;
  try {
    if (call.name === "write_file") {
      const requested = typeof args["path"] === "string" ? args["path"] : "";
      if (requested.trim() === "") {
        isError = true;
        result = "Error: path is required.";
      } else if (typeof args["content"] !== "string") {
        isError = true;
        result = "Error: content must be a string.";
      } else {
        const saved = await writeNewOrExistingProjectFile(root, displayRoot, requested, args["content"]);
        changedFiles.add(saved.path);
        result = `Wrote ${saved.path} (${saved.size} bytes).`;
      }
    } else if (call.name === "edit_file") {
      const requested = typeof args["path"] === "string" ? args["path"] : "";
      const oldText = typeof args["old_text"] === "string" ? args["old_text"] : "";
      const newText = typeof args["new_text"] === "string" ? args["new_text"] : null;
      const replaceAll = args["replace_all"] === true;
      if (requested.trim() === "") {
        isError = true;
        result = "Error: path is required.";
      } else if (oldText === "") {
        isError = true;
        result = "Error: old_text cannot be empty.";
      } else if (newText === null) {
        isError = true;
        result = "Error: new_text must be a string.";
      } else if (oldText === newText) {
        isError = true;
        result = "Error: old_text and new_text are identical.";
      } else {
        const { rel } = await resolveWriteTarget(root, displayRoot, requested);
        const current = await readProjectFile(root, displayRoot, rel);
        if (current.content === undefined) {
          isError = true;
          result = `Error: ${rel} is a binary or media file and cannot be edited as text.`;
        } else if (current.truncated) {
          isError = true;
          result = `Error: ${rel} exceeds the text edit limit (${current.size} bytes).`;
        } else {
          let count = 0;
          let idx = 0;
          while ((idx = current.content.indexOf(oldText, idx)) !== -1) {
            count += 1;
            idx += oldText.length;
          }
          if (count === 0) {
            isError = true;
            result = `Error: old_text was not found in ${rel}. Read the file first to verify exact text and whitespace.`;
          } else if (count > 1 && !replaceAll) {
            isError = true;
            result = `Error: old_text matched ${count} locations in ${rel}. Include more surrounding context or pass replace_all: true.`;
          } else {
            const firstIdx = current.content.indexOf(oldText);
            const updated = replaceAll
              ? current.content.split(oldText).join(newText)
              : `${current.content.slice(0, firstIdx)}${newText}${current.content.slice(firstIdx + oldText.length)}`;
            const saved = await writeProjectFile(root, displayRoot, rel, updated, current.mtimeMs);
            changedFiles.add(saved.path);
            result = `Edited ${saved.path} (${count} replacement${count === 1 ? "" : "s"}, ${saved.size} bytes).`;
          }
        }
      }
    } else if (call.name === "run_check") {
      const programRaw = typeof args["program"] === "string" ? args["program"] : "";
      const checked = validateCheckCommand(programRaw, args["args"]);
      if (!checked.ok) {
        isError = true;
        result = `Error: ${checked.reason}`;
      } else {
        const realRoot = await realpath(root).catch(() => {
          throw new FileError(404, "This project's folder is not there anymore.");
        });
        const res = await execCheck(checked.program, checked.args, realRoot, signal, checkTimeoutMs);
        const label = [checked.program, ...checked.args].join(" ").slice(0, 120);
        const statusLabel = res.timedOut ? "timed out" : res.killedBy ? `killed by ${res.killedBy}` : `exit ${res.exitCode ?? "error"}`;
        checksRun.push(`${label} (${statusLabel})`);
        // Only an exit with 0 is a pass: a check without an exit code did not run to its end.
        isError = res.timedOut || res.exitCode !== 0;
        const body = res.output.trim() || "(no output)";
        result = `[${statusLabel}] ${label}\n${body}`;
      }
    } else {
      isError = true;
      result = `Error: unknown tool ${call.name}.`;
    }
  } catch (error) {
    isError = true;
    result = `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
  const warn = loopGuard?.record(call.name, args, isError);
  return warn ? `${result}\n${warn}` : result;
}

export interface BrainReadStepInput {
  brain: BrainProvider;
  root: string;
  displayRoot?: string;
  prompt: string;
  signal: AbortSignal;
  residentModelId?: string | null;
  resolveResidentModelId?: () => string | null | Promise<string | null>;
  switchToResidentBrain?: (modelId: string) => BrainProvider | null;
  contextWindowTokens?: number;
  maxRoundOutputTokens?: number;
  roundTimeoutMs?: number;
  stepTimeoutMs?: number;
  streamStallMs?: number;
}

async function nextEventWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; result: IteratorResult<T> }> {
  if (signal.aborted) {
    return { aborted: true };
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        resolve({ aborted: false, result });
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

async function streamStepRound(
  brain: BrainProvider,
  messages: ChatMessage[],
  tools: ToolSpec[],
  contextWindowTokens: number,
  desiredMaxTokens: number,
  inputSignal: AbortSignal,
  stepAbort: AbortSignal,
  roundTimeoutMs: number,
  streamStallMs: number,
): Promise<
  | { ok: true; text: string; calls: ToolCall[]; doneReason: "stop" | "tool" | "length" | null }
  | { ok: false; error: string; code?: "tools-unsupported" | "context-overflow" }
> {
  const estimated = estimatePromptTokens(messages, tools);
  const maxTokens = clampRoundMaxTokens(desiredMaxTokens, contextWindowTokens, estimated);
  const roundController = new AbortController();
  const roundTimer = setTimeout(() => roundController.abort(), roundTimeoutMs);
  const stallAbort = new AbortController();
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const resetStall = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stallAbort.abort(), streamStallMs);
  };
  resetStall();
  const roundSignal = AbortSignal.any([inputSignal, stepAbort, roundController.signal, stallAbort.signal]);

  let text = "";
  const calls: ToolCall[] = [];
  let doneReason: "stop" | "tool" | "length" | null = null;
  let iterator: AsyncIterator<BrainEvent> | null = null;
  let streamCompleted = false;
  const closeIterator = (): void => {
    if (!iterator || streamCompleted) return;
    streamCompleted = true;
    try {
      const ret = iterator.return?.();
      if (ret && typeof ret.catch === "function") {
        ret.catch(() => {});
      }
    } catch {
      /* best effort cleanup without awaiting hung generator */
    }
  };
  try {
    iterator = brain.stream({ messages, tools, signal: roundSignal, temperature: 0.2, maxTokens })[Symbol.asyncIterator]();
    while (true) {
      const step = await nextEventWithAbort(iterator, roundSignal);
      if (step.aborted) {
        closeIterator();
        break;
      }
      if (step.result.done) {
        streamCompleted = true;
        break;
      }
      const event = step.result.value;
      resetStall();
      if (event.type === "text") text += event.delta;
      else if (event.type === "tool") calls.push(event.call);
      else if (event.type === "done") doneReason = event.reason;
      else if (event.type === "error") {
        closeIterator();
        return { ok: false, error: event.message, code: event.code };
      }
    }
  } catch (error) {
    closeIterator();
    if (inputSignal.aborted) return { ok: false, error: "The step was cancelled." };
    if (stallAbort.signal.aborted) return { ok: false, error: "The model stream stalled and timed out." };
    if (roundController.signal.aborted || stepAbort.aborted) return { ok: false, error: "The step timed out." };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    closeIterator();
    clearTimeout(roundTimer);
    if (stallTimer) clearTimeout(stallTimer);
  }

  if (inputSignal.aborted) return { ok: false, error: "The step was cancelled." };
  if (stallAbort.signal.aborted) return { ok: false, error: "The model stream stalled and timed out." };
  if (roundController.signal.aborted || stepAbort.aborted) return { ok: false, error: "The step timed out." };

  return { ok: true, text, calls, doneReason };
}

export async function runBrainReadStep(input: BrainReadStepInput): Promise<{ ok: true; answer: string } | { ok: false; error: string }> {
  const displayRoot = input.displayRoot ?? input.root;
  const stepTimeoutMs = Math.max(1, input.stepTimeoutMs ?? DEFAULT_READ_STEP_TIMEOUT_MS);
  const roundTimeoutMs = Math.max(1, input.roundTimeoutMs ?? DEFAULT_ROUND_TIMEOUT_MS);
  const streamStallMs = Math.max(1, input.streamStallMs ?? DEFAULT_STREAM_STALL_MS);
  const stepAbort = AbortSignal.timeout(stepTimeoutMs);
  const loopGuard = new ToolLoopGuard();

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are executing a read-only project step for Ancilla. Inspect the project files as needed with list_folder, search_files and read_file, and answer concisely and accurately based only on what you verified in the files. Never invent file contents.",
    },
    { role: "user", content: input.prompt },
  ];

  let activeBrain = input.brain;
  let lastText = "";
  let priorTruncatedText = "";
  let lengthContinued = false;

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    if (input.signal.aborted) return { ok: false, error: "The step was cancelled." };
    if (stepAbort.aborted) return { ok: false, error: "The step timed out." };

    const safe = await resolveSafeBrain(activeBrain, input);
    if (!safe.ok) return { ok: false, error: safe.error };
    activeBrain = safe.brain;

    const contextWindowTokens = Math.max(
      2048,
      Math.trunc(
        input.contextWindowTokens ??
          (activeBrain.capabilities.local ? DEFAULT_LOCAL_CONTEXT_WINDOW : DEFAULT_CLOUD_CONTEXT_WINDOW),
      ),
    );
    const keepRecent = contextWindowTokens <= 24_000 ? 2 : 4;
    if (estimatePromptTokens(messages, READ_TOOLS) > Math.floor(contextWindowTokens * 0.7)) {
      pruneOldToolOutputs(messages, { keepRecentToolMessages: keepRecent, minChars: 400 });
    }

    const desiredMaxTokens = input.maxRoundOutputTokens ?? 1500;
    let outcome = await streamStepRound(
      activeBrain,
      messages,
      READ_TOOLS,
      contextWindowTokens,
      desiredMaxTokens,
      input.signal,
      stepAbort,
      roundTimeoutMs,
      streamStallMs,
    );
    if (!outcome.ok && outcome.code === "context-overflow") {
      const pruned = pruneOldToolOutputs(messages, { keepRecentToolMessages: 1, minChars: 160 });
      if (pruned > 0) {
        outcome = await streamStepRound(
          activeBrain,
          messages,
          READ_TOOLS,
          contextWindowTokens,
          desiredMaxTokens,
          input.signal,
          stepAbort,
          roundTimeoutMs,
          streamStallMs,
        );
      }
    }
    if (!outcome.ok) return { ok: false, error: outcome.error };

    const cleanedText = stripThinkTags(outcome.text);
    if (cleanedText !== "") {
      lastText = priorTruncatedText
        ? `${priorTruncatedText}${priorTruncatedText.endsWith("\n") || cleanedText.startsWith("\n") ? "" : " "}${cleanedText}`.trim()
        : cleanedText;
    }

    if (outcome.calls.length === 0) {
      if (outcome.doneReason === "length") {
        if (!lengthContinued && round + 1 < MAX_ROUNDS) {
          lengthContinued = true;
          priorTruncatedText = lastText;
          if (cleanedText) messages.push({ role: "assistant", content: cleanedText });
          messages.push({
            role: "user",
            content: "Your previous response hit the output token limit. Continue concisely from where you stopped.",
          });
          continue;
        }
        return { ok: false, error: "The model response was truncated at the output token limit." };
      }
      return { ok: true, answer: lastText || "Done." };
    }

    priorTruncatedText = "";
    messages.push({ role: "assistant", content: cleanedText, toolCalls: outcome.calls });
    for (const call of outcome.calls) {
      if (input.signal.aborted) return { ok: false, error: "The step was cancelled." };
      const out = await runReadTool(input.root, displayRoot, call, loopGuard);
      messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: out });
    }
  }
  return { ok: true, answer: lastText || "Reached the read step tool limit." };
}

export interface BrainWriteStepInput {
  brain: BrainProvider;
  root: string;
  displayRoot?: string;
  prompt: string;
  signal: AbortSignal;
  execCheck?: CheckExecFn;
  checkTimeoutMs?: number;
  residentModelId?: string | null;
  resolveResidentModelId?: () => string | null | Promise<string | null>;
  switchToResidentBrain?: (modelId: string) => BrainProvider | null;
  contextWindowTokens?: number;
  maxRoundOutputTokens?: number;
  roundTimeoutMs?: number;
  stepTimeoutMs?: number;
  streamStallMs?: number;
}

export type BrainWriteStepOutcome =
  | { ok: true; answer: string; changedFiles: string[]; checksRun: string[] }
  | { ok: false; error: string; changedFiles: string[] };

export async function runBrainWriteStep(input: BrainWriteStepInput): Promise<BrainWriteStepOutcome> {
  const displayRoot = input.displayRoot ?? input.root;
  const execCheck = input.execCheck ?? defaultCheckExec;
  const checkTimeoutMs = input.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const stepTimeoutMs = Math.max(1, input.stepTimeoutMs ?? DEFAULT_WRITE_STEP_TIMEOUT_MS);
  const roundTimeoutMs = Math.max(1, input.roundTimeoutMs ?? DEFAULT_ROUND_TIMEOUT_MS);
  const streamStallMs = Math.max(1, input.streamStallMs ?? DEFAULT_STREAM_STALL_MS);
  const stepAbort = AbortSignal.timeout(stepTimeoutMs);
  const changedFiles = new Set<string>();
  const checksRun: string[] = [];
  const loopGuard = new ToolLoopGuard();

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are executing an authorized project write step for Ancilla inside a single workspace root. Inspect existing files first with list_folder, search_files, and read_file; make targeted, minimal edits with edit_file or create/replace files with write_file; verify your changes with run_check when tests or typechecks apply; and finish with a concise summary of what you changed and verified. Never touch files outside the project or fabricate verification results.",
    },
    { role: "user", content: input.prompt },
  ];

  let activeBrain = input.brain;
  let lastText = "";
  let priorTruncatedText = "";
  let lengthContinued = false;

  for (let round = 0; round < MAX_WRITE_ROUNDS; round += 1) {
    if (input.signal.aborted) return { ok: false, error: "The step was cancelled.", changedFiles: [...changedFiles] };
    if (stepAbort.aborted) return { ok: false, error: "The step timed out.", changedFiles: [...changedFiles] };

    const safe = await resolveSafeBrain(activeBrain, input);
    if (!safe.ok) return { ok: false, error: safe.error, changedFiles: [...changedFiles] };
    activeBrain = safe.brain;

    const contextWindowTokens = Math.max(
      2048,
      Math.trunc(
        input.contextWindowTokens ??
          (activeBrain.capabilities.local ? DEFAULT_LOCAL_CONTEXT_WINDOW : DEFAULT_CLOUD_CONTEXT_WINDOW),
      ),
    );
    const keepRecent = contextWindowTokens <= 24_000 ? 2 : 4;
    if (estimatePromptTokens(messages, WRITE_TOOLS) > Math.floor(contextWindowTokens * 0.7)) {
      pruneOldToolOutputs(messages, { keepRecentToolMessages: keepRecent, minChars: 400 });
    }

    const desiredMaxTokens = input.maxRoundOutputTokens ?? 2048;
    let outcome = await streamStepRound(
      activeBrain,
      messages,
      WRITE_TOOLS,
      contextWindowTokens,
      desiredMaxTokens,
      input.signal,
      stepAbort,
      roundTimeoutMs,
      streamStallMs,
    );
    if (!outcome.ok && outcome.code === "context-overflow") {
      const pruned = pruneOldToolOutputs(messages, { keepRecentToolMessages: 1, minChars: 160 });
      if (pruned > 0) {
        outcome = await streamStepRound(
          activeBrain,
          messages,
          WRITE_TOOLS,
          contextWindowTokens,
          desiredMaxTokens,
          input.signal,
          stepAbort,
          roundTimeoutMs,
          streamStallMs,
        );
      }
    }
    if (!outcome.ok) return { ok: false, error: outcome.error, changedFiles: [...changedFiles] };

    const cleanedText = stripThinkTags(outcome.text);
    if (cleanedText !== "") {
      lastText = priorTruncatedText
        ? `${priorTruncatedText}${priorTruncatedText.endsWith("\n") || cleanedText.startsWith("\n") ? "" : " "}${cleanedText}`.trim()
        : cleanedText;
    }

    if (outcome.calls.length === 0) {
      if (outcome.doneReason === "length") {
        if (!lengthContinued && round + 1 < MAX_WRITE_ROUNDS) {
          lengthContinued = true;
          priorTruncatedText = lastText;
          if (cleanedText) messages.push({ role: "assistant", content: cleanedText });
          messages.push({
            role: "user",
            content: "Your previous response hit the output token limit. Continue concisely from where you stopped.",
          });
          continue;
        }
        return {
          ok: false,
          error: "The model response was truncated at the output token limit.",
          changedFiles: [...changedFiles],
        };
      }
      return {
        ok: true,
        answer: lastText || (changedFiles.size > 0 ? `Updated ${[...changedFiles].join(", ")}.` : "Done."),
        changedFiles: [...changedFiles],
        checksRun,
      };
    }

    priorTruncatedText = "";
    messages.push({ role: "assistant", content: cleanedText, toolCalls: outcome.calls });
    for (const call of outcome.calls) {
      if (input.signal.aborted) return { ok: false, error: "The step was cancelled.", changedFiles: [...changedFiles] };
      const out = await runWriteStepTool(
        input.root,
        displayRoot,
        call,
        input.signal,
        execCheck,
        checkTimeoutMs,
        changedFiles,
        checksRun,
        loopGuard,
      );
      messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: out });
    }
  }
  return {
    ok: true,
    answer: lastText || `Reached the write step tool limit (${MAX_WRITE_ROUNDS} rounds).`,
    changedFiles: [...changedFiles],
    checksRun,
  };
}
