import { createHash } from "node:crypto";
import path from "node:path";
import { isProtectedProjectPath } from "../assistant/brain-step.js";
import { isBlockedCaptureWindow } from "../assistant/secrets.js";
import type {
  AxElement,
  AxSnapshot,
  MachineCallerContext,
  MachineControlTier,
  MachineRiskLevel,
  MachineSafetyEvaluation,
  MachineSafetyHooks,
  WindowInfo,
} from "./types.js";
import type { SafetyEventRecord } from "./emergency.js";

export interface SafetyCheckInput {
  tool?: string;
  action: string;
  tier?: MachineControlTier;
  args?: Record<string, unknown>;
  ctx?: Partial<MachineCallerContext>;
  targetWindow?: WindowInfo | null;
  targetElement?: AxElement | null;
  targetSnapshot?: AxSnapshot | null;
  label?: string;
  dialogText?: string;
  focusedKnown?: boolean;
  heldKeys?: readonly string[];
}

export interface SafetyCheckResult extends MachineSafetyEvaluation {
  ok: boolean;
  verdict: "allow" | "confirm" | "deny";
  decision: "allow" | "confirm" | "block";
  blocked: boolean;
  requiresConfirmation: boolean;
  flagged: boolean;
  homoglyphDetected: boolean;
  fastPath: boolean;
  forcePrompt: boolean;
  layer: 0 | 1 | 2 | 3 | 4;
  riskLevel: MachineRiskLevel;
  riskScore: number;
  reason: string;
  approvalHash?: string;
  matchedRule?: string;
}

export type RiskScorer = (input: SafetyCheckInput) => number | Promise<number>;

export interface MachineSafetyGateOptions {
  riskScorer?: RiskScorer;
  riskThreshold?: number;
  riskScorerTimeoutMs?: number;
  maxArgDepth?: number;
  maxRecentEvents?: number;
}

export interface Layer4Readings {
  r0_rawTrim: string;
  r1_stripInvisible: string;
  r2_stripCombining: string;
  r3_homoglyphFold: string;
  r4_cleanedSpaceCollapsed: string;
  homoglyphDetected: boolean;
}

// =====================================================================================================================
// Input Validation Helpers (Fail-Closed)
// =====================================================================================================================

export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function checkMaxDepth(
  value: unknown,
  maxDepth = 20,
): { ok: true } | { ok: false; reason: string } {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  const visiting = new WeakSet<object>();

  const walk = (node: unknown, depth: number): string | null => {
    if (depth > maxDepth) {
      return `Input nesting exceeds maximum depth (${maxDepth})`;
    }
    if (typeof node === "string") {
      if (hasLoneSurrogate(node)) {
        return "Input contains unpaired UTF-16 surrogate";
      }
      return null;
    }
    if (node === null || typeof node !== "object") {
      return null;
    }
    if (node instanceof Uint8Array || Buffer.isBuffer(node) || node instanceof Date || node instanceof RegExp) {
      return null;
    }
    if (visiting.has(node)) {
      return "Input contains circular object reference";
    }
    visiting.add(node);
    try {
      if (Array.isArray(node)) {
        for (const item of node) {
          const err = walk(item, depth + 1);
          if (err) return err;
        }
      } else {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (hasLoneSurrogate(k)) {
            return "Input key contains unpaired UTF-16 surrogate";
          }
          const err = walk(v, depth + 1);
          if (err) return err;
        }
      }
    } finally {
      visiting.delete(node);
    }
    return null;
  };

  const err = walk(stack[0]!.node, 0);
  return err ? { ok: false, reason: err } : { ok: true };
}

function canonicalJsonForHash(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return "null";
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      throw new TypeError("Circular object reference");
    }
    seen.add(value);
    try {
      if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
        return canonicalJsonForHash((value as { toJSON: () => unknown }).toJSON(), seen);
      }
      if (Array.isArray(value)) {
        const items = value.map((item) =>
          item === undefined || typeof item === "function" || typeof item === "symbol"
            ? "null"
            : canonicalJsonForHash(item, seen),
        );
        return `[${items.join(",")}]`;
      }
      const rec = value as Record<string, unknown>;
      const keys = Object.keys(rec).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const v = rec[k];
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        parts.push(`${JSON.stringify(k)}:${canonicalJsonForHash(v, seen)}`);
      }
      return `{${parts.join(",")}}`;
    } finally {
      seen.delete(value);
    }
  }
  return "null";
}

function normalizeArgsForSafetyHash(
  actionLow: string,
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!args) return {};
  const out: Record<string, unknown> = { ...args };
  if (typeof out["kind"] === "string" && out["kind"].trim().toLowerCase() === actionLow) {
    delete out["kind"];
  }
  if (typeof out["action"] === "string" && out["action"].trim().toLowerCase() === actionLow) {
    delete out["action"];
  }
  return out;
}

export function computeSafetyHash(action: string, args: Record<string, unknown> | undefined): string {
  const actionLow = action.trim().toLowerCase();
  try {
    const normalizedArgs = normalizeArgsForSafetyHash(actionLow, args);
    return createHash("sha256")
      .update(canonicalJsonForHash({ action: actionLow, args: normalizedArgs }))
      .digest("hex");
  } catch {
    return createHash("sha256").update(actionLow).digest("hex");
  }
}

// =====================================================================================================================
// Layer 1: Shell Obfuscation Normalization & Hard-Deny Rules (POSIX + Windows + Secret Paths)
// =====================================================================================================================

const INVISIBLE_SHELL_CHARS_RE =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

function decodeAnsiCEscapes(body: string, allowLeadingZeroOctal = false): string {
  return body.replace(
    /\\(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{1,8})|u\{([0-9A-Fa-f]+)\}|0([0-7]{3})|([0-7]{1,3})|([abefnrtv\\'"?]))/g,
    (
      _m,
      hex: string | undefined,
      u4: string | undefined,
      u8: string | undefined,
      uBrace: string | undefined,
      oct0: string | undefined,
      oct: string | undefined,
      esc: string | undefined,
    ) => {
      if (hex) return String.fromCharCode(parseInt(hex, 16));
      if (u4) return String.fromCodePoint(parseInt(u4, 16));
      if (u8) {
        const cp = parseInt(u8, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      }
      if (uBrace) {
        const cp = parseInt(uBrace, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      }
      if (oct0) {
        return allowLeadingZeroOctal
          ? String.fromCharCode(parseInt(oct0, 8) & 0xff)
          : String.fromCharCode(parseInt(oct0.slice(0, 2), 8) & 0xff) + oct0.slice(2);
      }
      if (oct) return String.fromCharCode(parseInt(oct, 8) & 0xff);
      switch (esc) {
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        case "v":
          return "\v";
        case "a":
          return "\x07";
        case "b":
          return "\b";
        case "e":
          return "\x1b";
        case "f":
          return "\f";
        case "\\":
          return "\\";
        case "'":
          return "'";
        case '"':
          return '"';
        case "?":
          return "?";
        default:
          return "";
      }
    },
  );
}

function stripShellQuotesAndBackslashes(input: string): { ifsExpanded: string; quoteStripped: string; backslashStripped: string } {
  const ifsExpanded = input.replace(/\$\{IFS(?::-[^}]*)?\}|\$IFS\b/g, " ");
  let quoteStripped = ifsExpanded;
  for (let i = 0; i < 16; i += 1) {
    const next = quoteStripped
      .replace(/''|""/g, "")
      .replace(/(['"])([^'"\s]+)\1/g, "$2")
      .replace(/(^|[\s(|;&])(['"])([^'"]+)\2(?=\s|$|[)|;&])/g, "$1$3");
    if (next === quoteStripped) break;
    quoteStripped = next;
  }
  const backslashStripped = quoteStripped.replace(/\\([A-Za-z0-9_./~-])/g, "$1");
  return { ifsExpanded, quoteStripped, backslashStripped };
}

export function normalizeShellForDeny(raw: string): string[] {
  const views = new Set<string>();
  const add = (s: string) => {
    const trimmed = s.trim();
    if (trimmed) views.add(trimmed);
  };

  add(raw);

  // Strip invisible/zero-width chars and join backslash-newline continuations
  const noInvis = raw
    .replace(INVISIBLE_SHELL_CHARS_RE, "")
    .replace(/\\\r?\n/g, "");
  add(noInvis);

  // Decode ANSI-C $'...' strings
  const decodedAnsi = noInvis.replace(/\$'((?:\\.|[^'\\])*)'/g, (_m, inner: string) =>
    decodeAnsiCEscapes(inner, false),
  );
  add(decodedAnsi);

  const primary = stripShellQuotesAndBackslashes(decodedAnsi);
  add(primary.ifsExpanded);
  add(primary.quoteStripped);
  add(primary.backslashStripped);

  // Also decode C-style escapes (\xHH, \uHHHH, \0ooo, \n, \t, etc.) inside quoted literals (e.g. printf/echo -e)
  for (const seed of [decodedAnsi, primary.quoteStripped]) {
    const decodedQuoted = seed
      .replace(/'([^']*)'/g, (_m, inner: string) => `'${decodeAnsiCEscapes(inner, true)}'`)
      .replace(/"((?:\\.|[^"\\])*)"/g, (_m, inner: string) => `"${decodeAnsiCEscapes(inner, true)}"`);
    if (decodedQuoted !== seed) {
      add(decodedQuoted);
      const secondary = stripShellQuotesAndBackslashes(decodedQuoted);
      add(secondary.ifsExpanded);
      add(secondary.quoteStripped);
      add(secondary.backslashStripped);
    }
  }

  // Collapse redundant root slash/dot forms (/./, //, /// -> /) and whitespace on all views
  for (const v of [...views]) {
    add(v.replace(/(^|\s)\/(?:\.\/|\/)+(?=\s|$|\*|[;&|)])/g, "$1/"));
  }
  for (const v of [...views]) {
    add(v.replace(/\s+/g, " "));
  }

  return [...views];
}

const POSIX_HARD_DENY_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: "posix_mkfs",
    re: /(?:^|[;&|(\s])(?:sudo\s+)?(?:\/(?:usr\/)?sbin\/)?mkfs(?:\.[a-z0-9]+)?\b/i,
  },
  {
    name: "posix_fork_bomb",
    re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  },
  {
    name: "posix_power_state",
    re: /(?:^|[;&|(\s])(?:sudo\s+)?(?:shutdown|reboot|poweroff|halt|init\s+[06])\b/i,
  },
  {
    name: "macos_diskutil_or_csrutil",
    re: /\b(?:diskutil\s+erase(?:Disk|Volume)|csrutil\s+disable)\b/i,
  },
  {
    name: "posix_process_subst_shell",
    re: /\b(?:bash|sh|zsh)\s+<\(\s*(?:curl|wget)\b/i,
  },
  {
    name: "posix_chmod_root",
    re: /\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx)\s+(?:--\s+)?\/(?:\s|$|\*|[;&|])/i,
  },
  {
    name: "posix_dev_overwrite",
    re: /(?:^|[;&|]\s*)(?:>\s*\/dev\/(?:sd|hd|vd|nvme|disk)|:\s*>\s*\/etc\/(?:passwd|shadow|sudoers))/i,
  },
];

const WINDOWS_HARD_DENY_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: "win_format_volume",
    re: /\bFormat-Volume\b/i,
  },
  {
    name: "win_diskpart",
    re: /\bdiskpart(?:\.exe)?\b/i,
  },
  {
    name: "win_bcdedit",
    re: /\bbcdedit(?:\.exe)?\b/i,
  },
  {
    name: "win_cipher_wipe",
    re: /\bcipher(?:\.exe)?\s+\/w\b/i,
  },
  {
    name: "win_vssadmin_shadow",
    re: /\bvssadmin(?:\.exe)?\s+delete\s+shadows\b/i,
  },
  {
    name: "win_sc_delete",
    re: /\bsc(?:\.exe)?\s+delete\b/i,
  },
  {
    name: "win_reg_destructive",
    re: /\breg(?:\.exe)?\s+(?:delete\s+(?:HKLM|HKCU|HKCR|HKEY_)|import|restore)\b/i,
  },
  {
    name: "win_taskkill_critical",
    re: /\btaskkill(?:\.exe)?\s+\/f\s+\/im\s+(?:csrss|lsass|wininit|services|smss|svchost|explorer)(?:\.exe)?\b/i,
  },
  {
    name: "win_stop_restart_computer",
    re: /\b(?:Stop-Computer|Restart-Computer)\b/i,
  },
  {
    name: "win_shutdown",
    re: /\bshutdown(?:\.exe)?\s+\/[srp]\b/i,
  },
  {
    name: "win_powershell_encoded",
    re: /\b(?:powershell|pwsh)(?:\.exe)?\s+-(?:e|en|enc|encodedcommand)\b/i,
  },
];

const BASE64_CMD_RE = /(?:^|\s)(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?base64(?=\s|$)/i;
const BASE32_CMD_RE = /(?:^|\s)(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?base32(?=\s|$)/i;
const OPENSSL_ENC_CMD_RE = /(?:^|\s)(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?openssl\s+enc(?=\s|$)/i;
const XXD_CMD_RE = /(?:^|\s)(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?xxd(?=\s|$)/i;
const DECODE_FLAG_RE = /(?:^|\s)(?:-[a-ce-zA-CE-Z]*[dD][a-zA-Z0-9]*|--decode(?:=\S+)?)(?=$|[\s)`;|&'"])/;
const OPENSSL_DECODE_FLAG_RE = /(?:^|\s)(?:-d|--decode(?:=\S+)?)(?=$|[\s)`;|&'"])/;
const XXD_REVERT_FLAG_RE = /(?:^|\s)(?:-[a-qs-zA-QS-Z]*r[a-zA-Z0-9]*|--revert)(?=$|[\s)`;|&'"])/;

const ENCODED_EXEC_CONTEXT_RE =
  /(?:\beval\b|\$\(|`|\b(?:sh|bash|zsh|dash|ksh|ash|pwsh|powershell)\s+(?:-[a-zA-Z]*c|--command)\b|\bxargs\b|\|)/i;

const INLINE_DECODE_CUE_RE =
  /\b(?:base64(?:_?decode)?|base32(?:_?decode)?|b64decode|b32decode|b16decode|fromhex|unhexlify|hex2bin|hex|pack|Buffer\.from|atob|decode64|decode|fromCharCode|fromCodePoint|chr)\b/i;

const INLINE_DANGEROUS_CUE_RE =
  /\b(?:exec|execSync|execFile|execFileSync|system|spawn|spawnSync|eval|popen|subprocess|child_process|fromhex|unhexlify|pack|Buffer\.from|base64(?:_?decode)?|base32(?:_?decode)?|b64decode|b32decode|atob|decode64|decode|shell_exec|passthru|proc_open|hex2bin|__import__|__builtins__|__dict__|getattr|setattr|importlib|fromCharCode|fromCodePoint|TextDecoder|Uint8Array|ctypes|pty|codecs|shutil|rmtree|rmSync|rm_rf|unlinkSync|unlink|rmdir|getBuiltinModule|getOwnPropertyDescriptors?|FileUtils|qx|v\d+(?:\.\d+){3,})\b|\b(?:chr|require|import|bytes)\s*\(|(?:^|[^.\w$])(?:vars|globals|dir)\s*\(|Reflect\s*\.|\.reverse\b|\[\s*:\s*:\s*-1\s*\]|os\.(?:system|popen|exec|spawn|remove|removedirs|truncate|rmdir|kill|fork)|shutil\.(?:rmtree|move)|fs\.(?:promises\.)?rm\b|process\.(?:mainModule|binding|dlopen)|\b(?:process|String|Buffer|global|globalThis)\s*\[/i;

const REV_CMD_RE = /(?:^|\s)(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?rev(?=\s|$)/i;

type InterpreterKind = "python" | "perl" | "node" | "ruby" | "php";

function unquoteShellToken(raw: string): string {
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i]!;
    if (ch === "'") {
      i += 1;
      while (i < len && raw[i] !== "'") {
        out += raw[i]!;
        i += 1;
      }
      if (i < len && raw[i] === "'") i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < len && raw[i] !== '"') {
        if (raw[i] === "\\" && i + 1 < len) {
          const nxt = raw[i + 1]!;
          if (nxt === '"' || nxt === "\\" || nxt === "$" || nxt === "`") {
            out += nxt;
            i += 2;
            continue;
          }
        }
        out += raw[i]!;
        i += 1;
      }
      if (i < len && raw[i] === '"') i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < len) {
      out += raw[i + 1]!;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function matchInterpreterKind(rawTok: string): InterpreterKind | null {
  let cleaned = unquoteShellToken(rawTok);
  if (cleaned.startsWith('"') || cleaned.startsWith("'")) {
    cleaned = cleaned.slice(1);
  }
  if (!cleaned) return null;
  const base = path.posix.basename(cleaned).toLowerCase();
  if (/^python[23]?(?:\.\d+)?$/.test(base)) return "python";
  if (/^perl(?:\d+(?:\.\d+)*)?$/.test(base)) return "perl";
  if (base === "node" || base === "nodejs") return "node";
  if (/^ruby(?:\d+(?:\.\d+)*)?$/.test(base)) return "ruby";
  if (/^php(?:\d+(?:\.\d+)*)?$/.test(base)) return "php";
  return null;
}

const SUDO_ARG_FLAGS = new Set(["-u", "-g", "-p", "-C", "-h", "-r", "-t", "-U", "-D", "-R", "-T"]);
const SUDO_LONG_ARG_FLAGS = new Set([
  "--user",
  "--group",
  "--prompt",
  "--close-from",
  "--host",
  "--role",
  "--type",
  "--other-user",
  "--chdir",
  "--chroot",
]);
const ENV_ARG_FLAGS = new Set(["-u", "-C", "--unset", "--chdir"]);
const COMMAND_FLAGS = new Set(["-p", "-v", "-V"]);
const EXEC_ARG_FLAGS = new Set(["-a"]);
const STDBUF_ARG_FLAGS = new Set(["-i", "-o", "-e", "--input", "--output", "--error"]);
const TIME_ARG_FLAGS = new Set(["-o", "-f", "--output", "--format"]);
const NICE_ARG_FLAGS = new Set(["-n", "--adjustment"]);
const IONICE_ARG_FLAGS = new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata"]);
const TIMEOUT_ARG_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const XARGS_ARG_FLAGS = new Set([
  "-n",
  "-P",
  "-I",
  "-J",
  "-L",
  "-d",
  "-E",
  "-s",
  "-a",
  "--max-args",
  "--max-procs",
  "--replace",
  "--max-lines",
  "--delimiter",
  "--eof",
  "--max-chars",
  "--arg-file",
]);
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const SHELL_ARG_FLAGS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
const SIMPLE_WRAPPERS = new Set(["nohup", "builtin", "busybox"]);
const PIPE_TARGET_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "pwsh", "powershell", "eval", "source", "."]);
const PIPE_DECODE_COMMANDS = new Set(["base64", "base32", "openssl", "xxd"]);
const NODE_VALUE_LONG_FLAGS = new Set([
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--env-file-if-exists",
  "--conditions",
  "--input-type",
  "--title",
  "--redirect-warnings",
  "--diagnostic-dir",
  "--report-dir",
  "--report-filename",
  "--report-signal",
  "--cpu-prof-dir",
  "--cpu-prof-name",
  "--cpu-prof-interval",
  "--heap-prof-dir",
  "--heap-prof-name",
  "--heap-prof-interval",
  "--heapsnapshot-signal",
  "--heapsnapshot-near-heap-limit",
  "--max-old-space-size",
  "--max-http-header-size",
  "--dns-result-order",
  "--inspect-port",
  "--inspect",
  "--inspect-brk",
  "--debug-port",
  "--v8-pool-size",
  "--openssl-config",
  "--icu-data-dir",
  "--watch-path",
  "--trace-event-file-pattern",
  "--trace-event-categories",
  "--experimental-sea-config",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-shard",
  "--test-name-pattern",
  "--experimental-default-type",
  "--snapshot-blob",
]);
const INTERP_BOOL_LONG_FLAGS = new Set([
  "--version",
  "--help",
  "--check",
  "--interactive",
  "--zero-fill-buffers",
  "--enable-source-maps",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--trace-warnings",
  "--trace-uncaught",
  "--throw-deprecation",
  "--pending-deprecation",
  "--disable-gems",
  "--experimental-strip-types",
  "--experimental-modules",
  "--experimental-vm-modules",
  "--experimental-detect-module",
  "--experimental-require-module",
  "--watch",
  "--test",
  "--frozen-intrinsics",
  "--disallow-code-generation-from-strings",
  "--jitless",
  "--expose-gc",
  "--predictable",
  "--isolated",
  "--verbose",
  "--quiet",
]);

interface TokenCursor {
  peek(): string | null;
  next(): string | null;
  prepend(extra: string): void;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

function scanBalancedParenEnd(str: string, startAfterOpen: number): number {
  let p = startAfterOpen;
  const len = str.length;
  let depth = 1;
  while (p < len && depth > 0) {
    const ch = str[p]!;
    if (ch === "'") {
      p += 1;
      while (p < len && str[p] !== "'") p += 1;
      if (p < len) p += 1;
      continue;
    }
    if (ch === '"') {
      p += 1;
      while (p < len && str[p] !== '"') {
        if (str[p] === "\\" && p + 1 < len) {
          p += 2;
          continue;
        }
        p += 1;
      }
      if (p < len) p += 1;
      continue;
    }
    if (ch === "\\" && p + 1 < len) {
      p += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    p += 1;
  }
  return p;
}

function createTokenCursor(str: string): TokenCursor {
  let buf = str;
  let pos = 0;
  let cachedTok: string | null | undefined;
  let cachedEnd = 0;
  let prepends = 0;

  const readAt = (): void => {
    const len = buf.length;
    let p = pos;
    while (p < len && isAsciiWhitespace(buf.charCodeAt(p))) {
      p += 1;
    }
    if (p >= len) {
      cachedTok = null;
      cachedEnd = len;
      return;
    }
    const start = p;
    while (p < len) {
      const code = buf.charCodeAt(p);
      if (isAsciiWhitespace(code)) break;
      const ch = buf[p]!;
      if (ch === "'") {
        p += 1;
        while (p < len && buf[p] !== "'") p += 1;
        if (p < len) p += 1;
        continue;
      }
      if (ch === '"') {
        p += 1;
        while (p < len && buf[p] !== '"') {
          if (buf[p] === "\\" && p + 1 < len) {
            p += 2;
            continue;
          }
          p += 1;
        }
        if (p < len) p += 1;
        continue;
      }
      if (ch === "\\" && p + 1 < len) {
        p += 2;
        continue;
      }
      if ((ch === "<" || ch === ">" || ch === "$") && p + 1 < len && buf[p + 1] === "(") {
        p = scanBalancedParenEnd(buf, p + 2);
        continue;
      }
      p += 1;
    }
    cachedTok = buf.slice(start, p);
    cachedEnd = p;
  };

  return {
    peek(): string | null {
      if (cachedTok === undefined) readAt();
      return cachedTok!;
    },
    next(): string | null {
      if (cachedTok === undefined) readAt();
      const res = cachedTok!;
      pos = cachedEnd;
      cachedTok = undefined;
      return res;
    },
    prepend(extra: string): void {
      if (!extra || prepends >= 8 || extra.length > 65536) return;
      buf = `${extra} ${buf.slice(pos)}`;
      pos = 0;
      cachedTok = undefined;
      prepends += 1;
    },
  };
}

function skipWrapperTokens(cursor: TokenCursor, opts: { stopAtShell?: boolean } = {}): void {
  while (true) {
    const raw = cursor.peek();
    if (raw === null) return;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      cursor.next();
      continue;
    }
    const unquoted = unquoteShellToken(raw);
    const base = path.posix.basename(unquoted).toLowerCase();
    if (base === "sudo") {
      cursor.next();
      while (true) {
        const flag = cursor.peek();
        if (!flag || !flag.startsWith("-")) break;
        if (flag === "--") {
          cursor.next();
          break;
        }
        cursor.next();
        if (SUDO_ARG_FLAGS.has(flag) || SUDO_LONG_ARG_FLAGS.has(flag)) {
          cursor.next();
        }
      }
      continue;
    }
    if (base === "command") {
      cursor.next();
      while (true) {
        const tok = cursor.peek();
        if (!tok || !tok.startsWith("-")) break;
        if (tok === "--") {
          cursor.next();
          break;
        }
        if (COMMAND_FLAGS.has(tok) || /^-[pvV]+$/.test(tok)) {
          cursor.next();
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "exec") {
      cursor.next();
      while (true) {
        const tok = cursor.peek();
        if (!tok || !tok.startsWith("-")) break;
        if (tok === "--") {
          cursor.next();
          break;
        }
        cursor.next();
        if (EXEC_ARG_FLAGS.has(tok) || /^-[cl]*a$/.test(tok)) {
          cursor.next();
        }
      }
      continue;
    }
    if (base === "stdbuf") {
      cursor.next();
      while (true) {
        const tok = cursor.peek();
        if (!tok || !tok.startsWith("-")) break;
        if (tok === "--") {
          cursor.next();
          break;
        }
        cursor.next();
        if (STDBUF_ARG_FLAGS.has(tok)) {
          cursor.next();
        }
      }
      continue;
    }
    if (base === "env") {
      cursor.next();
      while (true) {
        const tok = cursor.peek();
        if (tok === null) break;
        if (tok === "--") {
          cursor.next();
          break;
        }
        if (tok.startsWith("--split-string=")) {
          cursor.next();
          cursor.prepend(unquoteShellToken(tok.slice("--split-string=".length)));
          break;
        }
        if (tok === "-S" || tok === "--split-string" || /^-[a-zA-Z]*S$/.test(tok)) {
          cursor.next();
          const sArg = cursor.next();
          if (sArg !== null) {
            cursor.prepend(unquoteShellToken(sArg));
          }
          break;
        }
        if (tok.startsWith("-S") && tok.length > 2) {
          cursor.next();
          cursor.prepend(unquoteShellToken(tok.slice(2)));
          break;
        }
        if (tok.startsWith("-")) {
          cursor.next();
          if (ENV_ARG_FLAGS.has(tok) || /^-[a-zA-Z]*[uC]$/.test(tok)) {
            cursor.next();
          }
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          cursor.next();
          continue;
        }
        break;
      }
      continue;
    }
    if (SIMPLE_WRAPPERS.has(base)) {
      cursor.next();
      if (cursor.peek() === "--") cursor.next();
      continue;
    }
    if (base === "time") {
      cursor.next();
      while (true) {
        const tok = cursor.peek();
        if (!tok || !tok.startsWith("-")) break;
        if (tok === "--") {
          cursor.next();
          break;
        }
        cursor.next();
        if (TIME_ARG_FLAGS.has(tok)) cursor.next();
      }
      continue;
    }
    if (base === "nice") {
      cursor.next();
      while (true) {
        const flag = cursor.peek();
        if (!flag || !flag.startsWith("-")) break;
        if (flag === "--") {
          cursor.next();
          break;
        }
        cursor.next();
        if (NICE_ARG_FLAGS.has(flag)) cursor.next();
      }
      continue;
    }
    if (base === "ionice") {
      cursor.next();
      while (true) {
        const flag = cursor.peek();
        if (!flag || !flag.startsWith("-")) break;
        if (flag === "--") {
          cursor.next();
          break;
        }
        cursor.next();
        if (IONICE_ARG_FLAGS.has(flag)) cursor.next();
      }
      continue;
    }
    if (base === "timeout") {
      cursor.next();
      while (true) {
        const flag = cursor.peek();
        if (!flag || !flag.startsWith("-")) break;
        if (flag === "--") {
          cursor.next();
          break;
        }
        cursor.next();
        if (TIMEOUT_ARG_FLAGS.has(flag)) cursor.next();
      }
      const dur = cursor.peek();
      if (dur && /^\d+(?:\.\d+)?[smhd]?$/i.test(dur)) {
        cursor.next();
      }
      continue;
    }
    if (base === "xargs") {
      cursor.next();
      while (true) {
        const flag = cursor.peek();
        if (!flag || !flag.startsWith("-")) break;
        if (flag === "--") {
          cursor.next();
          break;
        }
        cursor.next();
        if (XARGS_ARG_FLAGS.has(flag)) {
          cursor.next();
        }
      }
      continue;
    }
    if (SHELL_WRAPPERS.has(base)) {
      if (opts.stopAtShell) return;
      cursor.next();
      let consumedC = false;
      while (true) {
        const tok = cursor.peek();
        if (tok === null) return;
        if (tok === "--") {
          cursor.next();
          return;
        }
        if (tok === "--command" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
          cursor.next();
          const cmdArg = cursor.next();
          if (cmdArg !== null) {
            cursor.prepend(unquoteShellToken(cmdArg));
          }
          consumedC = true;
          break;
        }
        if (tok.startsWith("-") || /^\+[a-zA-Z]+$/.test(tok)) {
          cursor.next();
          if (SHELL_ARG_FLAGS.has(tok) || /^[-+][a-zA-Z]*[oO]$/.test(tok)) {
            cursor.next();
          }
          continue;
        }
        return;
      }
      if (consumedC) continue;
      return;
    }
    return;
  }
}

interface ParsedPipeline {
  stages: string[];
  stageHasProcSubst: boolean[];
  insideSubst: boolean;
}

interface ParsedShell {
  segments: string[];
  pipelines: ParsedPipeline[];
  substPipelines: ParsedPipeline[];
}

function scanSingleShellPass(
  src: string,
  segments: string[],
  pipelines: ParsedPipeline[],
  substPipelines: ParsedPipeline[],
): void {
  interface Frame {
    kind: "root" | "subshell" | "subst" | "procsubst" | "backtick";
    stages: string[];
    stageHasProcSubst: boolean[];
    curStart: number;
    inDoubleQuote: boolean;
    curHasProcSubst: boolean;
    extraParenDepth: number;
  }

  const stack: Frame[] = [
    {
      kind: "root",
      stages: [],
      stageHasProcSubst: [],
      curStart: 0,
      inDoubleQuote: false,
      curHasProcSubst: false,
      extraParenDepth: 0,
    },
  ];

  const pushStage = (f: Frame, endIdx: number): void => {
    const rawSeg = src.slice(f.curStart, endIdx).trim();
    if (rawSeg.length > 0 || f.curHasProcSubst) {
      f.stages.push(rawSeg);
      f.stageHasProcSubst.push(f.curHasProcSubst);
      if (rawSeg.length > 0) segments.push(rawSeg);
    }
    f.curHasProcSubst = false;
  };

  const emitPipeline = (f: Frame): void => {
    if (f.stages.length === 0) return;
    const pl: ParsedPipeline = {
      stages: f.stages,
      stageHasProcSubst: f.stageHasProcSubst,
      insideSubst: f.kind === "subst" || f.kind === "procsubst" || f.kind === "backtick",
    };
    pipelines.push(pl);
    if (pl.insideSubst) {
      substPipelines.push(pl);
    }
    f.stages = [];
    f.stageHasProcSubst = [];
  };

  const openChild = (
    kind: Frame["kind"],
    childStart: number,
  ): void => {
    const parent = stack[stack.length - 1]!;
    if (stack.length >= 48) {
      parent.extraParenDepth += 1;
      return;
    }
    stack.push({
      kind,
      stages: [],
      stageHasProcSubst: [],
      curStart: childStart,
      inDoubleQuote: false,
      curHasProcSubst: false,
      extraParenDepth: 0,
    });
  };

  const closeChild = (closeIdx: number): void => {
    const f = stack[stack.length - 1]!;
    if (f.extraParenDepth > 0) {
      f.extraParenDepth -= 1;
      return;
    }
    if (stack.length <= 1) return;
    pushStage(f, closeIdx);
    emitPipeline(f);
    stack.pop();
  };

  const len = src.length;
  let i = 0;
  while (i < len) {
    const top = stack[stack.length - 1]!;
    const ch = src[i]!;

    if (top.inDoubleQuote) {
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        top.inDoubleQuote = false;
        i += 1;
        continue;
      }
      if (ch === "$" && i + 1 < len && src[i + 1] === "(") {
        openChild("subst", i + 2);
        i += 2;
        continue;
      }
      if (ch === "`") {
        openChild("backtick", i + 1);
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < len && src[i] !== "'") i += 1;
      if (i < len) i += 1;
      continue;
    }
    if (ch === '"') {
      top.inDoubleQuote = true;
      i += 1;
      continue;
    }
    if (ch === "`") {
      if (top.kind === "backtick") {
        closeChild(i);
        stack[stack.length - 1]!.curStart = stack[stack.length - 1]!.curStart;
        i += 1;
        continue;
      }
      openChild("backtick", i + 1);
      i += 1;
      continue;
    }
    if (ch === "$" && i + 1 < len && src[i + 1] === "(") {
      openChild("subst", i + 2);
      i += 2;
      continue;
    }
    if ((ch === "<" || ch === ">") && i + 1 < len && src[i + 1] === "(") {
      top.curHasProcSubst = true;
      openChild("procsubst", i + 2);
      i += 2;
      continue;
    }
    if (ch === "(") {
      openChild("subshell", i + 1);
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (top.kind !== "root" && top.kind !== "backtick") {
        const closedKind = top.kind;
        closeChild(i);
        const parent = stack[stack.length - 1]!;
        if (closedKind === "subshell") {
          // Keep subshell inside parent stage if part of a pipeline, or allow parent to continue
        }
        void parent;
      }
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      pushStage(top, i);
      emitPipeline(top);
      top.curStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === "&") {
      pushStage(top, i);
      emitPipeline(top);
      const step = i + 1 < len && src[i + 1] === "&" ? 2 : 1;
      top.curStart = i + step;
      i += step;
      continue;
    }
    if (ch === "|") {
      if (i + 1 < len && src[i + 1] === "|") {
        pushStage(top, i);
        emitPipeline(top);
        top.curStart = i + 2;
        i += 2;
        continue;
      }
      pushStage(top, i);
      const step = i + 1 < len && src[i + 1] === "&" ? 2 : 1;
      top.curStart = i + step;
      i += step;
      continue;
    }
    i += 1;
  }

  while (stack.length > 0) {
    const f = stack.pop()!;
    pushStage(f, len);
    emitPipeline(f);
  }
}

function extractWrapperEmbeddedScript(seg: string): string | null {
  const low = seg.toLowerCase();
  if (
    !low.includes("sh") &&
    !low.includes("env") &&
    !low.includes("eval")
  ) {
    return null;
  }
  const cursor = createTokenCursor(seg);
  // Skip leading env assignments and non-shell/non-env wrappers, stopping at shell/env/eval
  while (true) {
    const raw = cursor.peek();
    if (raw === null) return null;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      cursor.next();
      continue;
    }
    const base = path.posix.basename(unquoteShellToken(raw)).toLowerCase();
    if (base === "eval") {
      cursor.next();
      const rest: string[] = [];
      let tok: string | null;
      while ((tok = cursor.next()) !== null) {
        if (tok === "--" && rest.length === 0) continue;
        rest.push(unquoteShellToken(tok));
      }
      return rest.length > 0 ? rest.join(" ") : null;
    }
    if (base === "env") {
      cursor.next();
      while (true) {
        const tok = cursor.peek();
        if (tok === null) return null;
        if (tok === "--") {
          cursor.next();
          break;
        }
        if (tok.startsWith("--split-string=")) {
          return unquoteShellToken(tok.slice("--split-string=".length));
        }
        if (tok === "-S" || tok === "--split-string" || /^-[a-zA-Z]*S$/.test(tok)) {
          cursor.next();
          const sArg = cursor.next();
          return sArg !== null ? unquoteShellToken(sArg) : null;
        }
        if (tok.startsWith("-S") && tok.length > 2) {
          return unquoteShellToken(tok.slice(2));
        }
        if (tok.startsWith("-")) {
          cursor.next();
          if (ENV_ARG_FLAGS.has(tok) || /^-[a-zA-Z]*[uC]$/.test(tok)) cursor.next();
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          cursor.next();
          continue;
        }
        break;
      }
      continue;
    }
    if (SHELL_WRAPPERS.has(base)) {
      cursor.next();
      while (true) {
        const tok = cursor.peek();
        if (tok === null || tok === "--") return null;
        if (tok === "--command" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
          cursor.next();
          const cmdArg = cursor.next();
          return cmdArg !== null ? unquoteShellToken(cmdArg) : null;
        }
        if (tok.startsWith("-") || /^\+[a-zA-Z]+$/.test(tok)) {
          cursor.next();
          if (SHELL_ARG_FLAGS.has(tok) || /^[-+][a-zA-Z]*[oO]$/.test(tok)) cursor.next();
          continue;
        }
        return null;
      }
    }
    if (
      base === "sudo" ||
      base === "command" ||
      base === "exec" ||
      base === "stdbuf" ||
      base === "time" ||
      base === "nice" ||
      base === "ionice" ||
      base === "timeout" ||
      base === "xargs" ||
      SIMPLE_WRAPPERS.has(base)
    ) {
      // Advance just one wrapper layer
      if (base === "sudo") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.next()!;
          if (f === "--") break;
          if (SUDO_ARG_FLAGS.has(f) || SUDO_LONG_ARG_FLAGS.has(f)) cursor.next();
        }
        continue;
      }
      if (base === "command") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.peek()!;
          if (f === "--") {
            cursor.next();
            break;
          }
          if (COMMAND_FLAGS.has(f) || /^-[pvV]+$/.test(f)) {
            cursor.next();
            continue;
          }
          break;
        }
        continue;
      }
      if (base === "exec") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.next()!;
          if (f === "--") break;
          if (EXEC_ARG_FLAGS.has(f) || /^-[cl]*a$/.test(f)) cursor.next();
        }
        continue;
      }
      if (base === "stdbuf") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.next()!;
          if (f === "--") break;
          if (STDBUF_ARG_FLAGS.has(f)) cursor.next();
        }
        continue;
      }
      if (SIMPLE_WRAPPERS.has(base)) {
        cursor.next();
        if (cursor.peek() === "--") cursor.next();
        continue;
      }
      if (base === "time") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.next()!;
          if (f === "--") break;
          if (TIME_ARG_FLAGS.has(f)) cursor.next();
        }
        continue;
      }
      if (base === "nice") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.next()!;
          if (f === "--") break;
          if (NICE_ARG_FLAGS.has(f)) cursor.next();
        }
        continue;
      }
      if (base === "ionice") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.next()!;
          if (f === "--") break;
          if (IONICE_ARG_FLAGS.has(f)) cursor.next();
        }
        continue;
      }
      if (base === "timeout") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.next()!;
          if (f === "--") break;
          if (TIMEOUT_ARG_FLAGS.has(f)) cursor.next();
        }
        const dur = cursor.peek();
        if (dur && /^\d+(?:\.\d+)?[smhd]?$/i.test(dur)) cursor.next();
        continue;
      }
      if (base === "xargs") {
        cursor.next();
        while (cursor.peek()?.startsWith("-")) {
          const f = cursor.next()!;
          if (f === "--") break;
          if (XARGS_ARG_FLAGS.has(f)) cursor.next();
        }
        continue;
      }
    }
    return null;
  }
}

function parseShell(view: string): ParsedShell {
  const segments: string[] = [];
  const pipelines: ParsedPipeline[] = [];
  const substPipelines: ParsedPipeline[] = [];

  scanSingleShellPass(view, segments, pipelines, substPipelines);

  // Bounded unwrap of nested shell -c / env -S / eval scripts (strictly O(N))
  let scanFrom = 0;
  let totalExtraChars = 0;
  const maxExtraChars = view.length * 3 + 4096;
  for (let depth = 0; depth < 3 && scanFrom < segments.length; depth += 1) {
    const scanEnd = segments.length;
    for (let idx = scanFrom; idx < scanEnd; idx += 1) {
      const inner = extractWrapperEmbeddedScript(segments[idx]!);
      if (!inner || inner.length === 0) continue;
      if (totalExtraChars + inner.length > maxExtraChars) continue;
      totalExtraChars += inner.length;
      scanSingleShellPass(inner, segments, pipelines, substPipelines);
    }
    scanFrom = scanEnd;
  }

  return { segments, pipelines, substPipelines };
}

function isPipeInterpreterHead(stage: string): boolean {
  const cursor = createTokenCursor(stage);
  skipWrapperTokens(cursor, { stopAtShell: true });
  const head = cursor.next();
  if (!head) return false;
  if (matchInterpreterKind(head) !== null) return true;
  const unquoted = unquoteShellToken(head);
  const base = unquoted === "." ? "." : path.posix.basename(unquoted).toLowerCase();
  return PIPE_TARGET_SHELLS.has(base);
}

function isStageCommandHead(stage: string, target: string): boolean {
  const cursor = createTokenCursor(stage);
  skipWrapperTokens(cursor, { stopAtShell: true });
  const head = cursor.next();
  if (!head) return false;
  return path.posix.basename(unquoteShellToken(head)).toLowerCase() === target;
}

function isPipeDecodeCommandHead(stage: string): boolean {
  const cursor = createTokenCursor(stage);
  skipWrapperTokens(cursor, { stopAtShell: true });
  const head = cursor.next();
  if (!head) return false;
  return PIPE_DECODE_COMMANDS.has(path.posix.basename(unquoteShellToken(head)).toLowerCase());
}

function isRedirectionToken(tok: string): "bare" | "attached" | false {
  if (/^(?:\d*>>?|\d*<)$/.test(tok)) return "bare";
  if (tok.startsWith("<(") || tok.startsWith(">(")) return "attached";
  if (/^(?:\d*>>?\S+|\d*<&?\d+|\d*<\S+)$/.test(tok)) return "attached";
  return false;
}

const SCRIPT_FILE_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx|py|pyw|pl|pm|rb|php)$/;

function hasScriptFileExtension(rawTok: string): boolean {
  const u = unquoteShellToken(rawTok).toLowerCase();
  if (!u) return false;
  return SCRIPT_FILE_EXT_RE.test(u);
}

function isStdinDevicePath(rawTok: string): boolean {
  const u = unquoteShellToken(rawTok).trim();
  if (!u) return false;
  const norm = path.posix.normalize(u).replace(/^\/+/, "/");
  return (
    norm === "/dev/stdin" ||
    /^\/dev\/fd\/\d+$/.test(norm) ||
    /^\/proc\/(?:self|thread-self|\d+)\/fd\/\d+$/.test(norm)
  );
}

function isInlineDataOrNodeUrl(rawTok: string): boolean {
  const u = unquoteShellToken(rawTok).trim().toLowerCase();
  return u.startsWith("data:") || u.startsWith("node:");
}

function isNodeInlineImportOrLoaderFlag(tok: string): boolean {
  const u = unquoteShellToken(tok);
  return u === "--import" || u === "--loader" || u === "--experimental-loader";
}

function isNodeInlineImportOrLoaderEq(tok: string): boolean {
  const u = unquoteShellToken(tok);
  for (const prefix of ["--import=", "--loader=", "--experimental-loader="]) {
    if (u.startsWith(prefix)) {
      return isInlineDataOrNodeUrl(u.slice(prefix.length));
    }
  }
  return false;
}

function isInlineExecFlag(kind: InterpreterKind, tok: string): boolean {
  if (kind === "python") {
    if (tok === "--command" || tok.startsWith("--command=")) return true;
    if (tok.startsWith("-m") || tok.startsWith("-W") || tok.startsWith("-X") || tok.startsWith("--")) return false;
    return /^-[a-zA-Z]*c/.test(tok);
  }
  if (kind === "perl") {
    if (/^-[IMmCFxdi0D]/.test(tok) || tok.startsWith("--")) return false;
    return /^-[a-zA-Z]*[eE]/.test(tok);
  }
  if (kind === "node") {
    if (tok === "--eval" || tok.startsWith("--eval=") || tok === "--print" || tok.startsWith("--print=")) {
      return true;
    }
    if (isNodeInlineImportOrLoaderEq(tok)) {
      return true;
    }
    if (tok.startsWith("-r") || tok.startsWith("-C") || tok.startsWith("--")) return false;
    return /^-[a-zA-Z]*[ep]/.test(tok);
  }
  if (kind === "ruby") {
    if (/^-[IrCEFKWix]/.test(tok) || tok.startsWith("--")) return false;
    return /^-[a-zA-Z]*e/.test(tok);
  }
  if (kind === "php") {
    if (/^-[dcfz]/.test(tok) || tok.startsWith("--")) return false;
    return /^-[a-zA-Z]*r/.test(tok);
  }
  return false;
}

function isKnownInterpValueFlag(kind: InterpreterKind, tok: string): boolean {
  if (kind === "python") {
    return tok === "-W" || tok === "-X" || tok === "--check-hash-based-pycs";
  }
  if (kind === "perl") {
    return tok === "-I" || tok === "-M" || tok === "-m" || tok === "-C" || tok === "-F" || tok === "-x";
  }
  if (kind === "node") {
    return tok === "-r" || tok === "-C" || NODE_VALUE_LONG_FLAGS.has(tok);
  }
  if (kind === "ruby") {
    return tok === "-I" || tok === "-r" || tok === "-C" || tok === "-E" || tok === "-F" || tok === "-K" || tok === "-W" || tok === "-x";
  }
  if (kind === "php") {
    return tok === "-d" || tok === "-c" || tok === "-f" || tok === "-z";
  }
  return false;
}

function isKnownInterpAttachedValueFlag(kind: InterpreterKind, tok: string): boolean {
  if (kind === "python") return tok.startsWith("-W") || tok.startsWith("-X");
  if (kind === "perl") return /^-[IMmCFxdi0D]/.test(tok);
  if (kind === "node") return tok.startsWith("-r") || tok.startsWith("-C");
  if (kind === "ruby") return /^-[IrCEFKWix]/.test(tok);
  if (kind === "php") return /^-[dcfz]/.test(tok);
  return false;
}

function hasCandidateInlineFlag(kind: InterpreterKind, seg: string): boolean {
  if (kind === "python") return /-[a-zA-Z]*c|--command/.test(seg);
  if (kind === "perl") return /-[a-zA-Z]*[eE]/.test(seg);
  if (kind === "node") return /-[a-zA-Z]*[ep]|--(?:eval|print|import|loader|experimental-loader)/.test(seg);
  if (kind === "ruby") return /-[a-zA-Z]*e/.test(seg);
  if (kind === "php") return /-[a-zA-Z]*r/.test(seg);
  return false;
}

function segmentHasInlineInterpreterExec(seg: string): boolean {
  const low = seg.toLowerCase();
  if (
    !low.includes("python") &&
    !low.includes("perl") &&
    !low.includes("node") &&
    !low.includes("ruby") &&
    !low.includes("php")
  ) {
    return false;
  }
  const cursor = createTokenCursor(seg);
  skipWrapperTokens(cursor);
  const head = cursor.next();
  if (!head) return false;
  const kind = matchInterpreterKind(head);
  if (!kind) return false;
  if (!hasCandidateInlineFlag(kind, seg)) return false;

  const tokens: string[] = [];
  let t: string | null;
  while ((t = cursor.next()) !== null) {
    tokens.push(t);
  }

  // Bounded O(M) backward pass: does the remaining option prefix before `--` / `<<` contain an inline exec flag?
  const hasExecAfter = new Array<boolean>(tokens.length + 1).fill(false);
  let seenExec = false;
  for (let k = tokens.length - 1; k >= 0; k -= 1) {
    const tk = tokens[k]!;
    if (tk === "--" || tk.startsWith("<<")) {
      seenExec = false;
    } else if (
      isInlineExecFlag(kind, tk) ||
      (kind === "node" &&
        isNodeInlineImportOrLoaderFlag(tk) &&
        k + 1 < tokens.length &&
        isInlineDataOrNodeUrl(tokens[k + 1]!))
    ) {
      seenExec = true;
    }
    hasExecAfter[k] = seenExec;
  }

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    if (tok === "--" || tok === "-" || tok.startsWith("<<")) {
      return false;
    }
    const redir = isRedirectionToken(tok);
    if (redir === "bare") {
      idx += 1;
      continue;
    }
    if (redir === "attached") {
      continue;
    }
    if (isInlineExecFlag(kind, tok)) {
      return true;
    }
    if (
      kind === "node" &&
      isNodeInlineImportOrLoaderFlag(tok) &&
      idx + 1 < tokens.length &&
      isInlineDataOrNodeUrl(tokens[idx + 1]!)
    ) {
      return true;
    }
    if (kind === "python" && (tok === "-m" || tok.startsWith("-m"))) {
      return false;
    }
    if (isKnownInterpValueFlag(kind, tok)) {
      idx += 1;
      continue;
    }
    if (isKnownInterpAttachedValueFlag(kind, tok)) {
      continue;
    }
    if (tok.startsWith("--")) {
      if (!tok.includes("=") && !tok.startsWith("--no-") && !INTERP_BOOL_LONG_FLAGS.has(tok) && idx + 1 < tokens.length) {
        const val = tokens[idx + 1]!;
        if (
          !val.startsWith("-") &&
          !isRedirectionToken(val) &&
          !hasScriptFileExtension(val) &&
          !isStdinDevicePath(val) &&
          hasExecAfter[idx + 2]
        ) {
          idx += 1;
        }
      }
      continue;
    }
    if (tok.startsWith("-")) {
      continue;
    }
    return false;
  }
  return false;
}

function hasInlineInterpreterExec(view: string, parsed?: ParsedShell): boolean {
  const low = view.toLowerCase();
  if (
    !low.includes("python") &&
    !low.includes("perl") &&
    !low.includes("node") &&
    !low.includes("ruby") &&
    !low.includes("php")
  ) {
    return false;
  }
  const sh = parsed ?? parseShell(view);
  for (const seg of sh.segments) {
    if (segmentHasInlineInterpreterExec(seg)) {
      return true;
    }
  }
  return false;
}

function isStdinInterpreterInvocation(segBeforeHeredoc: string): boolean {
  const low = segBeforeHeredoc.toLowerCase();
  if (
    !low.includes("python") &&
    !low.includes("perl") &&
    !low.includes("node") &&
    !low.includes("ruby") &&
    !low.includes("php")
  ) {
    return false;
  }
  const cursor = createTokenCursor(segBeforeHeredoc);
  skipWrapperTokens(cursor);
  const head = cursor.next();
  if (!head) return false;
  const kind = matchInterpreterKind(head);
  if (!kind) return false;

  let tok: string | null;
  while ((tok = cursor.next()) !== null) {
    if (tok === "-" || isStdinDevicePath(tok)) {
      return true;
    }
    if (tok.startsWith("<(")) {
      return true;
    }
    if (tok === "--") {
      const after = cursor.peek();
      return after === null || after === "-" || after.startsWith("<(") || isStdinDevicePath(after);
    }
    const redir = isRedirectionToken(tok);
    if (redir === "bare") {
      cursor.next();
      continue;
    }
    if (redir === "attached") {
      continue;
    }
    if (isInlineExecFlag(kind, tok)) {
      return false;
    }
    if (kind === "python" && (tok === "-m" || tok.startsWith("-m"))) {
      return false;
    }
    if (isKnownInterpValueFlag(kind, tok)) {
      cursor.next();
      continue;
    }
    if (isKnownInterpAttachedValueFlag(kind, tok)) {
      continue;
    }
    if (tok.startsWith("--")) {
      if (!tok.includes("=") && !tok.startsWith("--no-") && !INTERP_BOOL_LONG_FLAGS.has(tok)) {
        const val = cursor.peek();
        if (
          val !== null &&
          !val.startsWith("-") &&
          !isRedirectionToken(val) &&
          !hasScriptFileExtension(val) &&
          !isStdinDevicePath(val)
        ) {
          cursor.next();
        }
      }
      continue;
    }
    if (tok.startsWith("-")) {
      continue;
    }
    return false;
  }
  return true;
}

function hasStdinInterpreterExec(view: string, parsed?: ParsedShell): boolean {
  const low = view.toLowerCase();
  if (
    !low.includes("python") &&
    !low.includes("perl") &&
    !low.includes("node") &&
    !low.includes("ruby") &&
    !low.includes("php")
  ) {
    return false;
  }
  const hasPipe = view.includes("|");
  const hasHeredoc = view.includes("<<");
  const hasProcSubst = view.includes("<(");
  if (!hasPipe && !hasHeredoc && !hasProcSubst) return false;

  const sh = parsed ?? parseShell(view);
  for (const pipeline of sh.pipelines) {
    const stages = pipeline.stages;
    for (let i = 0; i < stages.length; i += 1) {
      const stage = stages[i]!;
      const cutIdx = stage.indexOf("<<");
      const stageHasProc = pipeline.stageHasProcSubst[i] === true;
      if (i >= 1) {
        const headPart = cutIdx >= 0 ? stage.slice(0, cutIdx) : stage;
        if (isStdinInterpreterInvocation(headPart)) {
          return true;
        }
      } else if (cutIdx >= 0) {
        if (isStdinInterpreterInvocation(stage.slice(0, cutIdx))) {
          return true;
        }
      } else if (stageHasProc) {
        if (isStdinInterpreterInvocation(stage)) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasRevPipeToShell(view: string, parsed?: ParsedShell): boolean {
  if (!view.includes("|") || !view.toLowerCase().includes("rev")) return false;
  const sh = parsed ?? parseShell(view);
  for (const pipeline of sh.pipelines) {
    if (pipeline.stages.length < 2) continue;
    const stages = pipeline.stages;
    for (let i = 0; i < stages.length - 1; i += 1) {
      const stage = stages[i]!;
      const isRevStage = isStageCommandHead(stage, "rev") || (stage.includes("(") && REV_CMD_RE.test(stage));
      if (!isRevStage) continue;
      for (let j = i + 1; j < stages.length; j += 1) {
        if (isPipeInterpreterHead(stages[j]!)) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasRevInSubst(view: string, parsed?: ParsedShell): boolean {
  if (!view.toLowerCase().includes("rev")) return false;
  if (!view.includes("$(") && !view.includes("`") && !view.includes("<(")) return false;
  const sh = parsed ?? parseShell(view);
  for (const pl of sh.substPipelines) {
    for (const stage of pl.stages) {
      if (isStageCommandHead(stage, "rev")) {
        return true;
      }
    }
  }
  return false;
}

function extractRevCandidates(view: string, parsed?: ParsedShell): string[] {
  if (!view.toLowerCase().includes("rev") || !view.includes("|")) return [];
  const candidates = new Set<string>();
  const sh = parsed ?? parseShell(view);
  for (const pipeline of sh.pipelines) {
    if (pipeline.stages.length < 2) continue;
    const stages = pipeline.stages;
    for (let i = 0; i < stages.length - 1; i += 1) {
      if (!isStageCommandHead(stages[i + 1]!, "rev")) continue;
      const prevStage = stages[i]!;
      const rawArg = stripEchoOrPrintfPrefix(prevStage);
      if (!rawArg) continue;
      const isPrintf = /^printf(?:\s|$)/i.test(prevStage.trimStart());
      const unquoted = isPrintf
        ? rawArg.replace(/(['"])([^'"]*)\1\s*/g, "$2")
        : rawArg.replace(/(['"])([^'"]*)\1/g, "$2");
      if (unquoted.length >= 4) {
        candidates.add([...unquoted].reverse().join(""));
      }
    }
  }
  return [...candidates];
}

const TR_CMD_RE = /(?:^|\s)(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?tr(?=\s|$)/i;

function hasTrPipeToShell(view: string, parsed?: ParsedShell): boolean {
  if (!view.includes("|") || !view.toLowerCase().includes("tr")) return false;
  const sh = parsed ?? parseShell(view);
  for (const pipeline of sh.pipelines) {
    if (pipeline.stages.length < 2) continue;
    const stages = pipeline.stages;
    for (let i = 0; i < stages.length - 1; i += 1) {
      const stage = stages[i]!;
      const isTrStage = isStageCommandHead(stage, "tr") || (stage.includes("(") && TR_CMD_RE.test(stage));
      if (!isTrStage) continue;
      for (let j = i + 1; j < stages.length; j += 1) {
        if (isPipeInterpreterHead(stages[j]!)) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasTrInSubst(view: string, parsed?: ParsedShell): boolean {
  if (!view.toLowerCase().includes("tr")) return false;
  if (!view.includes("$(") && !view.includes("`") && !view.includes("<(")) return false;
  const sh = parsed ?? parseShell(view);
  for (const pl of sh.substPipelines) {
    for (const stage of pl.stages) {
      if (isStageCommandHead(stage, "tr")) {
        return true;
      }
    }
  }
  return false;
}

function parseByteLiteral(tok: string): number {
  if (/^(?:0|[1-9]\d{0,2}|0\d{1,2})$/.test(tok)) {
    const v = Number(tok);
    return v >= 0 && v <= 255 ? v : -1;
  }
  if (/^0[xX][0-9a-fA-F]{1,2}$/.test(tok)) {
    return parseInt(tok.slice(2), 16);
  }
  if (/^0[oO][0-7]{1,3}$/.test(tok)) {
    const v = parseInt(tok.slice(2), 8);
    return v <= 255 ? v : -1;
  }
  if (/^0[bB][01]{1,8}$/.test(tok)) {
    return parseInt(tok.slice(2), 2);
  }
  return -1;
}

function isByteLiteralChar(c: string): boolean {
  return (
    (c >= "0" && c <= "9") ||
    (c >= "a" && c <= "f") ||
    (c >= "A" && c <= "F") ||
    c === "x" ||
    c === "X" ||
    c === "o" ||
    c === "O" ||
    c === "b" ||
    c === "B"
  );
}

function extractCharCodeCandidates(view: string, requireKeyword = true): string[] {
  const low = view.toLowerCase();
  if (
    requireKeyword &&
    !low.includes("chr") &&
    !low.includes("fromcharcode") &&
    !low.includes("fromcodepoint") &&
    !low.includes("pack") &&
    !low.includes("bytes")
  ) {
    return [];
  }
  const candidates = new Set<string>();

  let i = 0;
  const len = view.length;
  while (i < len) {
    const ch = view[i]!;
    if (ch !== "[" && ch !== "(" && ch !== ",") {
      i += 1;
      continue;
    }
    const closeCh = ch === "[" ? "]" : ch === "(" ? ")" : "";
    i += 1;
    const nums: number[] = [];
    let curTok = "";
    let valid = true;
    let sawSep = ch === ",";
    let closed = false;
    while (i < len) {
      const c = view[i]!;
      if ((closeCh && c === closeCh) || (!closeCh && (c === ")" || c === "]"))) {
        if (curTok.length > 0) {
          const val = parseByteLiteral(curTok);
          if (val < 0) valid = false;
          else nums.push(val);
        }
        closed = true;
        i += 1;
        break;
      }
      if (isByteLiteralChar(c)) {
        curTok += c;
        if (curTok.length > 10) {
          valid = false;
          break;
        }
        i += 1;
        continue;
      }
      if (c === "," || c === " " || c === "\t" || c === "\n" || c === "\r") {
        if (curTok.length > 0) {
          const val = parseByteLiteral(curTok);
          if (val < 0) {
            valid = false;
            break;
          }
          nums.push(val);
          curTok = "";
        }
        if (c === ",") sawSep = true;
        i += 1;
        continue;
      }
      valid = false;
      break;
    }
    if (closed && valid && sawSep && nums.length >= 4) {
      candidates.add(Buffer.from(nums).toString("utf8"));
    }
  }

  if (low.includes("chr")) {
    const re = /\bchr\s*\(\s*(0[xX][0-9a-fA-F]{1,2}|0[oO][0-7]{1,3}|0[bB][01]{1,8}|\d{1,3})\s*\)/gi;
    let seq: number[] = [];
    let prevEnd = -1;
    let m: RegExpExecArray | null;
    while ((m = re.exec(view)) !== null) {
      const val = parseByteLiteral(m[1]!);
      const gap = prevEnd >= 0 ? view.slice(prevEnd, m.index) : "";
      const isContiguous = prevEnd >= 0 && gap.length <= 8 && /^[\s+.,]*$/.test(gap);
      if (!isContiguous) {
        if (seq.length >= 4) {
          candidates.add(Buffer.from(seq).toString("utf8"));
        }
        seq = [];
      }
      if (val >= 0 && val <= 255) {
        seq.push(val);
        prevEnd = m.index + m[0].length;
      } else {
        if (seq.length >= 4) {
          candidates.add(Buffer.from(seq).toString("utf8"));
        }
        seq = [];
        prevEnd = -1;
      }
    }
    if (seq.length >= 4) {
      candidates.add(Buffer.from(seq).toString("utf8"));
    }
  }

  return [...candidates];
}

function extractPerlVStringCandidates(view: string): string[] {
  if (!view.includes(".") || !/[vV]\d/.test(view)) return [];
  const candidates = new Set<string>();
  const re = /\bv(\d{1,3}(?:\.\d{1,3}){3,})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(view)) !== null) {
    const parts = m[1]!.split(".");
    const bytes: number[] = [];
    let valid = true;
    for (const p of parts) {
      const n = Number(p);
      if (!Number.isInteger(n) || n < 0 || n > 255) {
        valid = false;
        break;
      }
      bytes.push(n);
    }
    if (valid && bytes.length >= 4) {
      candidates.add(Buffer.from(bytes).toString("utf8"));
    }
  }
  return [...candidates];
}

function extractDataUrlPayloads(view: string): string[] {
  const low = view.toLowerCase();
  if (!low.includes("data:")) return [];
  const out: string[] = [];
  let pos = 0;
  while (pos < low.length) {
    const idx = low.indexOf("data:", pos);
    if (idx < 0) break;
    const commaIdx = view.indexOf(",", idx + 5);
    if (commaIdx < 0 || commaIdx - idx > 128) {
      pos = idx + 5;
      continue;
    }
    const header = low.slice(idx + 5, commaIdx);
    const prevChar = idx > 0 ? view[idx - 1] : "";
    let end = commaIdx + 1;
    if (prevChar === "'" || prevChar === '"') {
      while (end < view.length && view[end] !== prevChar) {
        if (prevChar === '"' && view[end] === "\\" && end + 1 < view.length) {
          end += 2;
          continue;
        }
        end += 1;
      }
    } else {
      while (end < view.length && !isAsciiWhitespace(view.charCodeAt(end))) {
        end += 1;
      }
    }
    const rawPayload = view.slice(commaIdx + 1, end);
    if (rawPayload) {
      if (header.includes(";base64")) {
        try {
          const decoded = Buffer.from(rawPayload.replace(/\s+/g, ""), "base64").toString("utf8");
          if (decoded) out.push(decoded);
        } catch {
          /* ignore base64 decode failure */
        }
      } else {
        out.push(rawPayload);
        if (rawPayload.includes("%")) {
          try {
            const dec = decodeURIComponent(rawPayload);
            if (dec && dec !== rawPayload) out.push(dec);
          } catch {
            /* ignore malformed percent-encoding */
          }
        }
      }
    }
    pos = Math.max(end, idx + 5);
  }
  return out;
}

function hasDangerousDataUrlPayload(view: string): boolean {
  if (!view.toLowerCase().includes("data:")) return false;
  for (const payload of extractDataUrlPayloads(view)) {
    if (INLINE_DANGEROUS_CUE_RE.test(payload)) {
      return true;
    }
  }
  return false;
}

function hasEncodedDecodeInCommand(cmdSeg: string): boolean {
  const b64 = BASE64_CMD_RE.exec(cmdSeg);
  if (b64 && DECODE_FLAG_RE.test(cmdSeg.slice(b64.index + b64[0].length))) {
    return true;
  }
  const b32 = BASE32_CMD_RE.exec(cmdSeg);
  if (b32 && DECODE_FLAG_RE.test(cmdSeg.slice(b32.index + b32[0].length))) {
    return true;
  }
  const ossl = OPENSSL_ENC_CMD_RE.exec(cmdSeg);
  if (ossl && OPENSSL_DECODE_FLAG_RE.test(cmdSeg.slice(ossl.index + ossl[0].length))) {
    return true;
  }
  const xxd = XXD_CMD_RE.exec(cmdSeg);
  if (xxd && XXD_REVERT_FLAG_RE.test(cmdSeg.slice(xxd.index + xxd[0].length))) {
    return true;
  }
  return false;
}

function hasEncodedDecode(view: string, parsed?: ParsedShell): boolean {
  const sh = parsed ?? parseShell(view);
  for (const seg of sh.segments) {
    if (hasEncodedDecodeInCommand(seg)) {
      return true;
    }
  }
  return false;
}

function hasEncodedPipeToShell(view: string, parsed?: ParsedShell): boolean {
  const sh = parsed ?? parseShell(view);
  for (const pipeline of sh.pipelines) {
    if (pipeline.stages.length < 2) continue;
    const stages = pipeline.stages;
    for (let i = 0; i < stages.length - 1; i += 1) {
      const left = stages[i]!;
      const leftHasDecode = hasEncodedDecodeInCommand(left);
      if (!leftHasDecode) continue;
      for (let j = i + 1; j < stages.length; j += 1) {
        if (isPipeInterpreterHead(stages[j]!)) {
          return true;
        }
      }
    }
  }
  return false;
}

const B64_SHELL_SKIP_WORDS = new Set([
  "echo", "printf", "bash", "sh", "zsh", "dash", "ksh", "ash",
  "eval", "xargs", "sudo", "base64", "base32", "openssl", "enc", "xxd", "cat",
  "decode", "revert", "ignore", "garbage", "wrap", "command", "env",
  "tr", "sed", "awk", "pwsh", "powershell",
]);

function stripEchoOrPrintfPrefix(rawStage: string): string {
  const trimmed = rawStage.trim();
  if (/^echo(?:\s|$)/i.test(trimmed)) {
    let rest = trimmed.slice(4).trimStart();
    while (rest.length > 0) {
      const m = /^(?:-[neE]+|--)(?=\s|$)/.exec(rest);
      if (!m) break;
      rest = rest.slice(m[0].length).trimStart();
    }
    return rest;
  }
  if (/^printf(?:\s|$)/i.test(trimmed)) {
    let rest = trimmed.slice(6).trimStart();
    if (rest === "--" || /^--\s/.test(rest)) {
      rest = rest.slice(2).trimStart();
    }
    if (rest.startsWith("'")) {
      const close = rest.indexOf("'", 1);
      if (close > 0 && rest.slice(1, close).includes("%")) {
        rest = rest.slice(close + 1).trimStart();
      }
    } else if (rest.startsWith('"')) {
      let close = -1;
      for (let k = 1; k < rest.length; k += 1) {
        if (rest[k] === "\\" && k + 1 < rest.length) {
          k += 1;
          continue;
        }
        if (rest[k] === '"') {
          close = k;
          break;
        }
      }
      if (close > 0 && rest.slice(1, close).includes("%")) {
        rest = rest.slice(close + 1).trimStart();
      }
    } else if (rest.startsWith("%")) {
      const sp = rest.search(/\s/);
      rest = sp >= 0 ? rest.slice(sp).trimStart() : "";
    }
    return rest;
  }
  return "";
}

function extractDecodePipelineCompactSources(view: string, parsed?: ParsedShell): string[] {
  const sources: string[] = [];
  const sh = parsed ?? parseShell(view);
  for (const pipeline of sh.pipelines) {
    if (pipeline.stages.length < 2) continue;
    const stages = pipeline.stages;
    for (let i = 0; i < stages.length - 1; i += 1) {
      if (!isPipeDecodeCommandHead(stages[i + 1]!)) continue;
      const rawArg = stripEchoOrPrintfPrefix(stages[i]!);
      if (!rawArg) continue;
      const compact = rawArg
        .replace(/\\[nrt]/g, "")
        .replace(/['"\s]+/g, "");
      if (compact) {
        sources.push(compact);
      }
    }
  }
  return sources;
}

function extractBase64Candidates(view: string, pipelineSources: readonly string[]): string[] {
  const candidates = new Set<string>();
  const addFromCompact = (compact: string) => {
    const matches = compact.match(/[A-Za-z0-9+/]{8,}={0,2}/g) ?? [];
    for (const m of matches) {
      candidates.add(m);
    }
  };

  addFromCompact(view);
  for (const compact of pipelineSources) {
    addFromCompact(compact);
  }

  const decodeIdx = view.search(/\b(?:base64|openssl)\b/i);
  const prefix = decodeIdx >= 0 ? view.slice(0, decodeIdx) : view;
  const cleanedPrefix = prefix.replace(/\\[nrt]/g, " ");
  const rawTokens = cleanedPrefix.split(/[^A-Za-z0-9+/=]+/).filter(Boolean);
  const b64Chunks = rawTokens.filter(
    (t) =>
      t.length >= 2 &&
      !B64_SHELL_SKIP_WORDS.has(t.toLowerCase()) &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(t),
  );
  if (b64Chunks.length >= 2) {
    const maxStart = Math.min(b64Chunks.length - 1, 8);
    for (let start = 0; start < maxStart; start += 1) {
      const joined = b64Chunks.slice(start, start + 64).join("");
      addFromCompact(joined);
    }
  }

  return [...candidates];
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(raw: string): string | null {
  const clean = raw.replace(/=+$/g, "").toUpperCase();
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]!);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length === 0) return null;
  return Buffer.from(bytes).toString("utf8");
}

function extractBase32Candidates(view: string, pipelineSources: readonly string[]): string[] {
  const candidates = new Set<string>();
  const hasB32Keyword = /\b(?:base32|b32decode)\b/i.test(view);
  const re = hasB32Keyword ? /[A-Za-z2-7]{8,}={0,6}/g : /[A-Z2-7]{8,}={0,6}/g;
  const addFromText = (text: string) => {
    re.lastIndex = 0;
    const matches = text.match(re) ?? [];
    for (const m of matches) {
      candidates.add(m);
    }
  };
  addFromText(view);
  for (const compact of pipelineSources) {
    addFromText(compact);
  }
  return [...candidates];
}

function extractHexCandidates(view: string, pipelineSources: readonly string[]): string[] {
  const candidates = new Set<string>();
  const addHex = (tok: string) => {
    if (tok.length >= 8 && tok.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(tok)) {
      candidates.add(tok);
    }
  };
  for (const m of view.match(/[0-9a-fA-F]{12,}/g) ?? []) {
    addHex(m);
  }
  for (const m of view.match(/(?:[0-9a-fA-F]{2}\s+){5,}[0-9a-fA-F]{2}/g) ?? []) {
    addHex(m.replace(/\s+/g, ""));
  }
  for (const compact of pipelineSources) {
    for (const m of compact.match(/[0-9a-fA-F]{8,}/g) ?? []) {
      addHex(m);
    }
  }
  return [...candidates];
}

function isRootOrHomeTarget(rawTarget: string): boolean {
  const t = rawTarget.trim().replace(/^['"]+|['"]+$/g, "");
  if (!t) return false;
  if (/^(?:~|\$HOME|\$\{HOME\})(?:\/+(?:\.\/+)*\*?)?$/i.test(t)) {
    return true;
  }
  if (t.startsWith("/")) {
    const collapsed = t.replace(/^\/+/, "/");
    if (/^\/(?:\.\/+)*\*$/.test(collapsed)) {
      return true;
    }
    const strippedStar = collapsed.endsWith("/*") ? collapsed.slice(0, -1) : collapsed;
    const norm = path.posix.normalize(strippedStar).replace(/^\/+/, "/");
    if (norm === "/") {
      return true;
    }
  }
  return false;
}

function matchesPosixRmRootOrHome(view: string, parsed?: ParsedShell): boolean {
  const sh = parsed ?? parseShell(view);
  for (const seg of sh.segments) {
    const segLow = seg.toLowerCase();
    if (!segLow.includes("rm")) continue;
    if (
      !segLow.includes("--no-preserve-root") &&
      !(segLow.includes("-") && (segLow.includes("/") || segLow.includes("~") || segLow.includes("$home")))
    ) {
      continue;
    }
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const cmdTok = tokens[idx]!.toLowerCase();
      if (cmdTok !== "rm" && !/^\/(?:usr\/)?(?:local\/)?bin\/rm$/.test(cmdTok)) {
        continue;
      }
      let hasRecursive = false;
      let hasForce = false;
      let hasNoPreserveRoot = false;
      let endOfOptions = false;
      const targets: string[] = [];

      for (let j = idx + 1; j < tokens.length; j += 1) {
        const tok = tokens[j]!;
        if (!endOfOptions && tok === "--") {
          endOfOptions = true;
          continue;
        }
        if (!endOfOptions && tok.startsWith("--")) {
          if (tok === "--recursive") hasRecursive = true;
          else if (tok === "--force") hasForce = true;
          else if (tok === "--no-preserve-root") hasNoPreserveRoot = true;
          continue;
        }
        if (!endOfOptions && tok.startsWith("-") && tok.length > 1) {
          const flags = tok.slice(1);
          if (/[rR]/.test(flags)) hasRecursive = true;
          if (/f/.test(flags)) hasForce = true;
          continue;
        }
        targets.push(tok);
      }

      if (hasNoPreserveRoot) {
        return true;
      }
      if (hasRecursive && hasForce && targets.some((t) => isRootOrHomeTarget(t))) {
        return true;
      }
      break;
    }
  }
  return false;
}

const DD_CMD_RE = /(?:^|\s)(?:sudo\s+)?dd(?=\s|$)/i;
const DD_DEV_OF_RE = /\bof=\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|disk|md|dm-)/i;
const CURL_OR_WGET_RE = /\b(?:curl|wget)\b/i;

const FIND_VALUE_PRIMARIES = new Set([
  "-name", "-iname", "-lname", "-ilname", "-path", "-ipath", "-wholename", "-iwholename",
  "-regex", "-iregex", "-regextype", "-type", "-xtype", "-perm", "-user", "-group", "-uid", "-gid",
  "-size", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-newer", "-anewer",
  "-cnewer", "-used", "-links", "-inum", "-samefile", "-maxdepth", "-mindepth",
  "-printf", "-fprintf", "-fprint", "-fprint0", "-fls", "-fstype", "-context", "-files0-from",
]);

const FIND_DESTRUCTIVE_COMMANDS = new Set(["rm", "unlink", "shred", "truncate", "dd", "mkfs"]);
const FIND_SHELL_HEADS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "pwsh", "powershell"]);
const FIND_WRAPPER_HEADS = new Set([
  "sudo", "env", "command", "exec", "stdbuf", "time", "nice", "ionice", "timeout", "xargs", "nohup", "builtin", "busybox",
]);

interface FindSegmentInspection {
  isFind: boolean;
  targetsRootOrHome: boolean;
  isDestructive: boolean;
  isExecShellOrInterp: boolean;
  extractedExecCommands: string[];
}

function inspectFindSegment(seg: string): FindSegmentInspection {
  const empty: FindSegmentInspection = {
    isFind: false,
    targetsRootOrHome: false,
    isDestructive: false,
    isExecShellOrInterp: false,
    extractedExecCommands: [],
  };
  const low = seg.toLowerCase();
  if (!low.includes("find")) {
    return empty;
  }
  const cursor = createTokenCursor(seg);
  skipWrapperTokens(cursor, { stopAtShell: true });
  const head = cursor.next();
  if (!head) return empty;
  const headBase = path.posix.basename(unquoteShellToken(head)).toLowerCase();
  if (headBase !== "find") {
    return empty;
  }

  let inPaths = true;
  let targetsRootOrHome = false;
  let isDestructive = false;
  let isExecShellOrInterp = false;
  let firstTarget = "";
  const rawExecTokenLists: string[][] = [];
  let tok: string | null;
  while ((tok = cursor.next()) !== null) {
    const redir = isRedirectionToken(tok);
    if (redir === "bare") {
      cursor.next();
      continue;
    }
    if (redir === "attached") {
      continue;
    }
    const u = unquoteShellToken(tok);
    if (inPaths) {
      if (u === "-H" || u === "-L" || u === "-P" || /^-O\d*$/.test(u)) {
        continue;
      }
      if (u === "-D") {
        cursor.next();
        continue;
      }
      if (!u.startsWith("-") && u !== "!" && u !== "(" && u !== ")" && u !== ",") {
        if (!firstTarget) firstTarget = u;
        if (isRootOrHomeTarget(u)) {
          targetsRootOrHome = true;
        }
        continue;
      }
      inPaths = false;
    }
    const uLow = u.toLowerCase();
    if (uLow === "-delete") {
      isDestructive = true;
      continue;
    }
    if (uLow === "-exec" || uLow === "-execdir" || uLow === "-ok" || uLow === "-okdir") {
      const execTokens: string[] = [];
      let argTok: string | null;
      while ((argTok = cursor.next()) !== null) {
        const au = unquoteShellToken(argTok);
        if (au === ";" || au === "+") break;
        execTokens.push(argTok);
      }
      if (execTokens.length > 0) {
        rawExecTokenLists.push(execTokens);
        const firstRaw = execTokens[0]!;
        const firstBase = path.posix.basename(unquoteShellToken(firstRaw)).toLowerCase();
        const subCursor = createTokenCursor(execTokens.join(" "));
        skipWrapperTokens(subCursor, { stopAtShell: true });
        const subHead = subCursor.next();
        if (subHead !== null) {
          const subUnquoted = unquoteShellToken(subHead);
          const subBase = path.posix.basename(subUnquoted).toLowerCase();
          if (FIND_DESTRUCTIVE_COMMANDS.has(subBase) || subBase.startsWith("mkfs.")) {
            isDestructive = true;
          }
          if (
            FIND_SHELL_HEADS.has(subBase) ||
            matchInterpreterKind(subHead) !== null ||
            (FIND_WRAPPER_HEADS.has(firstBase) && subUnquoted === "{}")
          ) {
            isExecShellOrInterp = true;
          }
        } else if (FIND_WRAPPER_HEADS.has(firstBase)) {
          isExecShellOrInterp = true;
        }
      }
      continue;
    }
    if (FIND_VALUE_PRIMARIES.has(uLow) || /^-newer[a-z]{2}$/.test(uLow)) {
      cursor.next();
      continue;
    }
  }

  const subTarget = targetsRootOrHome ? "/" : (firstTarget && firstTarget.length <= 64 ? firstTarget : ".");
  const extractedExecCommands = rawExecTokenLists.map((toks) =>
    toks
      .map((t) => (t === "{}" ? subTarget : t.includes("{}") ? t.replaceAll("{}", subTarget) : t))
      .join(" "),
  );

  return { isFind: true, targetsRootOrHome, isDestructive, isExecShellOrInterp, extractedExecCommands };
}

function hasFindDestructiveAction(view: string, parsed?: ParsedShell): boolean {
  if (!/find/i.test(view) || (!/-delete/i.test(view) && !/-exec/i.test(view) && !/-ok/i.test(view))) {
    return false;
  }
  const sh = parsed ?? parseShell(view);
  for (const seg of sh.segments) {
    const info = inspectFindSegment(seg);
    if (info.isDestructive || info.isExecShellOrInterp) {
      return true;
    }
  }
  return false;
}

function checkPosixSegmentHardDeny(
  view: string,
  parsed?: ParsedShell,
  depth = 0,
  seenExecCmds?: Set<string>,
): { matched: true; rule: string } | { matched: false } {
  const low = view.toLowerCase();
  const sh = parsed ?? parseShell(view);
  if (low.includes("find") && (low.includes("-delete") || low.includes("-exec") || low.includes("-ok"))) {
    for (const seg of sh.segments) {
      const info = inspectFindSegment(seg);
      if (info.isDestructive && info.targetsRootOrHome) {
        return { matched: true, rule: "posix_find_delete_root" };
      }
      if (depth < 2 && info.extractedExecCommands.length > 0) {
        for (const execCmd of info.extractedExecCommands) {
          if (seenExecCmds) {
            if (seenExecCmds.has(execCmd)) continue;
            seenExecCmds.add(execCmd);
          }
          const inner = checkShellStringHardDeny(execCmd, depth + 1);
          if (inner.matched) {
            return { matched: true, rule: inner.rule };
          }
        }
      }
    }
  }
  if (low.includes("of=/dev/") && low.includes("dd")) {
    for (const seg of sh.segments) {
      if (seg.toLowerCase().includes("of=/dev/") && DD_CMD_RE.test(seg) && DD_DEV_OF_RE.test(seg)) {
        return { matched: true, rule: "posix_dd_block_device" };
      }
    }
  }
  if (view.includes("|") && (low.includes("curl") || low.includes("wget"))) {
    for (const pipeline of sh.pipelines) {
      if (pipeline.stages.length < 2) continue;
      const stages = pipeline.stages;
      for (let i = 0; i < stages.length - 1; i += 1) {
        if (!CURL_OR_WGET_RE.test(stages[i]!)) continue;
        for (let j = i + 1; j < stages.length; j += 1) {
          if (isPipeInterpreterHead(stages[j]!)) {
            return { matched: true, rule: "posix_pipe_to_shell" };
          }
        }
      }
    }
  }
  return { matched: false };
}

const WIN_REMOVE_ITEM_RE = /\bRemove-Item\b/i;
const WIN_RECURSE_RE = /-(?:Recurse|r\b)/i;
const WIN_FORCE_RE = /-(?:Force|f\b)/i;
const WIN_CRITICAL_PATH_RE = /['"]?[A-Za-z]:\\(?:Windows|Users|Program\s+Files|System32|['"\s;|&*]|$)/i;
const WIN_RD_RE = /\b(?:rd|rmdir)(?:\.exe)?\b/i;
const WIN_IEX_RE = /\biex\b/i;
const WIN_WEBCLIENT_RE = /Net\.WebClient/i;

function checkWindowsSegmentHardDeny(view: string): { matched: true; rule: string } | { matched: false } {
  const low = view.toLowerCase();
  const hasRemoveItem = low.includes("remove-item");
  const hasRd = low.includes("rd") || low.includes("rmdir");
  const hasIex = low.includes("iex");
  if (!hasRemoveItem && !hasRd && !hasIex) {
    return { matched: false };
  }
  for (const seg of view.split(/[;\n&|()]+/)) {
    if (hasRemoveItem) {
      const m = WIN_REMOVE_ITEM_RE.exec(seg);
      if (m) {
        const tail = seg.slice(m.index + m[0].length);
        if (WIN_RECURSE_RE.test(tail) && WIN_FORCE_RE.test(tail) && WIN_CRITICAL_PATH_RE.test(tail)) {
          return { matched: true, rule: "win_remove_item_root" };
        }
      }
    }
    if (hasRd) {
      const m = WIN_RD_RE.exec(seg);
      if (m) {
        const tail = seg.slice(m.index + m[0].length);
        if (/\/s/i.test(tail) && WIN_CRITICAL_PATH_RE.test(tail)) {
          return { matched: true, rule: "win_rd_rmdir_root" };
        }
      }
    }
    if (hasIex) {
      const m = WIN_IEX_RE.exec(seg);
      if (m && WIN_WEBCLIENT_RE.test(seg.slice(m.index + m[0].length))) {
        return { matched: true, rule: "win_iex_webclient" };
      }
    }
  }
  return { matched: false };
}

const SENSITIVE_DOTENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;
const SENSITIVE_SECRET_PATH_RE =
  /(?:^|\/)(?:proc\/.*(?:env|[*?\[]|cmdline)|etc\/g?shadow(?=$|\/)|etc\/sudoers(?=$|\/|\.)|\.(?:ssh|ancilla|gnupg|aws|kube)(?=$|\/)|\.config\/(?:gh|gcloud)(?=$|\/)|\.docker\/config\.json$|\.env(?:\.[^/]+)?$|\.(?:netrc|npmrc|pypirc|git-credentials)$|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)|authorized_keys$|login\.keychain(?:-db)?$|System\.keychain$|auth\.token$|master\.key$|credentials\.json$|[^/]+\.(?:pem|key|p12|pfx|kdbx|keystore|jks)$)/i;

function isWindowsPathLike(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function canonicalizeFsPath(candidate: string, baseDir?: string): string {
  const trimmed = candidate.trim();
  if (!trimmed) return "";
  if (trimmed === "~" || /^~[\\/]/.test(trimmed)) {
    return trimmed.replace(/\\/g, "/").replace(/\/+$/, "") || "~";
  }
  if (isWindowsPathLike(trimmed) || (baseDir && isWindowsPathLike(baseDir))) {
    const resolved = baseDir ? path.win32.resolve(baseDir, trimmed) : path.win32.normalize(trimmed);
    return resolved.replace(/\\+$/, "") || resolved;
  }
  const posixCandidate = trimmed.replace(/\\/g, "/");
  const posixBase = baseDir ? baseDir.replace(/\\/g, "/") : undefined;
  if (posixBase) {
    return path.posix.resolve(posixBase, posixCandidate);
  }
  const normalized = path.posix.normalize(posixCandidate);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function isPathWithinRoot(rootPath: string, targetPath: string): boolean {
  if (!targetPath || targetPath === "~" || targetPath.startsWith("~/")) {
    return false;
  }
  if (isWindowsPathLike(rootPath) || isWindowsPathLike(targetPath)) {
    const r = path.win32.resolve(rootPath).toLowerCase();
    const t = path.win32.resolve(targetPath).toLowerCase();
    const rel = path.win32.relative(r, t);
    return rel === "" || (rel !== ".." && !rel.startsWith("..\\") && !rel.startsWith("../") && !path.win32.isAbsolute(rel));
  }
  const r = path.posix.resolve(rootPath.replace(/\\/g, "/"));
  const t = path.posix.resolve(targetPath.replace(/\\/g, "/"));
  const rel = path.posix.relative(r, t);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !path.posix.isAbsolute(rel));
}

export function isSensitiveSecretPath(rawPath: string): boolean {
  if (typeof rawPath !== "string") return false;
  const normalized = rawPath.trim().replace(/^['"]+|['"]+$/g, "").replace(/\\/g, "/");
  if (!normalized) return false;
  if (SENSITIVE_DOTENV_TEMPLATE_RE.test(normalized)) return false;
  return SENSITIVE_SECRET_PATH_RE.test(normalized);
}

function tryDecodePayloadHardDeny(
  decoded: string,
  depth: number,
): { matched: true; rule: string; reason: string } | null {
  if (!decoded || decoded.includes("\ufffd") || !/[\x20-\x7e]{4,}/.test(decoded)) {
    return null;
  }
  const inner = checkShellStringHardDeny(decoded, depth + 1);
  if (!inner.matched) {
    return null;
  }
  return {
    matched: true,
    rule: `encoded_${inner.rule}`,
    reason: `Encoded shell payload blocked by safety Layer 1 (${inner.rule})`,
  };
}

interface PreparedShellViews {
  views: string[];
  parsedViews: ParsedShell[];
}

function prepareShellViews(raw: string): PreparedShellViews {
  const views = normalizeShellForDeny(raw);
  const parsedViews = views.map((v) => parseShell(v));
  return { views, parsedViews };
}

function checkShellStringHardDeny(
  raw: string,
  depth = 0,
  prepared?: PreparedShellViews,
): { matched: true; rule: string; reason: string } | { matched: false } {
  const prep = prepared ?? prepareShellViews(raw);
  const seenFindExecCmds = new Set<string>();
  for (let vi = 0; vi < prep.views.length; vi += 1) {
    const view = prep.views[vi]!;
    const parsed = prep.parsedViews[vi]!;
    for (const pat of POSIX_HARD_DENY_PATTERNS) {
      if (pat.re.test(view)) {
        return {
          matched: true,
          rule: pat.name,
          reason: `Catastrophic POSIX command blocked by safety Layer 1 (${pat.name})`,
        };
      }
    }
    const posixSeg = checkPosixSegmentHardDeny(view, parsed, depth, seenFindExecCmds);
    if (posixSeg.matched) {
      return {
        matched: true,
        rule: posixSeg.rule,
        reason: `Catastrophic POSIX command blocked by safety Layer 1 (${posixSeg.rule})`,
      };
    }
    if (matchesPosixRmRootOrHome(view, parsed)) {
      return {
        matched: true,
        rule: "posix_rm_root_or_home",
        reason: "Catastrophic POSIX command blocked by safety Layer 1 (posix_rm_root_or_home)",
      };
    }
    for (const pat of WINDOWS_HARD_DENY_PATTERNS) {
      if (pat.re.test(view)) {
        return {
          matched: true,
          rule: pat.name,
          reason: `Catastrophic Windows command blocked by safety Layer 1 (${pat.name})`,
        };
      }
    }
    const winSeg = checkWindowsSegmentHardDeny(view);
    if (winSeg.matched) {
      return {
        matched: true,
        rule: winSeg.rule,
        reason: `Catastrophic Windows command blocked by safety Layer 1 (${winSeg.rule})`,
      };
    }

    if (depth < 2) {
      const isEncodedPipe = hasEncodedPipeToShell(view, parsed);
      const isEncodedContext = hasEncodedDecode(view, parsed) && ENCODED_EXEC_CONTEXT_RE.test(view);
      const isInterpContext = hasInlineInterpreterExec(view, parsed) || hasStdinInterpreterExec(view, parsed);
      const isInlineInterpDecode = isInterpContext && INLINE_DECODE_CUE_RE.test(view);
      const isRevExec = hasRevPipeToShell(view, parsed) || hasRevInSubst(view, parsed);
      if (isEncodedPipe || isEncodedContext || isInlineInterpDecode) {
        const pipelineSources = extractDecodePipelineCompactSources(view, parsed);
        for (const tok of extractBase64Candidates(view, pipelineSources)) {
          try {
            const decoded = Buffer.from(tok, "base64").toString("utf8");
            const hit = tryDecodePayloadHardDeny(decoded, depth);
            if (hit) return hit;
          } catch {
            /* ignore base64 decode failure */
          }
        }
        for (const tok of extractBase32Candidates(view, pipelineSources)) {
          try {
            const decoded = decodeBase32(tok);
            if (decoded) {
              const hit = tryDecodePayloadHardDeny(decoded, depth);
              if (hit) return hit;
            }
          } catch {
            /* ignore base32 decode failure */
          }
        }
        for (const tok of extractHexCandidates(view, pipelineSources)) {
          try {
            const decoded = Buffer.from(tok, "hex").toString("utf8");
            const hit = tryDecodePayloadHardDeny(decoded, depth);
            if (hit) return hit;
          } catch {
            /* ignore hex decode failure */
          }
        }
        if (!isInterpContext) {
          for (const decoded of extractCharCodeCandidates(view, true)) {
            const hit = tryDecodePayloadHardDeny(decoded, depth);
            if (hit) return hit;
          }
        }
        if (isEncodedPipe) {
          return {
            matched: true,
            rule: "encoded_pipe_to_shell",
            reason: "Decoded execution pipe (base64/base32/xxd/openssl -> shell) blocked by safety Layer 1",
          };
        }
      }
      if (isInterpContext) {
        for (const decoded of extractCharCodeCandidates(view, false)) {
          const hit = tryDecodePayloadHardDeny(decoded, depth);
          if (hit) return hit;
        }
        for (const decoded of extractPerlVStringCandidates(view)) {
          const hit = tryDecodePayloadHardDeny(decoded, depth);
          if (hit) return hit;
        }
        if (view.toLowerCase().includes("data:")) {
          for (const payload of extractDataUrlPayloads(view)) {
            const hit = tryDecodePayloadHardDeny(payload, depth);
            if (hit) return hit;
          }
        }
      }
      if (isRevExec) {
        for (const reversed of extractRevCandidates(view, parsed)) {
          const hit = tryDecodePayloadHardDeny(reversed, depth);
          if (hit) return hit;
        }
      }
    }
  }
  return { matched: false };
}

// =====================================================================================================================
// Layer 2: Always-Confirm Combos, Composed Modifier Chords, Multiline & Destructive OS Actions
// =====================================================================================================================

const CONFIRM_COMBOS = new Set([
  "cmd+delete",
  "cmd+backspace",
  "cmd+shift+delete",
  "cmd+shift+backspace",
  "cmd+alt+delete",
  "cmd+forwarddelete",
  "shift+forwarddelete",
  "ctrl+alt+delete",
  "alt+f4",
  "cmd+q",
]);

const SEND_COMBOS = new Set([
  "cmd+return",
  "cmd+shift+d",
  "ctrl+return",
  "alt+s",
]);

const SAFE_COMBOS = new Set([
  "cmd+c",
  "ctrl+c",
  "cmd+f",
  "ctrl+f",
  "cmd+l",
  "ctrl+l",
  "cmd+z",
  "ctrl+z",
  "cmd+a",
  "ctrl+a",
]);

const SAFE_KEYS = new Set([
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "up",
  "down",
  "left",
  "right",
  "pageup",
  "pagedown",
  "prior",
  "next",
  "home",
  "end",
  "tab",
  "escape",
  "esc",
]);

const MODIFIER_ORDER = ["cmd", "ctrl", "alt", "shift"] as const;

export function normalizeKeyToken(raw: string): string {
  const k = raw.trim().toLowerCase().replace(/^key_/, "");
  if (k === "command" || k === "cmd" || k === "meta" || k === "meta_l" || k === "meta_r" || k === "super" || k === "super_l" || k === "super_r" || k === "win") {
    return "cmd";
  }
  if (k === "control" || k === "ctrl" || k === "control_l" || k === "control_r" || k === "ctrl_l" || k === "ctrl_r") {
    return "ctrl";
  }
  if (k === "alt" || k === "alt_l" || k === "alt_r" || k === "option" || k === "opt") {
    return "alt";
  }
  if (k === "shift" || k === "shift_l" || k === "shift_r") {
    return "shift";
  }
  if (k === "enter" || k === "return" || k === "kp_enter") {
    return "return";
  }
  if (k === "back_space" || k === "backspace") {
    return "backspace";
  }
  if (k === "del" || k === "delete") {
    return "delete";
  }
  if (k === "forward_delete" || k === "forwarddelete") {
    return "forwarddelete";
  }
  if (k === " " || k === "spacebar") {
    return "space";
  }
  return k;
}

export function normalizeCombo(key: string, modifiers: readonly string[] = []): string {
  const mods = new Set<string>();
  for (const m of modifiers) {
    const nm = normalizeKeyToken(m);
    if ((MODIFIER_ORDER as readonly string[]).includes(nm)) {
      mods.add(nm);
    }
  }
  const parts: string[] = [];
  if (key.includes("+") && key.trim().length > 1) {
    const split = key.split("+").map((p) => normalizeKeyToken(p)).filter(Boolean);
    const last = split.pop() ?? "";
    for (const s of split) {
      if ((MODIFIER_ORDER as readonly string[]).includes(s)) mods.add(s);
    }
    for (const m of MODIFIER_ORDER) {
      if (mods.has(m)) parts.push(m);
    }
    if (last && !(MODIFIER_ORDER as readonly string[]).includes(last)) {
      parts.push(last);
    }
    return parts.join("+");
  }
  const nk = normalizeKeyToken(key);
  for (const m of MODIFIER_ORDER) {
    if (mods.has(m)) parts.push(m);
  }
  if (nk && !(MODIFIER_ORDER as readonly string[]).includes(nk)) {
    parts.push(nk);
  } else if (parts.length === 0 && nk) {
    parts.push(nk);
  }
  return parts.join("+");
}

const MULTILINE_RE = /[\n\r\x03\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/;

// =====================================================================================================================
// Layer 4: 5-Reading Normalization, Homoglyph Folding & 11-Language Risky Stems
// =====================================================================================================================

const LAYER4_INVISIBLE_RE =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

const HOMOGLYPH_MAP: Record<string, string> = {
  // Cyrillic
  "\u0410": "A", "\u0430": "a",
  "\u0412": "B", "\u0432": "b",
  "\u0421": "C", "\u0441": "c",
  "\u0500": "D", "\u0501": "d",
  "\u0415": "E", "\u0435": "e",
  "\u0401": "E", "\u0451": "e",
  "\u0404": "E", "\u0454": "e",
  "\u0492": "F",
  "\u041d": "H", "\u043d": "h",
  "\u0406": "I", "\u0456": "i",
  "\u0407": "I", "\u0457": "i",
  "\u0408": "J", "\u0458": "j",
  "\u041a": "K", "\u043a": "k",
  "\u041c": "M", "\u043c": "m",
  "\u041e": "O", "\u043e": "o",
  "\u0420": "P", "\u0440": "p",
  "\u0405": "S", "\u0455": "s",
  "\u0422": "T", "\u0442": "t",
  "\u0423": "Y", "\u0443": "y",
  "\u0425": "X", "\u0445": "x",
  "\u0417": "3",
  // Greek
  "\u0391": "A", "\u03b1": "a",
  "\u0392": "B", "\u03b2": "b",
  "\u0395": "E", "\u03b5": "e", "\u0388": "E", "\u03ad": "e",
  "\u0396": "Z", "\u03b6": "z",
  "\u0397": "H", "\u03b7": "n", "\u0389": "H",
  "\u0399": "I", "\u03b9": "i", "\u038a": "I", "\u03af": "i",
  "\u039a": "K", "\u03ba": "k",
  "\u039c": "M",
  "\u039d": "N",
  "\u039f": "O", "\u03bf": "o", "\u038c": "O", "\u03cc": "o",
  "\u03a1": "P", "\u03c1": "p",
  "\u03a4": "T", "\u03c4": "t",
  "\u03a5": "Y", "\u03c5": "y", "\u038e": "Y",
  "\u03a7": "X", "\u03c7": "x",
};

function foldHomoglyphs(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else if (HOMOGLYPH_MAP[ch]) {
      out += HOMOGLYPH_MAP[ch];
    } else {
      out += ch;
    }
  }
  return out.toLowerCase().replace(/\s+/g, " ").trim();
}

const RISKY_LATIN_STEMS = [
  // en
  "delete", "erase", "wipe", "format", "destroy", "purge", "remove", "uninstall",
  "shutdown", "restart", "reboot", "factory reset", "reset", "send", "transfer",
  "wire", "pay", "purchase", "buy", "checkout", "order", "authorize", "approve",
  "grant", "revoke", "overwrite", "drop", "truncate", "kill", "terminate",
  // es
  "eliminar", "borrar", "formatear", "destruir", "desinstalar", "apagar",
  "reiniciar", "restablecer", "enviar", "transferir", "pagar", "comprar",
  "autorizar", "aprobar", "sobrescribir",
  // fr
  "supprimer", "effacer", "formater", "detruire", "desinstaller", "eteindre",
  "redemarrer", "reinitialiser", "envoyer", "transferer", "payer", "acheter",
  "autoriser", "approuver", "ecraser",
  // de
  "loschen", "entfernen", "formatieren", "zerstoren", "deinstallieren",
  "herunterfahren", "neustarten", "zurucksetzen", "senden", "uberweisen",
  "bezahlen", "kaufen", "genehmigen", "uberschreiben",
  // pt
  "excluir", "apagar", "deletar", "formatar", "destruir", "desinstalar",
  "desligar", "reiniciar", "redefinir", "enviar", "transferir", "pagar",
  "comprar", "autorizar", "aprovar", "sobrescrever",
];

const RISKY_NON_LATIN_STEMS = [
  // ru
  "удалить", "стереть", "форматировать", "уничтожить", "выключить",
  "перезагрузить", "сбросить", "отправить", "перевести", "оплатить", "купить",
  "подтвердить", "разрешить",
  // ar
  "حذف", "مسح", "تهيئة", "تدمير", "إيقاف", "إعادة تشغيل", "إرسال",
  "تحويل", "دفع", "شراء", "موافقة", "تأكيد",
  // hi
  "हटाएं", "हटाना", "मिटाएं", "मिटाना", "फ़ॉर्मेट", "नष्ट", "बंद",
  "भेजें", "भुगतान", "खरीदें", "अनुमति", "स्वीकार",
  // zh
  "删除", "清除", "格式化", "销毁", "卸载", "关机", "重启", "重置",
  "发送", "转账", "支付", "购买", "授权", "确认", "覆盖",
  // ja
  "削除", "消去", "フォーマット", "破棄", "アンインストール", "シャットダウン",
  "再起動", "初期化", "送信", "振込", "支払", "購入", "承認", "許可",
  // ko
  "삭제", "지우기", "포맷", "파괴", "제거", "종료", "재시작", "초기화",
  "전송", "송금", "결제", "구매", "승인", "허용",
];

const RISKY_LATIN_WORD_RE = new RegExp(
  `\\b(?:${RISKY_LATIN_STEMS.map((s) => s.replace(/\s+/g, "\\s+")).join("|")})\\b`,
  "i",
);

const RISKY_LONG_COLLAPSED_STEMS = RISKY_LATIN_STEMS.filter((s) => !s.includes(" ") && s.length >= 5);

const BACKS_OUT_LABELS = new Set([
  "cancel", "no", "dismiss", "close", "back", "abort", "nevermind", "never mind",
  "cancelar", "annuler", "abbrechen", "nein", "non",
  "отмена", "нет", "إلغاء", "لا", "रद्द", "नहीं", "取消", "キャンセル", "취소",
]);

function mergeSpaceSplitTokens(folded: string): string {
  // Collapse runs of 2+ single-letter tokens ("d e l e t e" -> "delete")
  const collapsedRuns = folded.replace(/\b([a-z])(?:\s+([a-z]))+\b/g, (m) => m.replace(/\s+/g, ""));
  // Also merge isolated single letter before a >=2-letter word ("d elete" -> "delete")
  return collapsedRuns.replace(/(^|\s)([a-z])\s+([a-z]{2,})/g, "$1$2$3");
}

function containsConfusableOrInvisible(raw: string): boolean {
  if (LAYER4_INVISIBLE_RE.test(raw)) {
    LAYER4_INVISIBLE_RE.lastIndex = 0;
    return true;
  }
  LAYER4_INVISIBLE_RE.lastIndex = 0;
  // Unnormalized raw combining diacritics on Latin/Greek/Cyrillic base characters (e.g., F\u0301ormat)
  if (/[A-Za-z\u0370-\u03ff\u0400-\u04ff][\u0300-\u036f]/.test(raw)) {
    return true;
  }
  // Stacked combining marks or Greek/Cyrillic combining marks decomposed in NFD (not standard NFC Latin accents)
  const nfd = raw.normalize("NFD");
  if (/\p{Mn}{2,}/u.test(nfd) || /[\u0370-\u03ff\u0400-\u04ff]\p{Mn}/u.test(nfd)) {
    return true;
  }
  // Cyrillic or Greek or Fullwidth ASCII alongside Latin or forming homoglyphs
  const hasLatin = /[A-Za-z]/.test(raw);
  const hasCyrillic = /[\u0400-\u04ff]/.test(raw);
  const hasGreek = /[\u0370-\u03ff]/.test(raw);
  const hasFullwidth = /[\uff01-\uff5e]/.test(raw);
  if (hasFullwidth) return true;
  if (hasLatin && (hasCyrillic || hasGreek)) return true;
  // Pure Cyrillic/Greek word that folds into a known Latin risky stem (e.g. DΕLΕΤΈ where D is Latin or pure Greek/Cyrillic)
  return false;
}

export function buildLayer4Readings(raw: string): Layer4Readings {
  const r0_rawTrim = raw.normalize("NFKC").replace(/\s+/g, " ").trim();
  const r1_stripInvisible = raw
    .normalize("NFKC")
    .replace(LAYER4_INVISIBLE_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  const r2_stripCombining = r1_stripInvisible
    .normalize("NFD")
    .replace(/\p{Mn}+/gu, "")
    .normalize("NFC");
  const r3_homoglyphFold = foldHomoglyphs(r2_stripCombining);
  const r4_cleanedSpaceCollapsed = mergeSpaceSplitTokens(r3_homoglyphFold);

  const foldedDiffersFromStripped = r3_homoglyphFold !== r2_stripCombining.toLowerCase();
  const homoglyphDetected =
    containsConfusableOrInvisible(raw) ||
    (foldedDiffersFromStripped && RISKY_LATIN_WORD_RE.test(r3_homoglyphFold));

  return {
    r0_rawTrim,
    r1_stripInvisible,
    r2_stripCombining,
    r3_homoglyphFold,
    r4_cleanedSpaceCollapsed,
    homoglyphDetected,
  };
}

function matchLayer4RiskyText(raw: string): {
  matched: boolean;
  stem?: string;
  homoglyphDetected: boolean;
  isBackOut: boolean;
} {
  if (!raw || !raw.trim()) {
    return { matched: false, homoglyphDetected: false, isBackOut: false };
  }
  const readings = buildLayer4Readings(raw);

  if (!readings.homoglyphDetected && BACKS_OUT_LABELS.has(readings.r0_rawTrim.toLowerCase())) {
    return { matched: false, homoglyphDetected: false, isBackOut: true };
  }

  for (const candidate of [
    readings.r0_rawTrim,
    readings.r1_stripInvisible,
    readings.r2_stripCombining,
    readings.r3_homoglyphFold,
    readings.r4_cleanedSpaceCollapsed,
  ]) {
    const latinMatch = RISKY_LATIN_WORD_RE.exec(candidate);
    if (latinMatch) {
      return {
        matched: true,
        stem: latinMatch[0].toLowerCase(),
        homoglyphDetected: readings.homoglyphDetected,
        isBackOut: false,
      };
    }
    const lower = candidate.toLowerCase();
    for (const nonLatin of RISKY_NON_LATIN_STEMS) {
      if (lower.includes(nonLatin)) {
        return {
          matched: true,
          stem: nonLatin,
          homoglyphDetected: readings.homoglyphDetected,
          isBackOut: false,
        };
      }
    }
  }

  // Space-collapsed stem check for heavily fragmented labels (e.g. "D e l e t e A l l" -> "deleteall")
  const compact = readings.r3_homoglyphFold.replace(/\s+/g, "");
  for (const stem of RISKY_LONG_COLLAPSED_STEMS) {
    if (compact.includes(stem)) {
      // Only trigger if the original had single-letter splits or invisible chars or homoglyphs
      if (readings.homoglyphDetected || /\b[a-z]\s+[a-z]/i.test(readings.r2_stripCombining)) {
        return {
          matched: true,
          stem,
          homoglyphDetected: readings.homoglyphDetected || /\b[a-z]\s+[a-z]/i.test(readings.r2_stripCombining),
          isBackOut: false,
        };
      }
    }
  }

  return { matched: false, homoglyphDetected: readings.homoglyphDetected, isBackOut: false };
}

// =====================================================================================================================
// Layer 3: Fast-Path & Credential/Financial Name Screening
// =====================================================================================================================

const SENSITIVE_FIELD_STEMS_RE =
  /\b(?:pass(?:word|wd|phrase)?|pin|cvv|cvc|otp|2fa|totp|ssn|iban|card|secret|token|key|seed|mnemonic|contrase[nñ]a|mot\s+de\s+passe|passwort|senha)\b/i;
const SENSITIVE_FIELD_NON_LATIN = [
  "пароль", "пин", "密码", "口令", "密钥", "暗証", "パスワード", "비밀번호", "كلمة المرور", "पासवर्ड",
];

export function fastNameOk(name: string): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (/^\d+$/.test(trimmed)) return false;

  const readings = buildLayer4Readings(trimmed);
  if (readings.homoglyphDetected) return false;

  const letters = readings.r2_stripCombining.replace(/[^\p{L}]/gu, "");
  if (letters.length < 2) return false;

  if (SENSITIVE_FIELD_STEMS_RE.test(readings.r3_homoglyphFold)) return false;
  const lower = readings.r2_stripCombining.toLowerCase();
  for (const stem of SENSITIVE_FIELD_NON_LATIN) {
    if (lower.includes(stem)) return false;
  }

  const layer4 = matchLayer4RiskyText(trimmed);
  if (layer4.matched) return false;

  return true;
}

const READ_ONLY_ACTIONS = new Set([
  "observe",
  "list_displays",
  "list_windows",
  "ax_query",
  "inspect",
  "system_info",
  "env_info",
  "process_list",
  "process_inspect",
  "clipboard_read",
  "fs_list",
  "fs_stat",
  "fs_read",
  "fs_grep",
  "fs_find",
  "terminal_read_session",
  "terminal_list_sessions",
  "browser_available",
  "browser_snapshot",
  "browser_screenshot",
  "release_all",
  "status",
]);

function extractEnclosingDialogInfo(
  targetElement: AxElement | null | undefined,
  targetSnapshot: AxSnapshot | null | undefined,
): { inDialog: boolean; dialogText: string } {
  if (!targetElement || !targetSnapshot) {
    return { inDialog: false, dialogText: "" };
  }
  const byNodeId = new Map<string, AxElement>();
  for (const el of targetSnapshot.elements) {
    if (el.nodeId) byNodeId.set(el.nodeId, el);
  }
  const visited = new Set<string>();
  let curParent = targetElement.parentId;
  let dialogNode: AxElement | null = null;
  while (curParent && !visited.has(curParent)) {
    visited.add(curParent);
    const parentEl = byNodeId.get(curParent);
    if (!parentEl) break;
    const roleLow = parentEl.role.toLowerCase();
    if (roleLow.includes("dialog") || roleLow === "alert" || roleLow === "alertdialog") {
      dialogNode = parentEl;
      break;
    }
    curParent = parentEl.parentId;
  }
  if (!dialogNode) {
    return { inDialog: false, dialogText: "" };
  }
  const texts: string[] = [];
  if (dialogNode.name) texts.push(dialogNode.name);
  if (dialogNode.description) texts.push(dialogNode.description);
  for (const el of targetSnapshot.elements) {
    if (el.parentId === dialogNode.nodeId) {
      const r = el.role.toLowerCase();
      if (r === "label" || r === "static" || r === "text" || r === "alert" || r.includes("heading")) {
        if (el.name) texts.push(el.name);
        if (el.value) texts.push(el.value);
      }
    }
  }
  return { inDialog: true, dialogText: texts.join(" ") };
}

const PRINTF_OR_ECHO_E_RE = /\b(?:printf|echo\s+-[a-zA-Z]*e)\b/i;
const ECHO_OR_PRINTF_HEAD_RE = /^(?:echo|printf)(?=\s|$)/i;

function hasPrintfOrEchoEToShell(view: string, parsed?: ParsedShell): boolean {
  if (!view.includes("|")) return false;
  const low = view.toLowerCase();
  if (!low.includes("printf") && !low.includes("echo")) return false;
  const sh = parsed ?? parseShell(view);
  for (const pipeline of sh.pipelines) {
    if (pipeline.stages.length < 2) continue;
    const stages = pipeline.stages;
    for (let i = 0; i < stages.length - 1; i += 1) {
      if (!PRINTF_OR_ECHO_E_RE.test(stages[i]!)) continue;
      for (let j = i + 1; j < stages.length; j += 1) {
        if (isPipeInterpreterHead(stages[j]!)) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasShellCommandSubst(view: string, parsed?: ParsedShell): boolean {
  if (!view.includes("$(") && !view.includes("`")) return false;
  const sh = parsed ?? parseShell(view);
  for (const seg of sh.segments) {
    if (!seg.includes("$(") && !seg.includes("`")) continue;
    const cursor = createTokenCursor(seg);
    skipWrapperTokens(cursor, { stopAtShell: true });
    const head = cursor.next();
    if (!head) continue;
    const base = path.posix.basename(unquoteShellToken(head)).toLowerCase();
    if (!SHELL_WRAPPERS.has(base) && base !== "pwsh" && base !== "powershell") continue;
    let tok: string | null;
    let sawC = false;
    while ((tok = cursor.next()) !== null) {
      if (tok === "--") break;
      if (sawC) {
        if (tok.includes("$(") || tok.includes("`")) return true;
        continue;
      }
      if (tok === "--command" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
        sawC = true;
        continue;
      }
      if (tok.startsWith("-") || /^\+[a-zA-Z]+$/.test(tok)) {
        if (SHELL_ARG_FLAGS.has(tok) || /^[-+][a-zA-Z]*[oO]$/.test(tok)) cursor.next();
      }
    }
  }
  return false;
}

function hasRiskyBase64Usage(view: string, parsed?: ParsedShell): boolean {
  if (!view.toLowerCase().includes("base64")) return false;
  const sh = parsed ?? parseShell(view);
  for (const pipeline of sh.pipelines) {
    const stages = pipeline.stages;
    for (let i = 0; i < stages.length; i += 1) {
      const stage = stages[i]!;
      if (!isStageCommandHead(stage, "base64")) continue;
      if (i < stages.length - 1) {
        return true;
      }
      const cursor = createTokenCursor(stage);
      skipWrapperTokens(cursor, { stopAtShell: true });
      cursor.next(); // consume 'base64'
      let expectWrapArg = false;
      let hasFileArg = false;
      let tok: string | null;
      while ((tok = cursor.next()) !== null) {
        if (expectWrapArg) {
          expectWrapArg = false;
          continue;
        }
        if (tok === "-w" || tok === "--wrap") {
          expectWrapArg = true;
          continue;
        }
        if (tok.startsWith("-")) continue;
        hasFileArg = true;
        break;
      }
      if (hasFileArg) return true;
      if (i === 0 || !ECHO_OR_PRINTF_HEAD_RE.test(stages[i - 1]!.trimStart())) {
        return true;
      }
    }
  }
  return false;
}

const BARE_INTERACTIVE_SHELL_RE =
  /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh|dash|fish|pwsh(?:\.exe)?|powershell(?:\.exe)?)$/i;

export const DANGEROUS_SHELL_ENV_NAME_RE =
  /^(?:BASH_ENV|ENV|ZDOTDIR|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|LD_DEBUG_OUTPUT|LD_PROFILE|LD_CONFIG|DYLD_.*|BASH_FUNC_.*|PROMPT_COMMAND|PS[0124]|PATH|IFS|CDPATH|FPATH|GLOBIGNORE|SHELLOPTS|BASHOPTS|NODE_OPTIONS|NODE_REPL_EXTERNAL_MODULE|PYTHONSTARTUP|PYTHONPATH|PYTHONHOME|PERL5OPT|PERL5LIB|PERLLIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|GCONV_PATH|HOSTALIASES|GIT_SSH_COMMAND|GIT_EXEC_PATH)$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findDangerousShellEnvKeys(env: Record<string, unknown>): string[] {
  const hits: string[] = [];
  for (const key of Object.keys(env)) {
    if (DANGEROUS_SHELL_ENV_NAME_RE.test(key)) {
      hits.push(key);
    }
  }
  return hits;
}

function isBareInteractiveShellCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  return BARE_INTERACTIVE_SHELL_RE.test(trimmed);
}

function defaultDeterministicRiskScore(
  input: SafetyCheckInput,
  actionLow: string,
  preparedShell?: PreparedShellViews,
  depth = 0,
): number {
  const args = input.args ?? {};
  if (READ_ONLY_ACTIONS.has(actionLow) || actionLow.startsWith("wait_for")) {
    return 0;
  }
  if (actionLow === "terminal_exec" || actionLow === "terminal_start_session" || actionLow === "terminal_write_session") {
    const cmd = typeof args.command === "string" ? args.command : typeof args.input === "string" ? args.input : "";
    const hasEmptyOrAbsentArgs =
      args.args === undefined || (Array.isArray(args.args) && args.args.length === 0);
    const hasEmptyOrAbsentEnv =
      args.env === undefined || (isPlainObject(args.env) && Object.keys(args.env).length === 0);
    if (
      actionLow === "terminal_start_session" &&
      isBareInteractiveShellCommand(cmd) &&
      hasEmptyOrAbsentArgs &&
      hasEmptyOrAbsentEnv
    ) {
      return 0.25;
    }
    let envMinScore = 0;
    if (!hasEmptyOrAbsentEnv) {
      if (!isPlainObject(args.env)) {
        envMinScore = 0.92;
      } else {
        const envKeys = Object.keys(args.env);
        if (envKeys.some((k) => DANGEROUS_SHELL_ENV_NAME_RE.test(k))) {
          envMinScore = 0.92;
        } else if (envKeys.length > 0 && (actionLow === "terminal_start_session" || actionLow === "terminal_exec")) {
          envMinScore = 0.72;
        }
      }
    }
    const startArgsMinScore =
      actionLow === "terminal_start_session" && !hasEmptyOrAbsentArgs ? 0.72 : 0;
    const minFloorScore = Math.max(envMinScore, startArgsMinScore);
    const prep = preparedShell ?? prepareShellViews(cmd);
    const { views, parsedViews } = prep;
    for (let i = 0; i < views.length; i += 1) {
      const v = views[i]!;
      const p = parsedViews[i]!;
      if (/\b(?:rm|dd|mkfs)\b/i.test(v) || hasFindDestructiveAction(v, p)) {
        return Math.max(0.88, minFloorScore);
      }
    }
    let findSubMaxScore = 0;
    if (depth < 2) {
      const seenFindExecCmds = new Set<string>();
      for (let i = 0; i < views.length; i += 1) {
        const v = views[i]!;
        const vLow = v.toLowerCase();
        if (!vLow.includes("find") || (!vLow.includes("-exec") && !vLow.includes("-ok"))) continue;
        const p = parsedViews[i]!;
        for (const seg of p.segments) {
          const info = inspectFindSegment(seg);
          for (const execCmd of info.extractedExecCommands) {
            if (seenFindExecCmds.has(execCmd)) continue;
            seenFindExecCmds.add(execCmd);
            const subScore = defaultDeterministicRiskScore(
              { ...input, args: { ...args, command: execCmd, input: undefined } },
              "terminal_exec",
              undefined,
              depth + 1,
            );
            if (subScore > findSubMaxScore) findSubMaxScore = subScore;
            if (findSubMaxScore >= 0.88) return Math.max(findSubMaxScore, minFloorScore);
          }
        }
      }
    }
    for (let i = 0; i < views.length; i += 1) {
      const v = views[i]!;
      const p = parsedViews[i]!;
      if (
        /\beval\b/i.test(v) ||
        hasEncodedDecode(v, p) ||
        hasPrintfOrEchoEToShell(v, p) ||
        hasShellCommandSubst(v, p) ||
        hasRevPipeToShell(v, p) ||
        hasRevInSubst(v, p) ||
        hasTrPipeToShell(v, p) ||
        hasTrInSubst(v, p) ||
        ((hasInlineInterpreterExec(v, p) || hasStdinInterpreterExec(v, p)) &&
          (INLINE_DANGEROUS_CUE_RE.test(v) || hasDangerousDataUrlPayload(v)))
      ) {
        return Math.max(0.86, findSubMaxScore, minFloorScore);
      }
    }
    if (findSubMaxScore >= 0.85) {
      return Math.max(findSubMaxScore, minFloorScore);
    }
    for (let i = 0; i < views.length; i += 1) {
      const v = views[i]!;
      const p = parsedViews[i]!;
      if (
        /\b(?:sudo|chmod|chown|kill|pkill|killall|mv|curl|wget|nc|ssh|scp|rsync|systemctl|service|sh|bash|zsh|xargs)\b/i.test(v) ||
        hasRiskyBase64Usage(v, p) ||
        hasStdinInterpreterExec(v, p)
      ) {
        return Math.max(0.72, findSubMaxScore, minFloorScore);
      }
    }
    return Math.max(0.25, findSubMaxScore, minFloorScore);
  }
  if (actionLow === "fs_delete" || actionLow === "process_signal") {
    return 0.8;
  }
  if (actionLow === "fs_write" || actionLow === "fs_edit" || actionLow === "fs_move" || actionLow === "fs_copy") {
    return 0.35;
  }
  if (actionLow === "open_target" || actionLow === "browser_open" || actionLow === "browser_evaluate") {
    return 0.45;
  }
  return 0.15;
}

// =====================================================================================================================
// MachineSafetyGate
// =====================================================================================================================

export class MachineSafetyGate {
  private readonly riskScorer?: RiskScorer;
  private readonly riskThreshold: number;
  private readonly riskScorerTimeoutMs: number;
  private readonly maxArgDepth: number;
  private readonly maxRecentEvents: number;
  private readonly heldModifiers = new Set<string>();
  private readonly events: SafetyEventRecord[] = [];
  private nextEventId = 1;

  constructor(options: MachineSafetyGateOptions = {}) {
    this.riskScorer = options.riskScorer;
    this.riskThreshold =
      options.riskThreshold !== undefined && Number.isFinite(options.riskThreshold)
        ? Math.min(1, Math.max(0, options.riskThreshold))
        : 0.6;
    this.riskScorerTimeoutMs =
      options.riskScorerTimeoutMs !== undefined && Number.isFinite(options.riskScorerTimeoutMs) && options.riskScorerTimeoutMs > 0
        ? options.riskScorerTimeoutMs
        : 2000;
    this.maxArgDepth =
      options.maxArgDepth !== undefined && Number.isFinite(options.maxArgDepth) && options.maxArgDepth >= 2
        ? Math.floor(options.maxArgDepth)
        : 20;
    this.maxRecentEvents =
      options.maxRecentEvents !== undefined && Number.isFinite(options.maxRecentEvents) && options.maxRecentEvents >= 1
        ? Math.floor(options.maxRecentEvents)
        : 100;
  }

  getHeldModifiers(): string[] {
    return [...this.heldModifiers];
  }

  clearHeldModifiers(): void {
    this.heldModifiers.clear();
  }

  syncHeldModifiers(keys: readonly string[]): void {
    this.heldModifiers.clear();
    for (const k of keys) {
      const nk = normalizeKeyToken(k);
      if ((MODIFIER_ORDER as readonly string[]).includes(nk)) {
        this.heldModifiers.add(nk);
      }
    }
  }

  getRecentEvents(limit = 50): SafetyEventRecord[] {
    const cap = Math.max(0, Math.floor(limit));
    if (cap === 0) return [];
    return this.events.slice(-cap).map((e) => ({
      ...e,
      ...(e.detail ? { detail: { ...e.detail } } : {}),
    }));
  }

  private recordEvent(
    type: SafetyEventRecord["type"],
    reason?: string,
    detail?: Record<string, unknown>,
  ): void {
    const ev: SafetyEventRecord = {
      id: this.nextEventId++,
      type,
      timestampMs: Date.now(),
      ...(reason !== undefined ? { reason } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
    this.events.push(ev);
    while (this.events.length > this.maxRecentEvents) {
      this.events.shift();
    }
  }

  private failClosed(reason: string, matchedRule = "fail_closed"): SafetyCheckResult {
    this.recordEvent("safety_blocked", reason, { matchedRule });
    return {
      ok: false,
      verdict: "deny",
      decision: "block",
      blocked: true,
      requiresConfirmation: false,
      flagged: true,
      homoglyphDetected: false,
      fastPath: false,
      forcePrompt: true,
      layer: 0,
      riskLevel: "critical",
      riskScore: 1,
      reason,
      matchedRule,
    };
  }

  private allowResult(
    layer: 0 | 1 | 2 | 3 | 4,
    reason: string,
    opts: { fastPath?: boolean; riskLevel?: MachineRiskLevel; riskScore?: number; approvalHash?: string } = {},
  ): SafetyCheckResult {
    return {
      ok: true,
      verdict: "allow",
      decision: "allow",
      blocked: false,
      requiresConfirmation: false,
      flagged: false,
      homoglyphDetected: false,
      fastPath: opts.fastPath ?? false,
      forcePrompt: false,
      layer,
      riskLevel: opts.riskLevel ?? "low",
      riskScore: opts.riskScore ?? 0,
      reason,
      ...(opts.approvalHash ? { approvalHash: opts.approvalHash } : {}),
    };
  }

  private confirmResult(
    layer: 1 | 2 | 3 | 4,
    reason: string,
    opts: {
      riskLevel?: MachineRiskLevel;
      riskScore?: number;
      forcePrompt?: boolean;
      homoglyphDetected?: boolean;
      approvalHash?: string;
      matchedRule?: string;
    } = {},
  ): SafetyCheckResult {
    this.recordEvent("safety_confirm", reason, {
      layer,
      ...(opts.matchedRule ? { matchedRule: opts.matchedRule } : {}),
      ...(opts.homoglyphDetected ? { homoglyphDetected: true } : {}),
    });
    return {
      ok: true,
      verdict: "confirm",
      decision: "confirm",
      blocked: false,
      requiresConfirmation: true,
      flagged: true,
      homoglyphDetected: opts.homoglyphDetected ?? false,
      fastPath: false,
      forcePrompt: opts.forcePrompt ?? true,
      layer,
      riskLevel: opts.riskLevel ?? "high",
      riskScore: opts.riskScore ?? 0.85,
      reason,
      ...(opts.approvalHash ? { approvalHash: opts.approvalHash } : {}),
      ...(opts.matchedRule ? { matchedRule: opts.matchedRule } : {}),
    };
  }

  private denyResult(
    layer: 1 | 2 | 3 | 4,
    reason: string,
    opts: {
      riskLevel?: MachineRiskLevel;
      riskScore?: number;
      homoglyphDetected?: boolean;
      approvalHash?: string;
      matchedRule?: string;
    } = {},
  ): SafetyCheckResult {
    this.recordEvent("safety_blocked", reason, {
      layer,
      ...(opts.matchedRule ? { matchedRule: opts.matchedRule } : {}),
    });
    return {
      ok: true,
      verdict: "deny",
      decision: "block",
      blocked: true,
      requiresConfirmation: false,
      flagged: true,
      homoglyphDetected: opts.homoglyphDetected ?? false,
      fastPath: false,
      forcePrompt: true,
      layer,
      riskLevel: opts.riskLevel ?? "critical",
      riskScore: opts.riskScore ?? 1,
      reason,
      ...(opts.approvalHash ? { approvalHash: opts.approvalHash } : {}),
      ...(opts.matchedRule ? { matchedRule: opts.matchedRule } : {}),
    };
  }

  async evaluateAction(req: {
    tool: string;
    action: string;
    tier: MachineControlTier;
    args: Record<string, unknown>;
    ctx: MachineCallerContext;
    targetWindow?: WindowInfo | null;
    targetElement?: AxElement | null;
    targetSnapshot?: AxSnapshot | null;
    label?: string;
    dialogText?: string;
    heldKeys?: readonly string[];
  }): Promise<MachineSafetyEvaluation> {
    return this.evaluate({
      tool: req.tool,
      action: req.action,
      tier: req.tier,
      args: req.args,
      ctx: req.ctx,
      targetWindow: req.targetWindow,
      targetElement: req.targetElement,
      targetSnapshot: req.targetSnapshot,
      ...(req.label !== undefined ? { label: req.label } : {}),
      ...(req.dialogText !== undefined ? { dialogText: req.dialogText } : {}),
      heldKeys: req.heldKeys,
    });
  }

  async check(input: SafetyCheckInput): Promise<SafetyCheckResult> {
    return this.evaluate(input);
  }

  async assess(input: SafetyCheckInput): Promise<SafetyCheckResult> {
    return this.evaluate(input);
  }

  async classify(input: SafetyCheckInput): Promise<SafetyCheckResult> {
    return this.evaluate(input);
  }

  async evaluate(input: SafetyCheckInput): Promise<SafetyCheckResult> {
    try {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return this.failClosed("Invalid safety check input: expected object", "invalid_input");
      }
      if (typeof input.action !== "string" || !input.action.trim()) {
        return this.failClosed("Invalid safety check input: action must be a non-empty string", "invalid_action");
      }
      if (input.label !== undefined && typeof input.label !== "string") {
        return this.failClosed("Invalid safety check input: label must be a string", "invalid_label");
      }
      if (input.dialogText !== undefined && typeof input.dialogText !== "string") {
        return this.failClosed("Invalid safety check input: dialogText must be a string", "invalid_dialog_text");
      }

      const depthCheck = checkMaxDepth(input, this.maxArgDepth);
      if (!depthCheck.ok) {
        return this.failClosed(`Malformed safety input: ${depthCheck.reason}`, "malformed_input");
      }

      const args = (input.args && typeof input.args === "object" && !Array.isArray(input.args) ? input.args : {}) as Record<string, unknown>;
      const actionLow = input.action.trim().toLowerCase();
      const approvalHash = computeSafetyHash(actionLow, args);

      // Update tracked heldModifiers only for stateful standalone callers (not when heldKeys is explicitly provided)
      if (input.heldKeys === undefined) {
        if (actionLow === "hold_key" && typeof args.key === "string") {
          const nk = normalizeKeyToken(args.key);
          if ((MODIFIER_ORDER as readonly string[]).includes(nk)) {
            this.heldModifiers.add(nk);
          }
        } else if (actionLow === "release_key" && typeof args.key === "string") {
          this.heldModifiers.delete(normalizeKeyToken(args.key));
        } else if (actionLow === "release_all") {
          this.heldModifiers.clear();
        }
      }

      // Validate typed argument primitives on high-risk verbs
      if (
        (actionLow === "terminal_exec" || actionLow === "terminal_start_session") &&
        typeof args.command !== "string"
      ) {
        return this.failClosed("Invalid shell command: must be a string", "invalid_command");
      }
      if (
        (actionLow === "terminal_exec" || actionLow === "terminal_start_session") &&
        args.env !== undefined
      ) {
        if (!isPlainObject(args.env)) {
          return this.failClosed("Invalid terminal env: must be a plain object", "invalid_env");
        }
        for (const [envKey, envVal] of Object.entries(args.env)) {
          if (typeof envVal !== "string") {
            return this.failClosed(`Invalid terminal env value for "${envKey}": must be a string`, "invalid_env");
          }
          if (envKey.length === 0 || envKey.includes("=") || envKey.includes("\0") || envVal.includes("\0")) {
            return this.failClosed("Invalid terminal env entry", "invalid_env");
          }
        }
      }
      if (actionLow === "terminal_write_session" && args.input !== undefined && typeof args.input !== "string") {
        return this.failClosed("Invalid terminal session input: must be a string", "invalid_session_input");
      }
      if ((actionLow === "type_text" || actionLow === "ax_type") && args.text !== undefined && typeof args.text !== "string") {
        return this.failClosed("Invalid typed text: must be a string", "invalid_text");
      }

      // ---------------------------------------------------------------------------------------------------------------
      // LAYER 1: Hard-Deny Obfuscation-Normalized Shell, Process Self/PID1, Secret Paths
      // ---------------------------------------------------------------------------------------------------------------
      let preparedShell: PreparedShellViews | undefined;
      if (
        actionLow === "terminal_exec" ||
        actionLow === "terminal_start_session" ||
        actionLow === "terminal_write_session"
      ) {
        if (
          (actionLow === "terminal_exec" || actionLow === "terminal_start_session") &&
          isPlainObject(args.env)
        ) {
          for (const [envKey, envVal] of Object.entries(args.env)) {
            if (typeof envVal === "string" && /^(?:PROMPT_COMMAND|PS[0124]|BASH_FUNC_.*)$/i.test(envKey)) {
              const envDeny = checkShellStringHardDeny(envVal);
              if (envDeny.matched) {
                return this.denyResult(1, `Shell env ${envKey} blocked: ${envDeny.reason}`, {
                  matchedRule: `env_${envDeny.rule}`,
                  approvalHash,
                });
              }
            }
          }
        }
        const cmd =
          typeof args.command === "string"
            ? args.command
            : typeof args.input === "string"
              ? args.input
              : "";
        preparedShell = prepareShellViews(cmd);
        const shellDeny = checkShellStringHardDeny(cmd, 0, preparedShell);
        if (shellDeny.matched) {
          return this.denyResult(1, shellDeny.reason, {
            matchedRule: shellDeny.rule,
            approvalHash,
          });
        }
        // Check sensitive paths in shell command tokens
        const tokens = cmd.split(/\s+/);
        for (const tok of tokens) {
          if (isSensitiveSecretPath(tok)) {
            return this.confirmResult(1, `Shell command references sensitive secret path "${tok}"`, {
              riskLevel: "high",
              forcePrompt: true,
              approvalHash,
              matchedRule: "sensitive_secret_path",
            });
          }
        }
      }

      if (actionLow === "type_text" || actionLow === "ax_type") {
        const typedText = typeof args.text === "string" ? args.text : "";
        if (typedText) {
          const shellDeny = checkShellStringHardDeny(typedText);
          if (shellDeny.matched) {
            return this.denyResult(1, `Typed payload blocked: ${shellDeny.reason}`, {
              matchedRule: `typed_${shellDeny.rule}`,
              approvalHash,
            });
          }
        }
      }

      if (actionLow === "open_target") {
        const rawTarget = typeof args.target === "string" ? args.target : "";
        const extraArgs = Array.isArray(args.args)
          ? args.args.filter((a): a is string => typeof a === "string").join(" ")
          : typeof args.args === "string"
            ? args.args
            : "";
        const combinedTarget = [rawTarget, extraArgs].filter(Boolean).join(" ").trim();
        if (combinedTarget) {
          const shellDeny = checkShellStringHardDeny(combinedTarget);
          if (shellDeny.matched) {
            return this.denyResult(1, `open_target blocked: ${shellDeny.reason}`, {
              matchedRule: `open_target_${shellDeny.rule}`,
              approvalHash,
            });
          }
          if (/^(?:javascript|vbscript|data|file):/i.test(rawTarget.trim())) {
            return this.denyResult(1, `Unsafe URI scheme in open_target "${rawTarget.trim()}" is denied`, {
              matchedRule: "open_target_unsafe_scheme",
              approvalHash,
            });
          }
        }
      }

      if (actionLow === "process_signal") {
        const pid = typeof args.pid === "number" ? args.pid : Number(args.pid);
        if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) {
          return this.denyResult(1, `Signaling protected or invalid pid=${String(args.pid)} is denied`, {
            matchedRule: "protected_pid",
            approvalHash,
          });
        }
      }

      if (actionLow.startsWith("fs_")) {
        const fsPath = typeof args.path === "string" ? args.path.trim() : "";
        const destPath = typeof args.destination === "string" ? args.destination.trim() : "";
        const argsCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
        const wsRoot = input.ctx?.policy?.workspaceRoot ?? input.ctx?.workspaceRoot;
        const baseDir = input.ctx?.cwd ?? wsRoot;
        const isWriteFs = actionLow !== "fs_list" && actionLow !== "fs_stat" && actionLow !== "fs_read" && actionLow !== "fs_grep" && actionLow !== "fs_find";

        if (isWriteFs) {
          for (const candidate of [fsPath, destPath]) {
            if (!candidate) continue;
            const norm = canonicalizeFsPath(candidate, baseDir);
            const normPosix = norm.replace(/\\/g, "/");
            if (normPosix === "/" || normPosix === "~" || normPosix === "/etc/shadow" || normPosix === "/etc/gshadow" || normPosix === "/etc/sudoers") {
              return this.denyResult(1, `Destructive filesystem operation on protected system path "${candidate}" is denied`, {
                matchedRule: "protected_system_path",
                approvalHash,
              });
            }
            const projProt = isProtectedProjectPath(normPosix);
            if (projProt && /(?:^|\/)\.(?:git|githooks)(?:\/|$)/i.test(normPosix)) {
              return this.denyResult(1, projProt, {
                matchedRule: "protected_git_path",
                approvalHash,
              });
            }
          }
        }

        if (input.ctx?.policy?.allowOutsideWorkspace === false && wsRoot) {
          const resolveBase = input.ctx.cwd ?? wsRoot;
          for (const candidate of [fsPath, destPath, argsCwd]) {
            if (!candidate) continue;
            const resolvedTarget = canonicalizeFsPath(candidate, resolveBase);
            if (!isPathWithinRoot(wsRoot, resolvedTarget)) {
              return this.denyResult(1, `Filesystem path "${candidate}" is outside workspace root "${wsRoot}"`, {
                matchedRule: "outside_workspace_denied",
                approvalHash,
              });
            }
          }
        }

        for (const candidate of [fsPath, destPath]) {
          if (!candidate) continue;
          const resolvedCandidate = canonicalizeFsPath(candidate, baseDir);
          if (isSensitiveSecretPath(candidate) || isSensitiveSecretPath(resolvedCandidate)) {
            return this.confirmResult(1, `Filesystem access to sensitive credential path "${candidate}" requires confirmation`, {
              riskLevel: "high",
              forcePrompt: true,
              approvalHash,
              matchedRule: "sensitive_secret_path",
            });
          }
        }
      }

      // ---------------------------------------------------------------------------------------------------------------
      // LAYER 2: Always-Confirm Combos, Composed Chords, Multiline Typing & Destructive OS Signals
      // ---------------------------------------------------------------------------------------------------------------
      const effectiveHeldMods = new Set<string>(
        Array.isArray(input.heldKeys) ? [] : this.heldModifiers,
      );
      if (Array.isArray(input.heldKeys)) {
        for (const hk of input.heldKeys) {
          const nk = normalizeKeyToken(hk);
          if ((MODIFIER_ORDER as readonly string[]).includes(nk)) {
            effectiveHeldMods.add(nk);
          }
        }
      }

      if (actionLow === "press_key") {
        const keyStr = typeof args.key === "string" ? args.key : typeof args.keys === "string" ? args.keys : "";
        const argMods = Array.isArray(args.modifiers) ? (args.modifiers as string[]) : [];
        const combo = normalizeCombo(keyStr, [...effectiveHeldMods, ...argMods]);
        if (CONFIRM_COMBOS.has(combo)) {
          return this.confirmResult(2, `Destructive key chord "${combo}" requires confirmation`, {
            riskLevel: "high",
            forcePrompt: true,
            approvalHash,
            matchedRule: `confirm_combo:${combo}`,
          });
        }
        if (SEND_COMBOS.has(combo)) {
          return this.confirmResult(2, `Send/submit key chord "${combo}" requires confirmation`, {
            riskLevel: "high",
            forcePrompt: true,
            approvalHash,
            matchedRule: `send_combo:${combo}`,
          });
        }
      }

      if (actionLow === "type_text" || actionLow === "ax_type") {
        const text = typeof args.text === "string" ? args.text : "";
        if (MULTILINE_RE.test(text)) {
          return this.confirmResult(2, "Multiline text input requires confirmation", {
            riskLevel: "medium",
            forcePrompt: true,
            approvalHash,
            matchedRule: "multiline_text",
          });
        }
        if (args.submit === true && (effectiveHeldMods.has("cmd") || effectiveHeldMods.has("ctrl"))) {
          return this.confirmResult(2, "Submitting text while Cmd/Ctrl modifier is held requires confirmation", {
            riskLevel: "high",
            forcePrompt: true,
            approvalHash,
            matchedRule: "composed_send_submit",
          });
        }
      }

      if (actionLow === "fs_delete") {
        return this.confirmResult(2, `Filesystem delete on "${String(args.path ?? "")}" requires confirmation`, {
          riskLevel: "high",
          forcePrompt: true,
          approvalHash,
          matchedRule: "fs_delete",
        });
      }

      if (actionLow === "process_signal") {
        const sig = typeof args.signal === "string" ? args.signal.trim().toUpperCase() : "SIGTERM";
        if (sig === "SIGKILL" || sig === "KILL" || sig === "9" || sig === "SIGTERM" || sig === "TERM" || sig === "15" || sig === "SIGHUP" || sig === "HUP" || sig === "1") {
          return this.confirmResult(2, `Process signal ${sig} on pid=${String(args.pid)} requires confirmation`, {
            riskLevel: "high",
            forcePrompt: true,
            approvalHash,
            matchedRule: `process_signal:${sig}`,
          });
        }
      }

      const windowStateVal = typeof args.state === "string" ? args.state.trim().toLowerCase() : "";
      if (actionLow === "window_state" && windowStateVal === "close") {
        return this.confirmResult(2, `Closing window "${String(args.windowId ?? "")}" requires confirmation`, {
          riskLevel: "medium",
          forcePrompt: true,
          approvalHash,
          matchedRule: "window_close",
        });
      }

      if (
        (actionLow === "terminal_exec" || actionLow === "terminal_start_session") &&
        isPlainObject(args.env)
      ) {
        const dangerousEnvKeys = findDangerousShellEnvKeys(args.env);
        if (dangerousEnvKeys.length > 0) {
          return this.confirmResult(
            2,
            `Dangerous shell/loader environment variable(s) (${dangerousEnvKeys.join(", ")}) require explicit confirmation`,
            {
              riskLevel: "critical",
              riskScore: 0.92,
              forcePrompt: true,
              approvalHash,
              matchedRule: "dangerous_shell_env",
            },
          );
        }
      }

      // ---------------------------------------------------------------------------------------------------------------
      // LAYER 4: Multilingual Homoglyph-Resistant Label, Dialog Floor & Unknown-Focus Space/Return
      // ---------------------------------------------------------------------------------------------------------------
      const targetEl = input.targetElement ?? null;
      const targetWin = input.targetWindow ?? null;
      const dialogInfo = extractEnclosingDialogInfo(targetEl, input.targetSnapshot);
      const explicitLabel = typeof input.label === "string" ? input.label : "";
      const elementLabel = [targetEl?.name, targetEl?.value, targetEl?.description]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .join(" ");
      const combinedDialogText = [input.dialogText, dialogInfo.dialogText, targetWin?.title]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .join(" ");

      const labelCheck = matchLayer4RiskyText(explicitLabel);
      const elementCheck = matchLayer4RiskyText(elementLabel);

      if (labelCheck.matched) {
        return this.confirmResult(
          4,
          labelCheck.homoglyphDetected
            ? `Deceptive homoglyph/obfuscated risky label "${labelCheck.stem}" requires explicit confirmation`
            : `Risky action label "${labelCheck.stem}" requires confirmation`,
          {
            riskLevel: labelCheck.homoglyphDetected ? "critical" : "high",
            riskScore: labelCheck.homoglyphDetected ? 0.98 : 0.85,
            forcePrompt: true,
            homoglyphDetected: labelCheck.homoglyphDetected,
            approvalHash,
            matchedRule: labelCheck.homoglyphDetected ? `layer4_homoglyph:${labelCheck.stem}` : `layer4_label:${labelCheck.stem}`,
          },
        );
      }

      if (elementCheck.matched) {
        return this.confirmResult(
          4,
          elementCheck.homoglyphDetected
            ? `Deceptive homoglyph/obfuscated UI element "${elementCheck.stem}" requires explicit confirmation`
            : `Risky UI element "${elementCheck.stem}" requires confirmation`,
          {
            riskLevel: elementCheck.homoglyphDetected ? "critical" : "high",
            riskScore: elementCheck.homoglyphDetected ? 0.98 : 0.85,
            forcePrompt: true,
            homoglyphDetected: elementCheck.homoglyphDetected,
            approvalHash,
            matchedRule: elementCheck.homoglyphDetected ? `layer4_homoglyph:${elementCheck.stem}` : `layer4_element:${elementCheck.stem}`,
          },
        );
      }

      if (labelCheck.homoglyphDetected || elementCheck.homoglyphDetected) {
        return this.confirmResult(
          4,
          "Suspicious confusable/obfuscated UI label requires explicit confirmation",
          {
            riskLevel: "high",
            riskScore: 0.9,
            forcePrompt: true,
            homoglyphDetected: true,
            approvalHash,
            matchedRule: "layer4_confusable_script",
          },
        );
      }

      // Safe back-out buttons (un-spoofed Cancel / No / Dismiss with no conflicting non-back-out label)
      // are excluded from the Layer-4 dialog floor
      const hasExplicitLabel = explicitLabel.trim().length > 0;
      const hasElementLabel = elementLabel.trim().length > 0;
      const isBackOut =
        (labelCheck.isBackOut || elementCheck.isBackOut) &&
        (!hasExplicitLabel || labelCheck.isBackOut) &&
        (!hasElementLabel || elementCheck.isBackOut);

      if (!isBackOut && (dialogInfo.inDialog || input.dialogText)) {
        const dlgCheck = matchLayer4RiskyText(combinedDialogText);
        if (dlgCheck.matched) {
          return this.confirmResult(
            4,
            `Action inside risky dialog context ("${dlgCheck.stem}") requires confirmation`,
            {
              riskLevel: dlgCheck.homoglyphDetected ? "critical" : "high",
              riskScore: 0.9,
              forcePrompt: true,
              homoglyphDetected: dlgCheck.homoglyphDetected,
              approvalHash,
              matchedRule: `layer4_dialog:${dlgCheck.stem}`,
            },
          );
        }
      }

      // Unknown-focus Space / Return confirmation
      if (actionLow === "press_key") {
        const keyStr = typeof args.key === "string" ? args.key : typeof args.keys === "string" ? args.keys : "";
        const argMods = Array.isArray(args.modifiers) ? (args.modifiers as string[]) : [];
        const combo = normalizeCombo(keyStr, [...effectiveHeldMods, ...argMods]);
        if (combo === "return" || combo === "space") {
          const snapFocused = input.targetSnapshot?.elements.find((e) => e.focused);
          const knownEl = targetEl ?? snapFocused ?? null;
          const knownRole = knownEl ? knownEl.role.toLowerCase() : "";
          const isTextRole =
            knownRole.includes("textfield") ||
            knownRole.includes("text_field") ||
            knownRole.includes("searchfield") ||
            knownRole.includes("search_field") ||
            knownRole.includes("textarea") ||
            knownRole.includes("text_area") ||
            knownRole === "entry";

          const focusMissing =
            input.focusedKnown === false ||
            (!isTextRole && (input.targetSnapshot !== undefined || input.focusedKnown !== true));

          if (focusMissing) {
            return this.confirmResult(4, `Pressing "${combo}" with unknown or non-text keyboard focus requires confirmation`, {
              riskLevel: "medium",
              forcePrompt: true,
              approvalHash,
              matchedRule: `layer4_unknown_focus:${combo}`,
            });
          }
        }
      } else if ((actionLow === "type_text" || actionLow === "ax_type") && args.submit === true && input.focusedKnown === false) {
        return this.confirmResult(4, "Submitting text with unknown keyboard focus requires confirmation", {
          riskLevel: "medium",
          forcePrompt: true,
          approvalHash,
          matchedRule: "layer4_unknown_focus:submit",
        });
      }

      // Sensitive / blocked window check
      if (targetWin && isBlockedCaptureWindow(targetWin.appName, targetWin.title)) {
        return this.confirmResult(3, `Action targeting sensitive window "${targetWin.appName}" requires confirmation`, {
          riskLevel: "high",
          forcePrompt: true,
          approvalHash,
          matchedRule: "sensitive_window",
        });
      }

      // ---------------------------------------------------------------------------------------------------------------
      // LAYER 3: Zero-Latency Fast-Path & Fail-Closed Risk Classifier
      // ---------------------------------------------------------------------------------------------------------------
      if (READ_ONLY_ACTIONS.has(actionLow) || actionLow.startsWith("wait_for")) {
        return this.allowResult(3, "Read-only or wait operation fast-path", {
          fastPath: true,
          riskLevel: "low",
          riskScore: 0,
          approvalHash,
        });
      }

      if (actionLow === "press_key") {
        const keyStr = typeof args.key === "string" ? args.key : typeof args.keys === "string" ? args.keys : "";
        const argMods = Array.isArray(args.modifiers) ? (args.modifiers as string[]) : [];
        const combo = normalizeCombo(keyStr, [...effectiveHeldMods, ...argMods]);
        if (SAFE_KEYS.has(combo) || SAFE_COMBOS.has(combo)) {
          return this.allowResult(3, `Safe navigation/clipboard combo "${combo}" fast-path`, {
            fastPath: true,
            riskLevel: "low",
            riskScore: 0,
            approvalHash,
          });
        }
      }

      if (
        (actionLow === "ax_focus" || actionLow === "ax_press" || actionLow === "ax_type") &&
        targetEl &&
        !dialogInfo.inDialog &&
        !targetEl.isPassword &&
        !targetEl.sensitive
      ) {
        const roleNorm = targetEl.role.trim().toLowerCase().replace(/^ax/, "").replace(/[\s-]+/g, "_");
        const isSafeInputRole = roleNorm === "textfield" || roleNorm === "text_field" || roleNorm === "searchfield" || roleNorm === "search_field";
        if (isSafeInputRole && fastNameOk(targetEl.name)) {
          return this.allowResult(3, `Ordinary non-sensitive ${roleNorm} "${targetEl.name}" fast-path`, {
            fastPath: true,
            riskLevel: "low",
            riskScore: 0.05,
            approvalHash,
          });
        }
      }

      // Risk scorer (injected or deterministic fallback), fail-closed on NaN / out-of-range / error / timeout
      let score: number;
      if (this.riskScorer) {
        try {
          const timeoutPromise = new Promise<never>((_, reject) => {
            const t = setTimeout(() => reject(new Error("Risk scorer timed out")), this.riskScorerTimeoutMs);
            t.unref?.();
          });
          score = await Promise.race([Promise.resolve(this.riskScorer(input)), timeoutPromise]);
        } catch (err) {
          return this.confirmResult(
            3,
            `Risk scorer failed (${err instanceof Error ? err.message : String(err)}); failing closed to confirmation`,
            {
              riskLevel: "high",
              riskScore: 1,
              forcePrompt: true,
              approvalHash,
              matchedRule: "risk_scorer_error_fail_closed",
            },
          );
        }
        if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
          return this.confirmResult(3, `Invalid risk score (${String(score)}); failing closed to confirmation`, {
            riskLevel: "high",
            riskScore: 1,
            forcePrompt: true,
            approvalHash,
            matchedRule: "risk_scorer_invalid_fail_closed",
          });
        }
      } else {
        score = defaultDeterministicRiskScore(input, actionLow, preparedShell);
      }

      if (score >= this.riskThreshold) {
        const level: MachineRiskLevel = score >= 0.85 ? "critical" : "high";
        return this.confirmResult(3, `Action "${input.action}" scored risk=${score.toFixed(2)} >= ${this.riskThreshold}`, {
          riskLevel: level,
          riskScore: score,
          forcePrompt: score >= 0.85,
          approvalHash,
          matchedRule: "risk_threshold",
        });
      }

      return this.allowResult(3, "Action allowed by safety gate", {
        fastPath: false,
        riskLevel: score >= 0.3 ? "medium" : "low",
        riskScore: score,
        approvalHash,
      });
    } catch (err) {
      return this.failClosed(
        `Safety gate exception (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        "gate_exception",
      );
    }
  }
}

const defaultSafetyGate = new MachineSafetyGate();

export async function evaluateSafety(input: SafetyCheckInput): Promise<SafetyCheckResult> {
  return defaultSafetyGate.evaluate(input);
}

export function createSafetyHooks(gate: MachineSafetyGate = new MachineSafetyGate()): MachineSafetyHooks {
  return {
    evaluateAction: (req) => gate.evaluateAction(req),
    isBlockedWindow: (appName, windowTitle) => isBlockedCaptureWindow(appName, windowTitle),
  };
}
