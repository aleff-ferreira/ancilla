import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { canonicalizePath, isWorkspacePathAllowed, normalizeWorkspaceRoots } from "../cloud/policy.js";
import { norm1000ToFrame } from "./perception.js";
import { checkMaxDepth, computeSafetyHash, hasLoneSurrogate, isSensitiveSecretPath, type SafetyCheckInput } from "./safety.js";
import type { MachineControlService, ObserveOptions } from "./service.js";
import {
  BATCH_ACTION_KINDS,
  MAX_CLIPBOARD_BYTES,
  MAX_TYPE_TEXT_CHARS,
  OPEN_TARGET_KEYS,
  isValidKeyToken,
  normalizeModifierToken,
  normalizeProcessSignal,
  type ActionReceipt,
  type ApprovalDecision,
  type ApprovalRequest,
  type AxSnapshot,
  type BatchStep,
  type ClipboardWriteInput,
  type CoordSpace,
  type DisplayInfo,
  type FsOpAction,
  type FsOpRequest,
  type FsOpResult,
  type FsOsDelegate,
  type GuiAction,
  type ImageMimeType,
  type MachineCallerContext,
  type MachineControlTier,
  type MachinePolicy,
  type MachineToolResult,
  type MouseButton,
  type ProcessBind,
  type Rect,
  type WaitForPredicate,
  type WindowCommand,
} from "./types.js";

export { BATCH_ACTION_KINDS, OPEN_TARGET_KEYS };

// =====================================================================================================================
// Public Types & Surface Adapters
// =====================================================================================================================

export type MachineToolSurface = "assistant" | "thread" | "mcp";

export interface MachineToolJsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface MachineToolDefinitionOptions {
  readOnly?: boolean;
  allowShell?: boolean;
  allowGui?: boolean;
  allowProcessSignal?: boolean;
  includeEmergencyStop?: boolean;
  surface?: MachineToolSurface;
}

export interface MachineToolDefinition {
  name: string;
  description: string;
  parameters: MachineToolJsonSchema;
  inputSchema: MachineToolJsonSchema;
  tier: MachineControlTier;
  mutating: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: MachineToolJsonSchema;
}

export type McpToolCallContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolCallResult {
  content: McpToolCallContent[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface CreateNodeFsDelegateOptions {
  workspaceRoots?: readonly string[];
  defaultCwd?: string;
  resolveProjectPath?: (name?: string | null) => Promise<{ name: string; cwd: string } | null>;
  currentProjectPath?: () => Promise<{ name: string; cwd: string } | null>;
}

// =====================================================================================================================
// Node Filesystem Delegate with Canonical Containment & Secret Path Protection
// =====================================================================================================================

const READ_ONLY_FS_ACTIONS = new Set<FsOpAction>(["list", "stat", "read", "grep", "find"]);
const ALL_FS_ACTIONS: readonly FsOpAction[] = [
  "list",
  "stat",
  "read",
  "grep",
  "find",
  "write",
  "edit",
  "mkdir",
  "move",
  "copy",
  "delete",
];

const SKIP_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
  ".turbo",
  "coverage",
]);

const SENSITIVE_DOTENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;
const SENSITIVE_SECRET_PATH_RE =
  /(?:^|\/)(?:proc\/.*(?:env|[*?\[]|cmdline)|etc\/g?shadow(?=$|\/)|\.(?:ssh|ancilla|gnupg|aws|kube)(?=$|\/)|\.config\/(?:gh|gcloud)(?=$|\/)|\.docker\/config\.json$|\.env(?:\.[^/]+)?$|\.(?:netrc|npmrc|pypirc|git-credentials)$|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)|authorized_keys$|[^/]+\.(?:pem|key|p12|pfx|kdbx)$)/i;

function isSensitiveFsPath(rawPath: string): boolean {
  if (isSensitiveSecretPath(rawPath)) return true;
  const normalized = rawPath.trim().replace(/^['"]+|['"]+$/g, "").replace(/\\/g, "/");
  if (!normalized) return false;
  if (SENSITIVE_DOTENV_TEMPLATE_RE.test(normalized)) return false;
  return SENSITIVE_SECRET_PATH_RE.test(normalized);
}

function safeCanonicalizePath(targetPath: string): string | null {
  try {
    return canonicalizePath(targetPath);
  } catch {
    return null;
  }
}

function isSensitiveFsTarget(targetPath: string): { sensitive: boolean; canonical: string | null } {
  const canonical = safeCanonicalizePath(targetPath);
  if (canonical === null) {
    return { sensitive: true, canonical: null };
  }
  return {
    sensitive: isSensitiveFsPath(targetPath) || isSensitiveFsPath(canonical),
    canonical,
  };
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function truncateText(text: string, maxChars = 14_000): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.58);
  const tail = Math.max(400, maxChars - head - 80);
  return `${text.slice(0, head)}\n... [${text.length - head - tail} chars omitted] ...\n${text.slice(-tail)}`;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  let nulCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) nulCount += 1;
  }
  return nulCount > 0;
}

async function isExistingDir(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(v)));
}

export function createNodeFsDelegate(options: CreateNodeFsDelegateOptions = {}): FsOsDelegate {
  const serverRoots = normalizeWorkspaceRoots(options.workspaceRoots);

  const nonEmptyPath = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;

  const resolveRelativeToAnchor = (raw: string, anchor: string): string => {
    const expanded = expandHome(raw);
    return isAbsolute(expanded) ? resolve(expanded) : resolve(anchor, expanded);
  };

  const resolveBaseAnchor = (ctx?: MachineCallerContext): string => {
    const serverDefault =
      serverRoots[0] ??
      (nonEmptyPath(options.defaultCwd) ? resolve(expandHome(nonEmptyPath(options.defaultCwd)!)) : undefined) ??
      process.cwd();
    const rawWorkspace = nonEmptyPath(ctx?.policy?.workspaceRoot) ?? nonEmptyPath(ctx?.workspaceRoot);
    return rawWorkspace ? resolveRelativeToAnchor(rawWorkspace, serverDefault) : serverDefault;
  };

  const resolveCallerAnchor = (ctx?: MachineCallerContext): string => {
    const baseAnchor = resolveBaseAnchor(ctx);
    const rawWorkspace = nonEmptyPath(ctx?.policy?.workspaceRoot) ?? nonEmptyPath(ctx?.workspaceRoot);
    if (rawWorkspace) {
      return baseAnchor;
    }
    const rawCtxCwd = nonEmptyPath(ctx?.cwd);
    if (rawCtxCwd) {
      return resolveRelativeToAnchor(rawCtxCwd, baseAnchor);
    }
    return baseAnchor;
  };

  const resolveContainmentRoots = (req: FsOpRequest, ctx?: MachineCallerContext): string[] => {
    if (ctx?.policy?.allowOutsideWorkspace === true) {
      return serverRoots;
    }
    const extraReq = req as FsOpRequest & { root?: string; workspaceRoot?: string };
    const baseAnchor = resolveBaseAnchor(ctx);
    const rawWorkspace = nonEmptyPath(ctx?.policy?.workspaceRoot) ?? nonEmptyPath(ctx?.workspaceRoot);
    if (rawWorkspace) {
      return [baseAnchor];
    }
    const rawCtxCwd = nonEmptyPath(ctx?.cwd);
    if (rawCtxCwd) {
      return [resolveRelativeToAnchor(rawCtxCwd, baseAnchor)];
    }
    const reqCandidate =
      nonEmptyPath(extraReq.workspaceRoot) ??
      nonEmptyPath(extraReq.root) ??
      nonEmptyPath(req.cwd);
    if (reqCandidate) {
      return [resolveRelativeToAnchor(reqCandidate, baseAnchor)];
    }
    return [];
  };

  const checkPathContainment = (
    targetPath: string,
    callerRoots: readonly string[],
  ): { allowed: true } | { allowed: false; reason: string } => {
    if (serverRoots.length > 0 && !isWorkspacePathAllowed(targetPath, serverRoots)) {
      return {
        allowed: false,
        reason: `Path access denied by workspace policy (outside server workspaceRoots): ${targetPath}`,
      };
    }
    if (callerRoots.length > 0 && !isWorkspacePathAllowed(targetPath, callerRoots)) {
      return {
        allowed: false,
        reason: `Path access denied by workspace policy (escapes workspace root ${callerRoots[0]}): ${targetPath}`,
      };
    }
    return { allowed: true };
  };

  const resolveBaseCwd = async (req: FsOpRequest, ctx?: MachineCallerContext): Promise<string> => {
    const extraReq = req as FsOpRequest & { root?: string; workspaceRoot?: string };
    const reqExplicit = nonEmptyPath(extraReq.cwd) ?? nonEmptyPath(extraReq.root) ?? nonEmptyPath(extraReq.workspaceRoot);
    if (reqExplicit) {
      return resolveRelativeToAnchor(reqExplicit, resolveCallerAnchor(ctx));
    }
    const rawCtxCwd = nonEmptyPath(ctx?.cwd);
    if (rawCtxCwd) {
      return resolveRelativeToAnchor(rawCtxCwd, resolveBaseAnchor(ctx));
    }
    if (nonEmptyPath(ctx?.policy?.workspaceRoot) ?? nonEmptyPath(ctx?.workspaceRoot)) {
      return resolveBaseAnchor(ctx);
    }
    if (req.project && req.project.trim() && options.resolveProjectPath) {
      const resolved = await options.resolveProjectPath(req.project.trim());
      if (resolved && (await isExistingDir(resolved.cwd))) return resolved.cwd;
    }
    if (options.currentProjectPath) {
      const cur = await options.currentProjectPath();
      if (cur && (await isExistingDir(cur.cwd))) return cur.cwd;
    }
    if (serverRoots.length > 0) return serverRoots[0]!;
    if (options.defaultCwd) return resolve(expandHome(options.defaultCwd));
    return os.homedir();
  };

  const resolveTargetPath = async (rawPath: string | undefined, req: FsOpRequest, ctx?: MachineCallerContext): Promise<string> => {
    const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed) {
      return resolveBaseCwd(req, ctx);
    }
    const expanded = expandHome(trimmed);
    if (isAbsolute(expanded)) return resolve(expanded);
    const base = await resolveBaseCwd(req, ctx);
    const direct = resolve(base, expanded);
    if (req.project && req.project.trim()) return direct;
    const existsDirect = await stat(direct).then(() => true, () => false);
    if (!existsDirect && options.resolveProjectPath && !req.cwd && !ctx?.policy?.workspaceRoot) {
      const segments = expanded.split(/[\\/]+/).filter(Boolean);
      if (segments.length >= 1) {
        const proj = await options.resolveProjectPath(segments[0]!);
        if (proj && (await isExistingDir(proj.cwd))) {
          const rest = segments.slice(1).join("/");
          return rest ? resolve(proj.cwd, rest) : proj.cwd;
        }
      }
    }
    return direct;
  };

  const checkSensitiveConsent = async (
    targetPath: string,
    action: FsOpAction,
    ctx?: MachineCallerContext,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const rawSensitive = isSensitiveFsPath(targetPath);
    const { sensitive, canonical } = isSensitiveFsTarget(targetPath);
    if (!sensitive || ctx?.preAuthorized) {
      return { ok: true };
    }
    const effectiveSensitivePath =
      canonical !== null && !rawSensitive && isSensitiveFsPath(canonical) ? canonical : targetPath;
    if (typeof ctx?.authorize === "function") {
      const decision = await ctx.authorize({
        action: `fs_${action}`,
        toolName: "machine_fs_ops",
        tier: "os",
        title: `Access sensitive path: ${basename(effectiveSensitivePath)}`,
        detail: canonical !== null && canonical !== targetPath ? `${targetPath} -> ${canonical}` : targetPath,
        riskLevel: "high",
        reason: `Sensitive path requires approval: ${effectiveSensitivePath}`,
        targetPath: effectiveSensitivePath,
        forcePrompt: true,
        ...(ctx.turn !== undefined ? { turn: ctx.turn } : {}),
        ...(ctx.taintTags ? { taintTags: ctx.taintTags } : {}),
      });
      if (decision.approved) return { ok: true };
      const msg =
        "reason" in decision && decision.reason ? decision.reason : `Sensitive path access denied (${effectiveSensitivePath})`;
      return { ok: false, reason: msg };
    }
    return { ok: false, reason: `Access denied: sensitive path requires approval (${effectiveSensitivePath})` };
  };

  return {
    async execute(req: FsOpRequest, ctx?: MachineCallerContext): Promise<FsOpResult> {
      const action = req.action;
      if (!ALL_FS_ACTIONS.includes(action)) {
        return { ok: false, text: `Invalid fs_ops action "${String(action)}".` };
      }

      const callerRoots = resolveContainmentRoots(req, ctx);
      const target = await resolveTargetPath(req.path, req, ctx);
      const targetCheck = checkPathContainment(target, callerRoots);
      if (!targetCheck.allowed) {
        return { ok: false, text: targetCheck.reason, data: { path: target, blocked: true, errorCode: "policy_denied" } };
      }

      try {
        if (action === "stat") {
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, blocked: true, errorCode: "safety_denied" } };
          }
          const s = await stat(target);
          const kind = s.isDirectory() ? "directory" : s.isFile() ? "file" : s.isSymbolicLink() ? "symlink" : "other";
          const mode = `0${(s.mode & 0o777).toString(8)}`;
          const mtime = s.mtime.toISOString();
          return {
            ok: true,
            text: `${target}\nkind=${kind} · size=${formatBytes(s.size)} (${s.size} B) · mtime=${mtime} · mode=${mode}`,
            data: {
              path: target,
              kind,
              size: s.size,
              mtime,
              mode,
              stat: { kind, size: s.size, mtime, mode },
            },
          };
        }

        if (action === "list") {
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, blocked: true, errorCode: "safety_denied" } };
          }
          const allowSensitive = Boolean(ctx?.preAuthorized);
          const recursive = req.recursive === true;
          const maxDepth = clampInt(req.maxDepth, recursive ? 3 : 1, 1, 8);
          const limit = clampInt(req.limit, 150, 1, 500);
          const lines: string[] = [];
          const entriesData: Array<{ name: string; kind: "dir" | "file" | "symlink"; size?: number }> = [];
          let truncated = false;

          const walk = async (dir: string, depth: number): Promise<void> => {
            if (depth > maxDepth || lines.length >= limit) return;
            const entries = await readdir(dir, { withFileTypes: true });
            entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
            for (const e of entries) {
              if (lines.length >= limit) {
                truncated = true;
                return;
              }
              const full = join(dir, e.name);
              const rel = relative(target, full) || e.name;
              if (e.isDirectory()) {
                lines.push(`[dir] ${rel}/`);
                entriesData.push({ name: rel, kind: "dir" });
                if (
                  recursive &&
                  depth < maxDepth &&
                  !SKIP_WALK_DIRS.has(e.name) &&
                  (allowSensitive || !isSensitiveFsTarget(full).sensitive)
                ) {
                  await walk(full, depth + 1);
                }
              } else if (e.isSymbolicLink()) {
                let szText = "";
                let szBytes: number | undefined;
                try {
                  const st = await lstat(full);
                  szBytes = st.size;
                  szText = ` (${formatBytes(st.size)})`;
                } catch {
                  /* ignore */
                }
                lines.push(`[symlink] ${rel}${szText}`);
                entriesData.push({ name: rel, kind: "symlink", ...(szBytes !== undefined ? { size: szBytes } : {}) });
              } else {
                let szText = "";
                let szBytes: number | undefined;
                try {
                  const st = await stat(full);
                  szBytes = st.size;
                  szText = ` (${formatBytes(st.size)})`;
                } catch {
                  /* ignore */
                }
                lines.push(`${rel}${szText}`);
                entriesData.push({ name: rel, kind: "file", ...(szBytes !== undefined ? { size: szBytes } : {}) });
              }
            }
          };

          await walk(target, 1);
          return {
            ok: true,
            text: `${target} (${lines.length}${truncated ? "+" : ""} entries):\n${lines.join("\n") || "(empty)"}`,
            data: { path: target, entries: entriesData, truncated, count: entriesData.length },
          };
        }

        if (action === "read") {
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, blocked: true, errorCode: "safety_denied" } };
          }
          const st = await stat(target);
          if (st.isDirectory()) {
            return { ok: false, text: `${target} is a directory; use action="list".` };
          }
          if (st.size > 4 * 1024 * 1024) {
            return { ok: false, text: `${target} is ${formatBytes(st.size)}; use terminal_exec (head/tail/rg) for files > 4 MB.` };
          }
          const buf = await readFile(target);
          if (isBinaryBuffer(buf)) {
            return {
              ok: true,
              text: `${target}: binary file (${extname(target) || "unknown"}, ${formatBytes(st.size)}).`,
              data: { path: target, binary: true, size: st.size },
            };
          }
          const rawText = buf.toString("utf8");
          const lines = rawText.split(/\r?\n/);
          const startLine = clampInt(req.startLine, 1, 1, Math.max(1, lines.length));
          const rawLimit = clampInt(req.limit, 0, 0, 2000);
          const defaultEnd = rawLimit > 0 ? Math.min(lines.length, startLine + rawLimit - 1) : Math.min(lines.length, startLine + 199);
          const endLine = clampInt(req.endLine, defaultEnd, startLine, Math.max(startLine, lines.length));
          const sliceLines = lines.slice(startLine - 1, endLine);
          const body = sliceLines.map((l, i) => `${startLine + i}: ${l}`).join("\n");
          const contentSlice = sliceLines.join("\n");
          return {
            ok: true,
            text: `${target} (lines ${startLine}-${endLine} of ${lines.length}):\n${truncateText(body, 14_000)}`,
            data: {
              path: target,
              content: truncateText(contentSlice, 14_000),
              startLine,
              endLine,
              totalLines: lines.length,
              size: st.size,
            },
          };
        }

        if (action === "find") {
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, blocked: true, errorCode: "safety_denied" } };
          }
          const allowSensitive = Boolean(ctx?.preAuthorized);
          const query = typeof req.query === "string" ? req.query.trim().toLowerCase() : "";
          const maxDepth = clampInt(req.maxDepth, 5, 1, 10);
          const limit = clampInt(req.limit, 100, 1, 400);
          const matches: string[] = [];
          const walk = async (dir: string, depth: number): Promise<void> => {
            if (depth > maxDepth || matches.length >= limit) return;
            if (!allowSensitive && isSensitiveFsTarget(dir).sensitive) return;
            let entries;
            try {
              entries = await readdir(dir, { withFileTypes: true });
            } catch {
              return;
            }
            for (const e of entries) {
              if (matches.length >= limit) return;
              const full = join(dir, e.name);
              const rel = relative(target, full);
              if (!query || rel.toLowerCase().includes(query) || e.name.toLowerCase().includes(query)) {
                matches.push(e.isDirectory() ? `${rel}/` : rel);
              }
              if (e.isDirectory() && !SKIP_WALK_DIRS.has(e.name) && (allowSensitive || !isSensitiveFsTarget(full).sensitive)) {
                await walk(full, depth + 1);
              }
            }
          };
          await walk(target, 1);
          return {
            ok: true,
            text: matches.length > 0 ? `Found ${matches.length} path(s) in ${target}:\n${matches.join("\n")}` : `No paths matched "${query}" in ${target}.`,
            data: { path: target, query, matches, count: matches.length },
          };
        }

        if (action === "grep") {
          const query = typeof req.query === "string" ? req.query.trim() : "";
          if (!query) {
            return { ok: false, text: "Provide query/pattern for grep." };
          }
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, blocked: true, errorCode: "safety_denied" } };
          }
          const allowSensitive = Boolean(ctx?.preAuthorized);
          let re: RegExp;
          try {
            re = new RegExp(query, "i");
          } catch {
            re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
          }
          const maxDepth = clampInt(req.maxDepth, 5, 1, 10);
          const maxHits = clampInt(req.limit, 80, 1, 200);
          const hits: string[] = [];
          const matchObjects: Array<{ file: string; line: number; text: string }> = [];
          let filesScanned = 0;

          const scanFile = async (filePath: string): Promise<void> => {
            if (hits.length >= maxHits || filesScanned >= 600) return;
            if (!allowSensitive && isSensitiveFsTarget(filePath).sensitive) return;
            const c = checkPathContainment(filePath, callerRoots);
            if (!c.allowed) return;
            filesScanned += 1;
            let st;
            try {
              st = await stat(filePath);
            } catch {
              return;
            }
            if (st.size > 1024 * 1024) return;
            let buf: Buffer;
            try {
              buf = await readFile(filePath);
            } catch {
              return;
            }
            if (isBinaryBuffer(buf)) return;
            const lines = buf.toString("utf8").split(/\r?\n/);
            const rel = relative(target, filePath) || basename(filePath);
            for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
              if (re.test(lines[i]!)) {
                const snippet = lines[i]!.trim().slice(0, 220);
                hits.push(`${rel}:${i + 1}: ${snippet}`);
                matchObjects.push({ file: rel, line: i + 1, text: snippet });
              }
            }
          };

          const st = await stat(target);
          if (st.isFile()) {
            await scanFile(target);
          } else {
            const walk = async (dir: string, depth: number): Promise<void> => {
              if (depth > maxDepth || hits.length >= maxHits || filesScanned >= 600) return;
              if (!allowSensitive && isSensitiveFsTarget(dir).sensitive) return;
              let entries;
              try {
                entries = await readdir(dir, { withFileTypes: true });
              } catch {
                return;
              }
              for (const e of entries) {
                if (hits.length >= maxHits || filesScanned >= 600) return;
                const full = join(dir, e.name);
                if (e.isDirectory()) {
                  if (!SKIP_WALK_DIRS.has(e.name) && (allowSensitive || !isSensitiveFsTarget(full).sensitive)) {
                    await walk(full, depth + 1);
                  }
                } else if (e.isFile()) {
                  await scanFile(full);
                }
              }
            };
            await walk(target, 1);
          }

          return {
            ok: true,
            text: hits.length > 0 ? `Grep "${query}" (${hits.length} match${hits.length === 1 ? "" : "es"}):\n${hits.join("\n")}` : `No matches for "${query}" in ${target}.`,
            data: { path: target, query, matches: matchObjects, count: matchObjects.length },
          };
        }

        if (action === "write") {
          if (typeof req.content !== "string") {
            return { ok: false, text: "Provide string content for write." };
          }
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, blocked: true, errorCode: "safety_denied" } };
          }
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, req.content, "utf8");
          const bytesWritten = Buffer.byteLength(req.content, "utf8");
          const lineCount = req.content.split(/\r?\n/).length;
          return {
            ok: true,
            text: `Wrote ${target} (${formatBytes(bytesWritten)}, ${lineCount} lines).`,
            data: { path: target, bytesWritten, lines: lineCount, written: true },
          };
        }

        if (action === "edit") {
          const oldText = typeof req.oldText === "string" ? req.oldText : "";
          const newText = typeof req.newText === "string" ? req.newText : "";
          const replaceAll = req.replaceAll === true;
          if (!oldText) {
            return { ok: false, text: "Provide non-empty oldText for edit." };
          }
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, blocked: true, errorCode: "safety_denied" } };
          }
          const orig = await readFile(target, "utf8");
          const count = orig.split(oldText).length - 1;
          if (count === 0) {
            return { ok: false, text: `oldText not found in ${target}.` };
          }
          if (count > 1 && !replaceAll) {
            return { ok: false, text: `oldText matched ${count} times in ${target}; pass replaceAll: true or include more context.` };
          }
          const updated = replaceAll ? orig.split(oldText).join(newText) : orig.replace(oldText, () => newText);
          await writeFile(target, updated, "utf8");
          const replacements = replaceAll ? count : 1;
          return {
            ok: true,
            text: `Edited ${target} (${replacements} replacement${replacements === 1 ? "" : "s"}).`,
            data: { path: target, replacements, edited: true },
          };
        }

        if (action === "mkdir") {
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, blocked: true, errorCode: "safety_denied" } };
          }
          await mkdir(target, { recursive: true });
          return {
            ok: true,
            text: `Created directory ${target}.`,
            data: { path: target, created: true },
          };
        }

        if (action === "move" || action === "copy") {
          const destRaw = typeof req.destination === "string" ? req.destination.trim() : "";
          if (!destRaw) {
            return { ok: false, text: `Provide destination for ${action}.` };
          }
          const dest = await resolveTargetPath(destRaw, req, ctx);
          const destCheck = checkPathContainment(dest, callerRoots);
          if (!destCheck.allowed) {
            return {
              ok: false,
              text: destCheck.reason,
              data: { path: target, destination: dest, blocked: true, errorCode: "policy_denied" },
            };
          }
          const consent = await checkSensitiveConsent(target, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: target, destination: dest, blocked: true, errorCode: "safety_denied" } };
          }
          const destConsent = await checkSensitiveConsent(dest, action, ctx);
          if (!destConsent.ok) {
            return { ok: false, text: destConsent.reason, data: { path: target, destination: dest, blocked: true, errorCode: "safety_denied" } };
          }
          await mkdir(dirname(dest), { recursive: true });
          if (action === "move") {
            await rename(target, dest);
            return {
              ok: true,
              text: `Moved ${target} -> ${dest}.`,
              data: { path: target, destination: dest, moved: true },
            };
          }
          const srcStat = await stat(target);
          if (srcStat.isDirectory() && req.recursive !== true) {
            return { ok: false, text: `"${target}" is a directory; pass recursive: true to copy directories.` };
          }
          await cp(target, dest, { recursive: req.recursive === true || srcStat.isDirectory() });
          return {
            ok: true,
            text: `Copied ${target} -> ${dest}.`,
            data: { path: target, destination: dest, copied: true },
          };
        }

        if (action === "delete") {
          const normalized = resolve(target);
          if (
            parse(normalized).root === normalized ||
            normalized === "/" ||
            normalized === resolve(os.homedir()) ||
            normalized.length <= 3
          ) {
            return { ok: false, text: `Access denied: refusing to delete protected root/home path "${normalized}".` };
          }
          const consent = await checkSensitiveConsent(normalized, action, ctx);
          if (!consent.ok) {
            return { ok: false, text: consent.reason, data: { path: normalized, blocked: true, errorCode: "safety_denied" } };
          }
          await rm(normalized, { recursive: req.recursive === true, force: false });
          return {
            ok: true,
            text: `Deleted ${normalized}.`,
            data: { path: normalized, deleted: true },
          };
        }

        return { ok: false, text: `Unknown fs_ops action "${String(action)}".` };
      } catch (err) {
        return {
          ok: false,
          text: err instanceof Error ? err.message : String(err),
          data: { path: target },
        };
      }
    },
  };
}

// =====================================================================================================================
// Canonical 16 Tool Definitions & Schema Filtering
// =====================================================================================================================

function makeToolDef(
  name: string,
  description: string,
  schema: MachineToolJsonSchema,
  tier: MachineControlTier,
  mutating: boolean,
): MachineToolDefinition {
  return {
    name,
    description,
    parameters: schema,
    inputSchema: schema,
    tier,
    mutating,
  };
}

export const MACHINE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "machine_observe",
  "machine_inspect",
  "machine_list_displays",
  "machine_ax",
  "machine_mouse",
  "machine_keyboard",
  "machine_windows",
  "machine_clipboard",
  "machine_process",
  "machine_system_info",
  "machine_wait_for",
  "machine_batch",
  "machine_emergency_stop",
  "machine_terminal_exec",
  "machine_terminal_session",
  "machine_fs_ops",
]);

export function getMachineToolDefinitions(options: MachineToolDefinitionOptions = {}): MachineToolDefinition[] {
  const readOnly = options.readOnly === true;
  const allowShell = options.allowShell !== false && !readOnly;
  const allowGui = options.allowGui !== false;
  const allowProcessSignal = options.allowProcessSignal !== false && !readOnly;
  const includeEmergencyStop = options.includeEmergencyStop !== false;
  const surfaceHint =
    options.surface === "assistant"
      ? " [Assistant]"
      : options.surface === "mcp"
        ? " [MCP]"
        : "";

  const defs: MachineToolDefinition[] = [];

  if (allowGui) {
    defs.push(
      makeToolDef(
        "machine_observe",
        `Capture screen observation and accessibility snapshot across displays (supports diff-against-previous, SoM tags, region crop, or axFirst text-only mode).${surfaceHint}`,
        {
          type: "object",
          properties: {
            displayId: { type: "string", description: "Target display ID." },
            region: {
              type: "object",
              description: "Optional capture sub-rectangle { x, y, width, height }.",
              properties: {
                x: { type: "number" },
                y: { type: "number" },
                width: { type: "number" },
                height: { type: "number" },
              },
            },
            coordSpace: { type: "string", enum: ["norm1000", "frame", "global", "display"] },
            format: { type: "string", enum: ["png", "jpeg", "raw"] },
            quality: { type: "number" },
            maxWidth: { type: "number" },
            includeScreenshot: { type: "boolean", description: "Include screenshot image (default true unless axFirst=true)." },
            includeImage: { type: "boolean" },
            diff: { type: "boolean", description: "Compute changedRect diff against prior frame." },
            diffAgainstPrev: { type: "boolean" },
            diffCrop: { type: "boolean", description: "When true, allow returning only the changed sub-rectangle crop." },
            omitUnchangedImage: { type: "boolean" },
            forceImage: { type: "boolean" },
            som: { type: "boolean", description: "Attach Set-of-Mark (#ref) overlay tags." },
            axFirst: { type: "boolean", description: "Skip screenshot when rich AX tree is available." },
            skipAx: { type: "boolean" },
            windowId: { type: "string" },
            pid: { type: "number" },
            cursor: { type: "boolean" },
          },
          additionalProperties: true,
        },
        "hid",
        false,
      ),
      makeToolDef(
        "machine_inspect",
        `Zoom and crop a high-resolution rectangular screen region with optional nearby AX elements.${surfaceHint}`,
        {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            region: {
              type: "object",
              properties: {
                x: { type: "number" },
                y: { type: "number" },
                width: { type: "number" },
                height: { type: "number" },
              },
            },
            coordSpace: { type: "string", enum: ["norm1000", "frame", "global", "display"] },
            displayId: { type: "string" },
            maxScale: { type: "number" },
            maxEdgePx: { type: "number" },
            interpolation: { type: "string", enum: ["bilinear", "nearest"] },
            fresh: { type: "boolean" },
            format: { type: "string", enum: ["png", "jpeg"] },
          },
          additionalProperties: true,
        },
        "hid",
        false,
      ),
      makeToolDef(
        "machine_list_displays",
        `List connected physical and virtual displays with bounds, scale factors, and pixel dimensions.${surfaceHint}`,
        {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        "ax",
        false,
      ),
      makeToolDef(
        "machine_ax",
        `Query the OS accessibility tree or execute semantic AX actions (${readOnly ? "ax_query" : "ax_query, ax_press, ax_type, ax_focus"}) using #ref IDs.${surfaceHint}`,
        {
          type: "object",
          required: ["action"],
          properties: {
            action: {
              type: "string",
              enum: readOnly ? ["ax_query"] : ["ax_query", "ax_press", "ax_type", "ax_focus"],
            },
            ref: {
              type: ["number", "string"],
              description: "Element ref number (e.g. 3 or '#3') from AX table.",
            },
            tableId: { type: "string" },
            prevTableId: { type: "string" },
            prevHash: { type: "string" },
            label: { type: "string", description: "Target element accessible label or name." },
            target: { type: "string" },
            text: { type: "string", description: "Text to type for ax_type." },
            clearFirst: { type: "boolean" },
            submit: { type: "boolean" },
            windowId: { type: "string" },
            pid: { type: "number" },
            role: { type: "string" },
            name: { type: "string" },
            query: { type: "string" },
            regex: { type: "string" },
            actionableOnly: { type: "boolean" },
            enabledOnly: { type: "boolean" },
            focusedOnly: { type: "boolean" },
            maxElements: { type: "number" },
            limit: { type: "number" },
            includeStatic: { type: "boolean" },
            targetBind: { type: "object" },
          },
          additionalProperties: true,
        },
        "ax",
        !readOnly,
      ),
    );

    if (!readOnly) {
      defs.push(
        makeToolDef(
          "machine_mouse",
          `Perform pointer/mouse automation (click, double_click, move, drag, scroll, hold_mouse, release_mouse, release_all) across norm1000/frame/global/display coordinate spaces.${surfaceHint}`,
          {
            type: "object",
            required: ["action"],
            properties: {
              action: {
                type: "string",
                enum: ["click", "double_click", "move", "drag", "scroll", "hold_mouse", "release_mouse", "release_all"],
              },
              x: { type: "number" },
              y: { type: "number" },
              from: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } },
              to: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } },
              fromX: { type: "number" },
              fromY: { type: "number" },
              toX: { type: "number" },
              toY: { type: "number" },
              coordSpace: { type: "string", enum: ["norm1000", "frame", "global", "display"] },
              displayId: { type: "string" },
              button: { type: "string", enum: ["left", "right", "middle"] },
              count: { type: "number" },
              modifiers: { type: "array", items: { type: "string" } },
              dx: { type: "number" },
              dy: { type: "number" },
              direction: { type: "string", enum: ["up", "down", "left", "right"] },
              amount: { type: "number" },
              clicks: { type: "number" },
              durationMs: { type: "number" },
              steps: { type: "number" },
              targetBind: { type: "object" },
            },
            additionalProperties: true,
          },
          "hid",
          true,
        ),
        makeToolDef(
          "machine_keyboard",
          `Perform keyboard input (type_text with Unicode/paste fast-path, press_key chords, hold_key, release_key, release_all).${surfaceHint}`,
          {
            type: "object",
            required: ["action"],
            properties: {
              action: {
                type: "string",
                enum: ["type_text", "press_key", "hold_key", "release_key", "release_all"],
              },
              text: { type: "string" },
              key: { type: "string" },
              keys: { type: ["array", "string"] },
              modifiers: { type: "array", items: { type: "string" } },
              repeat: { type: "number" },
              pasteFastPath: { type: "boolean" },
              clearFirst: { type: "boolean" },
              submit: { type: "boolean" },
              targetBind: { type: "object" },
            },
            additionalProperties: true,
          },
          "hid",
          true,
        ),
      );
    }

    defs.push(
      makeToolDef(
        "machine_windows",
        `Inspect and manage desktop windows and applications (${readOnly ? "list_windows" : "list_windows, focus_window, move_resize_window, window_state, open_app"}).${surfaceHint}`,
        {
          type: "object",
          required: ["action"],
          properties: {
            action: {
              type: "string",
              enum: readOnly
                ? ["list_windows"]
                : ["list_windows", "focus_window", "move_resize_window", "window_state", "open_app"],
            },
            windowId: { type: "string" },
            title: { type: "string" },
            pid: { type: "number" },
            appName: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            bounds: {
              type: "object",
              properties: {
                x: { type: "number" },
                y: { type: "number" },
                width: { type: "number" },
                height: { type: "number" },
              },
            },
            coordSpace: { type: "string", enum: ["norm1000", "frame", "global", "display"] },
            state: { type: "string", enum: ["minimize", "maximize", "restore", "close"] },
            target: { type: "string" },
            executable: { type: "string" },
            command: { type: "string" },
            kind: { type: "string", enum: ["app", "url", "auto"] },
            args: { type: "array", items: { type: "string" } },
          },
          additionalProperties: true,
        },
        "ax",
        !readOnly,
      ),
      makeToolDef(
        "machine_clipboard",
        `Read${readOnly ? "" : " or write"} system clipboard text and PNG/JPEG images (secrets redacted automatically on read).${surfaceHint}`,
        {
          type: "object",
          required: ["action"],
          properties: {
            action: {
              type: "string",
              enum: readOnly ? ["read"] : ["read", "write"],
            },
            kind: { type: "string", enum: ["text", "image", "auto"] },
            text: { type: "string" },
            imageBase64: { type: "string" },
            mimeType: { type: "string", enum: ["image/png", "image/jpeg"] },
          },
          additionalProperties: true,
        },
        "os",
        !readOnly,
      ),
    );
  }

  const processActions = allowProcessSignal ? ["list", "inspect", "signal"] : ["list", "inspect"];
  defs.push(
    makeToolDef(
      "machine_process",
      `List, inspect, or signal OS processes (${processActions.join(", ")}).${surfaceHint}`,
      {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: processActions },
          query: { type: "string" },
          pid: { type: "number" },
          user: { type: "string" },
          limit: { type: "number" },
          sortBy: { type: "string", enum: ["cpu", "memory", "pid"] },
          signal: { type: "string", description: "Signal name (e.g. SIGTERM, SIGKILL, SIGINT)." },
        },
        additionalProperties: true,
      },
      "os",
      false,
    ),
    makeToolDef(
      "machine_system_info",
      `Retrieve host OS hardware/platform metrics (system_info) or redacted environment variables (env_info).${surfaceHint}`,
      {
        type: "object",
        properties: {
          action: { type: "string", enum: ["system_info", "env_info"] },
          filter: { type: "string" },
          includeEnv: { type: "boolean" },
        },
        additionalProperties: true,
      },
      "os",
      false,
    ),
    makeToolDef(
      "machine_wait_for",
      `Wait deterministically for an AX element, text, window, screen stability, or process exit condition.${surfaceHint}`,
      {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: allowGui
              ? ["ax_element", "text", "window", "window_title", "screen_stable", "process_exit"]
              : ["process_exit"],
          },
          predicate: { type: "object" },
          role: { type: "string" },
          name: { type: "string" },
          text: { type: "string" },
          contains: { type: "string" },
          windowId: { type: "string" },
          title: { type: "string" },
          appName: { type: "string" },
          pid: { type: "number" },
          focused: { type: "boolean" },
          exact: { type: "boolean" },
          actionableOnly: { type: "boolean" },
          caseSensitive: { type: "boolean" },
          settleMs: { type: "number" },
          maxDiffRatio: { type: "number" },
          timeoutMs: { type: "number" },
          pollIntervalMs: { type: "number" },
        },
        additionalProperties: true,
      },
      "ax",
      false,
    ),
  );

  if (!readOnly && allowGui) {
    defs.push(
      makeToolDef(
        "machine_batch",
        `Execute an ordered batch of GUI and/or OS machine-control steps under unified safety, emergency-stop, and receipt tracking.${surfaceHint}`,
        {
          type: "object",
          required: ["steps"],
          properties: {
            steps: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  tool: { type: "string" },
                  action: { type: ["string", "object"] },
                  args: { type: "object" },
                  waitAfterMs: { type: "number" },
                },
              },
            },
            stopOnError: { type: "boolean" },
            observeAfter: { type: "boolean" },
          },
          additionalProperties: true,
        },
        "hid",
        true,
      ),
    );
  }

  if (includeEmergencyStop) {
    defs.push(
      makeToolDef(
        "machine_emergency_stop",
        `Trigger global emergency stop (halting active machine operations and safely releasing all held inputs), check status, or reset the latch.${surfaceHint}`,
        {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: readOnly ? ["trigger", "status"] : ["trigger", "status", "reset"],
            },
            reason: { type: "string" },
          },
          additionalProperties: true,
        },
        "os",
        false,
      ),
    );
  }

  if (allowShell) {
    defs.push(
      makeToolDef(
        "machine_terminal_exec",
        `Execute a synchronous shell command with stdout/stderr redaction, timeout, and cwd containment.${surfaceHint}`,
        {
          type: "object",
          required: ["command"],
          properties: {
            command: { type: "string" },
            cwd: { type: "string" },
            env: { type: "object" },
            timeoutMs: { type: "number" },
            maxOutputChars: { type: "number" },
          },
          additionalProperties: true,
        },
        "os",
        true,
      ),
      makeToolDef(
        "machine_terminal_session",
        `Manage persistent interactive or background terminal sessions (start, write, read, signal, kill, close, list).${surfaceHint}`,
        {
          type: "object",
          required: ["action"],
          properties: {
            action: {
              type: "string",
              enum: ["start", "write", "read", "signal", "kill", "close", "list"],
            },
            sessionId: { type: "string" },
            command: { type: "string" },
            input: { type: "string" },
            appendNewline: { type: "boolean" },
            cwd: { type: "string" },
            env: { type: "object" },
            pty: { type: "boolean" },
            waitMs: { type: "number" },
            tailChars: { type: "number" },
            signal: { type: "string", enum: ["SIGINT", "SIGTERM", "SIGKILL"] },
          },
          additionalProperties: true,
        },
        "os",
        true,
      ),
    );
  }

  const fsActions = readOnly
    ? ["list", "stat", "read", "grep", "find"]
    : ["list", "stat", "read", "grep", "find", "write", "edit", "mkdir", "move", "copy", "delete"];
  defs.push(
    makeToolDef(
      "machine_fs_ops",
      `Perform structured filesystem operations (${fsActions.join(", ")}) with workspace symlink containment and secret-path protection.${surfaceHint}`,
      {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: fsActions },
          path: { type: "string" },
          destination: { type: "string" },
          dest: { type: "string" },
          cwd: { type: "string" },
          project: { type: "string" },
          query: { type: "string" },
          content: { type: "string" },
          oldText: { type: "string" },
          newText: { type: "string" },
          replaceAll: { type: "boolean" },
          startLine: { type: "number" },
          endLine: { type: "number" },
          limit: { type: "number" },
          recursive: { type: "boolean" },
          maxDepth: { type: "number" },
        },
        additionalProperties: true,
      },
      "os",
      !readOnly,
    ),
  );

  return defs;
}

export function toMcpToolDefinitions(defs: readonly MachineToolDefinition[]): McpToolDefinition[] {
  return defs.map((d) => ({
    name: d.name,
    description: d.description,
    inputSchema: d.inputSchema,
  }));
}

export function toBrainToolSpecs(
  defs: readonly MachineToolDefinition[],
): Array<{ name: string; description: string; parameters: MachineToolJsonSchema }> {
  return defs.map((d) => ({
    name: d.name,
    description: d.description,
    parameters: d.parameters,
  }));
}

export function toOpenAiToolDefinitions(
  defs: readonly MachineToolDefinition[],
): Array<{ type: "function"; function: { name: string; description: string; parameters: MachineToolJsonSchema } }> {
  return defs.map((d) => ({
    type: "function" as const,
    function: {
      name: d.name,
      description: d.description,
      parameters: d.parameters,
    },
  }));
}

export function toMcpCallResult(result: MachineToolResult): McpToolCallResult {
  const payload: Record<string, unknown> = {
    ok: result.ok,
    data: result.data,
    ...(result.text !== undefined ? { text: result.text } : {}),
    ...(result.narration !== undefined ? { narration: result.narration } : {}),
    ...(result.receipt !== undefined ? { receipt: result.receipt } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };

  const content: McpToolCallContent[] = [
    {
      type: "text",
      text: JSON.stringify(payload),
    },
  ];
  if (Array.isArray(result.images)) {
    for (const img of result.images) {
      content.push({
        type: "image",
        data: img.base64,
        mimeType: img.mimeType,
      });
    }
  }
  return {
    content,
    isError: !result.ok,
    structuredContent: payload,
  };
}

// =====================================================================================================================
// Validation, Normalization & Execution Helpers
// =====================================================================================================================

function invalidArgs(message: string): MachineToolResult {
  return {
    ok: false,
    data: {},
    error: {
      code: "invalid_arguments",
      message,
      retryable: false,
    },
  };
}

function policyError(code: "policy_denied" | "policy_read_only", message: string): MachineToolResult {
  return {
    ok: false,
    data: {},
    error: {
      code,
      message,
      retryable: false,
    },
  };
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function parseFiniteNumber(v: unknown, field: string): { ok: true; value: number } | { ok: false; res: MachineToolResult } {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return { ok: false, res: invalidArgs(`Parameter "${field}" must be a finite number`) };
  }
  return { ok: true, value: v };
}

function parseOptionalFiniteNumber(
  v: unknown,
  field: string,
): { ok: true; value: number | undefined } | { ok: false; res: MachineToolResult } {
  if (v === undefined) return { ok: true, value: undefined };
  return parseFiniteNumber(v, field);
}

function parseRequiredString(v: unknown, field: string, allowEmpty = false): { ok: true; value: string } | { ok: false; res: MachineToolResult } {
  if (typeof v !== "string") {
    return { ok: false, res: invalidArgs(`Parameter "${field}" must be a string`) };
  }
  if (hasLoneSurrogate(v)) {
    return { ok: false, res: invalidArgs(`Parameter "${field}" contains an unpaired UTF-16 surrogate`) };
  }
  if (!allowEmpty && v.trim().length === 0) {
    return { ok: false, res: invalidArgs(`Parameter "${field}" must be a non-empty string`) };
  }
  return { ok: true, value: v };
}

function parseOptionalString(v: unknown, field: string): { ok: true; value: string | undefined } | { ok: false; res: MachineToolResult } {
  if (v === undefined) return { ok: true, value: undefined };
  return parseRequiredString(v, field, true);
}

function parseCoordSpace(v: unknown): { ok: true; value: CoordSpace | undefined } | { ok: false; res: MachineToolResult } {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === "norm1000" || v === "frame" || v === "global" || v === "display") {
    return { ok: true, value: v };
  }
  return { ok: false, res: invalidArgs(`Invalid coordSpace "${String(v)}"; expected norm1000, frame, global, or display`) };
}

function parseMouseButton(v: unknown): { ok: true; value: MouseButton | undefined } | { ok: false; res: MachineToolResult } {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === "left" || v === "right" || v === "middle") return { ok: true, value: v };
  if (v === 1) return { ok: true, value: "left" };
  if (v === 2) return { ok: true, value: "middle" };
  if (v === 3) return { ok: true, value: "right" };
  return { ok: false, res: invalidArgs(`Invalid mouse button "${String(v)}"`) };
}

export function parseAxRef(v: unknown): { ok: true; value: number } | { ok: false; res: MachineToolResult } {
  if (typeof v === "number") {
    if (!Number.isInteger(v) || v <= 0) {
      return { ok: false, res: invalidArgs(`AX ref must be a positive integer, got ${v}`) };
    }
    return { ok: true, value: v };
  }
  if (typeof v === "string") {
    const m = /^#?(\d+)$/.exec(v.trim());
    if (m) {
      const parsed = Number.parseInt(m[1]!, 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        return { ok: true, value: parsed };
      }
    }
  }
  return { ok: false, res: invalidArgs(`Invalid AX element ref "${String(v)}"`) };
}

export function normalizeKeyChord(
  keyArg: unknown,
  keysArg: unknown,
  modifiersArg: unknown,
): { ok: true; key: string; modifiers?: string[] } | { ok: false; res: MachineToolResult } {
  const mods: string[] = [];
  const pushMod = (m: string): { ok: true } | { ok: false; res: MachineToolResult } => {
    const canon = normalizeModifierToken(m);
    if (!canon) {
      return { ok: false, res: invalidArgs(`Unknown or unsupported key modifier "${m}"`) };
    }
    if (!mods.includes(canon)) mods.push(canon);
    return { ok: true };
  };

  if (modifiersArg !== undefined) {
    if (!Array.isArray(modifiersArg)) {
      return { ok: false, res: invalidArgs("modifiers must be an array of strings") };
    }
    for (const m of modifiersArg) {
      if (typeof m !== "string" || !m.trim()) {
        return { ok: false, res: invalidArgs("modifiers entries must be non-empty strings") };
      }
      const modRes = pushMod(m);
      if (!modRes.ok) return modRes;
    }
  }

  const splitChordParts = (raw: string): { ok: true; parts: string[] } | { ok: false; res: MachineToolResult } => {
    const parts = raw.split("+").map((p) => p.trim());
    if (parts.some((p) => !p)) {
      return { ok: false, res: invalidArgs(`Invalid key chord "${raw}"`) };
    }
    return { ok: true, parts };
  };

  let primaryKey: string | null = null;
  if (keyArg !== undefined) {
    if (typeof keyArg !== "string" || (keyArg !== " " && !keyArg.trim())) {
      return { ok: false, res: invalidArgs("key must be a non-empty string") };
    }
    if (keyArg === " ") {
      primaryKey = " ";
    } else {
      const trimmed = keyArg.trim();
      if (trimmed.length > 1 && trimmed.includes("+")) {
        const splitRes = splitChordParts(trimmed);
        if (!splitRes.ok) return splitRes;
        const parts = splitRes.parts;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const modRes = pushMod(parts[i]!);
          if (!modRes.ok) return modRes;
        }
        primaryKey = parts[parts.length - 1]!;
      } else {
        primaryKey = trimmed;
      }
    }
  } else if (keysArg !== undefined) {
    if (typeof keysArg === "string") {
      if (keysArg !== " " && !keysArg.trim()) {
        return { ok: false, res: invalidArgs("keys must be non-empty") };
      }
      if (keysArg === " ") {
        primaryKey = " ";
      } else {
        const trimmed = keysArg.trim();
        if (trimmed.length > 1 && trimmed.includes("+")) {
          const splitRes = splitChordParts(trimmed);
          if (!splitRes.ok) return splitRes;
          const parts = splitRes.parts;
          for (let i = 0; i < parts.length - 1; i += 1) {
            const modRes = pushMod(parts[i]!);
            if (!modRes.ok) return modRes;
          }
          primaryKey = parts[parts.length - 1] ?? null;
        } else {
          primaryKey = trimmed;
        }
      }
    } else if (Array.isArray(keysArg) && keysArg.length > 0) {
      const strs: string[] = [];
      for (const item of keysArg) {
        if (typeof item !== "string" || (item !== " " && !item.trim())) {
          return { ok: false, res: invalidArgs("keys array entries must be non-empty strings") };
        }
        strs.push(item === " " ? " " : item.trim());
      }
      if (strs.length === 1 && strs[0]!.length > 1 && strs[0]!.includes("+")) {
        const splitRes = splitChordParts(strs[0]!);
        if (!splitRes.ok) return splitRes;
        const parts = splitRes.parts;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const modRes = pushMod(parts[i]!);
          if (!modRes.ok) return modRes;
        }
        primaryKey = parts[parts.length - 1] ?? null;
      } else {
        for (let i = 0; i < strs.length - 1; i += 1) {
          const modRes = pushMod(strs[i]!);
          if (!modRes.ok) return modRes;
        }
        primaryKey = strs[strs.length - 1] ?? null;
      }
    } else {
      return { ok: false, res: invalidArgs("keys must be a string or non-empty array of strings") };
    }
  }

  if (!primaryKey) {
    return { ok: false, res: invalidArgs("press_key requires key or keys") };
  }
  if (!isValidKeyToken(primaryKey)) {
    return { ok: false, res: invalidArgs(`Unknown or unsupported key "${primaryKey}"`) };
  }
  return {
    ok: true,
    key: primaryKey,
    ...(mods.length > 0 ? { modifiers: mods } : {}),
  };
}

async function resolvePixelCoords(
  service: MachineControlService,
  x: number,
  y: number,
  coordSpace: CoordSpace | undefined,
  displayId: string | undefined,
): Promise<{ x: number; y: number }> {
  if (coordSpace === "norm1000") {
    let displays: DisplayInfo[] = [];
    try {
      displays = await service.getBackend().listDisplays();
    } catch {
      displays = [];
    }
    const target =
      (displayId ? displays.find((d) => d.id === displayId) : undefined) ??
      displays.find((d) => d.primary) ??
      displays[0];
    const width = target && target.width > 0 ? target.width : target?.bounds.width ?? 1280;
    const height = target && target.height > 0 ? target.height : target?.bounds.height ?? 800;
    return norm1000ToFrame(x, y, width, height);
  }
  return { x: Math.round(x), y: Math.round(y) };
}

function parseRectObj(v: unknown, field: string): { ok: true; value: Rect } | { ok: false; res: MachineToolResult } {
  if (!isPlainRecord(v)) {
    return { ok: false, res: invalidArgs(`Parameter "${field}" must be an object { x, y, width, height }`) };
  }
  const rx = parseFiniteNumber(v["x"], `${field}.x`);
  if (!rx.ok) return rx;
  const ry = parseFiniteNumber(v["y"], `${field}.y`);
  if (!ry.ok) return ry;
  const rw = parseFiniteNumber(v["width"] ?? v["w"], `${field}.width`);
  if (!rw.ok) return rw;
  const rh = parseFiniteNumber(v["height"] ?? v["h"], `${field}.height`);
  if (!rh.ok) return rh;
  if (rw.value <= 0 || rh.value <= 0) {
    return { ok: false, res: invalidArgs(`Parameter "${field}" width and height must be positive`) };
  }
  return { ok: true, value: { x: rx.value, y: ry.value, width: rw.value, height: rh.value } };
}

// =====================================================================================================================
// Canonical Routing & Alias Resolution
// =====================================================================================================================

export interface ResolvedInvocation {
  canonicalTool: string;
  args: Record<string, unknown>;
}

const DIRECT_MOUSE_VERBS = new Set([
  "click",
  "double_click",
  "move",
  "drag",
  "scroll",
  "hold_mouse",
  "release_mouse",
  "mouse_move",
  "move_mouse",
  "pointer_move",
  "mouse_click",
  "pointer_click",
  "gui_click",
  "mouse_double_click",
  "pointer_double_click",
  "mouse_drag",
  "pointer_drag",
  "mouse_scroll",
  "pointer_scroll",
  "wheel",
  "mouse_down",
  "pointer_down",
  "mouse_up",
  "pointer_up",
]);

const DIRECT_KEYBOARD_VERBS = new Set([
  "type_text",
  "press_key",
  "hold_key",
  "release_key",
  "keyboard_type",
  "key_type",
  "key_press",
  "hotkey",
  "shortcut",
  "key_down",
  "key_up",
]);

const DIRECT_AX_VERBS = new Set([
  "ax_query",
  "query_ax",
  "ax_tree",
  "accessibility",
  "accessibility_query",
  "ax_press",
  "semantic_press",
  "ax_type",
  "semantic_type",
  "ax_focus",
  "semantic_focus",
]);

const DIRECT_WINDOW_VERBS = new Set([
  "list_windows",
  "windows_list",
  "window_list",
  "focus_window",
  "activate_window",
  "move_resize_window",
  "resize_window",
  "move_window",
  "window_state",
  "set_window_state",
  "open_app",
  "open_url",
  "launch_app",
  "open_target",
]);

export function resolveToolAlias(rawName: string, rawArgs: Record<string, unknown>): ResolvedInvocation | null {
  const lower = rawName.trim().toLowerCase();
  const stripped = lower.startsWith("machine_") ? lower.slice("machine_".length) : lower;

  if (lower === "machine_observe" || stripped === "observe" || stripped === "screenshot" || stripped === "screen_observe" || stripped === "capture_screen") {
    return { canonicalTool: "machine_observe", args: rawArgs };
  }
  if (lower === "machine_inspect" || stripped === "inspect" || stripped === "inspect_region" || stripped === "screen_inspect" || stripped === "zoom") {
    return { canonicalTool: "machine_inspect", args: rawArgs };
  }
  if (lower === "machine_list_displays" || stripped === "list_displays" || stripped === "displays_list" || stripped === "get_displays" || stripped === "displays") {
    return { canonicalTool: "machine_list_displays", args: rawArgs };
  }
  if (lower === "machine_screen" || stripped === "screen") {
    const act = typeof rawArgs["action"] === "string" ? rawArgs["action"].trim().toLowerCase() : "observe";
    if (act === "list_displays" || act === "displays" || act === "list") {
      return { canonicalTool: "machine_list_displays", args: rawArgs };
    }
    if (act === "inspect" || act === "zoom" || act === "crop") {
      return { canonicalTool: "machine_inspect", args: rawArgs };
    }
    return { canonicalTool: "machine_observe", args: rawArgs };
  }

  if (lower === "machine_ax" || stripped === "ax" || stripped === "ax_action") {
    return { canonicalTool: "machine_ax", args: rawArgs };
  }
  if (DIRECT_AX_VERBS.has(stripped)) {
    const mappedAction =
      stripped.includes("press")
        ? "ax_press"
        : stripped.includes("type")
          ? "ax_type"
          : stripped.includes("focus")
            ? "ax_focus"
            : "ax_query";
    return {
      canonicalTool: "machine_ax",
      args: hasOwn(rawArgs, "action") && rawArgs["action"] !== undefined ? rawArgs : { ...rawArgs, action: mappedAction },
    };
  }

  if (lower === "machine_mouse" || stripped === "mouse" || stripped === "pointer") {
    return { canonicalTool: "machine_mouse", args: rawArgs };
  }
  if (DIRECT_MOUSE_VERBS.has(stripped)) {
    const map = new Map<string, string>([
      ["mouse_move", "move"],
      ["move_mouse", "move"],
      ["pointer_move", "move"],
      ["mouse_click", "click"],
      ["pointer_click", "click"],
      ["gui_click", "click"],
      ["mouse_double_click", "double_click"],
      ["pointer_double_click", "double_click"],
      ["mouse_drag", "drag"],
      ["pointer_drag", "drag"],
      ["mouse_scroll", "scroll"],
      ["pointer_scroll", "scroll"],
      ["wheel", "scroll"],
      ["mouse_down", "hold_mouse"],
      ["pointer_down", "hold_mouse"],
      ["mouse_up", "release_mouse"],
      ["pointer_up", "release_mouse"],
    ]);
    return { canonicalTool: "machine_mouse", args: { ...rawArgs, action: map.get(stripped) ?? stripped } };
  }

  if (lower === "machine_keyboard" || stripped === "keyboard") {
    return { canonicalTool: "machine_keyboard", args: rawArgs };
  }
  if (DIRECT_KEYBOARD_VERBS.has(stripped)) {
    const map = new Map<string, string>([
      ["keyboard_type", "type_text"],
      ["key_type", "type_text"],
      ["key_press", "press_key"],
      ["hotkey", "press_key"],
      ["shortcut", "press_key"],
      ["key_down", "hold_key"],
      ["key_up", "release_key"],
    ]);
    return { canonicalTool: "machine_keyboard", args: { ...rawArgs, action: map.get(stripped) ?? stripped } };
  }

  if (stripped === "release_all" || stripped === "release_inputs" || stripped === "clear_held") {
    return { canonicalTool: "machine_keyboard", args: { ...rawArgs, action: "release_all" } };
  }

  if (lower === "machine_act" || stripped === "act") {
    const actRaw = typeof rawArgs["action"] === "string" ? rawArgs["action"] : typeof rawArgs["kind"] === "string" ? rawArgs["kind"] : "";
    const actLow = actRaw.trim().toLowerCase();
    if (actLow.startsWith("ax_")) {
      return { canonicalTool: "machine_ax", args: { ...rawArgs, action: actLow } };
    }
    if (actLow === "type_text" || actLow === "press_key" || actLow === "hold_key" || actLow === "release_key") {
      return { canonicalTool: "machine_keyboard", args: { ...rawArgs, action: actLow } };
    }
    if (actLow) {
      return { canonicalTool: "machine_mouse", args: { ...rawArgs, action: actLow } };
    }
    return { canonicalTool: "machine_mouse", args: rawArgs };
  }

  if (lower === "machine_windows" || stripped === "windows" || stripped === "window") {
    return { canonicalTool: "machine_windows", args: rawArgs };
  }
  if (DIRECT_WINDOW_VERBS.has(stripped)) {
    const map = new Map<string, string>([
      ["windows_list", "list_windows"],
      ["window_list", "list_windows"],
      ["activate_window", "focus_window"],
      ["resize_window", "move_resize_window"],
      ["move_window", "move_resize_window"],
      ["set_window_state", "window_state"],
      ["launch_app", "open_app"],
      ["open_target", "open_app"],
      ["open_url", "open_url"],
    ]);
    return { canonicalTool: "machine_windows", args: { ...rawArgs, action: map.get(stripped) ?? stripped } };
  }

  if (lower === "machine_clipboard" || stripped === "clipboard") {
    return { canonicalTool: "machine_clipboard", args: rawArgs };
  }
  if (stripped === "clipboard_read" || stripped === "clipboard_write") {
    return {
      canonicalTool: "machine_clipboard",
      args: { ...rawArgs, action: stripped === "clipboard_read" ? "read" : "write" },
    };
  }

  if (lower === "machine_process" || stripped === "process" || stripped === "processes") {
    return { canonicalTool: "machine_process", args: rawArgs };
  }
  if (stripped === "process_list" || stripped === "process_inspect" || stripped === "process_signal") {
    return {
      canonicalTool: "machine_process",
      args: { ...rawArgs, action: stripped.slice("process_".length) },
    };
  }

  if (lower === "machine_system_info" || lower === "machine_system" || stripped === "system" || stripped === "system_info") {
    return {
      canonicalTool: "machine_system_info",
      args:
        hasOwn(rawArgs, "action") && rawArgs["action"] !== undefined
          ? rawArgs
          : { ...rawArgs, action: "system_info" },
    };
  }
  if (stripped === "env_info") {
    return { canonicalTool: "machine_system_info", args: { ...rawArgs, action: "env_info" } };
  }

  if (lower === "machine_wait_for" || lower === "machine_wait" || stripped === "wait_for" || stripped === "wait") {
    return { canonicalTool: "machine_wait_for", args: rawArgs };
  }

  if (lower === "machine_batch" || stripped === "batch") {
    return { canonicalTool: "machine_batch", args: rawArgs };
  }

  if (lower === "machine_emergency_stop" || stripped === "emergency_stop") {
    return { canonicalTool: "machine_emergency_stop", args: rawArgs };
  }

  if (lower === "machine_terminal_exec" || stripped === "terminal_exec" || stripped === "shell_exec" || stripped === "exec") {
    return { canonicalTool: "machine_terminal_exec", args: rawArgs };
  }
  if (lower === "machine_terminal_session" || stripped === "terminal_session" || stripped === "pty_session" || stripped === "shell_session") {
    return { canonicalTool: "machine_terminal_session", args: rawArgs };
  }
  if (lower === "machine_terminal" || stripped === "terminal") {
    if (typeof rawArgs["action"] === "string" && rawArgs["action"].trim().toLowerCase() !== "exec" && rawArgs["action"].trim().toLowerCase() !== "run") {
      return { canonicalTool: "machine_terminal_session", args: rawArgs };
    }
    return { canonicalTool: "machine_terminal_exec", args: rawArgs };
  }

  if (lower === "machine_fs_ops" || stripped === "fs_ops" || stripped === "filesystem" || stripped === "fs") {
    return { canonicalTool: "machine_fs_ops", args: rawArgs };
  }

  return null;
}

export const resolveMachineToolAlias = resolveToolAlias;

// =====================================================================================================================
// Policy Pre-Check
// =====================================================================================================================

function checkToolPolicy(
  canonicalTool: string,
  args: Record<string, unknown>,
  policy: MachinePolicy | undefined,
): MachineToolResult | null {
  if (!policy) return null;

  const actRaw = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  const opRaw = typeof args["op"] === "string" ? args["op"].trim().toLowerCase() : "";
  const isReleaseAll =
    (canonicalTool === "machine_mouse" || canonicalTool === "machine_keyboard") && actRaw === "release_all";

  if (policy.mode === "pure-inference" && canonicalTool !== "machine_emergency_stop" && !isReleaseAll) {
    return policyError("policy_denied", `Tool ${canonicalTool} is blocked under pure-inference policy`);
  }

  const isReadOnly = policy.readOnly === true || policy.mode === "read-only";
  if (isReadOnly && !isReleaseAll) {
    let mutating = false;
    if (canonicalTool === "machine_mouse" || canonicalTool === "machine_keyboard" || canonicalTool === "machine_batch" || canonicalTool === "machine_terminal_exec") {
      mutating = true;
    } else if (canonicalTool === "machine_ax") {
      if (actRaw === "") {
        mutating =
          args["text"] !== undefined ||
          args["ref"] !== undefined ||
          args["elementRef"] !== undefined ||
          args["targetRef"] !== undefined ||
          args["id"] !== undefined ||
          args["elementId"] !== undefined ||
          args["label"] !== undefined ||
          args["targetName"] !== undefined ||
          args["elementName"] !== undefined ||
          args["target"] !== undefined;
      } else {
        mutating = actRaw !== "ax_query" && actRaw !== "query" && actRaw !== "inspect" && actRaw !== "list";
      }
    } else if (canonicalTool === "machine_windows") {
      mutating = actRaw !== "list_windows" && actRaw !== "list" && actRaw !== "";
    } else if (canonicalTool === "machine_clipboard") {
      mutating = actRaw === "write" || actRaw === "clipboard_write" || actRaw === "set";
    } else if (canonicalTool === "machine_process") {
      mutating = actRaw === "signal" || actRaw === "process_signal" || actRaw === "kill";
    } else if (canonicalTool === "machine_terminal_session") {
      mutating = actRaw !== "list" && actRaw !== "read";
    } else if (canonicalTool === "machine_fs_ops") {
      const fsAct = (actRaw || opRaw || String(args["operation"] ?? "")).trim().toLowerCase() as FsOpAction;
      mutating = !READ_ONLY_FS_ACTIONS.has(fsAct);
    } else if (canonicalTool === "machine_emergency_stop") {
      mutating = actRaw === "reset" || actRaw === "clear";
    }
    if (mutating) {
      return policyError("policy_read_only", `Mutating operation on ${canonicalTool} is blocked under read-only policy`);
    }
  }

  if (policy.allowShell === false && (canonicalTool === "machine_terminal_exec" || canonicalTool === "machine_terminal_session")) {
    return policyError("policy_denied", `Shell tool ${canonicalTool} is disabled by policy.allowShell=false`);
  }

  if (policy.allowProcessSignal === false && canonicalTool === "machine_process" && (actRaw === "signal" || actRaw === "process_signal" || actRaw === "kill")) {
    return policyError("policy_denied", "Process signaling is disabled by policy.allowProcessSignal=false");
  }

  if ((policy.disableWeb === true || policy.disableNetwork === true) && canonicalTool === "machine_windows") {
    const winAct = WINDOWS_ACTION_MAP.get(actRaw);
    if (winAct === "open_app" || winAct === "open_url") {
      const kindStr = typeof args["kind"] === "string" ? args["kind"].trim().toLowerCase() : "";
      const hasUrlTarget = OPEN_TARGET_KEYS.some((k) => {
        const v = args[k];
        return typeof v === "string" && /^(?:https?|ftp|file):\/\/|^mailto:/i.test(v.trim());
      });
      if (winAct === "open_url" || kindStr === "url" || hasUrlTarget) {
        return policyError("policy_denied", "Opening URLs is disabled by policy (disableWeb/disableNetwork)");
      }
    }
  }

  if (policy.allowGui === false) {
    const guiTools = new Set([
      "machine_observe",
      "machine_inspect",
      "machine_list_displays",
      "machine_ax",
      "machine_mouse",
      "machine_keyboard",
      "machine_windows",
      "machine_clipboard",
      "machine_batch",
    ]);
    if (guiTools.has(canonicalTool) && !isReleaseAll) {
      return policyError("policy_denied", `GUI tool ${canonicalTool} is disabled by policy.allowGui=false`);
    }
    if (canonicalTool === "machine_wait_for") {
      const predObj = isPlainRecord(args["predicate"]) ? args["predicate"] : args;
      const kind = typeof predObj["kind"] === "string" ? predObj["kind"].trim().toLowerCase() : "";
      if (kind !== "process_exit" && kind !== "process") {
        return policyError("policy_denied", `GUI wait_for(${kind}) is disabled by policy.allowGui=false`);
      }
    }
  }

  return null;
}

// =====================================================================================================================
// Main Unified Executor
// =====================================================================================================================

export async function executeMachineTool(
  service: MachineControlService,
  name: string,
  args: unknown,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const effectiveArgs = args === undefined ? {} : args;
  if (!isPlainRecord(effectiveArgs)) {
    return invalidArgs("Tool arguments must be a JSON object");
  }
  const depthCheck = checkMaxDepth(effectiveArgs, 20);
  if (!depthCheck.ok) {
    return invalidArgs(depthCheck.reason);
  }

  const resolved = resolveToolAlias(name, effectiveArgs);
  if (!resolved) {
    return {
      ok: false,
      data: {},
      error: {
        code: "unknown_tool",
        message: `Unknown machine tool: ${name}`,
        retryable: false,
      },
    };
  }

  const { canonicalTool, args: normArgs } = resolved;
  const polErr = checkToolPolicy(canonicalTool, normArgs, ctx?.policy);
  if (polErr) return polErr;

  switch (canonicalTool) {
    case "machine_observe":
      return execObserve(service, normArgs, ctx);
    case "machine_inspect":
      return execInspect(service, normArgs, ctx);
    case "machine_list_displays":
      return service.listDisplays(ctx);
    case "machine_ax":
      return execAx(service, normArgs, ctx);
    case "machine_mouse":
      return execMouse(service, normArgs, ctx);
    case "machine_keyboard":
      return execKeyboard(service, normArgs, ctx);
    case "machine_windows":
      return execWindows(service, normArgs, ctx);
    case "machine_clipboard":
      return execClipboard(service, normArgs, ctx);
    case "machine_process":
      return execProcess(service, normArgs, ctx);
    case "machine_system_info":
      return execSystemInfo(service, normArgs, ctx);
    case "machine_wait_for":
      return execWaitFor(service, normArgs, ctx);
    case "machine_batch":
      return execBatch(service, normArgs, ctx);
    case "machine_emergency_stop":
      return execEmergencyStop(service, normArgs, ctx);
    case "machine_terminal_exec":
      return execTerminalExec(service, normArgs, ctx);
    case "machine_terminal_session":
      return execTerminalSession(service, normArgs, ctx);
    case "machine_fs_ops":
      return execFsOps(service, normArgs, ctx);
    default:
      return {
        ok: false,
        data: {},
        error: { code: "unknown_tool", message: `Unknown machine tool: ${name}`, retryable: false },
      };
  }
}

async function execObserve(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const axFirst = args["axFirst"] === true;
  const includeScreenshot =
    args["includeScreenshot"] !== undefined
      ? Boolean(args["includeScreenshot"])
      : args["includeImage"] !== undefined
        ? Boolean(args["includeImage"])
        : !axFirst;

  const diffFlag = args["diffAgainstPrev"] !== undefined ? args["diffAgainstPrev"] : args["diff"];
  if (diffFlag !== undefined && typeof diffFlag !== "boolean") {
    return invalidArgs("diff/diffAgainstPrev must be a boolean");
  }
  const diffCrop = args["diffCrop"] === true;
  const omitUnchangedImage = args["omitUnchangedImage"] === true;
  const forceImage =
    args["forceImage"] !== undefined ? Boolean(args["forceImage"]) : !(diffCrop || omitUnchangedImage);

  let region: Rect | undefined;
  if (args["region"] !== undefined) {
    const r = parseRectObj(args["region"], "region");
    if (!r.ok) return r.res;
    region = r.value;
  }

  const cs = parseCoordSpace(args["coordSpace"]);
  if (!cs.ok) return cs.res;

  const quality = parseOptionalFiniteNumber(args["quality"], "quality");
  if (!quality.ok) return quality.res;
  const maxWidth = parseOptionalFiniteNumber(args["maxWidth"], "maxWidth");
  if (!maxWidth.ok) return maxWidth.res;
  const pid = parseOptionalFiniteNumber(args["pid"], "pid");
  if (!pid.ok) return pid.res;

  const formatRaw = args["format"];
  let format: ObserveOptions["format"];
  if (formatRaw !== undefined) {
    if (formatRaw !== "png" && formatRaw !== "jpeg" && formatRaw !== "raw") {
      return invalidArgs(`Invalid observe format "${String(formatRaw)}"`);
    }
    format = formatRaw;
  }

  const opts: ObserveOptions = {
    includeScreenshot,
    forceImage,
    ...(omitUnchangedImage ? { omitUnchangedImage: true } : {}),
    ...(args["axFirst"] !== undefined ? { axFirst } : {}),
    ...(args["skipAx"] !== undefined ? { skipAx: Boolean(args["skipAx"]) } : {}),
    ...(diffFlag !== undefined ? { diffAgainstPrev: diffFlag } : {}),
    ...(args["som"] !== undefined ? { som: Boolean(args["som"]) } : {}),
    ...(args["cursor"] !== undefined ? { cursor: Boolean(args["cursor"]) } : {}),
    ...(typeof args["displayId"] === "string" ? { displayId: args["displayId"] } : {}),
    ...(typeof args["windowId"] === "string" ? { windowId: args["windowId"] } : {}),
    ...(pid.value !== undefined ? { pid: pid.value } : {}),
    ...(region ? { region } : {}),
    ...(cs.value ? { coordSpace: cs.value } : {}),
    ...(format ? { format } : {}),
    ...(quality.value !== undefined ? { quality: quality.value } : {}),
    ...(maxWidth.value !== undefined ? { maxWidth: maxWidth.value } : {}),
    ...(args["includeImage"] !== undefined ? { includeImage: Boolean(args["includeImage"]) } : {}),
  };

  return service.observe(opts, ctx);
}

async function execInspect(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  let x: number;
  let y: number;
  let w: number;
  let h: number;

  if (args["region"] !== undefined) {
    const r = parseRectObj(args["region"], "region");
    if (!r.ok) return r.res;
    x = r.value.x;
    y = r.value.y;
    w = r.value.width;
    h = r.value.height;
  } else {
    const px = parseFiniteNumber(args["x"], "x");
    if (!px.ok) return px.res;
    const py = parseFiniteNumber(args["y"], "y");
    if (!py.ok) return py.res;
    const pw = parseFiniteNumber(args["width"] ?? args["w"], "width");
    if (!pw.ok) return pw.res;
    const ph = parseFiniteNumber(args["height"] ?? args["h"], "height");
    if (!ph.ok) return ph.res;
    if (pw.value <= 0 || ph.value <= 0) {
      return invalidArgs("inspect width and height must be positive");
    }
    x = px.value;
    y = py.value;
    w = pw.value;
    h = ph.value;
  }

  const cs = parseCoordSpace(args["coordSpace"]);
  if (!cs.ok) return cs.res;
  const maxScale = parseOptionalFiniteNumber(args["maxScale"], "maxScale");
  if (!maxScale.ok) return maxScale.res;
  const maxEdgePx = parseOptionalFiniteNumber(args["maxEdgePx"], "maxEdgePx");
  if (!maxEdgePx.ok) return maxEdgePx.res;

  const interpolationRaw = args["interpolation"];
  if (interpolationRaw !== undefined && interpolationRaw !== "bilinear" && interpolationRaw !== "nearest") {
    return invalidArgs(`Invalid interpolation "${String(interpolationRaw)}"`);
  }

  const res = await service.inspect(
    x,
    y,
    w,
    h,
    {
      ...(typeof args["displayId"] === "string" ? { displayId: args["displayId"] } : {}),
      ...(cs.value ? { coordSpace: cs.value } : {}),
      ...(maxScale.value !== undefined ? { maxScale: maxScale.value } : {}),
      ...(maxEdgePx.value !== undefined ? { maxEdgePx: maxEdgePx.value } : {}),
      ...(interpolationRaw ? { interpolation: interpolationRaw } : {}),
      ...(args["fresh"] !== undefined ? { fresh: Boolean(args["fresh"]) } : {}),
    },
    ctx,
  );

  if (res.ok && res.data["cropRect"]) {
    res.data["region"] = res.data["cropRect"];
  }
  return res;
}

const AX_ACTION_MAP = new Map<string, "ax_query" | "ax_press" | "ax_type" | "ax_focus">([
  ["ax_query", "ax_query"],
  ["query", "ax_query"],
  ["inspect", "ax_query"],
  ["list", "ax_query"],
  ["ax_press", "ax_press"],
  ["press", "ax_press"],
  ["click", "ax_press"],
  ["activate", "ax_press"],
  ["ax_type", "ax_type"],
  ["type", "ax_type"],
  ["set_value", "ax_type"],
  ["input", "ax_type"],
  ["ax_focus", "ax_focus"],
  ["focus", "ax_focus"],
]);

async function execAx(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  if (args["action"] !== undefined && typeof args["action"] !== "string") {
    return invalidArgs(`Invalid machine_ax action "${String(args["action"])}"`);
  }
  let actionRaw = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  if (!actionRaw) {
    if (args["text"] !== undefined && (args["ref"] !== undefined || args["label"] !== undefined || args["target"] !== undefined)) {
      actionRaw = "ax_type";
    } else if (args["ref"] !== undefined || args["label"] !== undefined || args["target"] !== undefined) {
      actionRaw = "ax_press";
    } else {
      actionRaw = "ax_query";
    }
  }

  const action = AX_ACTION_MAP.get(actionRaw);
  if (!action) {
    return invalidArgs(`Invalid machine_ax action "${actionRaw}"`);
  }

  if (action === "ax_query") {
    const pid = parseOptionalFiniteNumber(args["pid"], "pid");
    if (!pid.ok) return pid.res;
    const maxElements = parseOptionalFiniteNumber(args["maxElements"], "maxElements");
    if (!maxElements.ok) return maxElements.res;
    const limit = parseOptionalFiniteNumber(args["limit"], "limit");
    if (!limit.ok) return limit.res;

    const prevTableId =
      typeof args["prevTableId"] === "string"
        ? args["prevTableId"]
        : typeof args["tableId"] === "string"
          ? args["tableId"]
          : undefined;

    return service.axQuery(
      {
        ...(typeof args["windowId"] === "string" ? { windowId: args["windowId"] } : {}),
        ...(pid.value !== undefined ? { pid: pid.value } : {}),
        ...(typeof args["role"] === "string" ? { role: args["role"] } : {}),
        ...(typeof args["name"] === "string" ? { name: args["name"] } : {}),
        ...(typeof args["query"] === "string" ? { query: args["query"] } : {}),
        ...(typeof args["regex"] === "string" ? { regex: args["regex"] } : {}),
        ...(args["actionableOnly"] !== undefined ? { actionableOnly: Boolean(args["actionableOnly"]) } : {}),
        ...(args["enabledOnly"] !== undefined ? { enabledOnly: Boolean(args["enabledOnly"]) } : {}),
        ...(args["focusedOnly"] !== undefined ? { focusedOnly: Boolean(args["focusedOnly"]) } : {}),
        ...(maxElements.value !== undefined ? { maxElements: maxElements.value } : {}),
        ...(limit.value !== undefined ? { limit: limit.value } : {}),
        ...(prevTableId ? { prevTableId } : {}),
        ...(typeof args["prevHash"] === "string" ? { prevHash: args["prevHash"] } : {}),
        ...(args["includeStatic"] !== undefined ? { includeStatic: Boolean(args["includeStatic"]) } : {}),
      },
      ctx,
    );
  }

  const rawRef = args["ref"] ?? args["elementRef"] ?? args["targetRef"] ?? args["id"] ?? args["elementId"];
  const labelCandidate =
    args["label"] ?? args["targetName"] ?? args["elementName"] ?? args["name"] ?? args["target"];
  let tableId = typeof args["tableId"] === "string" ? args["tableId"] : undefined;
  let refNum: number;

  if (rawRef !== undefined) {
    const parsedRef = parseAxRef(rawRef);
    if (!parsedRef.ok) return parsedRef.res;
    refNum = parsedRef.value;
  } else if (typeof labelCandidate === "string" && labelCandidate.trim()) {
    const safetyPre = await service.evaluateSafety({
      tool: "machine_ax",
      action,
      tier: "ax",
      label: labelCandidate,
      args,
      ctx,
    });
    if (safetyPre.blocked) {
      return {
        ok: false,
        data: {},
        error: { code: "safety_denied", message: safetyPre.reason, retryable: false },
      };
    }
    const q = await service.axQuery({ name: labelCandidate.trim() }, ctx);
    if (!q.ok) return q;
    const els = Array.isArray(q.data["elements"])
      ? (q.data["elements"] as Array<{ ref?: number; name?: string; actionable?: boolean }>)
      : [];
    const needle = labelCandidate.trim().toLowerCase();
    const first =
      els.find((e) => typeof e.name === "string" && e.name.trim().toLowerCase() === needle && e.actionable !== false) ??
      els.find((e) => typeof e.name === "string" && e.name.trim().toLowerCase() === needle) ??
      els.find((e) => e.actionable !== false) ??
      els[0];
    if (!first || typeof first.ref !== "number") {
      return {
        ok: false,
        data: { label: labelCandidate },
        error: { code: "target_not_found", message: `No AX element matched label "${labelCandidate}"`, retryable: false },
      };
    }
    refNum = first.ref;
    if (!tableId && typeof q.data["tableId"] === "string") {
      tableId = q.data["tableId"];
    }
  } else {
    return invalidArgs(`${action} requires ref (e.g. 3 or '#3') or target label`);
  }

  const targetBind = isPlainRecord(args["targetBind"]) ? (args["targetBind"] as unknown as ProcessBind) : undefined;

  if (action === "ax_type") {
    const textVal = parseRequiredString(args["text"], "text", true);
    if (!textVal.ok) return textVal.res;
    const guiAction: GuiAction = {
      kind: "ax_type",
      ref: refNum,
      text: textVal.value,
      ...(tableId ? { tableId } : {}),
      ...(args["clearFirst"] !== undefined ? { clearFirst: Boolean(args["clearFirst"]) } : {}),
      ...(args["submit"] !== undefined ? { submit: Boolean(args["submit"]) } : {}),
    };
    return service.executeGuiAction(guiAction, targetBind ? { targetBind } : {}, ctx);
  }

  const guiAction: GuiAction =
    action === "ax_press"
      ? { kind: "ax_press", ref: refNum, ...(tableId ? { tableId } : {}) }
      : { kind: "ax_focus", ref: refNum, ...(tableId ? { tableId } : {}) };
  return service.executeGuiAction(guiAction, targetBind ? { targetBind } : {}, ctx);
}

const MOUSE_ACTION_MAP = new Map<string, string>([
  ["click", "click"],
  ["double_click", "double_click"],
  ["move", "move"],
  ["drag", "drag"],
  ["scroll", "scroll"],
  ["wheel", "scroll"],
  ["hold_mouse", "hold_mouse"],
  ["hold", "hold_mouse"],
  ["down", "hold_mouse"],
  ["mouse_down", "hold_mouse"],
  ["release_mouse", "release_mouse"],
  ["release", "release_mouse"],
  ["up", "release_mouse"],
  ["mouse_up", "release_mouse"],
  ["release_all", "release_all"],
]);

async function execMouse(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const rawAction = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  const action = MOUSE_ACTION_MAP.get(rawAction);
  if (!action) {
    return invalidArgs(`Invalid machine_mouse action "${String(args["action"])}"`);
  }

  if (action === "release_all") {
    return service.releaseAll(undefined, ctx);
  }

  const cs = parseCoordSpace(args["coordSpace"]);
  if (!cs.ok) return cs.res;
  const displayId = typeof args["displayId"] === "string" ? args["displayId"] : undefined;
  const btn = parseMouseButton(args["button"]);
  if (!btn.ok) return btn.res;
  const targetBind = isPlainRecord(args["targetBind"]) ? (args["targetBind"] as unknown as ProcessBind) : undefined;
  const execOpts = targetBind ? { targetBind } : {};

  if (action === "move") {
    const px = parseFiniteNumber(args["x"], "x");
    if (!px.ok) return px.res;
    const py = parseFiniteNumber(args["y"], "y");
    if (!py.ok) return py.res;
    const guiAction: GuiAction = {
      kind: "move",
      x: px.value,
      y: py.value,
      ...(cs.value ? { coordSpace: cs.value } : {}),
      ...(displayId ? { displayId } : {}),
    };
    const res = await service.executeGuiAction(guiAction, execOpts, ctx);
    if (res.ok) {
      const pt = await resolvePixelCoords(service, px.value, py.value, cs.value, displayId);
      res.data["x"] = pt.x;
      res.data["y"] = pt.y;
      res.data["pixelX"] = pt.x;
      res.data["pixelY"] = pt.y;
    }
    return res;
  }

  if (action === "click" || action === "double_click" || action === "hold_mouse" || action === "release_mouse") {
    const px = parseOptionalFiniteNumber(args["x"], "x");
    if (!px.ok) return px.res;
    const py = parseOptionalFiniteNumber(args["y"], "y");
    if (!py.ok) return py.res;
    if ((px.value !== undefined) !== (py.value !== undefined)) {
      return invalidArgs("x and y must both be provided when specifying pointer coordinates");
    }

    let count: 1 | 2 | 3 | undefined;
    if (args["count"] !== undefined) {
      const c = parseFiniteNumber(args["count"], "count");
      if (!c.ok) return c.res;
      if (c.value !== 1 && c.value !== 2 && c.value !== 3) {
        return invalidArgs("click count must be 1, 2, or 3");
      }
      count = c.value;
    }

    let modifiers: string[] | undefined;
    if (args["modifiers"] !== undefined) {
      if (!Array.isArray(args["modifiers"]) || args["modifiers"].some((m) => typeof m !== "string")) {
        return invalidArgs("modifiers must be an array of strings");
      }
      modifiers = args["modifiers"] as string[];
    }

    const guiAction: GuiAction =
      action === "click"
        ? {
            kind: "click",
            ...(px.value !== undefined ? { x: px.value, y: py.value } : {}),
            ...(cs.value ? { coordSpace: cs.value } : {}),
            ...(displayId ? { displayId } : {}),
            ...(btn.value ? { button: btn.value } : {}),
            ...(count ? { count } : {}),
            ...(modifiers ? { modifiers } : {}),
          }
        : action === "double_click"
          ? {
              kind: "double_click",
              ...(px.value !== undefined ? { x: px.value, y: py.value } : {}),
              ...(cs.value ? { coordSpace: cs.value } : {}),
              ...(displayId ? { displayId } : {}),
              ...(btn.value ? { button: btn.value } : {}),
            }
          : action === "hold_mouse"
            ? {
                kind: "hold_mouse",
                ...(px.value !== undefined ? { x: px.value, y: py.value } : {}),
                ...(cs.value ? { coordSpace: cs.value } : {}),
                ...(displayId ? { displayId } : {}),
                ...(btn.value ? { button: btn.value } : {}),
              }
            : {
                kind: "release_mouse",
                ...(px.value !== undefined ? { x: px.value, y: py.value } : {}),
                ...(cs.value ? { coordSpace: cs.value } : {}),
                ...(displayId ? { displayId } : {}),
                ...(btn.value ? { button: btn.value } : {}),
              };

    const res = await service.executeGuiAction(guiAction, execOpts, ctx);
    if (res.ok && px.value !== undefined && py.value !== undefined) {
      const pt = await resolvePixelCoords(service, px.value, py.value, cs.value, displayId);
      res.data["x"] = pt.x;
      res.data["y"] = pt.y;
      res.data["pixelX"] = pt.x;
      res.data["pixelY"] = pt.y;
    }
    return res;
  }

  if (action === "drag") {
    const fromObj = isPlainRecord(args["from"]) ? args["from"] : null;
    const toObj = isPlainRecord(args["to"]) ? args["to"] : null;
    const fx = parseFiniteNumber(args["fromX"] ?? fromObj?.["x"], "fromX");
    if (!fx.ok) return fx.res;
    const fy = parseFiniteNumber(args["fromY"] ?? fromObj?.["y"], "fromY");
    if (!fy.ok) return fy.res;
    const tx = parseFiniteNumber(args["toX"] ?? toObj?.["x"], "toX");
    if (!tx.ok) return tx.res;
    const ty = parseFiniteNumber(args["toY"] ?? toObj?.["y"], "toY");
    if (!ty.ok) return ty.res;
    const durationMs = parseOptionalFiniteNumber(args["durationMs"], "durationMs");
    if (!durationMs.ok) return durationMs.res;
    const steps = parseOptionalFiniteNumber(args["steps"], "steps");
    if (!steps.ok) return steps.res;

    const guiAction: GuiAction = {
      kind: "drag",
      fromX: fx.value,
      fromY: fy.value,
      toX: tx.value,
      toY: ty.value,
      ...(cs.value ? { coordSpace: cs.value } : {}),
      ...(displayId ? { displayId } : {}),
      ...(btn.value ? { button: btn.value } : {}),
      ...(durationMs.value !== undefined ? { durationMs: durationMs.value } : {}),
      ...(steps.value !== undefined ? { steps: steps.value } : {}),
    };
    const res = await service.executeGuiAction(guiAction, execOpts, ctx);
    if (res.ok) {
      const fromPt = await resolvePixelCoords(service, fx.value, fy.value, cs.value, displayId);
      const toPt = await resolvePixelCoords(service, tx.value, ty.value, cs.value, displayId);
      res.data["x"] = toPt.x;
      res.data["y"] = toPt.y;
      res.data["pixelX"] = toPt.x;
      res.data["pixelY"] = toPt.y;
      res.data["fromPixel"] = fromPt;
      res.data["toPixel"] = toPt;
    }
    return res;
  }

  // scroll
  const px = parseOptionalFiniteNumber(args["x"], "x");
  if (!px.ok) return px.res;
  const py = parseOptionalFiniteNumber(args["y"], "y");
  if (!py.ok) return py.res;
  const dx = parseOptionalFiniteNumber(args["dx"], "dx");
  if (!dx.ok) return dx.res;
  const dy = parseOptionalFiniteNumber(args["dy"], "dy");
  if (!dy.ok) return dy.res;
  const clicks = parseOptionalFiniteNumber(args["clicks"], "clicks");
  if (!clicks.ok) return clicks.res;
  const amount = parseOptionalFiniteNumber(args["amount"], "amount");
  if (!amount.ok) return amount.res;

  let resolvedDx = dx.value;
  let resolvedDy = dy.value;
  if (resolvedDx === undefined && resolvedDy === undefined && typeof args["direction"] === "string") {
    const dir = args["direction"].trim().toLowerCase();
    const mag = amount.value ?? clicks.value ?? 3;
    if (dir === "up") resolvedDy = -Math.abs(mag);
    else if (dir === "down") resolvedDy = Math.abs(mag);
    else if (dir === "left") resolvedDx = -Math.abs(mag);
    else if (dir === "right") resolvedDx = Math.abs(mag);
  }

  const guiAction: GuiAction = {
    kind: "scroll",
    ...(px.value !== undefined && py.value !== undefined ? { x: px.value, y: py.value } : {}),
    ...(cs.value ? { coordSpace: cs.value } : {}),
    ...(displayId ? { displayId } : {}),
    ...(resolvedDx !== undefined ? { dx: resolvedDx } : {}),
    ...(resolvedDy !== undefined ? { dy: resolvedDy } : {}),
    ...(clicks.value !== undefined ? { clicks: clicks.value } : {}),
  };
  const res = await service.executeGuiAction(guiAction, execOpts, ctx);
  if (res.ok && px.value !== undefined && py.value !== undefined) {
    const pt = await resolvePixelCoords(service, px.value, py.value, cs.value, displayId);
    res.data["x"] = pt.x;
    res.data["y"] = pt.y;
    res.data["pixelX"] = pt.x;
    res.data["pixelY"] = pt.y;
  }
  return res;
}

const KEYBOARD_ACTION_MAP = new Map<string, string>([
  ["type_text", "type_text"],
  ["type", "type_text"],
  ["text", "type_text"],
  ["press_key", "press_key"],
  ["press", "press_key"],
  ["chord", "press_key"],
  ["hotkey", "press_key"],
  ["hold_key", "hold_key"],
  ["hold", "hold_key"],
  ["key_down", "hold_key"],
  ["release_key", "release_key"],
  ["release", "release_key"],
  ["key_up", "release_key"],
  ["release_all", "release_all"],
]);

async function execKeyboard(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const rawAction = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  const action = KEYBOARD_ACTION_MAP.get(rawAction);
  if (!action) {
    return invalidArgs(`Invalid machine_keyboard action "${String(args["action"])}"`);
  }

  if (action === "release_all") {
    return service.releaseAll(undefined, ctx);
  }

  const targetBind = isPlainRecord(args["targetBind"]) ? (args["targetBind"] as unknown as ProcessBind) : undefined;
  const execOpts = targetBind ? { targetBind } : {};

  if (action === "type_text") {
    const textVal = parseRequiredString(args["text"], "text", true);
    if (!textVal.ok) return textVal.res;
    if (textVal.value.length > MAX_TYPE_TEXT_CHARS) {
      return invalidArgs(
        `type_text input length (${textVal.value.length}) exceeds maximum length of ${MAX_TYPE_TEXT_CHARS} characters`,
      );
    }
    const guiAction: GuiAction = {
      kind: "type_text",
      text: textVal.value,
      ...(args["pasteFastPath"] !== undefined ? { pasteFastPath: Boolean(args["pasteFastPath"]) } : {}),
      ...(args["clearFirst"] !== undefined ? { clearFirst: Boolean(args["clearFirst"]) } : {}),
      ...(args["submit"] !== undefined ? { submit: Boolean(args["submit"]) } : {}),
    };
    return service.executeGuiAction(guiAction, execOpts, ctx);
  }

  if (action === "press_key") {
    const chord = normalizeKeyChord(args["key"], args["keys"], args["modifiers"]);
    if (!chord.ok) return chord.res;
    const repeat = parseOptionalFiniteNumber(args["repeat"], "repeat");
    if (!repeat.ok) return repeat.res;
    const guiAction: GuiAction = {
      kind: "press_key",
      key: chord.key,
      ...(chord.modifiers ? { modifiers: chord.modifiers } : {}),
      ...(repeat.value !== undefined ? { repeat: repeat.value } : {}),
    };
    return service.executeGuiAction(guiAction, execOpts, ctx);
  }

  const keyVal =
    args["key"] === " " ? { ok: true as const, value: " " } : parseRequiredString(args["key"], "key");
  if (!keyVal.ok) return keyVal.res;
  if (!isValidKeyToken(keyVal.value)) {
    return invalidArgs(`Unknown or unsupported key "${keyVal.value}"`);
  }
  const guiAction: GuiAction =
    action === "hold_key"
      ? { kind: "hold_key", key: keyVal.value }
      : { kind: "release_key", key: keyVal.value };
  return service.executeGuiAction(guiAction, execOpts, ctx);
}

async function resolveWindowIdIfNeeded(
  service: MachineControlService,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  if (typeof args["windowId"] === "string" && args["windowId"].trim()) {
    return args["windowId"].trim();
  }
  const title = typeof args["title"] === "string" ? args["title"].trim().toLowerCase() : "";
  const pid = typeof args["pid"] === "number" && Number.isFinite(args["pid"]) ? args["pid"] : undefined;
  if (!title && pid === undefined) return undefined;
  try {
    const wins = await service.getBackend().listWindows();
    const found = wins.find((w) => {
      if (pid !== undefined && w.pid !== pid) return false;
      if (title && !w.title.toLowerCase().includes(title)) return false;
      return true;
    });
    return found?.id;
  } catch {
    return undefined;
  }
}

const WINDOWS_ACTION_MAP = new Map<string, string>([
  ["list_windows", "list_windows"],
  ["list", "list_windows"],
  ["focus_window", "focus_window"],
  ["focus", "focus_window"],
  ["activate", "focus_window"],
  ["activate_window", "focus_window"],
  ["move_resize_window", "move_resize_window"],
  ["move_resize", "move_resize_window"],
  ["bounds", "move_resize_window"],
  ["resize", "move_resize_window"],
  ["resize_window", "move_resize_window"],
  ["move_window", "move_resize_window"],
  ["window_state", "window_state"],
  ["state", "window_state"],
  ["set_window_state", "window_state"],
  ["minimize", "minimize"],
  ["maximize", "maximize"],
  ["restore", "restore"],
  ["close", "close"],
  ["open_app", "open_app"],
  ["open", "open_app"],
  ["launch", "open_app"],
  ["open_target", "open_app"],
  ["open_url", "open_url"],
]);

const OPEN_TARGET_WITH_ARGS_KEYS = ["executable", "command", "cmd", "target", "app", "path", "url"] as const;

export function resolveOpenTargetCandidate(args: Record<string, unknown>): string | undefined {
  const keys =
    Array.isArray(args["args"]) && args["args"].length > 0 ? OPEN_TARGET_WITH_ARGS_KEYS : OPEN_TARGET_KEYS;
  let fallback: string | undefined;
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
    if (fallback === undefined && typeof val === "string") {
      fallback = val;
    }
  }
  return fallback;
}

const ASCII_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const URI_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const ALLOWED_OPEN_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function hasUriSchemeRequiringUrlValidation(target: string): boolean {
  return URI_SCHEME_PREFIX_RE.test(target) && !WINDOWS_DRIVE_PREFIX_RE.test(target);
}

export function isWindowsOpenAppAction(args: Record<string, unknown>): boolean {
  const act = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  return act === "open_app" || act === "open" || act === "launch" || act === "open_target" || act === "open_url";
}

export function validateOpenTargetArgs(
  args: Record<string, unknown>,
  forceUrlKind = false,
): { ok: true } | { ok: false; code: "invalid_arguments" | "safety_denied"; message: string } {
  const kind = typeof args["kind"] === "string" ? args["kind"].trim().toLowerCase() : undefined;
  const act = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  for (const key of OPEN_TARGET_KEYS) {
    const rawTarget = args[key];
    if (typeof rawTarget !== "string") {
      continue;
    }
    if (ASCII_CONTROL_CHARS_RE.test(rawTarget)) {
      return { ok: false, code: "invalid_arguments", message: "Invalid control characters in open_app target." };
    }
    const trimmed = rawTarget.trim();
    if (!trimmed) {
      continue;
    }
    if (kind === "url" || forceUrlKind || act === "open_url" || hasUriSchemeRequiringUrlValidation(trimmed)) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, code: "invalid_arguments", message: `Invalid URL "${trimmed}" for open_app.` };
      }
      if (!ALLOWED_OPEN_URL_PROTOCOLS.has(parsed.protocol)) {
        return {
          ok: false,
          code: "safety_denied",
          message: `Unsupported URL protocol "${parsed.protocol}" for open_app.`,
        };
      }
      if (parsed.protocol === "mailto:" && (/["'`\s]/.test(trimmed) || parsed.pathname.trim().length === 0)) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `Invalid mailto URL "${trimmed}" for open_app.`,
        };
      }
    }
  }
  return { ok: true };
}

async function execWindows(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  if (args["action"] !== undefined && typeof args["action"] !== "string") {
    return invalidArgs(`Invalid machine_windows action "${String(args["action"])}"`);
  }
  const rawAction = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "list_windows";
  const action = WINDOWS_ACTION_MAP.get(rawAction);
  if (!action) {
    return invalidArgs(`Invalid machine_windows action "${String(args["action"])}"`);
  }

  if (action === "list_windows") {
    return service.listWindows(ctx);
  }

  if (action === "focus_window") {
    const pid = parseOptionalFiniteNumber(args["pid"], "pid");
    if (!pid.ok) return pid.res;
    const windowId = typeof args["windowId"] === "string" ? args["windowId"] : undefined;
    const title = typeof args["title"] === "string" ? args["title"] : undefined;
    const appName = typeof args["appName"] === "string" ? args["appName"] : undefined;
    if (!windowId && !title && pid.value === undefined && !appName) {
      return invalidArgs("focus_window requires at least one of windowId, title, pid, or appName");
    }
    return service.focusWindow(
      {
        ...(windowId ? { windowId } : {}),
        ...(title ? { title } : {}),
        ...(pid.value !== undefined ? { pid: pid.value } : {}),
        ...(appName ? { appName } : {}),
      },
      ctx,
    );
  }

  if (action === "move_resize_window") {
    const windowId = await resolveWindowIdIfNeeded(service, args);
    if (!windowId) {
      return invalidArgs("move_resize_window requires windowId (or matching title/pid)");
    }
    const boundsObj = isPlainRecord(args["bounds"]) ? args["bounds"] : isPlainRecord(args["rect"]) ? args["rect"] : null;
    const x = parseOptionalFiniteNumber(args["x"] ?? boundsObj?.["x"], "x");
    if (!x.ok) return x.res;
    const y = parseOptionalFiniteNumber(args["y"] ?? boundsObj?.["y"], "y");
    if (!y.ok) return y.res;
    const width = parseOptionalFiniteNumber(args["width"] ?? boundsObj?.["width"], "width");
    if (!width.ok) return width.res;
    const height = parseOptionalFiniteNumber(args["height"] ?? boundsObj?.["height"], "height");
    if (!height.ok) return height.res;
    const cs = parseCoordSpace(args["coordSpace"]);
    if (!cs.ok) return cs.res;

    const cmd: Omit<Extract<WindowCommand, { op: "move_resize" }>, "op"> = {
      windowId,
      ...(x.value !== undefined ? { x: x.value } : {}),
      ...(y.value !== undefined ? { y: y.value } : {}),
      ...(width.value !== undefined ? { width: width.value } : {}),
      ...(height.value !== undefined ? { height: height.value } : {}),
      ...(cs.value ? { coordSpace: cs.value } : {}),
    };
    return service.moveResizeWindow(cmd, ctx);
  }

  if (action === "window_state" || action === "minimize" || action === "maximize" || action === "restore" || action === "close") {
    const windowId = await resolveWindowIdIfNeeded(service, args);
    if (!windowId) {
      return invalidArgs("window_state requires windowId (or matching title/pid)");
    }
    const stateRaw =
      action !== "window_state"
        ? action
        : typeof args["state"] === "string"
          ? args["state"].trim().toLowerCase()
          : "";
    if (stateRaw !== "minimize" && stateRaw !== "maximize" && stateRaw !== "restore" && stateRaw !== "close") {
      return invalidArgs(`Invalid window state "${stateRaw}"; expected minimize, maximize, restore, or close`);
    }
    return service.windowState(windowId, stateRaw, ctx);
  }

  // open_app / open_url
  const kindRaw = args["kind"];
  if (kindRaw !== undefined && kindRaw !== "app" && kindRaw !== "url" && kindRaw !== "auto") {
    return invalidArgs(`Invalid open_app kind "${String(kindRaw)}"`);
  }
  const openTargetCheck = validateOpenTargetArgs(args, action === "open_url");
  if (!openTargetCheck.ok) {
    return openTargetCheck.code === "safety_denied"
      ? {
          ok: false,
          data: {},
          error: {
            code: "safety_denied",
            message: openTargetCheck.message,
            retryable: false,
          },
        }
      : invalidArgs(openTargetCheck.message);
  }
  const targetCandidate = resolveOpenTargetCandidate(args);
  const target = parseRequiredString(targetCandidate, "target");
  if (!target.ok) return target.res;
  let appArgs: string[] | undefined;
  if (args["args"] !== undefined) {
    if (!Array.isArray(args["args"]) || args["args"].some((a) => typeof a !== "string")) {
      return invalidArgs("open_app args must be an array of strings");
    }
    appArgs = args["args"] as string[];
  }
  const effectiveKind = kindRaw ?? (action === "open_url" ? "url" : undefined);
  return service.openTarget(
    target.value,
    {
      ...(effectiveKind ? { kind: effectiveKind } : {}),
      ...(appArgs ? { args: appArgs } : {}),
    },
    ctx,
  );
}

async function execClipboard(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  if (args["action"] !== undefined && typeof args["action"] !== "string") {
    return invalidArgs(`Invalid machine_clipboard action "${String(args["action"])}"`);
  }
  const rawAction = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "read";
  const isRead = rawAction === "read" || rawAction === "clipboard_read" || rawAction === "get";
  const isWrite = rawAction === "write" || rawAction === "clipboard_write" || rawAction === "set";
  if (!isRead && !isWrite) {
    return invalidArgs(`Invalid machine_clipboard action "${String(args["action"])}"`);
  }

  if (isRead) {
    const kindRaw = args["kind"] ?? "auto";
    if (kindRaw !== "text" && kindRaw !== "image" && kindRaw !== "auto") {
      return invalidArgs(`Invalid clipboard read kind "${String(kindRaw)}"`);
    }
    const res = await service.clipboardRead(kindRaw, ctx);
    if (res.ok && isPlainRecord(res.data["clipboard"])) {
      const clip = res.data["clipboard"];
      res.data = {
        ...clip,
        ...res.data,
      };
    }
    return res;
  }

  const imageBase64 = args["imageBase64"] ?? args["base64"];
  const kindRaw = args["kind"] ?? (typeof imageBase64 === "string" ? "image" : "text");
  if (kindRaw === "image") {
    const b64 = parseRequiredString(imageBase64, "imageBase64");
    if (!b64.ok) return b64.res;
    const mimeRaw = args["mimeType"];
    if (mimeRaw !== undefined && mimeRaw !== "image/png" && mimeRaw !== "image/jpeg") {
      return invalidArgs(`Invalid clipboard image mimeType "${String(mimeRaw)}"`);
    }
    const cleanedB64 = b64.value.replace(/\s+/g, "");
    if (!cleanedB64 || cleanedB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedB64)) {
      return invalidArgs("Invalid base64 image payload");
    }
    const decodedBytes = Buffer.from(cleanedB64, "base64");
    if (decodedBytes.length === 0) {
      return invalidArgs("Invalid empty base64 image payload");
    }
    if (decodedBytes.length > MAX_CLIPBOARD_BYTES) {
      return invalidArgs(
        `Clipboard image payload size (${decodedBytes.length} bytes) exceeds maximum limit of ${MAX_CLIPBOARD_BYTES} bytes`,
      );
    }
    const payload: ClipboardWriteInput = {
      kind: "image",
      imageBase64: cleanedB64,
      ...(mimeRaw ? { mimeType: mimeRaw as ImageMimeType } : {}),
    };
    return service.clipboardWrite(payload, ctx);
  }
  if (kindRaw !== "text") {
    return invalidArgs(`Invalid clipboard write kind "${String(kindRaw)}"`);
  }
  const textVal = parseRequiredString(args["text"], "text", true);
  if (!textVal.ok) return textVal.res;
  const textBytes = Buffer.byteLength(textVal.value, "utf8");
  if (textBytes > MAX_CLIPBOARD_BYTES) {
    return invalidArgs(
      `Clipboard text payload size (${textBytes} bytes) exceeds maximum limit of ${MAX_CLIPBOARD_BYTES} bytes`,
    );
  }
  return service.clipboardWrite({ kind: "text", text: textVal.value }, ctx);
}

async function execProcess(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  if (args["action"] !== undefined && typeof args["action"] !== "string") {
    return invalidArgs(`Invalid machine_process action "${String(args["action"])}"`);
  }
  const rawAction = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "list";
  const action =
    rawAction === "list" || rawAction === "process_list"
      ? "list"
      : rawAction === "inspect" || rawAction === "process_inspect"
        ? "inspect"
        : rawAction === "signal" || rawAction === "process_signal" || rawAction === "kill"
          ? "signal"
          : null;
  if (!action) {
    return invalidArgs(`Invalid machine_process action "${String(args["action"])}"`);
  }

  if (action === "list") {
    const pid = parseOptionalFiniteNumber(args["pid"], "pid");
    if (!pid.ok) return pid.res;
    const limit = parseOptionalFiniteNumber(args["limit"], "limit");
    if (!limit.ok) return limit.res;
    const sortByRaw = args["sortBy"];
    if (sortByRaw !== undefined && sortByRaw !== "cpu" && sortByRaw !== "memory" && sortByRaw !== "pid") {
      return invalidArgs(`Invalid process sortBy "${String(sortByRaw)}"`);
    }
    return service.listProcesses(
      {
        ...(typeof args["query"] === "string" ? { query: args["query"] } : {}),
        ...(pid.value !== undefined ? { pid: pid.value } : {}),
        ...(typeof args["user"] === "string" ? { user: args["user"] } : {}),
        ...(limit.value !== undefined ? { limit: limit.value } : {}),
        ...(sortByRaw ? { sortBy: sortByRaw } : {}),
      },
      ctx,
    );
  }

  const pid = parseFiniteNumber(args["pid"], "pid");
  if (!pid.ok) return pid.res;
  if (!Number.isInteger(pid.value) || pid.value <= 0) {
    return invalidArgs("pid must be a positive integer");
  }

  if (action === "inspect") {
    return service.inspectProcess(pid.value, ctx);
  }

  const sigVal = parseOptionalString(args["signal"], "signal");
  if (!sigVal.ok) return sigVal.res;
  const rawSig = sigVal.value !== undefined && sigVal.value.trim() ? sigVal.value.trim() : "SIGTERM";
  const normSig = normalizeProcessSignal(rawSig);
  if (!normSig) {
    return invalidArgs(`Invalid or unsupported process signal "${rawSig}"`);
  }
  return service.signalProcess(pid.value, normSig, ctx);
}

const SYSTEM_INFO_ACTION_MAP = new Map<string, "system_info" | "env_info">([
  ["system_info", "system_info"],
  ["system", "system_info"],
  ["info", "system_info"],
  ["env_info", "env_info"],
  ["env", "env_info"],
  ["environment", "env_info"],
]);

async function execSystemInfo(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  if (args["action"] !== undefined && typeof args["action"] !== "string") {
    return invalidArgs(`Invalid machine_system_info action "${String(args["action"])}"`);
  }
  const rawAction = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "system_info";
  const action = SYSTEM_INFO_ACTION_MAP.get(rawAction);
  if (!action) {
    return invalidArgs(`Invalid machine_system_info action "${String(args["action"])}"`);
  }
  if (action === "env_info") {
    const filter = parseOptionalString(args["filter"], "filter");
    if (!filter.ok) return filter.res;
    const res = await service.getEnvInfo(filter.value, ctx);
    if (res.ok && isPlainRecord(res.data["env"])) {
      const envObj = res.data["env"];
      res.data = {
        ...envObj,
        env: envObj,
      };
    }
    return res;
  }

  const res = await service.getSystemInfo(ctx);
  if (res.ok && isPlainRecord(res.data["system"])) {
    const sysObj = res.data["system"];
    res.data = {
      ...sysObj,
      system: sysObj,
    };
  }
  return res;
}

const WAIT_FOR_KIND_MAP = new Map<string, WaitForPredicate["kind"]>([
  ["ax_element", "ax_element"],
  ["ax", "ax_element"],
  ["ax_state", "ax_element"],
  ["element", "ax_element"],
  ["text", "text"],
  ["window", "window"],
  ["window_title", "window_title"],
  ["screen_stable", "screen_stable"],
  ["screen", "screen_stable"],
  ["stable", "screen_stable"],
  ["process_exit", "process_exit"],
  ["process", "process_exit"],
]);

async function execWaitFor(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const timeoutMs = parseOptionalFiniteNumber(args["timeoutMs"], "timeoutMs");
  if (!timeoutMs.ok) return timeoutMs.res;
  const pollIntervalMs = parseOptionalFiniteNumber(args["pollIntervalMs"], "pollIntervalMs");
  if (!pollIntervalMs.ok) return pollIntervalMs.res;

  const src = isPlainRecord(args["predicate"]) ? args["predicate"] : args;
  const rawKind = typeof src["kind"] === "string" ? src["kind"].trim().toLowerCase() : "";
  const kind = WAIT_FOR_KIND_MAP.get(rawKind);
  if (!kind) {
    return invalidArgs(`Invalid wait_for kind "${String(src["kind"])}"`);
  }

  let predicate: WaitForPredicate;
  if (kind === "ax_element") {
    const textQuery = typeof (src["contains"] ?? src["text"] ?? src["value"] ?? src["pattern"]) === "string"
      ? String(src["contains"] ?? src["text"] ?? src["value"] ?? src["pattern"]).trim()
      : "";
    const nameQuery = typeof (src["name"] ?? src["waitTargetName"] ?? src["elementName"] ?? src["label"]) === "string"
      ? String(src["name"] ?? src["waitTargetName"] ?? src["elementName"] ?? src["label"]).trim()
      : "";
    const effectiveName = textQuery || nameQuery;
    predicate = {
      kind: "ax_element",
      ...(typeof src["role"] === "string" ? { role: src["role"] } : {}),
      ...(effectiveName ? { name: effectiveName } : {}),
      ...(typeof src["windowId"] === "string" ? { windowId: src["windowId"] } : {}),
      ...(src["actionableOnly"] !== undefined ? { actionableOnly: Boolean(src["actionableOnly"]) } : {}),
    };
  } else if (kind === "text") {
    const textVal = parseRequiredString(src["text"] ?? src["contains"] ?? src["pattern"] ?? src["value"], "text");
    if (!textVal.ok) return textVal.res;
    predicate = {
      kind: "text",
      text: textVal.value,
      ...(typeof src["windowId"] === "string" ? { windowId: src["windowId"] } : {}),
      ...(src["caseSensitive"] !== undefined ? { caseSensitive: Boolean(src["caseSensitive"]) } : {}),
    };
  } else if (kind === "window") {
    const pid = parseOptionalFiniteNumber(src["pid"], "pid");
    if (!pid.ok) return pid.res;
    predicate = {
      kind: "window",
      ...(typeof src["title"] === "string" ? { title: src["title"] } : {}),
      ...(typeof src["appName"] === "string" ? { appName: src["appName"] } : {}),
      ...(pid.value !== undefined ? { pid: pid.value } : {}),
      ...(src["focused"] !== undefined ? { focused: Boolean(src["focused"]) } : {}),
    };
  } else if (kind === "window_title") {
    const titleVal = parseRequiredString(src["title"] ?? src["name"], "title");
    if (!titleVal.ok) return titleVal.res;
    predicate = {
      kind: "window_title",
      title: titleVal.value,
      ...(typeof src["windowId"] === "string" ? { windowId: src["windowId"] } : {}),
      ...(src["exact"] !== undefined ? { exact: Boolean(src["exact"]) } : {}),
    };
  } else if (kind === "screen_stable") {
    const settleMs = parseOptionalFiniteNumber(src["settleMs"] ?? args["settleMs"], "settleMs");
    if (!settleMs.ok) return settleMs.res;
    const maxDiffRatio = parseOptionalFiniteNumber(src["maxDiffRatio"], "maxDiffRatio");
    if (!maxDiffRatio.ok) return maxDiffRatio.res;
    predicate = {
      kind: "screen_stable",
      ...(settleMs.value !== undefined ? { settleMs: settleMs.value } : {}),
      ...(maxDiffRatio.value !== undefined ? { maxDiffRatio: maxDiffRatio.value } : {}),
    };
  } else {
    const pid = parseFiniteNumber(src["pid"] ?? args["pid"], "pid");
    if (!pid.ok) return pid.res;
    if (!Number.isInteger(pid.value) || pid.value <= 0) {
      return invalidArgs("wait_for(process_exit) requires positive integer pid");
    }
    predicate = { kind: "process_exit", pid: pid.value };
  }

  return service.waitFor(
    predicate,
    {
      ...(timeoutMs.value !== undefined ? { timeoutMs: timeoutMs.value } : {}),
      ...(pollIntervalMs.value !== undefined ? { pollIntervalMs: pollIntervalMs.value } : {}),
    },
    ctx,
  );
}

const PURE_SERVICE_BATCH_TOOLS = new Set([
  "move",
  "click",
  "double_click",
  "drag",
  "scroll",
  "hold_mouse",
  "release_mouse",
  "type_text",
  "press_key",
  "hold_key",
  "release_key",
  "release_all",
  "ax_press",
  "ax_type",
  "ax_focus",
  "observe",
  "machine_observe",
  "screenshot",
  "wait_for",
  "machine_wait_for",
  "focus_window",
  "manage_window",
  "clipboard_write",
]);

function normalizeToPureServiceBatchStep(rawStep: unknown): BatchStep | null {
  if (!isPlainRecord(rawStep)) return null;
  const waitAfterMs = typeof rawStep["waitAfterMs"] === "number" && Number.isFinite(rawStep["waitAfterMs"])
    ? rawStep["waitAfterMs"]
    : undefined;

  if (isPlainRecord(rawStep["action"]) && typeof rawStep["action"]["kind"] === "string") {
    const kind = rawStep["action"]["kind"].trim().toLowerCase();
    if (!BATCH_ACTION_KINDS.has(kind)) return null;
    const actionObj: Record<string, unknown> = { ...(rawStep["action"] as Record<string, unknown>), kind };
    delete actionObj["action"];
    if (kind === "press_key" && (typeof actionObj["key"] === "string" || actionObj["keys"] !== undefined)) {
      const chord = normalizeKeyChord(actionObj["key"], actionObj["keys"], actionObj["modifiers"]);
      if (chord.ok) {
        actionObj["key"] = chord.key;
        if (chord.modifiers) actionObj["modifiers"] = chord.modifiers;
        delete actionObj["keys"];
      }
    }
    if (kind === "drag" && isPlainRecord(actionObj["from"]) && isPlainRecord(actionObj["to"])) {
      actionObj["fromX"] = actionObj["from"]["x"];
      actionObj["fromY"] = actionObj["from"]["y"];
      actionObj["toX"] = actionObj["to"]["x"];
      actionObj["toY"] = actionObj["to"]["y"];
      delete actionObj["from"];
      delete actionObj["to"];
    }
    if (kind === "ax_press" || kind === "ax_type" || kind === "ax_focus") {
      if (actionObj["ref"] === undefined) return null;
      const parsedRef = parseAxRef(actionObj["ref"]);
      if (parsedRef.ok) actionObj["ref"] = parsedRef.value;
    }
    return {
      action: actionObj as unknown as GuiAction,
      ...(waitAfterMs !== undefined ? { waitAfterMs } : {}),
    };
  }

  const toolRaw = typeof rawStep["tool"] === "string" ? rawStep["tool"].trim().toLowerCase() : "";
  const actionStr = typeof rawStep["action"] === "string" ? rawStep["action"].trim().toLowerCase() : "";
  const stepArgs = isPlainRecord(rawStep["args"])
    ? { ...rawStep["args"] }
    : isPlainRecord(rawStep["arguments"])
      ? { ...rawStep["arguments"] }
      : {};

  let targetTool = toolRaw;
  if (toolRaw === "machine_mouse" || toolRaw === "machine_keyboard" || toolRaw === "machine_ax") {
    const rawSub = (typeof stepArgs["action"] === "string" ? stepArgs["action"] : actionStr).trim().toLowerCase();
    targetTool =
      toolRaw === "machine_mouse"
        ? (MOUSE_ACTION_MAP.get(rawSub) ?? rawSub)
        : toolRaw === "machine_keyboard"
          ? (KEYBOARD_ACTION_MAP.get(rawSub) ?? rawSub)
          : (AX_ACTION_MAP.get(rawSub) ?? rawSub);
    delete stepArgs["action"];
  } else if (BATCH_ACTION_KINDS.has(targetTool)) {
    delete stepArgs["action"];
  } else if (targetTool === "focus_window") {
    delete stepArgs["action"];
    const normalizedFocusArgs: Record<string, unknown> = {};
    if (typeof stepArgs["windowId"] === "string" && stepArgs["windowId"]) normalizedFocusArgs["windowId"] = stepArgs["windowId"];
    if (typeof stepArgs["title"] === "string" && stepArgs["title"]) normalizedFocusArgs["title"] = stepArgs["title"];
    if (typeof stepArgs["pid"] === "number" && Number.isFinite(stepArgs["pid"])) normalizedFocusArgs["pid"] = stepArgs["pid"];
    if (typeof stepArgs["appName"] === "string" && stepArgs["appName"]) normalizedFocusArgs["appName"] = stepArgs["appName"];
    if (hasOwn(stepArgs, "op")) normalizedFocusArgs["op"] = stepArgs["op"];
    for (const k of Object.keys(stepArgs)) {
      delete stepArgs[k];
    }
    Object.assign(stepArgs, normalizedFocusArgs);
  }

  if (targetTool === "press_key" && (typeof stepArgs["key"] === "string" || stepArgs["keys"] !== undefined)) {
    const chord = normalizeKeyChord(stepArgs["key"], stepArgs["keys"], stepArgs["modifiers"]);
    if (chord.ok) {
      stepArgs["key"] = chord.key;
      if (chord.modifiers) stepArgs["modifiers"] = chord.modifiers;
      delete stepArgs["keys"];
    }
  }
  if (targetTool === "drag" && isPlainRecord(stepArgs["from"]) && isPlainRecord(stepArgs["to"])) {
    stepArgs["fromX"] = stepArgs["from"]["x"];
    stepArgs["fromY"] = stepArgs["from"]["y"];
    stepArgs["toX"] = stepArgs["to"]["x"];
    stepArgs["toY"] = stepArgs["to"]["y"];
    delete stepArgs["from"];
    delete stepArgs["to"];
  }
  if (targetTool === "ax_press" || targetTool === "ax_type" || targetTool === "ax_focus") {
    if (stepArgs["ref"] === undefined) return null;
    const parsedRef = parseAxRef(stepArgs["ref"]);
    if (parsedRef.ok) stepArgs["ref"] = parsedRef.value;
  }

  if (PURE_SERVICE_BATCH_TOOLS.has(targetTool)) {
    return {
      tool: targetTool,
      args: stepArgs,
      ...(waitAfterMs !== undefined ? { waitAfterMs } : {}),
    };
  }
  return null;
}

export function resolveAxAction(args: Record<string, unknown>): "ax_query" | "ax_press" | "ax_type" | "ax_focus" {
  const actRaw = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  let resolvedAxRaw = actRaw;
  if (!resolvedAxRaw) {
    if (args["text"] !== undefined && (args["ref"] !== undefined || args["label"] !== undefined || args["target"] !== undefined)) {
      resolvedAxRaw = "ax_type";
    } else if (args["ref"] !== undefined || args["label"] !== undefined || args["target"] !== undefined) {
      resolvedAxRaw = "ax_press";
    } else {
      resolvedAxRaw = "ax_query";
    }
  }
  return AX_ACTION_MAP.get(resolvedAxRaw) ?? "ax_query";
}

export function normalizeBatchStepForGate(
  stepObj: Record<string, unknown>,
): { rawTool: string; canonicalTool: string; args: Record<string, unknown>; unknown?: boolean; invalidActionKind?: boolean } | null {
  if (typeof stepObj["action"] === "object" && stepObj["action"] !== null && !Array.isArray(stepObj["action"])) {
    const actObj = stepObj["action"] as Record<string, unknown>;
    const actProto = Object.getPrototypeOf(actObj);
    if (actProto !== Object.prototype && actProto !== null) return null;
    const rawKind = typeof actObj["kind"] === "string" ? actObj["kind"].trim() : "";
    const kind = rawKind.toLowerCase();
    if (!kind) return null;
    if (kind === "batch" || kind === "machine_batch") {
      return { rawTool: rawKind, canonicalTool: "machine_batch", args: { ...actObj, action: kind } };
    }
    if (!BATCH_ACTION_KINDS.has(kind)) {
      return { rawTool: rawKind, canonicalTool: kind, args: { ...actObj, action: kind }, invalidActionKind: true };
    }
    const canonicalTool = kind.startsWith("ax_")
      ? "machine_ax"
      : kind === "type_text" || kind === "press_key" || kind === "hold_key" || kind === "release_key" || kind === "release_all"
        ? "machine_keyboard"
        : "machine_mouse";
    return { rawTool: rawKind, canonicalTool, args: { ...actObj, action: kind } };
  }

  const stepTool = typeof stepObj["tool"] === "string" ? stepObj["tool"].trim() : "";
  if (!stepTool) return null;
  const innerArgs = isPlainRecord(stepObj["args"])
    ? stepObj["args"]
    : isPlainRecord(stepObj["arguments"])
      ? stepObj["arguments"]
      : {};
  const mergedArgs =
    typeof stepObj["action"] === "string" && innerArgs["action"] === undefined
      ? { ...innerArgs, action: stepObj["action"] }
      : innerArgs;
  const resolved = resolveToolAlias(stepTool, mergedArgs);
  if (resolved) {
    return { rawTool: stepTool, canonicalTool: resolved.canonicalTool, args: resolved.args };
  }
  return { rawTool: stepTool, canonicalTool: stepTool.toLowerCase(), args: mergedArgs, unknown: true };
}

export function buildMachineWindowsSafetyCheckInput(
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
  resolvedWindowId?: string,
): SafetyCheckInput | null {
  const actRaw = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  const mapped = WINDOWS_ACTION_MAP.get(actRaw) ?? (actRaw || "list_windows");
  if (mapped === "list_windows") return null;
  if (mapped === "focus_window") {
    const windowId = typeof args["windowId"] === "string" && args["windowId"] ? args["windowId"] : undefined;
    const title = typeof args["title"] === "string" && args["title"] ? args["title"] : undefined;
    const pid = typeof args["pid"] === "number" && Number.isFinite(args["pid"]) ? args["pid"] : undefined;
    const appName = typeof args["appName"] === "string" && args["appName"] ? args["appName"] : undefined;
    return {
      tool: "machine_manage_window",
      action: "window_focus",
      tier: "ax",
      args: {
        op: "focus",
        ...(windowId ? { windowId } : {}),
        ...(title ? { title } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(appName ? { appName } : {}),
      },
      ctx,
    };
  }
  if (mapped === "move_resize_window") {
    const effectiveWindowId =
      resolvedWindowId ??
      (typeof args["windowId"] === "string" && args["windowId"].trim() ? args["windowId"].trim() : undefined);
    const boundsObj = isPlainRecord(args["bounds"]) ? args["bounds"] : isPlainRecord(args["rect"]) ? args["rect"] : null;
    const xVal = args["x"] ?? boundsObj?.["x"];
    const yVal = args["y"] ?? boundsObj?.["y"];
    const wVal = args["width"] ?? boundsObj?.["width"];
    const hVal = args["height"] ?? boundsObj?.["height"];
    const cs = parseCoordSpace(args["coordSpace"]);
    const titleFallback =
      !effectiveWindowId && typeof args["title"] === "string" && args["title"] ? args["title"] : undefined;
    const pidFallback =
      !effectiveWindowId && typeof args["pid"] === "number" && Number.isFinite(args["pid"]) ? args["pid"] : undefined;
    return {
      tool: "machine_manage_window",
      action: "window_move_resize",
      tier: "ax",
      args: {
        op: "move_resize",
        ...(effectiveWindowId ? { windowId: effectiveWindowId } : {}),
        ...(titleFallback ? { title: titleFallback } : {}),
        ...(pidFallback !== undefined ? { pid: pidFallback } : {}),
        ...(typeof xVal === "number" && Number.isFinite(xVal) ? { x: xVal } : {}),
        ...(typeof yVal === "number" && Number.isFinite(yVal) ? { y: yVal } : {}),
        ...(typeof wVal === "number" && Number.isFinite(wVal) ? { width: wVal } : {}),
        ...(typeof hVal === "number" && Number.isFinite(hVal) ? { height: hVal } : {}),
        ...(cs.ok && cs.value ? { coordSpace: cs.value } : {}),
      },
      ctx,
    };
  }
  if (mapped === "window_state" || mapped === "minimize" || mapped === "maximize" || mapped === "restore" || mapped === "close") {
    const effectiveWindowId =
      resolvedWindowId ??
      (typeof args["windowId"] === "string" && args["windowId"].trim() ? args["windowId"].trim() : undefined);
    const normState =
      mapped !== "window_state"
        ? mapped
        : typeof args["state"] === "string"
          ? args["state"].trim().toLowerCase()
          : args["state"];
    const titleFallback =
      !effectiveWindowId && typeof args["title"] === "string" && args["title"] ? args["title"] : undefined;
    const pidFallback =
      !effectiveWindowId && typeof args["pid"] === "number" && Number.isFinite(args["pid"]) ? args["pid"] : undefined;
    return {
      tool: "machine_manage_window",
      action: "window_state",
      tier: "ax",
      args: {
        op: "state",
        ...(effectiveWindowId ? { windowId: effectiveWindowId } : {}),
        ...(titleFallback ? { title: titleFallback } : {}),
        ...(pidFallback !== undefined ? { pid: pidFallback } : {}),
        state: normState,
      },
      ctx,
    };
  }
  if (mapped === "open_app" || mapped === "open_url") {
    const targetCandidate = resolveOpenTargetCandidate(args);
    const kindRaw = typeof args["kind"] === "string" ? args["kind"] : undefined;
    const effectiveKind = kindRaw ?? (mapped === "open_url" ? "url" : undefined);
    const appArgs =
      Array.isArray(args["args"]) && args["args"].every((a) => typeof a === "string")
        ? (args["args"] as string[])
        : undefined;
    return {
      tool: "machine_open_target",
      action: "open_target",
      tier: "os",
      args: {
        ...(typeof targetCandidate === "string" ? { target: targetCandidate } : {}),
        ...(effectiveKind ? { kind: effectiveKind } : {}),
        ...(appArgs ? { args: appArgs } : {}),
      },
      ctx,
    };
  }
  return { tool: "machine_manage_window", action: mapped, tier: "ax", args, ctx };
}

export function buildMachineSafetyCheckInput(
  rawToolName: string,
  rawArgs: Record<string, unknown>,
  ctx: MachineCallerContext,
  axSnap?: AxSnapshot | null,
  resolvedWindowId?: string,
): SafetyCheckInput | null {
  const resolved = resolveToolAlias(rawToolName, rawArgs);
  const canonicalTool = resolved ? resolved.canonicalTool : rawToolName.trim().toLowerCase();
  const args = resolved ? resolved.args : rawArgs;
  const actRaw = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  if (canonicalTool === "machine_terminal_exec") {
    return {
      tool: "terminal_exec",
      action: "terminal_exec",
      tier: "os",
      args: {
        command: args["command"] ?? args["cmd"] ?? args["script"],
        cwd: args["cwd"] ?? args["workingDirectory"] ?? args["dir"],
        timeoutMs: args["timeoutMs"] ?? args["timeout"],
        ...(args["env"] !== undefined ? { env: args["env"] } : {}),
      },
      ctx,
    };
  }
  if (canonicalTool === "machine_terminal_session") {
    if (actRaw === "start" || actRaw === "create") {
      const cmdRaw = args["command"] ?? args["cmd"];
      return {
        tool: "terminal_session",
        action: "terminal_start_session",
        tier: "os",
        args: {
          command: typeof cmdRaw === "string" ? cmdRaw || (process.platform === "win32" ? "powershell.exe" : "bash") : cmdRaw,
          cwd: args["cwd"] ?? args["workingDirectory"] ?? args["dir"],
          pty: args["pty"],
          ...(args["env"] !== undefined ? { env: args["env"] } : {}),
        },
        ctx,
      };
    }
    if (actRaw === "write") {
      return {
        tool: "terminal_session",
        action: "terminal_write_session",
        tier: "os",
        args: {
          id: args["sessionId"] ?? args["id"] ?? args["terminalId"],
          input: args["input"] ?? args["stdin"] ?? args["data"],
        },
        ctx,
      };
    }
    if (actRaw === "signal") {
      return { tool: "terminal_session", action: "terminal_signal_session", tier: "os", args, ctx };
    }
    if (actRaw === "kill" || actRaw === "close") {
      return { tool: "terminal_session", action: "terminal_kill_session", tier: "os", args, ctx };
    }
    return null;
  }
  if (canonicalTool === "machine_fs_ops") {
    const fsAct = (
      actRaw ||
      (typeof args["op"] === "string" ? args["op"] : typeof args["operation"] === "string" ? args["operation"] : "")
    )
      .trim()
      .toLowerCase();
    if (!fsAct) return null;
    const fsPath = args["path"] ?? args["filePath"] ?? args["targetPath"] ?? args["from"];
    const fsDest = args["destination"] ?? args["dest"] ?? args["to"];
    const fsCwd = args["cwd"] ?? args["root"] ?? args["workspaceRoot"];
    return {
      tool: "fs_ops",
      action: `fs_${fsAct}`,
      tier: "os",
      args: {
        ...args,
        ...(fsPath !== undefined ? { path: fsPath } : {}),
        ...(fsDest !== undefined ? { destination: fsDest } : {}),
        ...(fsCwd !== undefined ? { cwd: fsCwd } : {}),
      },
      ctx,
    };
  }
  if (canonicalTool === "machine_process") {
    if (actRaw === "signal" || actRaw === "process_signal" || actRaw === "kill") {
      return {
        tool: "machine_process_signal",
        action: "process_signal",
        tier: "os",
        args: {
          pid: args["pid"],
          signal: args["signal"] ?? "SIGTERM",
        },
        ctx,
      };
    }
    return null;
  }
  if (canonicalTool === "machine_mouse") {
    const normAct = MOUSE_ACTION_MAP.get(actRaw) ?? (actRaw || "click");
    const { action: _ignoredAction, ...restArgs } = args;
    let safetyArgs: Record<string, unknown> = { ...restArgs, kind: normAct };
    if (normAct === "drag" && isPlainRecord(restArgs["from"]) && isPlainRecord(restArgs["to"])) {
      const { from, to, ...dragRest } = restArgs;
      safetyArgs = {
        ...dragRest,
        kind: "drag",
        fromX: from["x"],
        fromY: from["y"],
        toX: to["x"],
        toY: to["y"],
      };
    }
    return { tool: "machine_mouse", action: normAct, tier: "hid", args: safetyArgs, ctx };
  }
  if (canonicalTool === "machine_keyboard") {
    const normAct = KEYBOARD_ACTION_MAP.get(actRaw) ?? (actRaw || "type_text");
    const { action: _ignoredAction, ...restArgs } = args;
    let safetyArgs: Record<string, unknown> = { ...restArgs, kind: normAct };
    if (normAct === "press_key") {
      const chord = normalizeKeyChord(restArgs["key"], restArgs["keys"], restArgs["modifiers"]);
      if (chord.ok) {
        const { keys: _ignoredKeys, ...chordRest } = restArgs;
        safetyArgs = {
          ...chordRest,
          kind: "press_key",
          key: chord.key,
          ...(chord.modifiers ? { modifiers: chord.modifiers } : {}),
        };
      }
    }
    return { tool: "machine_keyboard", action: normAct, tier: "hid", args: safetyArgs, ctx };
  }
  if (canonicalTool === "machine_ax") {
    let resolvedAxRaw = actRaw;
    if (!resolvedAxRaw) {
      if (args["text"] !== undefined && (args["ref"] !== undefined || args["label"] !== undefined || args["target"] !== undefined)) {
        resolvedAxRaw = "ax_type";
      } else if (args["ref"] !== undefined || args["label"] !== undefined || args["target"] !== undefined) {
        resolvedAxRaw = "ax_press";
      } else {
        resolvedAxRaw = "ax_query";
      }
    }
    const normAct = AX_ACTION_MAP.get(resolvedAxRaw);
    if (!normAct || normAct === "ax_query") return null;
    const rawRef = args["ref"] ?? args["elementRef"] ?? args["targetRef"] ?? args["id"] ?? args["elementId"];
    const parsedRef = rawRef !== undefined ? parseAxRef(rawRef) : null;
    const refNum = parsedRef && parsedRef.ok ? parsedRef.value : undefined;
    const targetElement = axSnap && refNum !== undefined ? (axSnap.elements.find((e) => e.ref === refNum) ?? null) : null;
    const targetWindow = axSnap && axSnap.windowId ? (axSnap.windows.find((w) => w.id === axSnap.windowId) ?? null) : null;
    const labelCandidate = args["label"] ?? args["targetName"] ?? args["elementName"] ?? args["name"] ?? args["target"];
    const label = typeof labelCandidate === "string" ? labelCandidate : undefined;
    const { action: _ignoredAction, ...restArgs } = args;
    const safetyArgs: Record<string, unknown> = {
      ...restArgs,
      kind: normAct,
      ...(refNum !== undefined ? { ref: refNum } : {}),
    };
    return {
      tool: "machine_ax",
      action: normAct,
      tier: "ax",
      args: safetyArgs,
      ctx,
      ...(label !== undefined ? { label } : {}),
      ...(targetElement ? { targetElement } : {}),
      ...(targetWindow ? { targetWindow } : {}),
      ...(axSnap ? { targetSnapshot: axSnap } : {}),
    };
  }
  if (canonicalTool === "machine_windows") {
    return buildMachineWindowsSafetyCheckInput(args, ctx, resolvedWindowId);
  }
  if (canonicalTool === "machine_clipboard") {
    const isWrite = actRaw === "write" || actRaw === "clipboard_write" || actRaw === "set";
    if (!isWrite) return null;
    const imageBase64 = args["imageBase64"] ?? args["base64"];
    const kind = args["kind"] ?? (typeof imageBase64 === "string" ? "image" : "text");
    return {
      tool: "machine_clipboard_write",
      action: "clipboard_write",
      tier: "os",
      args: { kind: kind === "image" ? "image" : "text" },
      ctx,
    };
  }
  return null;
}

function preValidateBatchStepSemantics(
  canonicalTool: string,
  stepArgs: Record<string, unknown>,
  ctx: MachineCallerContext,
  stepIndex: number,
): MachineToolResult | null {
  if (canonicalTool === "machine_windows") {
    if (stepArgs["action"] !== undefined && typeof stepArgs["action"] !== "string") {
      return invalidArgs(`Invalid machine_windows action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "list_windows";
    const mapped = WINDOWS_ACTION_MAP.get(rawAction);
    if (!mapped) {
      return invalidArgs(`Invalid machine_windows action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    if (mapped === "focus_window") {
      if (hasOwn(stepArgs, "op") && stepArgs["op"] !== undefined) {
        const op = typeof stepArgs["op"] === "string" ? stepArgs["op"].trim().toLowerCase() : "";
        if (op !== "focus") {
          return invalidArgs(`focus_window cannot override op "${String(stepArgs["op"])}" in batch step ${stepIndex}`);
        }
      }
      const pid = parseOptionalFiniteNumber(stepArgs["pid"], "pid");
      if (!pid.ok) return pid.res;
      const windowId = typeof stepArgs["windowId"] === "string" ? stepArgs["windowId"] : undefined;
      const title = typeof stepArgs["title"] === "string" ? stepArgs["title"] : undefined;
      const appName = typeof stepArgs["appName"] === "string" ? stepArgs["appName"] : undefined;
      if (!windowId && !title && pid.value === undefined && !appName) {
        return invalidArgs(`focus_window requires at least one of windowId, title, pid, or appName in batch step ${stepIndex}`);
      }
    }
    if (mapped === "move_resize_window") {
      const hasWinId = typeof stepArgs["windowId"] === "string" && stepArgs["windowId"].trim().length > 0;
      const hasTitle = typeof stepArgs["title"] === "string" && stepArgs["title"].trim().length > 0;
      const hasPid = typeof stepArgs["pid"] === "number" && Number.isFinite(stepArgs["pid"]);
      if (!hasWinId && !hasTitle && !hasPid) {
        return invalidArgs(`move_resize_window requires windowId (or matching title/pid) in batch step ${stepIndex}`);
      }
      const boundsObj = isPlainRecord(stepArgs["bounds"]) ? stepArgs["bounds"] : isPlainRecord(stepArgs["rect"]) ? stepArgs["rect"] : null;
      const x = parseOptionalFiniteNumber(stepArgs["x"] ?? boundsObj?.["x"], "x");
      if (!x.ok) return x.res;
      const y = parseOptionalFiniteNumber(stepArgs["y"] ?? boundsObj?.["y"], "y");
      if (!y.ok) return y.res;
      const width = parseOptionalFiniteNumber(stepArgs["width"] ?? boundsObj?.["width"], "width");
      if (!width.ok) return width.res;
      const height = parseOptionalFiniteNumber(stepArgs["height"] ?? boundsObj?.["height"], "height");
      if (!height.ok) return height.res;
      const cs = parseCoordSpace(stepArgs["coordSpace"]);
      if (!cs.ok) return cs.res;
    }
    if (mapped === "window_state" || mapped === "minimize" || mapped === "maximize" || mapped === "restore" || mapped === "close") {
      const hasWinId = typeof stepArgs["windowId"] === "string" && stepArgs["windowId"].trim().length > 0;
      const hasTitle = typeof stepArgs["title"] === "string" && stepArgs["title"].trim().length > 0;
      const hasPid = typeof stepArgs["pid"] === "number" && Number.isFinite(stepArgs["pid"]);
      if (!hasWinId && !hasTitle && !hasPid) {
        return invalidArgs(`${mapped} requires windowId (or matching title/pid) in batch step ${stepIndex}`);
      }
      if (mapped === "window_state") {
        const st = typeof stepArgs["state"] === "string" ? stepArgs["state"].trim().toLowerCase() : "";
        if (st !== "minimize" && st !== "maximize" && st !== "restore" && st !== "close") {
          return invalidArgs(`Invalid window state "${String(stepArgs["state"])}" in batch step ${stepIndex}`);
        }
      }
    }
    if (mapped === "open_app" || mapped === "open_url") {
      const kindRaw = stepArgs["kind"];
      if (kindRaw !== undefined && kindRaw !== "app" && kindRaw !== "url" && kindRaw !== "auto") {
        return invalidArgs(`Invalid open_app kind "${String(kindRaw)}" in batch step ${stepIndex}`);
      }
      if (stepArgs["args"] !== undefined && (!Array.isArray(stepArgs["args"]) || stepArgs["args"].some((a) => typeof a !== "string"))) {
        return invalidArgs(`open_app args must be an array of strings in batch step ${stepIndex}`);
      }
      const openTargetCheck = validateOpenTargetArgs(stepArgs, mapped === "open_url");
      if (!openTargetCheck.ok) {
        return openTargetCheck.code === "safety_denied"
          ? {
              ok: false,
              data: {},
              error: {
                code: "safety_denied",
                message: openTargetCheck.message,
                retryable: false,
              },
            }
          : invalidArgs(openTargetCheck.message);
      }
      const targetCandidate = resolveOpenTargetCandidate(stepArgs);
      const target = parseRequiredString(targetCandidate, "target");
      if (!target.ok) return target.res;
    }
    return null;
  }

  if (canonicalTool === "machine_mouse") {
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "";
    if (!MOUSE_ACTION_MAP.get(rawAction)) {
      return invalidArgs(`Invalid machine_mouse action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    return null;
  }

  if (canonicalTool === "machine_keyboard") {
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "";
    const mappedAction = KEYBOARD_ACTION_MAP.get(rawAction);
    if (!mappedAction) {
      return invalidArgs(`Invalid machine_keyboard action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    if (mappedAction === "type_text" && typeof stepArgs["text"] === "string" && stepArgs["text"].length > MAX_TYPE_TEXT_CHARS) {
      return invalidArgs(
        `type_text input length (${stepArgs["text"].length}) exceeds maximum length of ${MAX_TYPE_TEXT_CHARS} characters in batch step ${stepIndex}`,
      );
    }
    if (mappedAction === "press_key" && (stepArgs["key"] !== undefined || stepArgs["keys"] !== undefined)) {
      const chord = normalizeKeyChord(stepArgs["key"], stepArgs["keys"], stepArgs["modifiers"]);
      if (!chord.ok) return chord.res;
    }
    if (mappedAction === "hold_key" || mappedAction === "release_key") {
      if (typeof stepArgs["key"] !== "string" || (stepArgs["key"] !== " " && !stepArgs["key"].trim())) {
        return invalidArgs(`${mappedAction} requires a non-empty key string in batch step ${stepIndex}`);
      }
      if (!isValidKeyToken(stepArgs["key"])) {
        return invalidArgs(`Unknown or unsupported key "${stepArgs["key"]}" in batch step ${stepIndex}`);
      }
    }
    return null;
  }

  if (canonicalTool === "machine_ax") {
    if (stepArgs["action"] !== undefined && typeof stepArgs["action"] !== "string") {
      return invalidArgs(`Invalid machine_ax action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "";
    if (rawAction && !AX_ACTION_MAP.get(rawAction)) {
      return invalidArgs(`Invalid machine_ax action "${rawAction}" in batch step ${stepIndex}`);
    }
    return null;
  }

  if (canonicalTool === "machine_clipboard") {
    if (stepArgs["action"] !== undefined && typeof stepArgs["action"] !== "string") {
      return invalidArgs(`Invalid machine_clipboard action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "read";
    const okAct =
      rawAction === "read" ||
      rawAction === "clipboard_read" ||
      rawAction === "get" ||
      rawAction === "write" ||
      rawAction === "clipboard_write" ||
      rawAction === "set";
    if (!okAct) {
      return invalidArgs(`Invalid machine_clipboard action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    if (rawAction === "write" || rawAction === "clipboard_write" || rawAction === "set") {
      const imageBase64 = stepArgs["imageBase64"] ?? stepArgs["base64"];
      const kindRaw = stepArgs["kind"] ?? (typeof imageBase64 === "string" ? "image" : "text");
      if (kindRaw === "text") {
        if (typeof stepArgs["text"] !== "string") {
          return invalidArgs(`clipboard_write(text) requires a string text in batch step ${stepIndex}`);
        }
        const textBytes = Buffer.byteLength(stepArgs["text"], "utf8");
        if (textBytes > MAX_CLIPBOARD_BYTES) {
          return invalidArgs(
            `Clipboard text payload size (${textBytes} bytes) exceeds maximum limit of ${MAX_CLIPBOARD_BYTES} bytes in batch step ${stepIndex}`,
          );
        }
      } else if (kindRaw === "image") {
        if (typeof imageBase64 !== "string") {
          return invalidArgs(`clipboard_write(image) requires imageBase64 string in batch step ${stepIndex}`);
        }
        const cleanedB64 = imageBase64.replace(/\s+/g, "");
        if (!cleanedB64 || cleanedB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedB64)) {
          return invalidArgs(`Invalid base64 image payload in batch step ${stepIndex}`);
        }
        const decodedLen = Buffer.from(cleanedB64, "base64").length;
        if (decodedLen === 0) {
          return invalidArgs(`Invalid empty base64 image payload in batch step ${stepIndex}`);
        }
        if (decodedLen > MAX_CLIPBOARD_BYTES) {
          return invalidArgs(
            `Clipboard image payload size (${decodedLen} bytes) exceeds maximum limit of ${MAX_CLIPBOARD_BYTES} bytes in batch step ${stepIndex}`,
          );
        }
      } else {
        return invalidArgs(`Invalid clipboard_write kind "${String(kindRaw)}" in batch step ${stepIndex}`);
      }
    }
    return null;
  }

  if (canonicalTool === "machine_process") {
    if (stepArgs["action"] !== undefined && typeof stepArgs["action"] !== "string") {
      return invalidArgs(`Invalid machine_process action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "list";
    const okAct =
      rawAction === "list" ||
      rawAction === "process_list" ||
      rawAction === "inspect" ||
      rawAction === "process_inspect" ||
      rawAction === "signal" ||
      rawAction === "process_signal" ||
      rawAction === "kill";
    if (!okAct) {
      return invalidArgs(`Invalid machine_process action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    if ((rawAction === "signal" || rawAction === "process_signal" || rawAction === "kill") && typeof stepArgs["signal"] === "string") {
      if (!normalizeProcessSignal(stepArgs["signal"])) {
        return invalidArgs(`Invalid or unsupported process signal "${stepArgs["signal"]}" in batch step ${stepIndex}`);
      }
    }
    return null;
  }

  if (canonicalTool === "machine_system_info") {
    if (stepArgs["action"] !== undefined && typeof stepArgs["action"] !== "string") {
      return invalidArgs(`Invalid machine_system_info action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "system_info";
    if (!SYSTEM_INFO_ACTION_MAP.get(rawAction)) {
      return invalidArgs(`Invalid machine_system_info action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    return null;
  }

  if (canonicalTool === "machine_wait_for") {
    const src = isPlainRecord(stepArgs["predicate"]) ? stepArgs["predicate"] : stepArgs;
    const rawKind = typeof src["kind"] === "string" ? src["kind"].trim().toLowerCase() : "";
    if (!WAIT_FOR_KIND_MAP.get(rawKind)) {
      return invalidArgs(`Invalid wait_for kind "${String(src["kind"])}" in batch step ${stepIndex}`);
    }
    return null;
  }

  if (canonicalTool === "machine_emergency_stop") {
    if (stepArgs["action"] !== undefined && typeof stepArgs["action"] !== "string") {
      return invalidArgs(`Invalid machine_emergency_stop action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "trigger";
    if (
      rawAction !== "status" &&
      rawAction !== "reset" &&
      rawAction !== "clear" &&
      rawAction !== "trigger" &&
      rawAction !== "halt" &&
      rawAction !== "stop"
    ) {
      return invalidArgs(`Invalid machine_emergency_stop action "${rawAction}" in batch step ${stepIndex}`);
    }
    return null;
  }

  if (canonicalTool === "machine_terminal_exec") {
    const cmd = parseRequiredString(stepArgs["command"] ?? stepArgs["cmd"] ?? stepArgs["script"], "command");
    if (!cmd.ok) return cmd.res;
    const cwdVal = parseOptionalString(stepArgs["cwd"] ?? stepArgs["workingDirectory"] ?? stepArgs["dir"], "cwd");
    if (!cwdVal.ok) return cwdVal.res;
    const cwdResolved = resolveTerminalCwd(cwdVal.value, ctx, "Terminal cwd");
    if (!cwdResolved.ok) return cwdResolved.res;
    return null;
  }

  if (canonicalTool === "machine_terminal_session") {
    const rawAction = typeof stepArgs["action"] === "string" ? stepArgs["action"].trim().toLowerCase() : "";
    if (
      rawAction !== "start" &&
      rawAction !== "create" &&
      rawAction !== "write" &&
      rawAction !== "read" &&
      rawAction !== "signal" &&
      rawAction !== "kill" &&
      rawAction !== "close" &&
      rawAction !== "list"
    ) {
      return invalidArgs(`Invalid machine_terminal_session action "${String(stepArgs["action"])}" in batch step ${stepIndex}`);
    }
    if (rawAction === "start" || rawAction === "create") {
      const cwdVal = parseOptionalString(stepArgs["cwd"] ?? stepArgs["workingDirectory"] ?? stepArgs["dir"], "cwd");
      if (!cwdVal.ok) return cwdVal.res;
      const cwdResolved = resolveTerminalCwd(cwdVal.value, ctx, "Terminal session cwd");
      if (!cwdResolved.ok) return cwdResolved.res;
    }
    return null;
  }

  if (canonicalTool === "machine_fs_ops") {
    const rawActionCandidate =
      hasOwn(stepArgs, "action") && stepArgs["action"] !== undefined
        ? stepArgs["action"]
        : hasOwn(stepArgs, "op") && stepArgs["op"] !== undefined
          ? stepArgs["op"]
          : hasOwn(stepArgs, "operation") && stepArgs["operation"] !== undefined
            ? stepArgs["operation"]
            : undefined;
    if (typeof rawActionCandidate !== "string") {
      return invalidArgs(`Invalid machine_fs_ops action "${String(rawActionCandidate)}" in batch step ${stepIndex}`);
    }
    const rawAction = rawActionCandidate.trim().toLowerCase() as FsOpAction;
    if (!ALL_FS_ACTIONS.includes(rawAction)) {
      return invalidArgs(`Invalid machine_fs_ops action "${rawActionCandidate}" in batch step ${stepIndex}`);
    }
    return null;
  }

  return null;
}

function attachBatchReceiptViews(res: MachineToolResult): MachineToolResult {
  const stepResults = Array.isArray(res.data["stepResults"])
    ? (res.data["stepResults"] as Array<{ index: number; result: MachineToolResult }>)
    : [];
  const results = stepResults.map((s) => s.result);
  const stepReceipts = stepResults.map((s) => s.result.receipt).filter((r): r is ActionReceipt => Boolean(r));
  res.data["results"] = results;
  res.data["stepReceipts"] = stepReceipts;
  return res;
}

async function sleepInterruptible(
  ms: number,
  service: MachineControlService,
  signal?: AbortSignal,
): Promise<{ stopped: boolean; aborted: boolean }> {
  const estop = service.getEmergencyStopController();
  if (estop.isHalted()) return { stopped: true, aborted: false };
  if (signal?.aborted) return { stopped: false, aborted: true };
  if (ms <= 0) return { stopped: false, aborted: false };

  return new Promise<{ stopped: boolean; aborted: boolean }>((resolveSleep) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let unsubEstop: (() => void) | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (unsubEstop) {
        unsubEstop();
        unsubEstop = undefined;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (outcome: { stopped: boolean; aborted: boolean }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveSleep(outcome);
    };

    const onAbort = () => {
      finish({ stopped: estop.isHalted(), aborted: true });
    };

    unsubEstop = estop.subscribe(() => {
      if (estop.isHalted()) {
        finish({ stopped: true, aborted: false });
      }
    });

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (estop.isHalted()) {
      finish({ stopped: true, aborted: false });
      return;
    }
    if (signal?.aborted) {
      finish({ stopped: false, aborted: true });
      return;
    }

    timer = setTimeout(() => {
      finish({
        stopped: estop.isHalted(),
        aborted: Boolean(signal?.aborted),
      });
    }, ms);
  });
}

async function safeBatchRelease(service: MachineControlService, ctx: MachineCallerContext): Promise<void> {
  if (service.getEmergencyStopController().getHeldInputs().length === 0) return;
  await service.releaseAll(undefined, { ...ctx, signal: undefined }).catch(() => undefined);
}

interface PreApprovedBatchStep {
  decision: ApprovalDecision;
  action: string;
  approvalHash?: string;
  canonicalDigest: string;
  forcePromptMatched: boolean;
  axLabel?: string;
  axTextLength?: number;
  consumed: boolean;
}

function matchAndConsumePreApproved(entry: PreApprovedBatchStep, req: ApprovalRequest): boolean {
  if (entry.consumed) return false;
  if (req.action !== entry.action) return false;
  if (req.forcePrompt && !entry.forcePromptMatched) return false;

  let matched = false;
  if (entry.approvalHash || req.approvalHash) {
    matched = Boolean(entry.approvalHash && req.approvalHash && entry.approvalHash === req.approvalHash);
  } else {
    const reqDigest = computeSafetyHash(req.action, req.args);
    matched = reqDigest === entry.canonicalDigest;
  }

  if (!matched && entry.axLabel !== undefined && typeof req.targetElementName === "string") {
    const labelMatched = req.targetElementName.toLowerCase().includes(entry.axLabel);
    const textMatched =
      entry.action !== "ax_type" ||
      entry.axTextLength === undefined ||
      req.args?.["textLength"] === entry.axTextLength;
    matched = labelMatched && textMatched;
  }

  if (!matched) return false;
  entry.consumed = true;
  return true;
}

async function execBatch(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const rawSteps = args["steps"];
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return invalidArgs("machine_batch requires a non-empty steps array");
  }
  const stopOnError = args["stopOnError"] !== false;
  const observeAfter = args["observeAfter"] === true;
  const serviceMax = typeof service.getMaxBatchSteps === "function" ? service.getMaxBatchSteps() : 25;
  const maxSteps = ctx?.policy?.maxBatchSteps ?? serviceMax;
  if (rawSteps.length > maxSteps) {
    return {
      ok: false,
      data: { stepCount: rawSteps.length, maxBatchSteps: maxSteps },
      error: {
        code: "batch_limit_exceeded",
        message: `Batch step count ${rawSteps.length} exceeds limit ${maxSteps}`,
        retryable: false,
      },
    };
  }

  interface NormalizedExecBatchStep {
    canonicalTool: string;
    args: Record<string, unknown>;
    execTool: string;
    execArgs: Record<string, unknown>;
  }
  const validatedSteps: NormalizedExecBatchStep[] = [];

  for (let i = 0; i < rawSteps.length; i += 1) {
    const rawStep = rawSteps[i];
    if (!isPlainRecord(rawStep)) {
      return invalidArgs(`Batch step ${i} must be an object`);
    }

    let stepCanonical = "";
    let stepArgs: Record<string, unknown> = {};
    let execTool = "";
    let execArgs: Record<string, unknown> = {};

    if (isPlainRecord(rawStep["action"]) && typeof rawStep["action"]["kind"] === "string") {
      const rawKind = rawStep["action"]["kind"];
      const kind = rawKind.trim().toLowerCase();
      if (!kind || kind === "batch" || kind === "machine_batch") {
        return invalidArgs(
          !kind
            ? `Batch step ${i} is missing action.kind`
            : `Nested "${rawKind.trim()}" is not allowed inside machine_batch`,
        );
      }
      if (!BATCH_ACTION_KINDS.has(kind)) {
        return invalidArgs(`Invalid action kind "${rawKind.trim()}" in batch step ${i}`);
      }
      stepCanonical = kind.startsWith("ax_")
        ? "machine_ax"
        : kind === "type_text" || kind === "press_key" || kind === "hold_key" || kind === "release_key" || kind === "release_all"
          ? "machine_keyboard"
          : "machine_mouse";
      stepArgs = { ...(rawStep["action"] as Record<string, unknown>), action: kind };
      execTool = stepCanonical;
      execArgs = stepArgs;
    } else if (hasOwn(rawStep, "action") && rawStep["action"] !== undefined && typeof rawStep["action"] !== "string") {
      return invalidArgs(`Batch step ${i} has invalid action`);
    } else {
      const stepTool = typeof rawStep["tool"] === "string" ? rawStep["tool"].trim() : "";
      if (!stepTool) {
        return invalidArgs(`Batch step ${i} missing tool name`);
      }
      if (hasOwn(rawStep, "args") && rawStep["args"] !== undefined && !isPlainRecord(rawStep["args"])) {
        return invalidArgs(`Batch step ${i} args must be a plain object`);
      }
      if (hasOwn(rawStep, "arguments") && rawStep["arguments"] !== undefined && !isPlainRecord(rawStep["arguments"])) {
        return invalidArgs(`Batch step ${i} arguments must be a plain object`);
      }
      const innerArgs = isPlainRecord(rawStep["args"])
        ? rawStep["args"]
        : isPlainRecord(rawStep["arguments"])
          ? rawStep["arguments"]
          : {};
      const mergedArgs =
        typeof rawStep["action"] === "string" && innerArgs["action"] === undefined
          ? { ...innerArgs, action: rawStep["action"] }
          : innerArgs;
      const stepToolLow = stepTool.toLowerCase();
      const stripped = stepToolLow.startsWith("machine_") ? stepToolLow.slice("machine_".length) : stepToolLow;
      if (stripped === "batch") {
        return invalidArgs(`Nested "${stepTool}" is not allowed inside machine_batch`);
      }
      if (stripped === "act") {
        const actField = typeof mergedArgs["action"] === "string" ? mergedArgs["action"].trim().toLowerCase() : "";
        const kindField = typeof mergedArgs["kind"] === "string" ? mergedArgs["kind"].trim().toLowerCase() : "";
        if (actField === "batch" || actField === "machine_batch" || kindField === "batch" || kindField === "machine_batch") {
          return invalidArgs(`Nested "${stepTool}" is not allowed inside machine_batch`);
        }
      }
      const resolvedStep = resolveToolAlias(stepTool, mergedArgs);
      if (!resolvedStep) {
        return {
          ok: false,
          data: {},
          error: {
            code: "unknown_tool",
            message: `Unknown machine tool: ${stepTool}`,
            retryable: false,
          },
        };
      }
      if (resolvedStep.canonicalTool === "machine_batch") {
        return invalidArgs(`Nested "${stepTool}" is not allowed inside machine_batch`);
      }
      stepCanonical = resolvedStep.canonicalTool;
      stepArgs = resolvedStep.args;
      execTool = stepTool;
      execArgs = mergedArgs;
    }

    const polErr = checkToolPolicy(stepCanonical, stepArgs, ctx?.policy);
    if (polErr) return polErr;

    const semErr = preValidateBatchStepSemantics(stepCanonical, stepArgs, ctx, i);
    if (semErr) return semErr;

    validatedSteps.push({
      canonicalTool: stepCanonical,
      args: stepArgs,
      execTool,
      execArgs,
    });
  }

  if (service.getEmergencyStopController().isHalted()) {
    return {
      ok: false,
      data: {},
      error: { code: "emergency_stopped", message: "Emergency stop is active", retryable: false },
    };
  }
  if (ctx.signal?.aborted) {
    return {
      ok: false,
      data: {},
      error: { code: "aborted", message: "Operation aborted", retryable: false },
    };
  }

  const preApprovedByIndex = new Map<number, PreApprovedBatchStep>();
  let axSnap: AxSnapshot | null | undefined = undefined;
  for (let i = 0; i < validatedSteps.length; i += 1) {
    const step = validatedSteps[i]!;
    if (step.canonicalTool === "machine_ax") {
      const actRaw = typeof step.args["action"] === "string" ? step.args["action"].trim().toLowerCase() : "";
      const axAct = actRaw
        ? AX_ACTION_MAP.get(actRaw)
        : step.args["text"] !== undefined && (step.args["ref"] !== undefined || step.args["label"] !== undefined || step.args["target"] !== undefined)
          ? "ax_type"
          : step.args["ref"] !== undefined || step.args["label"] !== undefined || step.args["target"] !== undefined
            ? "ax_press"
            : "ax_query";
      const hasRef =
        (step.args["ref"] ?? step.args["elementRef"] ?? step.args["targetRef"] ?? step.args["id"] ?? step.args["elementId"]) !== undefined;
      if ((axAct === "ax_press" || axAct === "ax_type" || axAct === "ax_focus") && hasRef && axSnap === undefined) {
        axSnap = await service
          .getBackend()
          .queryAccessibility({})
          .catch(() => null);
      }
    }
    let resolvedWindowId: string | undefined;
    if (step.canonicalTool === "machine_windows") {
      const winActRaw = typeof step.args["action"] === "string" ? step.args["action"].trim().toLowerCase() : "list_windows";
      const winMapped = WINDOWS_ACTION_MAP.get(winActRaw) ?? winActRaw;
      if (
        winMapped === "move_resize_window" ||
        winMapped === "window_state" ||
        winMapped === "minimize" ||
        winMapped === "maximize" ||
        winMapped === "restore" ||
        winMapped === "close"
      ) {
        resolvedWindowId = await resolveWindowIdIfNeeded(service, step.args);
      }
    }
    const stepCheck = buildMachineSafetyCheckInput(
      step.canonicalTool,
      step.args,
      ctx,
      axSnap ?? null,
      resolvedWindowId,
    );
    if (!stepCheck) continue;
    const evalRes = await service.evaluateSafety(stepCheck);
    if (evalRes.verdict === "deny" || evalRes.blocked) {
      return {
        ok: false,
        data: {},
        error: {
          code: "safety_denied",
          message: evalRes.reason || "Batch step denied by safety gate",
          retryable: false,
        },
      };
    }
    if (evalRes.verdict === "confirm" && (!ctx.preAuthorized || evalRes.forcePrompt)) {
      if (typeof ctx.authorize !== "function") {
        return {
          ok: false,
          data: {},
          error: {
            code: "authorization_required",
            message: evalRes.reason || "User authorization required",
            retryable: false,
          },
        };
      }
      const decision = await ctx.authorize({
        action: stepCheck.action,
        toolName: stepCheck.tool ?? step.canonicalTool,
        tier: stepCheck.tier ?? "os",
        title: `${stepCheck.tool ?? step.canonicalTool}: ${stepCheck.action}`,
        detail: evalRes.reason || `Authorize ${stepCheck.action}`,
        ...(evalRes.riskLevel ? { riskLevel: evalRes.riskLevel } : {}),
        ...(evalRes.reason ? { reason: evalRes.reason } : {}),
        args: stepCheck.args ?? step.args,
        ...(typeof stepCheck.args?.["command"] === "string" ? { command: stepCheck.args["command"] } : {}),
        ...(typeof stepCheck.args?.["path"] === "string" ? { targetPath: stepCheck.args["path"] } : {}),
        ...(typeof stepCheck.label === "string" && stepCheck.label.trim()
          ? { targetElementName: stepCheck.label.trim() }
          : {}),
        ...(evalRes.approvalHash ? { approvalHash: evalRes.approvalHash } : {}),
        ...(evalRes.forcePrompt ? { forcePrompt: evalRes.forcePrompt } : {}),
        ...(ctx.turn !== undefined ? { turn: ctx.turn } : {}),
        ...(ctx.taintTags ? { taintTags: ctx.taintTags } : {}),
      });
      if (!decision.approved) {
        if ("queued" in decision && decision.queued === true) {
          return {
            ok: true,
            data: {
              queued: true,
              authorizationId: decision.authorizationId,
              ...(decision.reason ? { reason: decision.reason } : {}),
            },
            text: decision.message,
          };
        }
        const deniedCode = "blocked" in decision && decision.blocked ? "safety_denied" : "approval_denied";
        const deniedMsg = "reason" in decision && decision.reason ? decision.reason : "Action approval denied";
        return {
          ok: false,
          data: {},
          error: {
            code: deniedCode,
            message: deniedMsg,
            retryable: false,
          },
        };
      }
      const axLabelNorm =
        step.canonicalTool === "machine_ax" &&
        stepCheck.args?.["ref"] === undefined &&
        typeof stepCheck.label === "string" &&
        stepCheck.label.trim()
          ? stepCheck.label.trim().toLowerCase()
          : undefined;
      const axTextLen =
        axLabelNorm !== undefined &&
        stepCheck.action === "ax_type" &&
        typeof stepCheck.args?.["text"] === "string"
          ? stepCheck.args["text"].length
          : undefined;
      preApprovedByIndex.set(i, {
        decision,
        action: stepCheck.action,
        ...(evalRes.approvalHash ? { approvalHash: evalRes.approvalHash } : {}),
        canonicalDigest: computeSafetyHash(stepCheck.action, stepCheck.args ?? step.args),
        forcePromptMatched: Boolean(evalRes.forcePrompt),
        ...(axLabelNorm !== undefined ? { axLabel: axLabelNorm } : {}),
        ...(axTextLen !== undefined ? { axTextLength: axTextLen } : {}),
        consumed: false,
      });
    }
  }

  const pureSteps: BatchStep[] = [];
  let allPure = true;
  for (const s of rawSteps) {
    const norm = normalizeToPureServiceBatchStep(s);
    if (!norm) {
      allPure = false;
      break;
    }
    pureSteps.push(norm);
  }

  if (allPure) {
    const preApprovedEntries = [...preApprovedByIndex.values()];
    const pureCtx: MachineCallerContext =
      preApprovedEntries.length > 0
        ? {
            ...ctx,
            authorize: async (req) => {
              for (const entry of preApprovedEntries) {
                if (matchAndConsumePreApproved(entry, req)) {
                  return entry.decision;
                }
              }
              return ctx.authorize(req);
            },
          }
        : ctx;
    const res = await service.batch(
      { steps: pureSteps, stopOnError, observeAfter },
      pureCtx,
    );
    return attachBatchReceiptViews(res);
  }

  // Mixed / OS-step batch execution (e.g. machine_fs_ops + machine_terminal_exec)
  const startedAtMs = Date.now();
  const t0 = performance.now();
  const stepResults: Array<{ index: number; result: MachineToolResult }> = [];
  let completedSteps = 0;

  for (let i = 0; i < rawSteps.length; i += 1) {
    if (service.getEmergencyStopController().isHalted()) {
      await safeBatchRelease(service, ctx);
      return attachBatchReceiptViews({
        ok: false,
        data: { completedSteps, totalSteps: rawSteps.length, stepResults, stoppedAtIndex: i },
        error: { code: "emergency_stopped", message: "Emergency stop active during batch", retryable: false },
        receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
      });
    }
    if (ctx.signal?.aborted) {
      await safeBatchRelease(service, ctx);
      return attachBatchReceiptViews({
        ok: false,
        data: { completedSteps, totalSteps: rawSteps.length, stepResults, stoppedAtIndex: i },
        error: { code: "aborted", message: "Batch aborted", retryable: false },
        receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
      });
    }

    const rawStep = rawSteps[i] as Record<string, unknown>;
    const vStep = validatedSteps[i]!;
    const preApproved = preApprovedByIndex.get(i);
    const stepExecCtx: MachineCallerContext = preApproved
      ? {
          ...ctx,
          authorize: async (req) => {
            if (matchAndConsumePreApproved(preApproved, req)) {
              return preApproved.decision;
            }
            return ctx.authorize(req);
          },
        }
      : ctx;

    const stepRes = await executeMachineTool(service, vStep.execTool, vStep.execArgs, stepExecCtx);
    if (stepRes.ok && stepRes.data["queued"] === true) {
      await safeBatchRelease(service, ctx);
      return attachBatchReceiptViews({
        ok: true,
        data: {
          queued: true,
          authorizationId: stepRes.data["authorizationId"],
          ...(stepRes.data["reason"] !== undefined ? { reason: stepRes.data["reason"] } : {}),
          completedSteps,
          totalSteps: rawSteps.length,
          stepResults,
          stoppedAtIndex: i,
        },
        ...(stepRes.text !== undefined ? { text: stepRes.text } : {}),
        receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
      });
    }

    stepResults.push({ index: i, result: stepRes });
    if (stepRes.ok) {
      completedSteps += 1;
    } else if (stopOnError) {
      await safeBatchRelease(service, ctx);
      return attachBatchReceiptViews({
        ok: false,
        data: { completedSteps, totalSteps: rawSteps.length, stepResults, stoppedAtIndex: i, failedStepIndex: i },
        error: stepRes.error ?? { code: "batch_step_failed", message: `Batch step ${i} failed`, retryable: false },
        receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
      });
    }

    const waitAfterMs = rawStep["waitAfterMs"];
    if (typeof waitAfterMs === "number" && Number.isFinite(waitAfterMs) && waitAfterMs > 0) {
      const slept = await sleepInterruptible(Math.min(10_000, waitAfterMs), service, ctx.signal);
      if (slept.stopped || service.getEmergencyStopController().isHalted()) {
        await safeBatchRelease(service, ctx);
        return attachBatchReceiptViews({
          ok: false,
          data: { completedSteps, totalSteps: rawSteps.length, stepResults, stoppedAtIndex: i },
          error: { code: "emergency_stopped", message: "Emergency stop active during batch", retryable: false },
          receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
        });
      }
      if (slept.aborted || ctx.signal?.aborted) {
        await safeBatchRelease(service, ctx);
        return attachBatchReceiptViews({
          ok: false,
          data: { completedSteps, totalSteps: rawSteps.length, stepResults, stoppedAtIndex: i },
          error: { code: "aborted", message: "Batch aborted during waitAfterMs", retryable: false },
          receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
        });
      }
    }
  }

  let obsData: Record<string, unknown> | undefined;
  let obsImages = undefined;
  if (observeAfter) {
    if (service.getEmergencyStopController().isHalted()) {
      await safeBatchRelease(service, ctx);
      return attachBatchReceiptViews({
        ok: false,
        data: { completedSteps, totalSteps: rawSteps.length, stepResults, stoppedAtIndex: rawSteps.length },
        error: { code: "emergency_stopped", message: "Emergency stop active before observeAfter", retryable: false },
        receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
      });
    }
    if (ctx.signal?.aborted) {
      await safeBatchRelease(service, ctx);
      return attachBatchReceiptViews({
        ok: false,
        data: { completedSteps, totalSteps: rawSteps.length, stepResults, stoppedAtIndex: rawSteps.length },
        error: { code: "aborted", message: "Batch aborted before observeAfter", retryable: false },
        receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
      });
    }
    const obsRes = await service.observe({ includeScreenshot: true, forceImage: true }, ctx);
    if (obsRes.ok) {
      obsData = obsRes.data;
      obsImages = obsRes.images;
    }
  }

  const anyFailed = stepResults.some((s) => !s.result.ok);
  return attachBatchReceiptViews({
    ok: !anyFailed || !stopOnError,
    data: {
      completedSteps,
      totalSteps: rawSteps.length,
      failedSteps: stepResults.filter((s) => !s.result.ok).length,
      stepResults,
      ...(obsData ? { observation: obsData } : {}),
    },
    ...(obsImages ? { images: obsImages } : {}),
    receipt: buildBatchSummaryReceipt(resolveBatchSummaryTier(stepResults), t0, startedAtMs),
  });
}

const BATCH_TIER_RANK: Record<MachineControlTier, number> = {
  os: 1,
  cdp: 2,
  ax: 3,
  hid: 4,
};

export function resolveBatchSummaryTier(
  stepResults: ReadonlyArray<{ result: MachineToolResult }>,
): MachineControlTier {
  let best: MachineControlTier | null = null;
  for (const entry of stepResults) {
    const t = entry.result.receipt?.tier;
    if (t && (!best || BATCH_TIER_RANK[t] > BATCH_TIER_RANK[best])) {
      best = t;
    }
  }
  return best ?? "os";
}

function buildBatchSummaryReceipt(tier: MachineControlTier, t0: number, startedAtMs: number): ActionReceipt {
  const totalMs = Math.max(0, Math.round((performance.now() - t0) * 1000) / 1000);
  const endedAtMs = Math.max(startedAtMs, Date.now());
  return {
    action: "batch",
    tier,
    elapsedMs: totalMs,
    timings: {
      gateMs: 0,
      leaseMs: 0,
      dispatchMs: totalMs,
      settleMs: 0,
      captureMs: 0,
      totalMs,
      startedAtMs,
      endedAtMs,
    },
  };
}

async function execEmergencyStop(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  if (args["action"] !== undefined && typeof args["action"] !== "string") {
    return invalidArgs(`Invalid machine_emergency_stop action "${String(args["action"])}"`);
  }
  const startedAtMs = Date.now();
  const t0 = performance.now();
  const rawAction = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "trigger";
  if (rawAction === "status") {
    return service.getStatus();
  }
  if (rawAction === "reset" || rawAction === "clear") {
    const reset = service.resetEmergencyStop();
    const totalMs = Math.max(0, Math.round((performance.now() - t0) * 1000) / 1000);
    return {
      ok: true,
      data: { ...reset, emergencyStopped: false },
      receipt: {
        action: "emergency_stop_reset",
        tier: "os",
        elapsedMs: totalMs,
        timings: {
          gateMs: 0,
          leaseMs: 0,
          dispatchMs: totalMs,
          settleMs: 0,
          captureMs: 0,
          totalMs,
          startedAtMs,
          endedAtMs: Math.max(startedAtMs, Date.now()),
        },
      },
    };
  }
  if (rawAction !== "trigger" && rawAction !== "halt" && rawAction !== "stop") {
    return invalidArgs(`Invalid machine_emergency_stop action "${rawAction}"`);
  }
  const reasonVal = parseOptionalString(args["reason"], "reason");
  if (!reasonVal.ok) return reasonVal.res;
  const reason = reasonVal.value && reasonVal.value.trim() ? reasonVal.value.trim() : "tool_emergency_stop";
  const stopRes = await service.triggerEmergencyStop(reason, { triggeredBy: ctx.callerType });
  const totalMs = Math.max(0, Math.round((performance.now() - t0) * 1000) / 1000);
  return {
    ok: true,
    data: { ...stopRes, emergencyStopped: true },
    receipt: {
      action: "emergency_stop",
      tier: "os",
      elapsedMs: totalMs,
      timings: {
        gateMs: 0,
        leaseMs: 0,
        dispatchMs: totalMs,
        settleMs: 0,
        captureMs: 0,
        totalMs,
        startedAtMs,
        endedAtMs: Math.max(startedAtMs, Date.now()),
      },
    },
  };
}

function resolveTerminalCwd(
  rawCwd: string | undefined,
  ctx: MachineCallerContext,
  label: string,
): { ok: true; cwd: string | undefined } | { ok: false; res: MachineToolResult } {
  const trimmed = rawCwd?.trim() || undefined;
  const workspaceRoot = ctx.policy?.workspaceRoot ?? ctx.workspaceRoot;
  const baseRoot = workspaceRoot ?? ctx.cwd ?? process.cwd();
  const resolved = trimmed ? resolve(baseRoot, expandHome(trimmed)) : workspaceRoot;
  if (workspaceRoot && !ctx.policy?.allowOutsideWorkspace) {
    const checkPath = resolved ?? workspaceRoot;
    if (!isWorkspacePathAllowed(checkPath, [workspaceRoot])) {
      return {
        ok: false,
        res: policyError("policy_denied", `${label} escapes workspaceRoot (${workspaceRoot}): ${trimmed ?? checkPath}`),
      };
    }
    return { ok: true, cwd: checkPath };
  }
  return { ok: true, cwd: resolved };
}

async function execTerminalExec(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const cmd = parseRequiredString(args["command"] ?? args["cmd"] ?? args["script"], "command");
  if (!cmd.ok) return cmd.res;
  const cwdVal = parseOptionalString(args["cwd"] ?? args["workingDirectory"] ?? args["dir"], "cwd");
  if (!cwdVal.ok) return cwdVal.res;
  const timeoutMs = parseOptionalFiniteNumber(args["timeoutMs"] ?? args["timeout"], "timeoutMs");
  if (!timeoutMs.ok) return timeoutMs.res;
  const maxOutputChars = parseOptionalFiniteNumber(args["maxOutputChars"], "maxOutputChars");
  if (!maxOutputChars.ok) return maxOutputChars.res;

  let env: Record<string, string> | undefined;
  if (args["env"] !== undefined) {
    if (!isPlainRecord(args["env"])) {
      return invalidArgs("env must be a plain object mapping strings to strings");
    }
    env = {};
    for (const [k, v] of Object.entries(args["env"])) {
      if (typeof v !== "string") {
        return invalidArgs(`env.${k} must be a string`);
      }
      Object.defineProperty(env, k, { value: v, enumerable: true, configurable: true, writable: true });
    }
  }

  const cwdResolved = resolveTerminalCwd(cwdVal.value, ctx, "Terminal cwd");
  if (!cwdResolved.ok) return cwdResolved.res;
  const effectiveCwd = cwdResolved.cwd;

  return service.terminalExec(
    {
      command: cmd.value,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(env ? { env } : {}),
      ...(timeoutMs.value !== undefined ? { timeoutMs: timeoutMs.value } : {}),
      ...(maxOutputChars.value !== undefined ? { maxOutputChars: maxOutputChars.value } : {}),
    },
    ctx,
  );
}

async function execTerminalSession(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const rawAction = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  const action =
    rawAction === "start" || rawAction === "create"
      ? "start"
      : rawAction === "write"
        ? "write"
        : rawAction === "read"
          ? "read"
          : rawAction === "signal"
            ? "signal"
            : rawAction === "kill" || rawAction === "close"
              ? "kill"
              : rawAction === "list"
                ? "list"
                : null;
  if (!action) {
    return invalidArgs(`Invalid machine_terminal_session action "${String(args["action"])}"`);
  }

  if (action === "list") {
    return service.terminalListSessions(ctx);
  }

  if (action === "start") {
    const cmdVal = parseOptionalString(args["command"] ?? args["cmd"], "command");
    if (!cmdVal.ok) return cmdVal.res;
    const cwdVal = parseOptionalString(args["cwd"] ?? args["workingDirectory"] ?? args["dir"], "cwd");
    if (!cwdVal.ok) return cwdVal.res;
    const waitMs = parseOptionalFiniteNumber(args["waitMs"], "waitMs");
    if (!waitMs.ok) return waitMs.res;

    let env: Record<string, string> | undefined;
    if (args["env"] !== undefined) {
      if (!isPlainRecord(args["env"])) {
        return invalidArgs("env must be a plain object mapping strings to strings");
      }
      env = {};
      for (const [k, v] of Object.entries(args["env"])) {
        if (typeof v !== "string") {
          return invalidArgs(`env.${k} must be a string`);
        }
        Object.defineProperty(env, k, { value: v, enumerable: true, configurable: true, writable: true });
      }
    }

    const cwdResolved = resolveTerminalCwd(cwdVal.value, ctx, "Terminal session cwd");
    if (!cwdResolved.ok) return cwdResolved.res;
    const effectiveCwd = cwdResolved.cwd;

    const command =
      cmdVal.value && cmdVal.value.trim()
        ? cmdVal.value.trim()
        : process.platform === "win32"
          ? "powershell.exe"
          : "bash";

    const res = await service.terminalStartSession(
      {
        command,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(env ? { env } : {}),
        ...(args["pty"] !== undefined ? { pty: Boolean(args["pty"]) } : {}),
        ...(waitMs.value !== undefined ? { waitMs: waitMs.value } : {}),
      },
      ctx,
    );
    if (res.ok && isPlainRecord(res.data["summary"]) && typeof res.data["summary"]["id"] === "string") {
      res.data["sessionId"] = res.data["summary"]["id"];
      res.data["id"] = res.data["summary"]["id"];
    }
    return res;
  }

  const sessionId = parseRequiredString(args["sessionId"] ?? args["id"] ?? args["terminalId"], "sessionId");
  if (!sessionId.ok) return sessionId.res;

  if (action === "write") {
    const inputVal = parseRequiredString(args["input"] ?? args["stdin"] ?? args["data"], "input", true);
    if (!inputVal.ok) return inputVal.res;
    const waitMs = parseOptionalFiniteNumber(args["waitMs"], "waitMs");
    if (!waitMs.ok) return waitMs.res;
    const res = await service.terminalWriteSession(
      sessionId.value,
      inputVal.value,
      {
        ...(waitMs.value !== undefined ? { waitMs: waitMs.value } : {}),
        ...(args["appendNewline"] !== undefined ? { appendNewline: Boolean(args["appendNewline"]) } : {}),
      },
      ctx,
    );
    if (res.ok && typeof res.data["output"] === "string") {
      res.data["stdout"] = res.data["output"];
    }
    return res;
  }

  if (action === "read") {
    const waitMs = parseOptionalFiniteNumber(args["waitMs"], "waitMs");
    if (!waitMs.ok) return waitMs.res;
    const tailChars = parseOptionalFiniteNumber(args["tailChars"], "tailChars");
    if (!tailChars.ok) return tailChars.res;
    const res = await service.terminalReadSession(
      sessionId.value,
      {
        ...(waitMs.value !== undefined ? { waitMs: waitMs.value } : {}),
        ...(tailChars.value !== undefined ? { tailChars: tailChars.value } : {}),
      },
      ctx,
    );
    if (res.ok && typeof res.data["output"] === "string") {
      res.data["stdout"] = res.data["output"];
    }
    return res;
  }

  if (action === "signal") {
    const sigRaw = args["signal"] ?? args["sig"];
    const sig = sigRaw === undefined ? "SIGINT" : sigRaw;
    if (sig !== "SIGINT" && sig !== "SIGTERM" && sig !== "SIGKILL") {
      return invalidArgs(`Invalid terminal session signal "${String(sig)}"; expected SIGINT, SIGTERM, or SIGKILL`);
    }
    return service.terminalSignalSession(sessionId.value, sig, ctx);
  }

  return service.terminalKillSession(sessionId.value, ctx);
}

async function execFsOps(
  service: MachineControlService,
  args: Record<string, unknown>,
  ctx: MachineCallerContext,
): Promise<MachineToolResult> {
  const rawActionCandidate =
    hasOwn(args, "action") && args["action"] !== undefined
      ? args["action"]
      : hasOwn(args, "op") && args["op"] !== undefined
        ? args["op"]
        : hasOwn(args, "operation") && args["operation"] !== undefined
          ? args["operation"]
          : undefined;
  if (typeof rawActionCandidate !== "string") {
    return invalidArgs(`Invalid machine_fs_ops action "${String(rawActionCandidate)}"`);
  }
  const rawAction = rawActionCandidate.trim().toLowerCase() as FsOpAction;
  if (!ALL_FS_ACTIONS.includes(rawAction)) {
    return invalidArgs(`Invalid machine_fs_ops action "${rawActionCandidate}"`);
  }

  const pathVal = parseOptionalString(args["path"] ?? args["filePath"] ?? args["targetPath"] ?? args["from"], "path");
  if (!pathVal.ok) return pathVal.res;
  const cwdVal = parseOptionalString(args["cwd"] ?? args["root"] ?? args["workspaceRoot"], "cwd");
  if (!cwdVal.ok) return cwdVal.res;
  const destVal = parseOptionalString(args["destination"] ?? args["dest"] ?? args["to"], "destination");
  if (!destVal.ok) return destVal.res;
  const queryVal = parseOptionalString(args["query"] ?? args["pattern"], "query");
  if (!queryVal.ok) return queryVal.res;

  if (rawAction === "write") {
    const contentVal = parseRequiredString(args["content"] ?? args["text"] ?? args["data"], "content", true);
    if (!contentVal.ok) return contentVal.res;
  }
  if (rawAction === "edit") {
    const oldVal = parseRequiredString(args["oldText"], "oldText");
    if (!oldVal.ok) return oldVal.res;
    const newVal = parseRequiredString(args["newText"] ?? "", "newText", true);
    if (!newVal.ok) return newVal.res;
  }
  if ((rawAction === "move" || rawAction === "copy") && (!destVal.value || !destVal.value.trim())) {
    return invalidArgs(`fs_ops(${rawAction}) requires destination`);
  }
  if (rawAction === "grep" && (!queryVal.value || !queryVal.value.trim())) {
    return invalidArgs("fs_ops(grep) requires query");
  }

  const startLine = parseOptionalFiniteNumber(args["startLine"], "startLine");
  if (!startLine.ok) return startLine.res;
  const endLine = parseOptionalFiniteNumber(args["endLine"], "endLine");
  if (!endLine.ok) return endLine.res;
  const limit = parseOptionalFiniteNumber(args["limit"], "limit");
  if (!limit.ok) return limit.res;
  const maxDepth = parseOptionalFiniteNumber(args["maxDepth"], "maxDepth");
  if (!maxDepth.ok) return maxDepth.res;

  const req: FsOpRequest = {
    action: rawAction,
    ...(pathVal.value !== undefined ? { path: pathVal.value } : {}),
    ...(typeof args["project"] === "string" ? { project: args["project"] } : {}),
    ...(cwdVal.value !== undefined ? { cwd: cwdVal.value } : {}),
    ...(queryVal.value !== undefined ? { query: queryVal.value } : {}),
    ...(rawAction === "write" ? { content: String(args["content"] ?? args["text"] ?? args["data"]) } : {}),
    ...(typeof args["oldText"] === "string" ? { oldText: args["oldText"] } : {}),
    ...(typeof args["newText"] === "string" ? { newText: args["newText"] } : {}),
    ...(args["replaceAll"] !== undefined ? { replaceAll: Boolean(args["replaceAll"]) } : {}),
    ...(destVal.value !== undefined ? { destination: destVal.value } : {}),
    ...(startLine.value !== undefined ? { startLine: startLine.value } : {}),
    ...(endLine.value !== undefined ? { endLine: endLine.value } : {}),
    ...(limit.value !== undefined ? { limit: limit.value } : {}),
    ...(args["recursive"] !== undefined ? { recursive: Boolean(args["recursive"]) } : {}),
    ...(maxDepth.value !== undefined ? { maxDepth: maxDepth.value } : {}),
  };

  const res = await service.fsOp(req, ctx);
  if (!res.ok && (res.data["errorCode"] === "safety_denied" || res.data["errorCode"] === "policy_denied")) {
    const mappedCode = res.data["errorCode"];
    const { errorCode: _ec, ...restData } = res.data;
    return {
      ...res,
      data: restData,
      ...(res.error
        ? {
            error: {
              ...res.error,
              code: mappedCode,
            },
          }
        : {}),
    };
  }
  return res;
}
