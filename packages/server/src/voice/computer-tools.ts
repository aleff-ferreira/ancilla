import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { AuthorizationHub } from "../assistant/launcher.js";
import { createAssistantMachineContext } from "../machine/policy.js";
import { DANGEROUS_SHELL_ENV_NAME_RE, computeSafetyHash } from "../machine/safety.js";
import type { MachineControlService } from "../machine/service.js";
import {
  MACHINE_TOOL_NAMES,
  buildMachineSafetyCheckInput,
  executeMachineTool,
  getMachineToolDefinitions,
  isWindowsOpenAppAction,
  normalizeBatchStepForGate,
  resolveAxAction,
  resolveMachineToolAlias,
  toBrainToolSpecs,
  validateOpenTargetArgs,
} from "../machine/tools.js";
import type { AxSnapshot, MachineCallerContext, MachineToolResult } from "../machine/types.js";
import type { ChatImage, ToolCall, ToolSpec } from "./brain.js";
import { resolveByFuzzyName, scoreNameMatch } from "./harness.js";
import type { ToolResult } from "./host.js";
import { collapseSpelledLetters } from "./normalize.js";

const execFileAsync = promisify(execFile);

/**
 * Full-spectrum Ancilla application control, advanced interactive terminal management, filesystem
 * operations, and host computer/desktop/browser automation for the assistant (both full brains
 * and local talkers via the unified `control_app` gateway).
 *
 * Zero native `.node` addons — uses Node stdlib child_process + optional POSIX `python3` PTY bridge.
 */

const CATASTROPHIC_SHELL_RE =
  /(?:^|[;&|\r\n]\s*)(?:rm\s+(?:-[a-zA-Z-]+\s+)*(?:--no-preserve-root\b|(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|(?:-r\s+-f|-f\s+-r))\s+(?:\/(?:\s|$|\*)|~(?:\/(?:\s|$|\*))?))|mkfs(?:\.[a-z0-9]+)?\b|dd\s+if=.*of=\/dev\/(?:sd|nvme|vd|hd)|shutdown\b|reboot\b|poweroff\b|halt\b|:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:|Remove-Item\s+.*-(?:Recurse|Force)\s+.*['"]?[A-Za-z]:\\(?:['"\s*]|$)|(?:rd|rmdir)\s+\/s\s+\/q\s+['"]?[A-Za-z]:\\(?:['"\s]|$)|Format-Volume\b|Stop-Computer\b|Restart-Computer\b)/i;

async function isExistingDir(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

const SAFE_UNIT_NAME_RE = /^[A-Za-z0-9@._:-]{1,120}$/;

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

function str(v: unknown, max = 4000): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(v)));
}

function bool(v: unknown, fallback = false): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function parseArgs(call: ToolCall): Record<string, unknown> {
  try {
    const raw = JSON.parse(call.arguments === "" ? "{}" : call.arguments) as unknown;
    return obj(raw);
  } catch {
    return {};
  }
}

export function truncateHeadTail(text: string, maxChars = 16_000): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.58);
  const tail = Math.max(400, maxChars - head - 80);
  return `${text.slice(0, head)}\n... [${text.length - head - tail} chars omitted] ...\n${text.slice(-tail)}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  let nulCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) nulCount += 1;
  }
  return nulCount > 0;
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

async function whichBin(name: string): Promise<string | null> {
  const cmd = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(cmd, [name], { timeout: 2000, env: scrubbedTerminalEnv(), windowsHide: true });
    const first = stdout.trim().split(/\r?\n/)[0]?.trim();
    return first || null;
  } catch {
    return null;
  }
}

// =====================================================================================================================
// Persistent Interactive & Synchronous Terminal Session Manager
// =====================================================================================================================

export interface TerminalExecOptions {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputChars?: number;
  signal?: AbortSignal;
}

export interface TerminalExecResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  cwd: string;
  stdout: string;
  stderr: string;
  combined: string;
}

export interface TerminalSessionSummary {
  id: string;
  command: string;
  cwd: string;
  pty: boolean;
  pid: number | null;
  status: "running" | "exited";
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  bufferedChars: number;
  totalBytes: number;
}

interface ManagedTerminalSession {
  id: string;
  command: string;
  cwd: string;
  pty: boolean;
  child: ChildProcess;
  status: "running" | "exited";
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  buffer: string;
  totalOffset: number;
  waiters: Set<() => void>;
}

const MAX_TERMINAL_SESSIONS = 16;
const MAX_SESSION_BUFFER_CHARS = 65_536;

const POSIX_PTY_SHIM = [
  "import ctypes, fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time",
  "cmd = sys.argv[1:]",
  "master, slave = pty.openpty()",
  "try: fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 100, 0, 0))",
  "except OSError: pass",
  "def _preexec():",
  "    os.setsid()",
  "    try:",
  "        if sys.platform.startswith('linux'):",
  "            ctypes.CDLL('libc.so.6').prctl(1, signal.SIGTERM)",
  "    except Exception: pass",
  "proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True, preexec_fn=_preexec)",
  "os.close(slave)",
  "stdin_fd = sys.stdin.fileno()",
  "stdout_fd = sys.stdout.fileno()",
  "stop_requested = False",
  "def _forward(sig, _frame):",
  "    global stop_requested",
  "    if sig in (signal.SIGTERM, signal.SIGHUP): stop_requested = True",
  "    try: os.killpg(proc.pid, sig)",
  "    except OSError: pass",
  "for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):",
  "    signal.signal(s, _forward)",
  "stdin_open = True",
  "try:",
  "    while True:",
  "        rlist = [master] + ([stdin_fd] if stdin_open else [])",
  "        try:",
  "            ready, _, _ = select.select(rlist, [], [], 0.1)",
  "        except InterruptedError:",
  "            continue",
  "        if master in ready:",
  "            try:",
  "                data = os.read(master, 4096)",
  "            except OSError:",
  "                data = b''",
  "            if not data:",
  "                break",
  "            os.write(stdout_fd, data)",
  "        if stdin_open and stdin_fd in ready:",
  "            try:",
  "                inp = os.read(stdin_fd, 4096)",
  "            except OSError:",
  "                inp = b''",
  "            if not inp:",
  "                stdin_open = False",
  "            else:",
  "                try: os.write(master, inp)",
  "                except OSError: break",
  "        if proc.poll() is not None:",
  "            while True:",
  "                try:",
  "                    r2, _, _ = select.select([master], [], [], 0.05)",
  "                    if not r2: break",
  "                    d2 = os.read(master, 4096)",
  "                    if not d2: break",
  "                    os.write(stdout_fd, d2)",
  "                except OSError:",
  "                    break",
  "            break",
  "        if stop_requested:",
  "            time.sleep(0.15)",
  "            if proc.poll() is None:",
  "                try: os.killpg(proc.pid, signal.SIGKILL)",
  "                except OSError: pass",
  "            break",
  "finally:",
  "    if proc.poll() is None:",
  "        try: os.killpg(proc.pid, signal.SIGKILL)",
  "        except OSError: pass",
  "    try: os.close(master)",
  "    except OSError: pass",
  "sys.exit(proc.wait() or 0)",
].join("\n");

const SENSITIVE_TERMINAL_ENV_RE =
  /^ANCILLA_|_(?:API_KEY|API_TOKEN|SECRET|SECRET_ACCESS_KEY|SESSION_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|BOT_TOKEN|PERSONAL_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|AUTHKEY|SERVICE_ROLE_KEY)$|^(?:AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GH_TOKEN|GITHUB_TOKEN|COPILOT_GITHUB_TOKEN|HF_TOKEN|NPM_TOKEN|FIREBASE_TOKEN|VERCEL_TOKEN|SLACK_TOKEN|DISCORD_TOKEN|MUSE_TOKEN|CLOUDSDK_AUTH_ACCESS_TOKEN|GOOGLE_APPLICATION_CREDENTIALS|DATABASE_URL|PGPASSWORD|MYSQL_PWD|REDIS_PASSWORD|TAILSCALE_AUTHKEY|TS_AUTHKEY)$/i;

const DANGEROUS_PROCESS_ENV_RE = /^(?:BASH_ENV|ENV|BASH_FUNC_.*|LD_PRELOAD|LD_AUDIT|DYLD_.*)$/i;

/**
 * Returns a copy of `process.env` with `ANCILLA_*` server/MCP tokens, common credential
 * variables, and dangerous shell/loader injection overrides scrubbed before spawning child terminal shells.
 */
export function scrubbedTerminalEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_TERMINAL_ENV_RE.test(k) || DANGEROUS_PROCESS_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v !== "string") continue;
      if (!k || k.includes("=") || k.includes("\0") || v.includes("\0")) continue;
      if (SENSITIVE_TERMINAL_ENV_RE.test(k) || DANGEROUS_SHELL_ENV_NAME_RE.test(k)) continue;
      clean[k] = v;
    }
  }
  return clean;
}

export const WINDOWS_INLINE_PS_MAX_CHARS = 24_000;
const WINDOWS_CREATEPROCESS_SAFE_CHARS = 30_000;
const WINDOWS_PS_UTF8_PREAMBLE =
  "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding } catch {}";
const WINDOWS_PS_PARAM_HEADER_RE =
  /^\s*(?:<#[\s\S]*?#>\s*|#[^\r\n]*\r?\n\s*)*(?:\[CmdletBinding\b|param\s*\()/i;
const WINDOWS_PS_EXIT_TRAILER =
  "$__ok = $?; $__ec = $LASTEXITCODE; if ($__ec -is [int] -and $__ec -ne 0) { exit $__ec }; if (-not $__ok) { exit 1 }; exit 0";

/**
 * Formats a Windows PowerShell command with UTF-8 output encoding (avoiding OEM codepage mojibake
 * on piped Windows PowerShell 5.1 stdout/stderr) and explicit exit-code propagation so native
 * failures (`$LASTEXITCODE`), cmdlet errors (`$?`), parse errors, and explicit `exit N` all surface faithfully.
 */
export function buildWindowsPowerShellScript(command: string): string {
  const body = command.replace(/\r?\n$/, "");
  const prefix = WINDOWS_PS_PARAM_HEADER_RE.test(body) ? "" : `${WINDOWS_PS_UTF8_PREAMBLE}\r\n`;
  return `${prefix}${body}\r\n${WINDOWS_PS_EXIT_TRAILER}\r\n`;
}

/**
 * Determines whether a Windows PowerShell command fits cleanly inside UTF-16 `CreateProcessW`
 * (`-NoProfile -NonInteractive -Command ...`) without creating a temporary `.ps1` file.
 * Avoids temp-script dropper heuristics and works under corporate `AllSigned` GPOs.
 */
export function canPassWindowsPowerShellInline(command: string): boolean {
  if (command.length > WINDOWS_INLINE_PS_MAX_CHARS) return false;
  if (command.includes("\0")) return false;
  const script = buildWindowsPowerShellScript(command);
  const quoteAndSlashCount = (script.match(/["\\]/g) ?? []).length;
  return script.length + quoteAndSlashCount + 256 <= WINDOWS_CREATEPROCESS_SAFE_CHARS;
}

export interface WindowsPowerShellExecPlan {
  mode: "inline" | "tempfile";
  args: string[];
  script: string;
  tempScriptPath: string | null;
}

export function planWindowsPowerShellExec(command: string, tempDir: string = os.tmpdir()): WindowsPowerShellExecPlan {
  const script = buildWindowsPowerShellScript(command);
  if (canPassWindowsPowerShellInline(command)) {
    return {
      mode: "inline",
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
      script,
      tempScriptPath: null,
    };
  }
  const tempScriptPath = join(tempDir, `ancilla-cmd-${process.pid}-${randomUUID()}.ps1`);
  return {
    mode: "tempfile",
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", tempScriptPath],
    script: `\uFEFF${script}`,
    tempScriptPath,
  };
}

function killProcessTree(child: ChildProcess, sig: NodeJS.Signals = "SIGTERM"): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        env: scrubbedTerminalEnv(),
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          /* already exited */
        }
      });
      killer.on("close", (code) => {
        if (code !== 0 && child.exitCode === null) {
          try {
            child.kill();
          } catch {
            /* already exited */
          }
        }
      });
      killer.unref();
      return;
    } catch {
      /* fallback to direct kill */
    }
  }
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, sig);
      return;
    }
  } catch {
    /* fallback to direct kill */
  }
  try {
    child.kill(sig);
  } catch {
    /* already exited */
  }
}

export class TerminalSessionManager {
  private readonly sessions = new Map<string, ManagedTerminalSession>();
  private readonly activeExecs = new Set<ChildProcess>();
  private seq = 0;
  private pythonBinCache: string | null | undefined = undefined;

  private async hasPython3(): Promise<string | null> {
    if (this.pythonBinCache !== undefined) return this.pythonBinCache;
    this.pythonBinCache = process.platform === "win32" ? null : await whichBin("python3");
    return this.pythonBinCache;
  }

  async exec(opts: TerminalExecOptions): Promise<TerminalExecResult> {
    const command = opts.command.trim();
    const requestedCwd = opts.cwd?.trim() ? resolve(expandHome(opts.cwd.trim())) : null;
    const cwd = requestedCwd ?? resolve(os.homedir());
    const timeoutMs = num(opts.timeoutMs, 30_000, 500, 300_000);
    const maxChars = num(opts.maxOutputChars, 16_000, 500, 64_000);
    const started = Date.now();

    if (CATASTROPHIC_SHELL_RE.test(command)) {
      return {
        ok: false,
        exitCode: 126,
        signal: null,
        timedOut: false,
        durationMs: 0,
        cwd,
        stdout: "",
        stderr: "Blocked catastrophic host-destructive shell command.",
        combined: "Blocked catastrophic host-destructive shell command.",
      };
    }

    let effectiveCwd = cwd;
    if (!(await isExistingDir(effectiveCwd))) {
      if (requestedCwd) {
        const msg = `Working directory does not exist: ${requestedCwd}`;
        return {
          ok: false,
          exitCode: 1,
          signal: null,
          timedOut: false,
          durationMs: 0,
          cwd: requestedCwd,
          stdout: "",
          stderr: msg,
          combined: msg,
        };
      }
      effectiveCwd = resolve(os.homedir());
      if (!(await isExistingDir(effectiveCwd))) {
        effectiveCwd = process.cwd();
      }
    }

    const isWin = process.platform === "win32";
    const shellBin = isWin ? "powershell.exe" : (await whichBin("bash")) ?? "/bin/bash";
    let tempScriptPath: string | null = null;
    let shellArgs: string[];
    if (isWin) {
      const psPlan = planWindowsPowerShellExec(command);
      shellArgs = psPlan.args;
      if (psPlan.mode === "tempfile" && psPlan.tempScriptPath) {
        tempScriptPath = psPlan.tempScriptPath;
        try {
          await writeFile(tempScriptPath, psPlan.script, {
            encoding: "utf8",
            mode: 0o600,
          });
        } catch (err) {
          void rm(tempScriptPath, { force: true }).catch(() => undefined);
          throw err;
        }
      }
    } else {
      shellArgs = ["-lc", command];
    }
    const env: NodeJS.ProcessEnv = scrubbedTerminalEnv({
      TERM: "dumb",
      NO_COLOR: "1",
      PAGER: "cat",
      GIT_PAGER: "cat",
      ...(opts.env ?? {}),
    });

    return await new Promise<TerminalExecResult>((resolvePromise) => {
      let stdout = "";
      let stderr = "";
      let combined = "";
      let timedOut = false;
      let finished = false;

      let child: ChildProcess;
      try {
        child = spawn(shellBin, shellArgs, {
          cwd: effectiveCwd,
          env,
          detached: !isWin,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        if (tempScriptPath) {
          void rm(tempScriptPath, { force: true }).catch(() => undefined);
        }
        const msg = `Spawn error: ${err instanceof Error ? err.message : String(err)}`;
        resolvePromise({
          ok: false,
          exitCode: 127,
          signal: null,
          timedOut: false,
          durationMs: Date.now() - started,
          cwd: effectiveCwd,
          stdout: "",
          stderr: msg,
          combined: msg,
        });
        return;
      }
      this.activeExecs.add(child);

      const cap = maxChars * 2;
      const append = (which: "out" | "err", chunk: Buffer): void => {
        const text = chunk.toString("utf8");
        if (which === "out") stdout = (stdout + text).slice(-cap);
        else stderr = (stderr + text).slice(-cap);
        combined = (combined + text).slice(-cap);
      };

      child.stdout?.on("data", (c: Buffer) => append("out", c));
      child.stderr?.on("data", (c: Buffer) => append("err", c));

      const done = (exitCode: number | null, sig: NodeJS.Signals | null): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        this.activeExecs.delete(child);
        if (tempScriptPath) {
          void rm(tempScriptPath, { force: true }).catch(() => undefined);
        }
        const durationMs = Date.now() - started;
        resolvePromise({
          ok: !timedOut && exitCode === 0,
          exitCode,
          signal: sig,
          timedOut,
          durationMs,
          cwd: effectiveCwd,
          stdout: truncateHeadTail(stdout.trimEnd(), maxChars),
          stderr: truncateHeadTail(stderr.trimEnd(), maxChars),
          combined: truncateHeadTail(combined.trimEnd(), maxChars),
        });
      };

      const onAbort = (): void => {
        killProcessTree(child, "SIGTERM");
        setTimeout(() => killProcessTree(child, "SIGKILL"), 1500).unref?.();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, "SIGTERM");
        setTimeout(() => killProcessTree(child, "SIGKILL"), 1500).unref?.();
      }, timeoutMs);
      timer.unref?.();

      if (opts.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.on("error", (err) => {
        stderr += `\nSpawn error: ${err.message}`;
        combined += `\nSpawn error: ${err.message}`;
        done(127, null);
      });
      child.on("close", (code, sig) => done(code, sig));
    });
  }

  async startSession(opts: {
    command?: string;
    cwd?: string;
    env?: Record<string, string>;
    pty?: boolean;
    waitMs?: number;
  }): Promise<{ summary: TerminalSessionSummary; initialOutput: string }> {
    // Evict oldest exited session if at capacity
    if (this.sessions.size >= MAX_TERMINAL_SESSIONS) {
      const exited = [...this.sessions.values()].find((s) => s.status === "exited");
      if (exited) {
        this.sessions.delete(exited.id);
      } else {
        throw new Error(`Maximum concurrent terminal sessions (${MAX_TERMINAL_SESSIONS}) reached. Kill an existing session first.`);
      }
    }

    const requestedCwd = opts.cwd?.trim() ? resolve(expandHome(opts.cwd.trim())) : null;
    let cwd = requestedCwd ?? resolve(os.homedir());
    if (!(await isExistingDir(cwd))) {
      if (requestedCwd) {
        throw new Error(`Working directory does not exist: ${requestedCwd}`);
      }
      cwd = (await isExistingDir(os.homedir())) ? resolve(os.homedir()) : process.cwd();
    }
    const isWin = process.platform === "win32";
    const requestedCmd = opts.command?.trim() || (isWin ? "powershell.exe" : "bash");
    if (CATASTROPHIC_SHELL_RE.test(requestedCmd)) {
      throw new Error("Blocked catastrophic host-destructive shell command.");
    }

    const wantPty = opts.pty === true && !isWin;
    const pyBin = wantPty ? await this.hasPython3() : null;
    const usingPty = Boolean(wantPty && pyBin);
    const bashBin = isWin ? "powershell.exe" : (await whichBin("bash")) ?? "/bin/bash";

    let bin: string;
    let spawnArgs: string[];
    if (usingPty && pyBin) {
      bin = pyBin;
      spawnArgs = opts.command?.trim()
        ? ["-u", "-c", POSIX_PTY_SHIM, bashBin, "-lc", requestedCmd]
        : ["-u", "-c", POSIX_PTY_SHIM, bashBin, "-i"];
    } else if (isWin) {
      bin = "powershell.exe";
      spawnArgs = opts.command?.trim()
        ? ["-NoProfile", "-NoLogo", "-Command", requestedCmd]
        : ["-NoProfile", "-NoLogo", "-Command", "-"];
    } else {
      bin = bashBin;
      spawnArgs = opts.command?.trim() ? ["-lc", requestedCmd] : ["-i"];
    }

    const id = `term_${++this.seq}`;
    const env: NodeJS.ProcessEnv = scrubbedTerminalEnv({
      TERM: usingPty ? "xterm-256color" : "dumb",
      PAGER: "cat",
      GIT_PAGER: "cat",
      ...(opts.env ?? {}),
    });

    const child = spawn(bin, spawnArgs, {
      cwd,
      env,
      detached: !isWin,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const session: ManagedTerminalSession = {
      id,
      command: requestedCmd,
      cwd,
      pty: usingPty,
      child,
      status: "running",
      exitCode: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      buffer: "",
      totalOffset: 0,
      waiters: new Set(),
    };
    this.sessions.set(id, session);

    const pushData = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      session.totalOffset += text.length;
      session.buffer += text;
      if (session.buffer.length > MAX_SESSION_BUFFER_CHARS) {
        session.buffer = session.buffer.slice(-MAX_SESSION_BUFFER_CHARS);
      }
      for (const wake of session.waiters) wake();
      session.waiters.clear();
    };

    child.stdout?.on("data", pushData);
    child.stderr?.on("data", pushData);
    child.on("close", (code) => {
      session.status = "exited";
      session.exitCode = code;
      session.endedAt = new Date().toISOString();
      for (const wake of session.waiters) wake();
      session.waiters.clear();
    });
    child.on("error", (err) => {
      pushData(Buffer.from(`\n[terminal error: ${err.message}]\n`, "utf8"));
      session.status = "exited";
      session.exitCode = 127;
      session.endedAt = new Date().toISOString();
    });

    const waitMs = num(opts.waitMs, 400, 0, 15_000);
    if (waitMs > 0) {
      await this.waitForOutput(session, waitMs, 120);
    }

    return {
      summary: this.toSummary(session),
      initialOutput: truncateHeadTail(session.buffer, 8000),
    };
  }

  private async waitForOutput(session: ManagedTerminalSession, waitMs: number, settleMs = 240): Promise<void> {
    if (session.status === "exited" || waitMs <= 0) return;
    const deadline = Date.now() + waitMs;
    const initialOffset = session.totalOffset;
    const waitOnce = async (ms: number): Promise<void> => {
      if (ms <= 0 || session.status !== "running") return;
      await new Promise<void>((resolveWait) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          session.waiters.delete(finish);
          resolveWait();
        };
        const t = setTimeout(finish, ms);
        t.unref?.();
        session.waiters.add(finish);
      });
    };

    // Phase 1: wait for first chunk of new output (or exit / deadline).
    while (session.status === "running" && session.totalOffset === initialOffset && Date.now() < deadline) {
      await waitOnce(Math.min(250, deadline - Date.now()));
    }

    // Phase 2: once output begins, keep resetting an idle-settle window so multi-chunk output
    // (e.g. PTY echo followed by command execution, or PowerShell prompt followed by Write-Output) arrives completely.
    const effectiveSettle = Math.max(40, Math.min(settleMs, waitMs));
    while (session.status === "running" && Date.now() < deadline) {
      const before = session.totalOffset;
      const quietWait = Math.min(effectiveSettle, deadline - Date.now());
      if (quietWait <= 0) break;
      await waitOnce(quietWait);
      if (session.totalOffset === before) {
        break;
      }
    }
  }

  async writeSession(id: string, input: string, opts: { waitMs?: number; appendNewline?: boolean } = {}): Promise<{ summary: TerminalSessionSummary; output: string }> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No terminal session "${id}".`);
    if (session.status !== "running") throw new Error(`Terminal session "${id}" already exited (code ${session.exitCode}).`);
    if (!session.child.stdin || session.child.stdin.destroyed) {
      throw new Error(`Terminal session "${id}" stdin is closed.`);
    }
    const offsetBefore = session.totalOffset;
    const isWinPowerShellStdin = process.platform === "win32" && session.command === "powershell.exe";
    const eol = process.platform === "win32" ? "\r\n" : "\n";
    let payload: string;
    if (opts.appendNewline === false) {
      payload = input;
    } else if (isWinPowerShellStdin) {
      // Windows PowerShell 5.1 `-Command -` reliably flushes and evaluates blocks when terminated by a blank line.
      const normalized = input.replace(/\r?\n$/, "");
      payload = `${normalized}\r\n\r\n`;
    } else {
      payload = input.endsWith("\n") ? input : `${input}${eol}`;
    }
    session.child.stdin.write(payload);
    const waitMs = num(opts.waitMs, 800, 0, 15_000);
    if (waitMs > 0) {
      await this.waitForOutput(session, waitMs, 260);
    }
    const deltaLen = Math.min(session.buffer.length, Math.max(0, session.totalOffset - offsetBefore));
    const output = deltaLen > 0 ? session.buffer.slice(-deltaLen) : "";
    return {
      summary: this.toSummary(session),
      output: truncateHeadTail(output, 12_000),
    };
  }

  async readSession(id: string, opts: { tailChars?: number; waitMs?: number } = {}): Promise<{ summary: TerminalSessionSummary; output: string }> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No terminal session "${id}".`);
    const waitMs = num(opts.waitMs, 0, 0, 15_000);
    if (waitMs > 0) {
      await this.waitForOutput(session, waitMs, 160);
    }
    const tail = num(opts.tailChars, 8000, 200, MAX_SESSION_BUFFER_CHARS);
    return {
      summary: this.toSummary(session),
      output: truncateHeadTail(session.buffer.slice(-tail), tail),
    };
  }

  signalSession(id: string, sig: "SIGINT" | "SIGTERM" | "SIGKILL" = "SIGINT"): TerminalSessionSummary {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No terminal session "${id}".`);
    if (session.status === "running") {
      if (sig === "SIGINT" && session.pty && session.child.stdin && !session.child.stdin.destroyed) {
        session.child.stdin.write("\x03");
      } else {
        killProcessTree(session.child, sig);
      }
    }
    return this.toSummary(session);
  }

  private terminateSessionProcess(session: ManagedTerminalSession, immediateKill: boolean): void {
    try {
      session.child.stdin?.end();
      session.child.stdin?.destroy();
    } catch {
      /* ignore */
    }
    if (process.platform === "win32") {
      killProcessTree(session.child, "SIGTERM");
    } else if (immediateKill) {
      killProcessTree(session.child, "SIGHUP");
      killProcessTree(session.child, "SIGKILL");
    } else {
      // Interactive POSIX shells (e.g. `bash -i`) ignore SIGTERM per POSIX; SIGHUP + stdin EOF terminate them cleanly.
      killProcessTree(session.child, "SIGHUP");
      killProcessTree(session.child, "SIGTERM");
      setTimeout(() => {
        if (session.status === "running") killProcessTree(session.child, "SIGKILL");
      }, 600).unref?.();
    }
    if (immediateKill) {
      try {
        session.child.stdout?.destroy();
        session.child.stderr?.destroy();
        session.child.unref();
      } catch {
        /* ignore */
      }
    }
  }

  killSession(id: string): TerminalSessionSummary {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No terminal session "${id}".`);
    if (session.status === "running") {
      this.terminateSessionProcess(session, false);
    }
    return this.toSummary(session);
  }

  listSessions(): TerminalSessionSummary[] {
    return [...this.sessions.values()].map((s) => this.toSummary(s));
  }

  closeAll(): void {
    for (const child of this.activeExecs) {
      killProcessTree(child, "SIGKILL");
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      } catch {
        /* ignore */
      }
    }
    this.activeExecs.clear();
    for (const session of this.sessions.values()) {
      if (session.status === "running") {
        this.terminateSessionProcess(session, true);
      }
    }
    this.sessions.clear();
  }

  async closeAllAsync(waitMs = 4000): Promise<void> {
    const pending: ChildProcess[] = [];
    for (const child of this.activeExecs) {
      if (child.exitCode === null && child.signalCode === null) pending.push(child);
    }
    for (const session of this.sessions.values()) {
      if (session.child.exitCode === null && session.child.signalCode === null) pending.push(session.child);
    }
    this.closeAll();
    if (pending.length === 0 || waitMs <= 0) return;
    await Promise.all(
      pending.map(
        (child) =>
          new Promise<void>((resolveWait) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolveWait();
              return;
            }
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(t);
              child.off("close", finish);
              child.off("exit", finish);
              resolveWait();
            };
            const t = setTimeout(finish, waitMs);
            child.once("close", finish);
            child.once("exit", finish);
          }),
      ),
    );
  }

  private toSummary(s: ManagedTerminalSession): TerminalSessionSummary {
    return {
      id: s.id,
      command: s.command,
      cwd: s.cwd,
      pty: s.pty,
      pid: s.child.pid ?? null,
      status: s.status,
      exitCode: s.exitCode,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      bufferedChars: s.buffer.length,
      totalBytes: s.totalOffset,
    };
  }
}

// =====================================================================================================================
// Full Ancilla App Control Bridge Contract
// =====================================================================================================================

export interface AppUiControlEvent {
  kind:
    | "open_project"
    | "open_thread"
    | "open_settings"
    | "open_usage"
    | "open_browser"
    | "open_orchestrator_studio"
    | "set_orchestrator_mode"
    | "open_assistant_tab"
    | "toggle_sidebar"
    | "toggle_inspector"
    | "notify";
  projectId?: string | null;
  projectCwd?: string | null;
  sessionId?: string | null;
  tab?: string | null;
  enabled?: boolean;
  message?: string | null;
}

export interface BrowserAutomationBridge {
  available(): Promise<{ ok: boolean; reason?: string }>;
  open(url: string): Promise<{ url: string; title: string; snapshot: string }>;
  snapshot(): Promise<{ url: string; title: string; snapshot: string }>;
  click(selector: string): Promise<{ ok: boolean; detail: string }>;
  type(selector: string, text: string, submit?: boolean): Promise<{ ok: boolean; detail: string }>;
  evaluate(expression: string): Promise<{ ok: boolean; value: string }>;
  screenshot(): Promise<{ ok: boolean; path?: string; detail: string }>;
}

export interface AncillaAppControlBridge {
  /** Execute a full-level Ancilla application control action. */
  execute(
    action: string,
    params: Record<string, unknown>,
    context: { turn: number; isPreAuthorized: boolean; focusedSessionId?: string | null; projectCwd?: string | null },
  ): Promise<ToolResult>;
  /** Resolve a project name (with fuzzy/phonetic/spelled-letter matching) to its absolute local folder. */
  resolveProjectPath(name?: string | null): Promise<{ name: string; cwd: string } | null>;
  /** Current active project's absolute local path, if any. */
  currentProjectPath(): Promise<{ name: string; cwd: string } | null>;
  /** Optional CDP browser automation bridge. */
  browser?: BrowserAutomationBridge | null;
}

export interface ComputerToolResult extends ToolResult {
  images?: readonly ChatImage[];
}

export interface ComputerToolsDeps {
  terminal: TerminalSessionManager;
  ancilla?: AncillaAppControlBridge | null;
  authorizations?: AuthorizationHub | null;
  machineControl?: MachineControlService | (() => MachineControlService | null) | null;
  isPreAuthorized: () => boolean;
  /** Call-scoped focused Ancilla thread ID, when known (prevents cross-call focus clobbering). */
  focusedSessionId?: () => string | null | undefined;
  /** Call-scoped active project folder, when known. */
  projectCwd?: () => string | null | undefined;
  log?: (line: string) => void;
}

// =====================================================================================================================
// Tool Specs
// =====================================================================================================================

export const COMPUTER_TOOLS: readonly ToolSpec[] = [
  {
    name: "ancilla_control",
    description:
      "Full control of Ancilla at every level: projects (list/find/add/rename/pin/open/remove), threads (list/read/create/open/send/interrupt/compact/fork/archive/rename/delete/switch_model/set_reasoning_effort/set_thread_provider/set_approval_mode/decide_approval), orchestrator (models/presets/blueprint/runs/inspect/start/stop/inject_change/open_studio/set_mode), local GPU runtime (gpu_status/local_models/load/unload/unload_all/local_runtime_status/local_runtime_scan/local_runtime_check_updates/local_runtime_install_update/local_runtime_slots), providers & Tailscale mesh (get_providers/refresh_providers/sync_mesh/restart_hosts), settings (get_settings/set_yolo/set_sandbox_mode/set_research_settings/voice/persona), memory, research, background tasks (list_tasks/task_status/create_task/extend_task/pause_task/resume_task/retry_task/confirm_task/cancel_task), and UI navigation.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          description:
            "Action name: overview, navigate, list_projects, find_project, add_project, create_project, rename_project, pin_project, open_project, remove_project, list_threads, read_thread, create_thread, open_thread, send_message, interrupt_thread, compact_thread, fork_thread, archive_thread, rename_thread, delete_thread, switch_model, set_reasoning_effort, set_thread_provider, set_approval_mode, decide_approval, orchestrator_models, orchestrator_presets, orchestrator_blueprint, orchestrator_runs, orchestrator_inspect, orchestrator_start, orchestrator_stop, orchestrator_inject_change, orchestrator_open_studio, orchestrator_set_mode, gpu_status, local_models, load_local_model, unload_local_model, unload_all_local_models, local_runtime_status, local_runtime_scan, local_runtime_check_updates, local_runtime_install_update, local_runtime_slots, get_providers, refresh_providers, sync_mesh, restart_hosts, get_settings, set_yolo, set_sandbox_mode, set_research_settings, get_voice_settings, set_voice_settings, set_voice_model, get_persona, update_persona, memory_search, memory_list, memory_save, memory_delete, research_start, research_status, research_stop, list_tasks, task_status, create_task, extend_task, pause_task, resume_task, retry_task, confirm_task, cancel_task, list_authorizations, usage.",
        },
        params: {
          type: "object",
          description: "Action-specific arguments (e.g. query, project, thread, message, modelId, providerId, reasoningEffort, disabled, prompt, presetId, strategy, maxWaves, runId, taskId, turns, minutes, goal, channel, enabled, tab, etc.).",
        },
      },
    },
  },
  {
    name: "terminal_exec",
    description:
      "Execute a shell command on this computer (bash/PowerShell) with full stdout/stderr, exit code, custom cwd or project, env overrides, and timeout. Immediate when pre-authorized (YOLO) or read-only inspection; otherwise asks user confirmation.",
    parameters: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        cwd: { type: "string", description: "Absolute working directory (or ~ path). Overrides project." },
        project: { type: "string", description: "Ancilla project name (fuzzy matched) to run in." },
        timeoutMs: { type: "number", description: "Timeout in ms (default 30000, max 300000)." },
        env: { type: "object", description: "Optional string environment variables to add." },
      },
    },
  },
  {
    name: "terminal_session",
    description:
      "Manage persistent interactive or background terminal sessions (optional POSIX PTY for REPLs, watchers, dev servers, SSH): start, write, read, list, signal (SIGINT/SIGTERM/SIGKILL), or kill.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "write", "read", "list", "signal", "kill"] },
        sessionId: { type: "string", description: "Terminal session id (e.g. term_1) for write/read/signal/kill." },
        command: { type: "string", description: "Optional command to start (defaults to interactive bash/PowerShell)." },
        input: { type: "string", description: "Text to send to stdin when action is 'write'." },
        appendNewline: { type: "boolean", description: "Append newline when writing input (default true)." },
        cwd: { type: "string", description: "Working directory for 'start'." },
        project: { type: "string", description: "Ancilla project name (fuzzy matched) for 'start'." },
        pty: { type: "boolean", description: "Allocate a real POSIX PTY via python3 stdlib (default false)." },
        waitMs: { type: "number", description: "Milliseconds to wait for output after start/write/read (default 400-800, max 15000)." },
        tailChars: { type: "number", description: "Max trailing characters to return for 'read'." },
        signal: { type: "string", enum: ["SIGINT", "SIGTERM", "SIGKILL"], description: "Signal for 'signal' action." },
      },
    },
  },
  {
    name: "fs_ops",
    description:
      "Direct filesystem inspection and editing across any workspace or local path: list, stat, read (line-numbered), grep, find, write, edit (with unified diff check), mkdir, move, copy, delete.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["list", "stat", "read", "grep", "find", "write", "edit", "mkdir", "move", "copy", "delete"] },
        path: { type: "string", description: "Absolute path, ~ path, or path relative to project." },
        project: { type: "string", description: "Optional Ancilla project name (fuzzy matched) used as base directory." },
        query: { type: "string", description: "Search text or regex for grep/find." },
        content: { type: "string", description: "File content for 'write'." },
        oldText: { type: "string", description: "Exact text to replace for 'edit'." },
        newText: { type: "string", description: "Replacement text for 'edit'." },
        replaceAll: { type: "boolean", description: "Replace all occurrences for 'edit'." },
        destination: { type: "string", description: "Target path for 'move' or 'copy'." },
        startLine: { type: "number", description: "1-based start line for 'read'." },
        endLine: { type: "number", description: "1-based end line for 'read'." },
        recursive: { type: "boolean", description: "Recursive mode for list/copy/delete." },
        maxDepth: { type: "number", description: "Max recursion depth for list/find/grep (default 4)." },
      },
    },
  },
  {
    name: "computer_use",
    description:
      "Host computer telemetry, process/port/service control, clipboard, desktop GUI automation (screenshot/windows/click/type/keys/scroll/open_app/open_url when display tools exist), and integrated browser control (browser_open/snapshot/click/type/eval/screenshot).",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "capabilities",
            "system_info",
            "gpu_status",
            "process_list",
            "process_kill",
            "ports",
            "service_status",
            "service_logs",
            "service_control",
            "clipboard_read",
            "clipboard_write",
            "screenshot",
            "list_windows",
            "focus_window",
            "click",
            "double_click",
            "move_mouse",
            "type_text",
            "press_key",
            "scroll",
            "open_app",
            "open_url",
            "browser_open",
            "browser_snapshot",
            "browser_click",
            "browser_type",
            "browser_eval",
            "browser_screenshot",
          ],
        },
        query: { type: "string", description: "Filter query for process_list, window title for focus_window, or service name." },
        pid: { type: "number", description: "Process ID for process_kill." },
        signal: { type: "string", enum: ["SIGTERM", "SIGKILL", "SIGINT"] },
        service: { type: "string", description: "systemd unit name (e.g. ancilla-server.service)." },
        operation: { type: "string", enum: ["start", "stop", "restart"] },
        lines: { type: "number", description: "Number of log lines for service_logs (default 40)." },
        text: { type: "string", description: "Text for clipboard_write, type_text, or browser_type." },
        key: { type: "string", description: "Key combo for press_key (e.g. 'Return', 'ctrl+c')." },
        x: { type: "number", description: "X screen coordinate for click/move_mouse." },
        y: { type: "number", description: "Y screen coordinate for click/move_mouse." },
        button: { type: "number", description: "Mouse button (1=left, 2=middle, 3=right)." },
        delta: { type: "number", description: "Scroll ticks (+ down, - up)." },
        target: { type: "string", description: "App command/name for open_app, URL for open_url/browser_open, CSS selector for browser_click/browser_type, JS expression for browser_eval, or 'browser' for screenshot." },
        outputPath: { type: "string", description: "Optional destination path for screenshot." },
        submit: { type: "boolean", description: "Press Enter after browser_type." },
      },
    },
  },
];

export const COMPUTER_TOOL_NAMES: ReadonlySet<string> = new Set(COMPUTER_TOOLS.map((t) => t.name));

/**
 * Actions that are read-only and safe to execute immediately without confirmation.
 */
const READ_ONLY_FS_ACTIONS = new Set(["list", "stat", "read", "grep", "find"]);
const READ_ONLY_COMPUTER_ACTIONS = new Set([
  "capabilities",
  "system_info",
  "gpu_status",
  "process_list",
  "ports",
  "service_status",
  "service_logs",
  "clipboard_read",
  "list_windows",
  "screenshot",
  "browser_snapshot",
  "browser_screenshot",
]);
const READ_ONLY_TERMINAL_SESSION_ACTIONS = new Set(["list", "read"]);

const SAFE_READ_ONLY_SHELL_RE =
  /^(?:ls|ll|pwd|whoami|id|uname|uptime|hostname|date|df|du|free|ps|top\s+-b\s+-n\s*1|nvidia-smi|cat|head|tail|wc|stat|file|find|rg|grep|git\s+(?:status|log|diff|branch|show|rev-parse)|which|ss|lsof|node\s+-v|npm\s+-v|python3\s+--version)(?:\s|$)/i;

const SENSITIVE_DOTENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;
const SENSITIVE_SECRET_PATH_RE =
  /(?:^|\/)(?:proc\/.*(?:env|[*?\[]|cmdline)|etc\/g?shadow(?=$|\/)|\.(?:ssh|ancilla|gnupg|aws|kube)(?=$|\/)|\.config\/(?:gh|gcloud)(?=$|\/)|\.docker\/config\.json$|\.env(?:\.[^/]+)?$|\.(?:netrc|npmrc|pypirc|git-credentials)$|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)|authorized_keys$|[^/]+\.(?:pem|key|p12|pfx|kdbx)$)/i;

/**
 * Returns true if a path refers to a credential/secret store or process-environment file
 * that must require explicit `AuthorizationHub` consent when YOLO mode is OFF.
 */
export function isSensitiveSecretPath(rawPath: string): boolean {
  const normalized = rawPath.trim().replace(/^['"]+|['"]+$/g, "").replace(/\\/g, "/");
  if (!normalized) return false;
  if (SENSITIVE_DOTENV_TEMPLATE_RE.test(normalized)) return false;
  return SENSITIVE_SECRET_PATH_RE.test(normalized);
}

export function looksReadOnlyShellCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  // Block any shell metacharacter, control operator, newline, redirection, pipe, background, subshell, or command substitution.
  if (/[\r\n|&;><`$()]/.test(trimmed)) {
    return false;
  }
  // Block mutating/exec utilities and flags even when passed as arguments to otherwise read-only binaries.
  if (/\b(?:rm|mv|cp|chmod|chown|kill|pkill|killall|sudo|su|tee|xargs|dd|mkfs|curl|wget|nc|ssh|scp|rsync)\b/i.test(trimmed)) {
    return false;
  }
  // Block reading process environment dumps or sensitive credential/secret paths without explicit authorization.
  if (/\/proc\/.*(?:env|[*?\[]|cmdline)/i.test(trimmed)) {
    return false;
  }
  const tokens = trimmed.split(/\s+/);
  for (const tok of tokens.slice(1)) {
    const candidate = tok.includes("=") ? tok.slice(tok.indexOf("=") + 1) : tok;
    if (isSensitiveSecretPath(candidate)) {
      return false;
    }
  }
  // Block BSD `ps` environment-dumping flags (`ps e`, `ps eww`, `ps auxe`, `--environment`) while keeping POSIX `ps -ef` / `ps aux` / `ps -eo ...`.
  if (/^ps\b/i.test(trimmed)) {
    for (const tok of tokens.slice(1)) {
      if (tok === "--environment" || tok === "--env" || (!tok.startsWith("-") && /^[a-z]*e[a-z]*$/i.test(tok))) {
        return false;
      }
    }
  }
  // Block `rg --pre` / `--pre-glob` arbitrary preprocessor command execution.
  if (/^rg\b/i.test(trimmed) && /(?:^|\s)--pre(?:=|\s|$|-glob\b)/i.test(trimmed)) {
    return false;
  }
  if (/^find\b/i.test(trimmed) && /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)\b/i.test(trimmed)) {
    return false;
  }
  if (/^git\b/i.test(trimmed) && /(?:^|\s)(?:-c\b|--exec-path\b|--upload-pack\b|--config-env\b|--ext-diff\b|--textconv\b|ext::)/i.test(trimmed)) {
    return false;
  }
  if (/\bsed\s+-i/i.test(trimmed)) {
    return false;
  }
  return SAFE_READ_ONLY_SHELL_RE.test(trimmed);
}

// =====================================================================================================================
// MachineControlService Delegation & Safety Helpers
// =====================================================================================================================

export { buildMachineSafetyCheckInput as buildSafetyCheckInputForTool };

const ASCII_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const URI_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const ALLOWED_OPEN_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function hasUriSchemeRequiringUrlValidation(target: string): boolean {
  return URI_SCHEME_PREFIX_RE.test(target) && !WINDOWS_DRIVE_PREFIX_RE.test(target);
}

const EXTENDED_COMPUTER_MACHINE_VERBS = new Set([
  "observe",
  "inspect",
  "list_displays",
  "ax_query",
  "ax_press",
  "ax_type",
  "ax_focus",
  "drag",
  "hold_mouse",
  "release_mouse",
  "hold_key",
  "release_key",
  "release_all",
  "move_resize_window",
  "window_state",
  "wait_for",
  "batch",
  "emergency_stop",
  "env_info",
  "process_inspect",
]);

function formatMachineToolResultText(res: MachineToolResult): string {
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
  return JSON.stringify(payload);
}

function toComputerToolResult(res: MachineToolResult): ComputerToolResult {
  const images: ChatImage[] | undefined = res.images?.length
    ? res.images.map((i) => ({ base64Data: i.base64, mediaType: i.mimeType }))
    : undefined;
  return {
    ok: res.ok,
    text: formatMachineToolResultText(res),
    ...(images ? { images } : {}),
  };
}

function isMutatingMachineCall(name: string, args: Record<string, unknown>): boolean {
  const resolved = resolveMachineToolAlias(name, args);
  const lower = resolved ? resolved.canonicalTool : name.trim().toLowerCase();
  const effectiveArgs = resolved ? resolved.args : args;
  const act = typeof effectiveArgs["action"] === "string" ? effectiveArgs["action"].trim().toLowerCase() : "";
  switch (lower) {
    case "machine_observe":
    case "machine_inspect":
    case "machine_list_displays":
    case "machine_system_info":
    case "machine_wait_for":
      return false;
    case "machine_ax":
      return resolveAxAction(effectiveArgs) !== "ax_query";
    case "machine_windows":
      return act !== "list_windows" && act !== "list" && act !== "";
    case "machine_clipboard":
      return act === "write" || act === "clipboard_write" || act === "set";
    case "machine_process":
      return act === "signal" || act === "process_signal" || act === "kill";
    case "machine_emergency_stop":
      return act === "reset" || act === "clear";
    case "machine_terminal_session":
      return act !== "list" && act !== "read";
    case "machine_fs_ops": {
      const fsAct = (
        typeof effectiveArgs["action"] === "string"
          ? effectiveArgs["action"]
          : typeof effectiveArgs["op"] === "string"
            ? effectiveArgs["op"]
            : typeof effectiveArgs["operation"] === "string"
              ? effectiveArgs["operation"]
              : ""
      )
        .trim()
        .toLowerCase();
      return !READ_ONLY_FS_ACTIONS.has(fsAct);
    }
    case "machine_mouse":
    case "machine_keyboard":
      return act !== "release_all";
    case "machine_terminal_exec": {
      const rawEnv = effectiveArgs["env"];
      if (rawEnv !== undefined && (typeof rawEnv !== "object" || rawEnv === null || Array.isArray(rawEnv) || Object.keys(rawEnv).length > 0)) {
        return true;
      }
      const cmdRaw = effectiveArgs["command"] ?? effectiveArgs["cmd"] ?? effectiveArgs["script"];
      const cmd = typeof cmdRaw === "string" ? cmdRaw : "";
      return !looksReadOnlyShellCommand(cmd);
    }
    case "machine_batch":
      return true;
    default:
      return true;
  }
}

// =====================================================================================================================
// ComputerTools Executor
// =====================================================================================================================

export class ComputerTools {
  constructor(private readonly deps: ComputerToolsDeps) {}

  private resolveMachineControl(): MachineControlService | null {
    const mc = this.deps.machineControl;
    if (!mc) return null;
    return typeof mc === "function" ? mc() ?? null : mc;
  }

  handles(name: string): boolean {
    return COMPUTER_TOOL_NAMES.has(name) || MACHINE_TOOL_NAMES.has(name);
  }

  specs(): ToolSpec[] {
    const base = COMPUTER_TOOLS.filter((t) => t.name !== "ancilla_control" || Boolean(this.deps.ancilla));
    if (!this.resolveMachineControl()) {
      return base;
    }
    const machineSpecs: ToolSpec[] = toBrainToolSpecs(getMachineToolDefinitions({ surface: "assistant" })).map((spec) => ({
      name: spec.name,
      description: spec.description,
      parameters: { ...spec.parameters },
    }));
    return [...machineSpecs, ...base];
  }

  private async resolveBaseCwd(projectName?: string, explicitCwd?: string): Promise<string> {
    if (explicitCwd && explicitCwd.trim()) {
      return resolve(expandHome(explicitCwd.trim()));
    }
    if (projectName && projectName.trim() && this.deps.ancilla) {
      const resolved = await this.deps.ancilla.resolveProjectPath(projectName);
      if (resolved && (await isExistingDir(resolved.cwd))) return resolved.cwd;
    }
    if (this.deps.ancilla) {
      const cur = await this.deps.ancilla.currentProjectPath();
      if (cur && (await isExistingDir(cur.cwd))) return cur.cwd;
    }
    return os.homedir();
  }

  private async resolveTargetPath(rawPath: string, projectName?: string): Promise<string> {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return this.resolveBaseCwd(projectName);
    }
    const expanded = expandHome(trimmed);
    if (isAbsolute(expanded)) return resolve(expanded);
    const base = await this.resolveBaseCwd(projectName);
    const direct = resolve(base, expanded);
    if (projectName && projectName.trim()) return direct;
    // If no explicit project was supplied and path starts with "<projectName>/...", resolve against that Ancilla project.
    const existsDirect = await stat(direct).then(() => true, () => false);
    if (!existsDirect && this.deps.ancilla) {
      const segments = expanded.split(/[\\/]+/).filter(Boolean);
      if (segments.length >= 1) {
        const proj = await this.deps.ancilla.resolveProjectPath(segments[0]!);
        if (proj && (await isExistingDir(proj.cwd))) {
          const rest = segments.slice(1).join("/");
          return rest ? resolve(proj.cwd, rest) : proj.cwd;
        }
      }
    }
    return direct;
  }

  private queueOrAuthorize(opts: {
    title: string;
    detail: string;
    turn: number;
    execute: () => Promise<string>;
    forcePrompt?: boolean;
    jsonMode?: boolean;
  }): Promise<ComputerToolResult> {
    if (this.deps.isPreAuthorized() && !opts.forcePrompt) {
      return opts
        .execute()
        .then((text) => ({ ok: true, text }))
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            text: opts.jsonMode
              ? JSON.stringify({ ok: false, data: {}, error: { code: "execution_failed", message }, text: message })
              : message,
          };
        });
    }
    if (!this.deps.authorizations) {
      const message = `Action "${opts.title}" requires authorization (enable YOLO mode or confirm on screen).`;
      return Promise.resolve({
        ok: false,
        text: opts.jsonMode
          ? JSON.stringify({ ok: false, data: {}, error: { code: "authorization_required", message }, text: message })
          : message,
      });
    }
    const auth = this.deps.authorizations.request({
      kind: "launch",
      title: opts.title,
      detail: opts.detail,
      allowLabel: "Allow",
      denyLabel: "Cancel",
      createdTurn: opts.turn,
      onDecide: async (allow) => {
        if (!allow) return { ok: true, message: "Cancelled." };
        try {
          const message = await opts.execute();
          return { ok: true, message };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    const queuedMessage = `Authorization required: "${auth.title}" is queued for user confirmation. Tell the user briefly what you queued and ask them to click ${auth.allowLabel} or say "go ahead". Do not say it ran yet.`;
    if (opts.jsonMode) {
      return Promise.resolve({
        ok: true,
        text: JSON.stringify({
          ok: true,
          data: {
            queued: true,
            authorizationId: auth.id,
            message: queuedMessage,
          },
          text: queuedMessage,
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      text: queuedMessage,
    });
  }

  private async resolveMachineCwd(args: Record<string, unknown>): Promise<string | undefined> {
    const projArg = typeof args["project"] === "string" ? args["project"].trim() : "";
    if (projArg && this.deps.ancilla) {
      const proj = await this.deps.ancilla.resolveProjectPath(projArg).catch(() => null);
      if (proj && (await isExistingDir(proj.cwd))) {
        return proj.cwd;
      }
    }
    const depCwd = this.deps.projectCwd?.()?.trim();
    if (depCwd && (await isExistingDir(depCwd))) {
      return depCwd;
    }
    if (this.deps.ancilla) {
      const cur = await this.deps.ancilla.currentProjectPath().catch(() => null);
      if (cur && (await isExistingDir(cur.cwd))) {
        return cur.cwd;
      }
    }
    return undefined;
  }

  private async preEvaluateBatchSteps(
    service: MachineControlService,
    rawSteps: unknown[],
    ctx: MachineCallerContext,
  ): Promise<{
    deniedReason: string | null;
    forcePrompt: boolean;
    confirmReason?: string;
    preEvaluatedForcePromptEntries: Array<{
      action: string;
      approvalHash?: string;
      args?: Record<string, unknown>;
      axLabel?: string;
    }>;
  }> {
    let axSnap: AxSnapshot | null | undefined = undefined;
    let forcePrompt = false;
    let confirmReason: string | undefined;
    const preEvaluatedForcePromptEntries: Array<{
      action: string;
      approvalHash?: string;
      args?: Record<string, unknown>;
      axLabel?: string;
    }> = [];

    for (const rawStep of rawSteps) {
      if (typeof rawStep !== "object" || rawStep === null || Array.isArray(rawStep)) continue;
      const normalized = normalizeBatchStepForGate(rawStep as Record<string, unknown>);
      if (!normalized) continue;

      if (normalized.canonicalTool === "machine_ax") {
        const axAct = resolveAxAction(normalized.args);
        const hasRef =
          (normalized.args["ref"] ??
            normalized.args["elementRef"] ??
            normalized.args["targetRef"] ??
            normalized.args["id"] ??
            normalized.args["elementId"]) !== undefined;
        if (
          (axAct === "ax_press" || axAct === "ax_type" || axAct === "ax_focus") &&
          hasRef &&
          axSnap === undefined
        ) {
          axSnap = await service
            .getBackend()
            .queryAccessibility({})
            .catch(() => null);
        }
      }

      const checkInput = buildMachineSafetyCheckInput(
        normalized.canonicalTool,
        normalized.args,
        ctx,
        axSnap ?? null,
      );
      if (!checkInput) continue;
      const evalRes = await service.evaluateSafety(checkInput);
      if (evalRes.verdict === "deny") {
        return {
          deniedReason: evalRes.reason || "Batch step denied by safety gate",
          forcePrompt: false,
          preEvaluatedForcePromptEntries: [],
        };
      }
      if (evalRes.verdict === "confirm" && (!this.deps.isPreAuthorized() || evalRes.forcePrompt)) {
        forcePrompt = true;
        if (!confirmReason) confirmReason = evalRes.reason;
        if (evalRes.forcePrompt) {
          const axLabel =
            normalized.canonicalTool === "machine_ax" &&
            checkInput.args?.["ref"] === undefined &&
            typeof checkInput.label === "string" &&
            checkInput.label.trim()
              ? checkInput.label.trim()
              : undefined;
          preEvaluatedForcePromptEntries.push({
            action: checkInput.action,
            ...(evalRes.approvalHash ? { approvalHash: evalRes.approvalHash } : {}),
            ...(checkInput.args ? { args: checkInput.args } : {}),
            ...(axLabel !== undefined ? { axLabel } : {}),
          });
        }
      }
    }

    return {
      deniedReason: null,
      forcePrompt,
      ...(confirmReason ? { confirmReason } : {}),
      preEvaluatedForcePromptEntries,
    };
  }

  private async runMachineTool(
    name: string,
    rawArgs: Record<string, unknown>,
    context: { turn: number; signal?: AbortSignal },
  ): Promise<ComputerToolResult> {
    const service = this.resolveMachineControl();
    if (!service) {
      return toComputerToolResult({
        ok: false,
        data: {},
        error: {
          code: "machine_control_unavailable",
          message: "MachineControlService is not configured in this context.",
          retryable: false,
        },
      });
    }

    const resolvedTop = resolveMachineToolAlias(name, rawArgs);
    const canonicalTool = resolvedTop ? resolvedTop.canonicalTool : name;
    const cwd = await this.resolveMachineCwd(rawArgs);
    const leaseTimeoutMs =
      typeof rawArgs["leaseTimeoutMs"] === "number" && Number.isFinite(rawArgs["leaseTimeoutMs"]) && rawArgs["leaseTimeoutMs"] >= 0
        ? rawArgs["leaseTimeoutMs"]
        : undefined;
    const noWait = typeof rawArgs["noWait"] === "boolean" ? rawArgs["noWait"] : undefined;

    const effectiveArgs: Record<string, unknown> = { ...(resolvedTop ? resolvedTop.args : rawArgs) };
    if (
      canonicalTool === "machine_terminal_exec" &&
      typeof effectiveArgs["project"] === "string" &&
      effectiveArgs["cwd"] === undefined &&
      effectiveArgs["workingDirectory"] === undefined &&
      effectiveArgs["dir"] === undefined &&
      cwd
    ) {
      effectiveArgs["cwd"] = cwd;
    }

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
    const consumePreApprovedForcePrompt = (req: {
      action: string;
      approvalHash?: string;
      args?: Record<string, unknown>;
      targetElementName?: string;
    }): boolean => {
      const digestKey = computeSafetyHash(req.action, req.args);
      const key = req.approvalHash || digestKey;
      let idx = preApprovedForcePrompts.findIndex((e) => e.key === key || (req.approvalHash ? e.digestKey === digestKey : false));
      if (idx < 0 && typeof req.targetElementName === "string") {
        const targetLow = req.targetElementName.toLowerCase();
        idx = preApprovedForcePrompts.findIndex(
          (e) =>
            e.axLabel !== undefined &&
            e.action === req.action &&
            targetLow.includes(e.axLabel) &&
            (e.action !== "ax_type" || e.axTextLength === undefined || req.args?.["textLength"] === e.axTextLength),
        );
      }
      if (idx >= 0) {
        preApprovedForcePrompts.splice(idx, 1);
        return true;
      }
      return false;
    };

    let batchResumeIndex = 0;

    const machineCtx = createAssistantMachineContext({
      authorizations: this.deps.authorizations,
      isPreAuthorized: this.deps.isPreAuthorized,
      turn: context.turn,
      ...(cwd ? { cwd } : {}),
      ...(leaseTimeoutMs !== undefined ? { leaseTimeoutMs } : {}),
      ...(noWait !== undefined ? { noWait } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
      executeDeferred: async (approvedReq) => {
        if (approvedReq.forcePrompt) {
          recordPreApprovedForcePrompt(
            approvedReq.action,
            approvedReq.approvalHash,
            approvedReq.args,
            approvedReq.targetElementName,
          );
        }
        const execArgs =
          canonicalTool === "machine_batch" && Array.isArray(effectiveArgs["steps"]) && batchResumeIndex > 0
            ? { ...effectiveArgs, steps: (effectiveArgs["steps"] as unknown[]).slice(batchResumeIndex) }
            : effectiveArgs;
        const res = await executeMachineTool(service, name, execArgs, oneShotApprovedCtx);
        if (res.ok && res.data["queued"] === true && typeof res.data["stoppedAtIndex"] === "number") {
          batchResumeIndex += res.data["stoppedAtIndex"];
        }
        return { ok: res.ok, message: formatMachineToolResultText(res) };
      },
    });

    const oneShotApprovedCtx: MachineCallerContext = {
      callerType: "assistant",
      callerId: "ancilla-assistant",
      ...(cwd ? { cwd } : {}),
      turn: context.turn,
      preAuthorized: true,
      approvalMode: "allowAll",
      ...(leaseTimeoutMs !== undefined ? { leaseTimeoutMs } : {}),
      ...(noWait !== undefined ? { noWait } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
      authorize: async (req) => {
        if (req.forcePrompt && !consumePreApprovedForcePrompt(req)) {
          return machineCtx.authorize(req);
        }
        return {
          approved: true,
          scope: "once",
          ...(req.approvalHash ? { approvedHash: req.approvalHash } : {}),
          reason: "approved",
        };
      },
    };

    const isEmergencyStopTool = canonicalTool === "machine_emergency_stop";
    const isReleaseAllCall =
      (canonicalTool === "machine_mouse" || canonicalTool === "machine_keyboard") &&
      typeof effectiveArgs["action"] === "string" &&
      effectiveArgs["action"].trim().toLowerCase() === "release_all";

    if (service.getEmergencyStopController().isHalted() && !isEmergencyStopTool && !isReleaseAllCall) {
      const res = await executeMachineTool(service, name, effectiveArgs, machineCtx);
      return toComputerToolResult(res);
    }

    // Pre-validate machine_windows open_app target (control chars & URI scheme) BEFORE queueing/executing
    if (canonicalTool === "machine_windows" && isWindowsOpenAppAction(effectiveArgs)) {
      const openCheck = validateOpenTargetArgs(effectiveArgs);
      if (!openCheck.ok) {
        return toComputerToolResult({
          ok: false,
          data: {},
          error: {
            code: openCheck.code,
            message: openCheck.message,
            retryable: false,
          },
        });
      }
    }

    // Pre-validate machine_batch structure & nested/open_app steps BEFORE shouldQueueMutating / queueOrAuthorize
    if (canonicalTool === "machine_batch") {
      const rawSteps = effectiveArgs["steps"];
      if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
        return toComputerToolResult({
          ok: false,
          data: {},
          error: {
            code: "invalid_arguments",
            message: "machine_batch requires a non-empty steps array",
            retryable: false,
          },
        });
      }
      const serviceMax = typeof service.getMaxBatchSteps === "function" ? service.getMaxBatchSteps() : 25;
      const maxSteps = machineCtx.policy?.maxBatchSteps ?? serviceMax ?? 25;
      if (rawSteps.length > maxSteps) {
        return toComputerToolResult({
          ok: false,
          data: { stepCount: rawSteps.length, maxBatchSteps: maxSteps },
          error: {
            code: "batch_limit_exceeded",
            message: `Batch step count ${rawSteps.length} exceeds limit ${maxSteps}`,
            retryable: false,
          },
        });
      }
      for (let i = 0; i < rawSteps.length; i += 1) {
        const rawStep = rawSteps[i];
        const rawProto = typeof rawStep === "object" && rawStep !== null ? Object.getPrototypeOf(rawStep) : null;
        if (
          typeof rawStep !== "object" ||
          rawStep === null ||
          Array.isArray(rawStep) ||
          (rawProto !== Object.prototype && rawProto !== null)
        ) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: {
              code: "invalid_arguments",
              message: `Batch step ${i} must be an object`,
              retryable: false,
            },
          });
        }
        const normalizedStep = normalizeBatchStepForGate(rawStep as Record<string, unknown>);
        if (!normalizedStep) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: {
              code: "invalid_arguments",
              message: `Batch step ${i} is missing a valid tool or action`,
              retryable: false,
            },
          });
        }
        if (normalizedStep.invalidActionKind) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: {
              code: "invalid_arguments",
              message: `Invalid action kind "${normalizedStep.rawTool}" in batch step ${i}`,
              retryable: false,
            },
          });
        }
        if (normalizedStep.unknown) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: {
              code: "unknown_tool",
              message: `Unknown machine tool: ${normalizedStep.rawTool}`,
              retryable: false,
            },
          });
        }
        const rawToolLow = normalizedStep.rawTool.trim().toLowerCase();
        const actFieldLow =
          typeof normalizedStep.args["action"] === "string" ? normalizedStep.args["action"].trim().toLowerCase() : "";
        const kindFieldLow =
          typeof normalizedStep.args["kind"] === "string" ? normalizedStep.args["kind"].trim().toLowerCase() : "";
        const isNestedActBatch =
          (rawToolLow === "machine_act" || rawToolLow === "act") &&
          (actFieldLow === "batch" ||
            actFieldLow === "machine_batch" ||
            kindFieldLow === "batch" ||
            kindFieldLow === "machine_batch");
        if (normalizedStep.canonicalTool === "machine_batch" || isNestedActBatch) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: {
              code: "invalid_arguments",
              message: `Nested "${normalizedStep.rawTool}" is not allowed inside machine_batch`,
              retryable: false,
            },
          });
        }
        if (normalizedStep.canonicalTool === "machine_windows" && isWindowsOpenAppAction(normalizedStep.args)) {
          const openCheck = validateOpenTargetArgs(normalizedStep.args);
          if (!openCheck.ok) {
            return toComputerToolResult({
              ok: false,
              data: {},
              error: {
                code: openCheck.code,
                message: openCheck.message,
                retryable: false,
              },
            });
          }
        }
      }
    }

    const mutating = isMutatingMachineCall(canonicalTool, effectiveArgs);
    let batchForcePrompt = false;
    let singleForcePrompt = false;
    let batchConfirmReason: string | undefined;
    let singleConfirmReason: string | undefined;

    if (canonicalTool === "machine_batch") {
      const batchSafety = await this.preEvaluateBatchSteps(
        service,
        effectiveArgs["steps"] as unknown[],
        machineCtx,
      );
      if (batchSafety.deniedReason) {
        return toComputerToolResult({
          ok: false,
          data: {},
          error: {
            code: "safety_denied",
            message: batchSafety.deniedReason,
            retryable: false,
          },
        });
      }
      batchForcePrompt = batchSafety.forcePrompt;
      batchConfirmReason = batchSafety.confirmReason;
      if (batchForcePrompt) {
        for (const entry of batchSafety.preEvaluatedForcePromptEntries) {
          recordPreApprovedForcePrompt(entry.action, entry.approvalHash, entry.args, entry.axLabel);
        }
      }
    } else if (mutating && !this.deps.isPreAuthorized()) {
      let axSnap: AxSnapshot | null = null;
      if (canonicalTool === "machine_ax") {
        const axAct = resolveAxAction(effectiveArgs);
        const hasRef =
          (effectiveArgs["ref"] ??
            effectiveArgs["elementRef"] ??
            effectiveArgs["targetRef"] ??
            effectiveArgs["id"] ??
            effectiveArgs["elementId"]) !== undefined;
        if ((axAct === "ax_press" || axAct === "ax_type" || axAct === "ax_focus") && hasRef) {
          const tableId = typeof effectiveArgs["tableId"] === "string" ? effectiveArgs["tableId"] : undefined;
          axSnap =
            service.getLastAxSnapshot(tableId) ??
            (await service
              .getBackend()
              .queryAccessibility({})
              .catch(() => null));
        }
      }
      const checkInput = buildMachineSafetyCheckInput(canonicalTool, effectiveArgs, machineCtx, axSnap);
      if (checkInput) {
        const evalRes = await service.evaluateSafety(checkInput);
        if (evalRes.verdict === "deny") {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: {
              code: "safety_denied",
              message: evalRes.reason || "Action denied by safety gate",
              retryable: false,
            },
          });
        }
        if (evalRes.verdict === "confirm" && evalRes.forcePrompt) {
          singleConfirmReason = evalRes.reason;
          singleForcePrompt = true;
          const axLabel =
            canonicalTool === "machine_ax" &&
            checkInput.args?.["ref"] === undefined &&
            typeof checkInput.label === "string" &&
            checkInput.label.trim()
              ? checkInput.label.trim()
              : undefined;
          recordPreApprovedForcePrompt(checkInput.action, evalRes.approvalHash, checkInput.args, axLabel);
        }
      }
    }

    const shouldQueueMutating =
      (mutating && !this.deps.isPreAuthorized()) || (canonicalTool === "machine_batch" && batchForcePrompt);

    if (shouldQueueMutating) {
      const actLabel =
        canonicalTool === "machine_ax"
          ? resolveAxAction(effectiveArgs)
          : typeof effectiveArgs["action"] === "string"
            ? effectiveArgs["action"]
            : canonicalTool;
      const cmdLabel =
        typeof effectiveArgs["command"] === "string"
          ? effectiveArgs["command"]
          : typeof effectiveArgs["cmd"] === "string"
            ? effectiveArgs["cmd"]
            : typeof effectiveArgs["script"] === "string"
              ? effectiveArgs["script"]
              : undefined;
      const pathLabel =
        typeof effectiveArgs["path"] === "string"
          ? effectiveArgs["path"]
          : typeof effectiveArgs["filePath"] === "string"
            ? effectiveArgs["filePath"]
            : typeof effectiveArgs["targetPath"] === "string"
              ? effectiveArgs["targetPath"]
              : typeof effectiveArgs["from"] === "string"
                ? effectiveArgs["from"]
                : undefined;
      const title =
        canonicalTool === "machine_terminal_exec" && cmdLabel !== undefined
          ? `Run command: ${cmdLabel.slice(0, 72)}`
          : canonicalTool === "machine_fs_ops" && pathLabel !== undefined
            ? `${actLabel} ${basename(pathLabel)}`
            : canonicalTool === "machine_batch"
              ? `Run machine_batch (${Array.isArray(effectiveArgs["steps"]) ? effectiveArgs["steps"].length : 0} steps)`
              : `${canonicalTool}: ${actLabel}`;
      const detail =
        batchConfirmReason ||
        singleConfirmReason ||
        (cmdLabel !== undefined
          ? `${cmdLabel}${cwd ? `\ncwd: ${cwd}` : ""}`
          : pathLabel !== undefined
            ? pathLabel
            : JSON.stringify(effectiveArgs).slice(0, 240));

      return await this.queueOrAuthorize({
        title,
        detail,
        turn: context.turn,
        forcePrompt: canonicalTool === "machine_batch" ? batchForcePrompt : singleForcePrompt,
        jsonMode: true,
        execute: async () => {
          const execArgs =
            canonicalTool === "machine_batch" && Array.isArray(effectiveArgs["steps"]) && batchResumeIndex > 0
              ? { ...effectiveArgs, steps: (effectiveArgs["steps"] as unknown[]).slice(batchResumeIndex) }
              : effectiveArgs;
          const res = await executeMachineTool(service, name, execArgs, oneShotApprovedCtx);
          if (!res.ok) {
            throw new Error(res.error?.message || res.text || "Action failed");
          }
          if (res.data["queued"] === true && typeof res.data["stoppedAtIndex"] === "number") {
            batchResumeIndex += res.data["stoppedAtIndex"];
          }
          return formatMachineToolResultText(res);
        },
      });
    }

    const res = await executeMachineTool(service, name, effectiveArgs, machineCtx);
    if (res.ok && res.data["queued"] === true && typeof res.data["stoppedAtIndex"] === "number") {
      batchResumeIndex += res.data["stoppedAtIndex"];
    }
    return toComputerToolResult(res);
  }

  async run(call: ToolCall, context: { turn: number; signal?: AbortSignal } = { turn: 0 }): Promise<ComputerToolResult> {
    const args = parseArgs(call);
    try {
      if (MACHINE_TOOL_NAMES.has(call.name)) {
        return await this.runMachineTool(call.name, args, context);
      }
      switch (call.name) {
        case "ancilla_control":
          return await this.runAncillaControl(args, context.turn);
        case "terminal_exec":
          return await this.runTerminalExec(args, context);
        case "terminal_session":
          return await this.runTerminalSession(args, context);
        case "fs_ops":
          return await this.runFsOps(args, context);
        case "computer_use":
          return await this.runComputerUse(args, context);
        default:
          return { ok: false, text: `Unknown computer tool: ${call.name}` };
      }
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Unified gateway invoked by `control_app` for talkers and connected turns so even small local
   * models with the pinned `TALKER_TOOL_NAMES` set have complete app, terminal, fs, and computer control.
   */
  async runControlAppExtension(args: Record<string, unknown>, context: { turn: number; signal?: AbortSignal }): Promise<ComputerToolResult | null> {
    const rawAction = str(args["action"], 80).toLowerCase();
    const rawParams = obj(args["params"]);
    const value = str(args["value"], 4000);
    const label = str(args["label"], 400);
    // Merge any top-level convenience keys that small models flatten outside `params`.
    const topLevelExtras: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (k !== "action" && k !== "params" && k !== "label" && k !== "value") {
        topLevelExtras[k] = v;
      }
    }
    const params: Record<string, unknown> = { ...topLevelExtras, ...rawParams };

    if (rawAction === "emergency_stop" || rawAction === "machine_emergency_stop") {
      if (this.resolveMachineControl()) {
        const subAct = str(params["action"] ?? label, 30).toLowerCase() || "trigger";
        const reason = str(params["reason"] ?? value, 500);
        return this.runMachineTool(
          "machine_emergency_stop",
          { ...params, action: subAct, ...(reason ? { reason } : {}) },
          context,
        );
      }
      return null;
    }

    if (rawAction === "machine" || rawAction.startsWith("machine_")) {
      if (!this.resolveMachineControl()) {
        return { ok: false, text: "MachineControlService is not configured in this context." };
      }
      const rawVerb = rawAction.startsWith("machine_")
        ? rawAction
        : str(params["tool"] ?? params["action"] ?? label ?? value, 80).toLowerCase() || "observe";
      const resolved = resolveMachineToolAlias(rawVerb, params);
      if (resolved && MACHINE_TOOL_NAMES.has(resolved.canonicalTool)) {
        return this.runMachineTool(resolved.canonicalTool, resolved.args, context);
      }
      return { ok: false, text: `Unknown machine action "${rawVerb}".` };
    }

    if (rawAction === "ancilla") {
      const subAction = str(params["action"] ?? params["subAction"] ?? label ?? value, 80);
      const nestedParams = obj(params["params"]);
      const subParams: Record<string, unknown> = { ...params, ...nestedParams };
      delete subParams["action"];
      delete subParams["subAction"];
      delete subParams["params"];
      if (value && subAction !== value) {
        if (subAction === "navigate" && !subParams["tab"]) subParams["tab"] = value;
        else if ((subAction === "find_project" || subAction === "open_project" || subAction === "list_projects") && !subParams["query"]) subParams["query"] = value;
        else if (
          (subAction === "read_thread" ||
            subAction === "open_thread" ||
            subAction === "interrupt_thread" ||
            subAction === "compact_thread" ||
            subAction === "fork_thread" ||
            subAction === "archive_thread" ||
            subAction === "rename_thread" ||
            subAction === "delete_thread" ||
            subAction === "decide_approval") &&
          !subParams["thread"] &&
          !subParams["sessionId"]
        ) {
          subParams["thread"] = value;
        } else if ((subAction === "orchestrator_start" || subAction === "research_start") && !subParams["prompt"] && !subParams["question"]) {
          subParams["prompt"] = value;
          subParams["question"] = value;
        } else if (!subParams["query"] && !subParams["path"] && !subParams["message"] && !subParams["modelId"]) {
          subParams["query"] = value;
        }
      }
      return this.runAncillaControl({ action: subAction, params: subParams }, context.turn);
    }
    if (rawAction === "terminal") {
      const subSessionAction = str(params["sessionAction"] ?? params["action"] ?? label, 30).toLowerCase();
      if (params["sessionAction"] || params["sessionId"] || ["start", "write", "read", "list", "signal", "kill"].includes(subSessionAction)) {
        return this.runTerminalSession(
          {
            ...params,
            action: subSessionAction || "list",
            ...(value && !params["command"] && !params["input"] ? { command: value, input: value } : {}),
          },
          context,
        );
      }
      const cmd = str(params["command"] ?? value ?? label, 4000);
      return this.runTerminalExec({ ...params, command: cmd }, context);
    }
    if (rawAction === "fs") {
      const fsAction = str(params["action"] ?? params["fsAction"] ?? params["subAction"] ?? label, 30).toLowerCase() || (params["content"] !== undefined ? "write" : "list");
      const fsArgs: Record<string, unknown> = {
        ...params,
        action: fsAction,
      };
      if (!fsArgs["path"] && value) fsArgs["path"] = value;
      return this.runFsOps(fsArgs, context);
    }
    if (rawAction === "computer") {
      const compAction = str(params["action"] ?? params["subAction"] ?? label, 50).toLowerCase() || "capabilities";
      const compArgs: Record<string, unknown> = {
        ...params,
        action: compAction,
      };
      if (value) {
        if (!compArgs["query"]) compArgs["query"] = value;
        if (!compArgs["target"]) compArgs["target"] = value;
        if (!compArgs["service"]) compArgs["service"] = value;
      }
      if (this.resolveMachineControl() && EXTENDED_COMPUTER_MACHINE_VERBS.has(compAction)) {
        const compBaseArgs: Record<string, unknown> = { ...params };
        if (value) {
          if (!compBaseArgs["query"]) compBaseArgs["query"] = value;
          if (!compBaseArgs["target"]) compBaseArgs["target"] = value;
          if (!compBaseArgs["service"]) compBaseArgs["service"] = value;
        }
        const resolved = resolveMachineToolAlias(compAction, compBaseArgs);
        if (resolved) {
          return this.runMachineTool(resolved.canonicalTool, resolved.args, context);
        }
      }
      return this.runComputerUse(compArgs, context);
    }

    // High-ergonomics direct shortcuts for small talker models and connected chat
    if (rawAction === "navigate") {
      const tab = str(params["tab"] ?? params["page"] ?? params["target"] ?? value ?? label, 60);
      return this.runAncillaControl({ action: "navigate", params: { ...params, tab } }, context.turn);
    }
    if (
      rawAction === "open_settings" ||
      rawAction === "open_usage" ||
      rawAction === "open_browser" ||
      rawAction === "open_orchestrator_studio" ||
      rawAction === "open_home" ||
      rawAction === "open_memory" ||
      rawAction === "open_tasks" ||
      rawAction === "open_connectors" ||
      rawAction === "open_desktop" ||
      rawAction === "open_persona" ||
      rawAction === "open_voice"
    ) {
      if (this.deps.ancilla) {
        return this.runAncillaControl({ action: "navigate", params: { tab: rawAction.slice(5) } }, context.turn);
      }
      return null;
    }
    if (rawAction === "find_project" || rawAction === "list_projects" || rawAction === "open_project") {
      return this.runAncillaControl(
        { action: rawAction, params: { ...params, query: str(params["query"] ?? params["project"] ?? params["name"] ?? value ?? label, 200) } },
        context.turn,
      );
    }
    if (rawAction === "list_threads") {
      const explicitFilter = str(params["filter"], 30).toLowerCase();
      const valueLower = value.toLowerCase();
      const valueIsFilter =
        valueLower === "running" ||
        valueLower === "waiting" ||
        valueLower === "idle" ||
        valueLower === "active" ||
        valueLower === "ongoing" ||
        valueLower === "working" ||
        valueLower === "all";
      const filter = explicitFilter || (valueIsFilter ? valueLower : "");
      const project = str(params["project"] ?? (!valueIsFilter ? value : ""), 200);
      return this.runAncillaControl(
        {
          action: "list_threads",
          params: {
            ...params,
            ...(filter ? { filter } : {}),
            ...(project ? { project } : {}),
          },
        },
        context.turn,
      );
    }
    if (rawAction === "open_thread" || rawAction === "read_thread") {
      const thread = str(params["thread"] ?? params["sessionId"] ?? value ?? label, 200);
      const project = str(params["project"], 200);
      return this.runAncillaControl(
        {
          action: rawAction,
          params: {
            ...params,
            ...(project ? { project } : {}),
            ...(thread ? { thread } : {}),
          },
        },
        context.turn,
      );
    }
    if (rawAction === "orchestrator_status" || rawAction === "orchestrator_runs") {
      return this.runAncillaControl({ action: "orchestrator_runs", params: { ...params, project: str(params["project"] ?? value, 200) } }, context.turn);
    }
    if (rawAction === "orchestrator_inspect" || rawAction === "orchestrator_stop" || rawAction === "orchestrator_inject_change") {
      return this.runAncillaControl(
        { action: rawAction, params: { ...params, runId: str(params["runId"] ?? params["id"] ?? value ?? label, 120) } },
        context.turn,
      );
    }
    if (rawAction === "orchestrator_start") {
      return this.runAncillaControl({ action: "orchestrator_start", params: { ...params, prompt: str(params["prompt"] ?? value, 4000) } }, context.turn);
    }
    if (rawAction === "set_yolo") {
      const enabledVal =
        typeof params["enabled"] === "boolean"
          ? params["enabled"]
          : /^(?:true|on|enable|enabled|1|yes)$/i.test(value || label)
            ? true
            : /^(?:false|off|disable|disabled|0|no)$/i.test(value || label)
              ? false
              : undefined;
      return this.runAncillaControl({ action: "set_yolo", params: { ...params, ...(enabledVal !== undefined ? { enabled: enabledVal } : {}) } }, context.turn);
    }
    if (rawAction === "local_models") {
      return this.runAncillaControl({ action: "local_models", params }, context.turn);
    }
    if (
      rawAction === "extend_task" ||
      rawAction === "extend_task_budget" ||
      rawAction === "resume_task" ||
      rawAction === "unblock_task" ||
      rawAction === "pause_task" ||
      rawAction === "retry_task" ||
      rawAction === "confirm_task" ||
      rawAction === "create_task" ||
      rawAction === "start_task"
    ) {
      const taskParams: Record<string, unknown> = { ...params };
      if (value && !taskParams["id"] && !taskParams["taskId"] && rawAction !== "create_task" && rawAction !== "start_task") {
        taskParams["id"] = value;
      }
      if (value && !taskParams["goal"] && (rawAction === "create_task" || rawAction === "start_task")) {
        taskParams["goal"] = value;
      }
      return this.runAncillaControl({ action: rawAction, params: taskParams }, context.turn);
    }
    if (
      rawAction === "set_reasoning_effort" ||
      rawAction === "set_effort" ||
      rawAction === "set_thread_provider" ||
      rawAction === "switch_provider" ||
      rawAction === "set_sandbox_mode" ||
      rawAction === "set_sandbox" ||
      rawAction === "set_research_settings" ||
      rawAction === "refresh_providers" ||
      rawAction === "sync_mesh" ||
      rawAction === "discover_providers" ||
      rawAction === "restart_hosts" ||
      rawAction === "local_runtime_status" ||
      rawAction === "local_runtime_scan" ||
      rawAction === "local_runtime_check_updates" ||
      rawAction === "local_runtime_install_update" ||
      rawAction === "local_runtime_slots"
    ) {
      const extraParams: Record<string, unknown> = { ...params };
      if ((rawAction === "set_reasoning_effort" || rawAction === "set_effort") && value && !extraParams["effort"] && !extraParams["reasoningEffort"]) {
        extraParams["effort"] = value;
      }
      if ((rawAction === "set_sandbox_mode" || rawAction === "set_sandbox") && extraParams["disabled"] === undefined && value) {
        if (/^(?:off|disable|disabled|true|0)$/i.test(value)) extraParams["disabled"] = true;
        else if (/^(?:on|enable|enabled|false|1)$/i.test(value)) extraParams["disabled"] = false;
      }
      if (rawAction === "local_runtime_install_update" && value && !extraParams["channel"]) {
        extraParams["channel"] = value;
      }
      return this.runAncillaControl({ action: rawAction, params: extraParams }, context.turn);
    }
    if (rawAction === "run_command") {
      return this.runTerminalExec({ ...params, command: str(params["command"] ?? value ?? label, 4000) }, context);
    }
    if (rawAction === "system_info" || rawAction === "gpu_status" || rawAction === "process_list" || rawAction === "service_status" || rawAction === "service_logs") {
      return this.runComputerUse(
        {
          action: rawAction,
          ...params,
          ...(value && !params["query"] && !params["service"] ? { query: value, service: value } : {}),
        },
        context,
      );
    }
    return null;
  }

  private async runAncillaControl(args: Record<string, unknown>, turn: number): Promise<ToolResult> {
    if (!this.deps.ancilla) {
      return { ok: false, text: "Ancilla app control bridge is not wired in this context." };
    }
    const action = str(args["action"], 80);
    if (!action) return { ok: false, text: "Specify an ancilla_control action." };
    const params = obj(args["params"]);
    // Also merge any top-level convenience keys in case a smaller model flattens params
    const merged: Record<string, unknown> = { ...args, ...params };
    delete merged["action"];
    delete merged["params"];
    const focusedSessionId = this.deps.focusedSessionId?.();
    const projectCwd = this.deps.projectCwd?.();
    return await this.deps.ancilla.execute(action, merged, {
      turn,
      isPreAuthorized: this.deps.isPreAuthorized(),
      ...(focusedSessionId !== undefined ? { focusedSessionId } : {}),
      ...(projectCwd !== undefined ? { projectCwd } : {}),
    });
  }

  private async runTerminalExec(args: Record<string, unknown>, context: { turn: number; signal?: AbortSignal }): Promise<ComputerToolResult> {
    const command = str(args["command"], 4000);
    if (!command) return { ok: false, text: "Provide a command to execute." };
    if (this.resolveMachineControl()) {
      const cwd = await this.resolveBaseCwd(str(args["project"], 160), str(args["cwd"], 600));
      const timeoutMs = num(args["timeoutMs"], 30_000, 500, 300_000);
      const rawEnv = obj(args["env"]);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawEnv)) {
        if (typeof v === "string") env[k] = v;
      }
      return this.runMachineTool(
        "machine_terminal_exec",
        {
          ...args,
          command,
          cwd,
          timeoutMs,
          ...(Object.keys(env).length > 0 ? { env } : {}),
        },
        context,
      );
    }
    if (CATASTROPHIC_SHELL_RE.test(command)) {
      return { ok: false, text: "Blocked catastrophic host-destructive shell command." };
    }
    const cwd = await this.resolveBaseCwd(str(args["project"], 160), str(args["cwd"], 600));
    const timeoutMs = num(args["timeoutMs"], 30_000, 500, 300_000);
    const rawEnv = obj(args["env"]);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (typeof v === "string") env[k] = v;
    }

    const execute = async (): Promise<string> => {
      const res = await this.deps.terminal.exec({
        command,
        cwd,
        env,
        timeoutMs,
        signal: context.signal,
      });
      const header = `[exit=${res.exitCode ?? "null"}${res.timedOut ? " TIMED OUT" : ""}${res.signal ? ` signal=${res.signal}` : ""} · ${res.durationMs}ms · cwd=${res.cwd}]`;
      const body = res.combined || "(no output)";
      return `${header}\n${body}`;
    };

    if ((Object.keys(env).length === 0 && looksReadOnlyShellCommand(command)) || this.deps.isPreAuthorized()) {
      const res = await this.deps.terminal.exec({
        command,
        cwd,
        env,
        timeoutMs,
        signal: context.signal,
      });
      const header = `[exit=${res.exitCode ?? "null"}${res.timedOut ? " TIMED OUT" : ""}${res.signal ? ` signal=${res.signal}` : ""} · ${res.durationMs}ms · cwd=${res.cwd}]`;
      return { ok: res.ok, text: `${header}\n${res.combined || "(no output)"}` };
    }

    return await this.queueOrAuthorize({
      title: `Run command: ${command.slice(0, 72)}`,
      detail: `${command}\ncwd: ${cwd}`,
      turn: context.turn,
      execute,
    });
  }

  private async runTerminalSession(args: Record<string, unknown>, context: { turn: number; signal?: AbortSignal }): Promise<ComputerToolResult> {
    const action = str(args["action"], 30).toLowerCase();
    if (this.resolveMachineControl()) {
      const nextArgs: Record<string, unknown> = { ...args, action };
      if (action === "start") {
        nextArgs["cwd"] = await this.resolveBaseCwd(str(args["project"], 160), str(args["cwd"], 600));
      }
      return this.runMachineTool("machine_terminal_session", nextArgs, context);
    }
    const turn = context.turn;
    if (action === "list") {
      const list = this.deps.terminal.listSessions();
      if (list.length === 0) return { ok: true, text: "No active or recent terminal sessions." };
      return {
        ok: true,
        text: list
          .map((s) => `${s.id} | ${s.status}${s.pid ? ` (pid ${s.pid})` : ""}${s.exitCode !== null ? ` exit=${s.exitCode}` : ""} | ${s.pty ? "PTY" : "pipe"} | ${s.cwd} | ${s.command}`)
          .join("\n"),
      };
    }
    if (action === "read") {
      const id = str(args["sessionId"], 40);
      if (!id) return { ok: false, text: "Provide sessionId to read." };
      const { summary, output } = await this.deps.terminal.readSession(id, {
        tailChars: num(args["tailChars"], 8000, 200, 65_536),
        waitMs: num(args["waitMs"], 0, 0, 15_000),
      });
      return {
        ok: true,
        text: `[${summary.id} · ${summary.status}${summary.exitCode !== null ? ` exit=${summary.exitCode}` : ""} · ${summary.cwd}]\n${output || "(no output yet)"}`,
      };
    }
    if (action === "start") {
      const command = str(args["command"], 2000);
      const cwd = await this.resolveBaseCwd(str(args["project"], 160), str(args["cwd"], 600));
      const pty = bool(args["pty"], false);
      const waitMs = num(args["waitMs"], 400, 0, 15_000);
      const execute = async (): Promise<string> => {
        const { summary, initialOutput } = await this.deps.terminal.startSession({
          ...(command ? { command } : {}),
          cwd,
          pty,
          waitMs,
        });
        return `Started ${summary.id} (${summary.status}, ${summary.pty ? "PTY" : "pipe"}, pid=${summary.pid ?? "?"}, cwd=${summary.cwd}): ${summary.command}${initialOutput ? `\n${initialOutput}` : ""}`;
      };
      return await this.queueOrAuthorize({
        title: `Start terminal session: ${(command || "interactive shell").slice(0, 64)}`,
        detail: `cwd: ${cwd}${pty ? " (PTY)" : ""}`,
        turn,
        execute,
      });
    }
    if (action === "write") {
      const id = str(args["sessionId"], 40);
      const input = typeof args["input"] === "string" ? args["input"] : "";
      if (!id) return { ok: false, text: "Provide sessionId to write to." };
      const execute = async (): Promise<string> => {
        const { summary, output } = await this.deps.terminal.writeSession(id, input, {
          waitMs: num(args["waitMs"], 800, 0, 15_000),
          appendNewline: bool(args["appendNewline"], true),
        });
        return `[${summary.id} · ${summary.status}]\n${output || "(no new output)"}`;
      };
      return await this.queueOrAuthorize({
        title: `Send input to ${id}: ${input.trim().slice(0, 60)}`,
        detail: input,
        turn,
        execute,
      });
    }
    if (action === "signal") {
      const id = str(args["sessionId"], 40);
      const sig = args["signal"] === "SIGKILL" || args["signal"] === "SIGTERM" ? args["signal"] : "SIGINT";
      if (!id) return { ok: false, text: "Provide sessionId." };
      const summary = this.deps.terminal.signalSession(id, sig);
      return { ok: true, text: `Sent ${sig} to ${summary.id} (status=${summary.status}).` };
    }
    if (action === "kill") {
      const id = str(args["sessionId"], 40);
      if (!id) return { ok: false, text: "Provide sessionId to kill." };
      const summary = this.deps.terminal.killSession(id);
      return { ok: true, text: `Terminated ${summary.id} (${summary.command}).` };
    }
    return { ok: false, text: `Unknown terminal_session action "${action}".` };
  }

  private async runFsOps(args: Record<string, unknown>, context: { turn: number; signal?: AbortSignal }): Promise<ComputerToolResult> {
    const action = str(args["action"], 30).toLowerCase();
    const project = str(args["project"], 160);
    const rawPath = str(args["path"], 1000);
    const target = rawPath ? await this.resolveTargetPath(rawPath, project) : await this.resolveBaseCwd(project);

    if (this.resolveMachineControl()) {
      if (action === "delete") {
        const normalized = resolve(target);
        if (parse(normalized).root === normalized || normalized === "/" || normalized === resolve(os.homedir()) || normalized.length <= 3) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: {
              code: "safety_denied",
              message: `Refusing to delete protected root/home path "${normalized}".`,
              retryable: false,
            },
          });
        }
      }
      const destRaw = str(args["destination"] ?? args["dest"], 1000);
      const dest = destRaw ? await this.resolveTargetPath(destRaw, project) : undefined;
      return this.runMachineTool(
        "machine_fs_ops",
        {
          ...args,
          action,
          path: target,
          ...(dest !== undefined ? { destination: dest } : {}),
        },
        context,
      );
    }

    const turn = context.turn;

    if (READ_ONLY_FS_ACTIONS.has(action)) {
      if (action === "stat") {
        const s = await stat(target);
        const kind = s.isDirectory() ? "directory" : s.isFile() ? "file" : s.isSymbolicLink() ? "symlink" : "other";
        return {
          ok: true,
          text: `${target}\nkind=${kind} · size=${formatBytes(s.size)} (${s.size} B) · mtime=${s.mtime.toISOString()} · mode=0${(s.mode & 0o777).toString(8)}`,
        };
      }
      if (action === "list") {
        const recursive = bool(args["recursive"], false);
        const maxDepth = num(args["maxDepth"], recursive ? 3 : 1, 1, 8);
        const limit = num(args["limit"], 150, 1, 500);
        const lines: string[] = [];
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
              if (recursive && depth < maxDepth && !SKIP_WALK_DIRS.has(e.name)) {
                await walk(full, depth + 1);
              }
            } else {
              let sz = "";
              try {
                const st = await stat(full);
                sz = ` (${formatBytes(st.size)})`;
              } catch {
                /* ignore */
              }
              lines.push(`${rel}${sz}`);
            }
          }
        };
        await walk(target, 1);
        return {
          ok: true,
          text: `${target} (${lines.length}${truncated ? "+" : ""} entries):\n${lines.join("\n") || "(empty)"}`,
        };
      }
      if (action === "read") {
        const executeRead = async (): Promise<string> => {
          const st = await stat(target);
          if (st.isDirectory()) throw new Error(`${target} is a directory; use action="list".`);
          if (st.size > 4 * 1024 * 1024) {
            throw new Error(`${target} is ${formatBytes(st.size)}; use terminal_exec (head/tail/rg) for files > 4 MB.`);
          }
          const buf = await readFile(target);
          if (isBinaryBuffer(buf)) {
            return `${target}: binary file (${extname(target) || "unknown"}, ${formatBytes(st.size)}).`;
          }
          const lines = buf.toString("utf8").split(/\r?\n/);
          const startLine = num(args["startLine"], 1, 1, Math.max(1, lines.length));
          const rawLimit = num(args["limit"] ?? args["lines"], 0, 0, 2000);
          const defaultEnd = rawLimit > 0 ? Math.min(lines.length, startLine + rawLimit - 1) : Math.min(lines.length, startLine + 199);
          const endLine = num(args["endLine"], defaultEnd, startLine, Math.max(startLine, lines.length));
          const body = lines
            .slice(startLine - 1, endLine)
            .map((l, i) => `${startLine + i}: ${l}`)
            .join("\n");
          return `${target} (lines ${startLine}-${endLine} of ${lines.length}):\n${truncateHeadTail(body, 14_000)}`;
        };
        if (isSensitiveSecretPath(target) && !this.deps.isPreAuthorized()) {
          return await this.queueOrAuthorize({
            title: `Read sensitive file: ${basename(target)}`,
            detail: target,
            turn,
            execute: executeRead,
          });
        }
        try {
          return { ok: true, text: await executeRead() };
        } catch (err) {
          return { ok: false, text: err instanceof Error ? err.message : String(err) };
        }
      }
      if (action === "find") {
        const query = str(args["query"] ?? args["pattern"], 200).toLowerCase();
        const maxDepth = num(args["maxDepth"], 5, 1, 10);
        const limit = num(args["limit"], 100, 1, 400);
        const matches: string[] = [];
        const walk = async (dir: string, depth: number): Promise<void> => {
          if (depth > maxDepth || matches.length >= limit) return;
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
            if (e.isDirectory() && !SKIP_WALK_DIRS.has(e.name)) {
              await walk(full, depth + 1);
            }
          }
        };
        await walk(target, 1);
        return {
          ok: true,
          text: matches.length > 0 ? `Found ${matches.length} path(s) in ${target}:\n${matches.join("\n")}` : `No paths matched "${query}" in ${target}.`,
        };
      }
      if (action === "grep") {
        const query = str(args["query"] ?? args["pattern"], 300);
        if (!query) return { ok: false, text: "Provide query/pattern for grep." };
        const preAuthorized = this.deps.isPreAuthorized();
        const executeGrep = async (allowSensitive: boolean): Promise<string> => {
          let re: RegExp;
          try {
            re = new RegExp(query, "i");
          } catch {
            re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
          }
          const maxDepth = num(args["maxDepth"], 5, 1, 10);
          const hits: string[] = [];
          const maxHits = num(args["limit"], 80, 1, 200);
          let filesScanned = 0;
          const scanFile = async (filePath: string): Promise<void> => {
            if (hits.length >= maxHits || filesScanned >= 600) return;
            if (!allowSensitive && isSensitiveSecretPath(filePath)) return;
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
                hits.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 220)}`);
              }
            }
          };
          const st = await stat(target);
          if (st.isFile()) {
            await scanFile(target);
          } else {
            const walk = async (dir: string, depth: number): Promise<void> => {
              if (depth > maxDepth || hits.length >= maxHits || filesScanned >= 600) return;
              if (!allowSensitive && isSensitiveSecretPath(dir)) return;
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
                  if (!SKIP_WALK_DIRS.has(e.name) && (allowSensitive || !isSensitiveSecretPath(full))) await walk(full, depth + 1);
                } else if (e.isFile()) {
                  await scanFile(full);
                }
              }
            };
            await walk(target, 1);
          }
          return hits.length > 0 ? `Grep "${query}" (${hits.length} match${hits.length === 1 ? "" : "es"}):\n${hits.join("\n")}` : `No matches for "${query}" in ${target}.`;
        };
        if (isSensitiveSecretPath(target) && !preAuthorized) {
          return await this.queueOrAuthorize({
            title: `Search sensitive path: ${basename(target)}`,
            detail: `${target} (query: ${query})`,
            turn,
            execute: () => executeGrep(true),
          });
        }
        return { ok: true, text: await executeGrep(preAuthorized) };
      }
    }

    // Mutating filesystem operations (respecting YOLO / AuthorizationHub)
    if (action === "write") {
      const content = typeof args["content"] === "string" ? args["content"] : null;
      if (content === null) return { ok: false, text: "Provide string content for write." };
      return await this.queueOrAuthorize({
        title: `Write file: ${basename(target)}`,
        detail: `${target} (${formatBytes(Buffer.byteLength(content, "utf8"))})`,
        turn,
        execute: async () => {
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, content, "utf8");
          return `Wrote ${target} (${formatBytes(Buffer.byteLength(content, "utf8"))}, ${content.split(/\r?\n/).length} lines).`;
        },
      });
    }
    if (action === "edit") {
      const oldText = typeof args["oldText"] === "string" ? args["oldText"] : "";
      const newText = typeof args["newText"] === "string" ? args["newText"] : "";
      const replaceAll = bool(args["replaceAll"], false);
      if (!oldText) return { ok: false, text: "Provide non-empty oldText for edit." };
      return await this.queueOrAuthorize({
        title: `Edit file: ${basename(target)}`,
        detail: target,
        turn,
        execute: async () => {
          const orig = await readFile(target, "utf8");
          const count = orig.split(oldText).length - 1;
          if (count === 0) throw new Error(`oldText not found in ${target}.`);
          if (count > 1 && !replaceAll) {
            throw new Error(`oldText matched ${count} times in ${target}; pass replaceAll: true or include more context.`);
          }
          const updated = replaceAll ? orig.split(oldText).join(newText) : orig.replace(oldText, () => newText);
          await writeFile(target, updated, "utf8");
          return `Edited ${target} (${replaceAll ? count : 1} replacement${count === 1 || !replaceAll ? "" : "s"}).`;
        },
      });
    }
    if (action === "mkdir") {
      return await this.queueOrAuthorize({
        title: `Create directory: ${basename(target)}`,
        detail: target,
        turn,
        execute: async () => {
          await mkdir(target, { recursive: true });
          return `Created directory ${target}.`;
        },
      });
    }
    if (action === "move" || action === "copy") {
      const destRaw = str(args["destination"], 1000);
      if (!destRaw) return { ok: false, text: `Provide destination for ${action}.` };
      const dest = await this.resolveTargetPath(destRaw, project);
      const recursive = bool(args["recursive"], false);
      return await this.queueOrAuthorize({
        title: `${action === "move" ? "Move" : "Copy"} ${basename(target)} -> ${basename(dest)}`,
        detail: `${target} -> ${dest}`,
        turn,
        execute: async () => {
          await mkdir(dirname(dest), { recursive: true });
          if (action === "move") {
            await rename(target, dest);
            return `Moved ${target} -> ${dest}.`;
          }
          const srcStat = await stat(target);
          if (srcStat.isDirectory() && !recursive) {
            throw new Error(`"${target}" is a directory; pass recursive: true to copy directories.`);
          }
          await cp(target, dest, { recursive: recursive || srcStat.isDirectory() });
          return `Copied ${target} -> ${dest}.`;
        },
      });
    }
    if (action === "delete") {
      const normalized = resolve(target);
      if (parse(normalized).root === normalized || normalized === "/" || normalized === resolve(os.homedir()) || normalized.length <= 3) {
        return { ok: false, text: `Refusing to delete protected root/home path "${normalized}".` };
      }
      const recursive = bool(args["recursive"], false);
      return await this.queueOrAuthorize({
        title: `Delete ${basename(normalized)}${recursive ? " (recursive)" : ""}`,
        detail: normalized,
        turn,
        execute: async () => {
          await rm(normalized, { recursive, force: false });
          return `Deleted ${normalized}.`;
        },
      });
    }

    return { ok: false, text: `Unknown fs_ops action "${action}".` };
  }

  private async detectCapabilities(): Promise<Record<string, unknown>> {
    const tools =
      process.platform === "win32"
        ? ["powershell.exe", "cmd.exe", "nvidia-smi", "netstat", "sc.exe", "tasklist", "clip.exe", "wevtutil.exe"]
        : process.platform === "darwin"
          ? ["bash", "python3", "lsof", "launchctl", "ps", "pbcopy", "pbpaste", "screencapture", "open"]
          : [
              "bash",
              "python3",
              "nvidia-smi",
              "systemctl",
              "ss",
              "ps",
              "xdotool",
              "ydotool",
              "wtype",
              "wmctrl",
              "xclip",
              "xsel",
              "wl-copy",
              "wl-paste",
              "grim",
              "scrot",
              "import",
              "gnome-screenshot",
              "xdg-open",
            ];
    const bins: Record<string, boolean> = {};
    await Promise.all(
      tools.map(async (t) => {
        bins[t] = (await whichBin(t)) !== null;
      }),
    );
    const browserAvail = this.deps.ancilla?.browser ? await this.deps.ancilla.browser.available().catch(() => ({ ok: false })) : { ok: false };
    return {
      platform: process.platform,
      arch: process.arch,
      display: process.env["DISPLAY"] || null,
      waylandDisplay: process.env["WAYLAND_DISPLAY"] || null,
      hasDesktopDisplay: Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"] || process.platform === "darwin" || process.platform === "win32"),
      ptyAvailable: process.platform !== "win32" && bins["python3"] === true,
      browserAutomation: browserAvail.ok,
      binaries: bins,
    };
  }

  private async runComputerUse(args: Record<string, unknown>, context: { turn: number; signal?: AbortSignal }): Promise<ComputerToolResult> {
    const action = str(args["action"], 50).toLowerCase();
    const turn = context.turn;
    const mc = this.resolveMachineControl();

    if (mc) {
      if (action === "capabilities") {
        const [caps, mCaps] = await Promise.all([this.detectCapabilities(), mc.getCapabilities()]);
        const installed = Object.entries(caps["binaries"] as Record<string, boolean>)
          .filter(([, ok]) => ok)
          .map(([k]) => k);
        const text = [
          `Platform: ${caps["platform"]} (${caps["arch"]}) | Desktop Display: ${caps["hasDesktopDisplay"] ? (caps["display"] || caps["waylandDisplay"] || "native") : "headless/none"}`,
          `Interactive PTY: ${caps["ptyAvailable"] ? "available (python3 pty)" : "pipe fallback"} | Integrated Browser CDP: ${caps["browserAutomation"] ? "available" : "unavailable"}`,
          `Machine Backend: ax=${mCaps.ax} hid=${mCaps.hid} screen=${mCaps.screenCapture} clipboard=${mCaps.clipboard} windows=${mCaps.windowManage} multiDisplay=${mCaps.multiDisplay}`,
          `Installed utilities: ${installed.join(", ")}`,
        ].join("\n");
        return toComputerToolResult({
          ok: true,
          data: { ...caps, machineCapabilities: mCaps },
          text,
        });
      }

      if (action === "system_info") {
        return this.runMachineTool("machine_system_info", { action: "system_info" }, context);
      }
      if (action === "gpu_status") {
        const sysRes = await mc.getSystemInfo();
        const sysObj = sysRes.ok ? (sysRes.data["system"] as { gpus?: Array<{ name?: string; memoryTotalMb?: number; memoryUsedMb?: number; utilizationPct?: number }> } | undefined) : undefined;
        if (sysObj?.gpus && sysObj.gpus.length > 0) {
          const text = `GPUs:\n${sysObj.gpus.map((g, idx) => `${idx}, ${g.name ?? "GPU"}, ${g.utilizationPct ?? "?"}%, ${g.memoryUsedMb ?? "?"}/${g.memoryTotalMb ?? "?"} MiB`).join("\n")}`;
          return toComputerToolResult({ ...sysRes, data: { gpus: sysObj.gpus }, text });
        }
        // Fallback to nvidia-smi below when backend system info does not include GPU metrics
      }
      if (action === "process_list") {
        return this.runMachineTool(
          "machine_process",
          { action: "list", ...(typeof args["query"] === "string" && args["query"].trim() ? { query: args["query"] } : {}) },
          context,
        );
      }
      if (action === "process_kill") {
        const pid = num(args["pid"], 0, 0, 4_194_304);
        if (pid <= 1 || pid === process.pid) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: { code: "safety_denied", message: `Refusing to signal protected PID ${pid}.`, retryable: false },
          });
        }
        const sig = args["signal"] === "SIGKILL" || args["signal"] === "SIGINT" ? args["signal"] : "SIGTERM";
        return this.runMachineTool("machine_process", { action: "signal", pid, signal: sig }, context);
      }
      if (action === "clipboard_read") {
        return this.runMachineTool("machine_clipboard", { action: "read" }, context);
      }
      if (action === "clipboard_write") {
        return this.runMachineTool("machine_clipboard", { action: "write", text: typeof args["text"] === "string" ? args["text"] : "" }, context);
      }
      if (action === "screenshot" && str(args["target"], 40).toLowerCase() !== "browser") {
        return this.runMachineTool("machine_observe", { includeScreenshot: true, forceImage: true }, context);
      }
      if (action === "list_windows") {
        return this.runMachineTool("machine_windows", { action: "list_windows" }, context);
      }
      if (action === "focus_window") {
        return this.runMachineTool(
          "machine_windows",
          {
            action: "focus_window",
            ...(typeof args["windowId"] === "string" ? { windowId: args["windowId"] } : {}),
            ...(typeof args["query"] === "string" ? { title: args["query"] } : {}),
            ...(typeof args["target"] === "string" && !args["query"] ? { title: args["target"] } : {}),
            ...(typeof args["pid"] === "number" ? { pid: args["pid"] } : {}),
          },
          context,
        );
      }
      if (action === "click" || action === "double_click" || action === "move_mouse" || action === "scroll") {
        const mappedBtn =
          args["button"] === 2
            ? "middle"
            : args["button"] === 3
              ? "right"
              : args["button"] === 1
                ? "left"
                : typeof args["button"] === "string"
                  ? args["button"]
                  : undefined;
        const mouseAct = action === "move_mouse" ? "move" : action;
        const mouseArgs: Record<string, unknown> = {
          action: mouseAct,
          coordSpace: typeof args["coordSpace"] === "string" ? args["coordSpace"] : "frame",
          ...(typeof args["x"] === "number" ? { x: args["x"] } : {}),
          ...(typeof args["y"] === "number" ? { y: args["y"] } : {}),
          ...(mappedBtn ? { button: mappedBtn } : {}),
          ...(action === "scroll" ? { dy: num(args["delta"], 3, -50, 50) } : {}),
        };
        return this.runMachineTool("machine_mouse", mouseArgs, context);
      }
      if (action === "type_text") {
        return this.runMachineTool("machine_keyboard", { action: "type_text", text: args["text"] ?? "" }, context);
      }
      if (action === "press_key") {
        return this.runMachineTool("machine_keyboard", { action: "press_key", key: args["key"] ?? "" }, context);
      }
      if (action === "open_app" || action === "open_url") {
        const openCheck = validateOpenTargetArgs(action === "open_url" ? { ...args, kind: "url" } : args);
        if (!openCheck.ok) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: {
              code: openCheck.code,
              message: openCheck.message,
              retryable: false,
            },
          });
        }
        const rawTarget = args["target"] ?? args["url"];
        if (typeof rawTarget === "string" && ASCII_CONTROL_CHARS_RE.test(rawTarget)) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: { code: "invalid_arguments", message: `Invalid control characters in target for ${action}.`, retryable: false },
          });
        }
        const target = str(rawTarget, 500);
        if (!target) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: { code: "invalid_arguments", message: `Provide target for ${action}.`, retryable: false },
          });
        }
        if (ASCII_CONTROL_CHARS_RE.test(target)) {
          return toComputerToolResult({
            ok: false,
            data: {},
            error: { code: "invalid_arguments", message: `Invalid control characters in target for ${action}.`, retryable: false },
          });
        }
        if (action === "open_url" || hasUriSchemeRequiringUrlValidation(target)) {
          try {
            const parsedUrl = new URL(target);
            if (!ALLOWED_OPEN_URL_PROTOCOLS.has(parsedUrl.protocol)) {
              return toComputerToolResult({
                ok: false,
                data: {},
                error: { code: "safety_denied", message: `Unsupported URL protocol "${parsedUrl.protocol}" for ${action}.`, retryable: false },
              });
            }
          } catch {
            return toComputerToolResult({
              ok: false,
              data: {},
              error: { code: "invalid_arguments", message: `Invalid URL "${target}" for ${action}.`, retryable: false },
            });
          }
        }
        return this.runMachineTool(
          "machine_windows",
          { action: "open_app", target, kind: action === "open_url" ? "url" : "app" },
          context,
        );
      }
      if (action.startsWith("browser_")) {
        const avail = await mc.browserAvailable().catch(() => null);
        if (avail && avail.error?.code !== "delegate_unavailable") {
          if (!avail.ok) {
            return toComputerToolResult(avail);
          }
          const cdpCtx = createAssistantMachineContext({
            authorizations: this.deps.authorizations,
            isPreAuthorized: this.deps.isPreAuthorized,
            turn,
            ...(context.signal ? { signal: context.signal } : {}),
          });
          if (action === "browser_snapshot") {
            return toComputerToolResult(await mc.browserSnapshot(cdpCtx));
          }
          if (action === "browser_screenshot") {
            return toComputerToolResult(await mc.browserScreenshot(cdpCtx));
          }
          const runMutatingBrowser = async (title: string, detail: string, fn: (oneShotCtx: MachineCallerContext) => Promise<MachineToolResult>) => {
            const oneShot: MachineCallerContext = {
              callerType: "assistant",
              callerId: "ancilla-assistant",
              turn,
              preAuthorized: true,
              approvalMode: "allowAll",
              ...(context.signal ? { signal: context.signal } : {}),
              authorize: async (req) =>
                req.forcePrompt
                  ? cdpCtx.authorize(req)
                  : { approved: true, scope: "once", reason: "approved" },
            };
            if (!this.deps.isPreAuthorized()) {
              return this.queueOrAuthorize({
                title,
                detail,
                turn,
                jsonMode: true,
                execute: async () => {
                  const res = await fn(oneShot);
                  if (!res.ok) throw new Error(res.error?.message || res.text || "Browser action failed");
                  return formatMachineToolResultText(res);
                },
              });
            }
            return toComputerToolResult(await fn(oneShot));
          };
          if (action === "browser_open") {
            const url = str(args["target"] ?? args["url"], 1000);
            if (!url) return toComputerToolResult({ ok: false, data: {}, error: { code: "invalid_arguments", message: "Provide target URL for browser_open." } });
            return runMutatingBrowser(`Open URL in browser: ${url.slice(0, 64)}`, url, (c) => mc.browserOpen(url, c));
          }
          if (action === "browser_click") {
            const selector = str(args["target"], 400);
            if (!selector) return toComputerToolResult({ ok: false, data: {}, error: { code: "invalid_arguments", message: "Provide CSS selector in target for browser_click." } });
            return runMutatingBrowser(`Click browser element: ${selector.slice(0, 60)}`, selector, (c) => mc.browserClick(selector, c));
          }
          if (action === "browser_type") {
            const selector = str(args["target"], 400);
            const text = typeof args["text"] === "string" ? args["text"] : "";
            if (!selector) return toComputerToolResult({ ok: false, data: {}, error: { code: "invalid_arguments", message: "Provide CSS selector in target for browser_type." } });
            return runMutatingBrowser(`Type into browser element: ${selector.slice(0, 60)}`, `${selector} <- ${text.slice(0, 120)}`, (c) => mc.browserType(selector, text, bool(args["submit"], false), c));
          }
          if (action === "browser_eval") {
            const expr = str(args["target"] ?? args["text"], 4000);
            if (!expr) return toComputerToolResult({ ok: false, data: {}, error: { code: "invalid_arguments", message: "Provide JavaScript expression in target for browser_eval." } });
            return runMutatingBrowser("Evaluate JS in browser", expr.slice(0, 200), (c) => mc.browserEvaluate(expr, c));
          }
        }
      }
    }

    if (action === "capabilities") {
      const caps = await this.detectCapabilities();
      const installed = Object.entries(caps["binaries"] as Record<string, boolean>)
        .filter(([, ok]) => ok)
        .map(([k]) => k);
      const missingGui =
        process.platform === "linux"
          ? ["xdotool", "wmctrl", "grim", "scrot", "xclip", "wl-copy"].filter(
              (k) => !(caps["binaries"] as Record<string, boolean>)[k],
            )
          : [];
      return {
        ok: true,
        text: [
          `Platform: ${caps["platform"]} (${caps["arch"]}) | Desktop Display: ${caps["hasDesktopDisplay"] ? (caps["display"] || caps["waylandDisplay"] || "native") : "headless/none"}`,
          `Interactive PTY: ${caps["ptyAvailable"] ? "available (python3 pty)" : "pipe fallback"} | Integrated Browser CDP: ${caps["browserAutomation"] ? "available" : "unavailable"}`,
          `Installed utilities: ${installed.join(", ")}`,
          ...(missingGui.length > 0 ? [`Not installed GUI tools: ${missingGui.join(", ")}`] : []),
        ].join("\n"),
      };
    }

    if (action === "system_info") {
      const cpus = os.cpus();
      const load = os.loadavg().map((n) => n.toFixed(2)).join(", ");
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      let diskLine = "";
      const safeEnv = scrubbedTerminalEnv();
      if (process.platform === "win32") {
        try {
          const { stdout } = await execFileAsync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{N='UsedGB';E={[math]::Round($_.Used/1GB,1)}},@{N='FreeGB';E={[math]::Round($_.Free/1GB,1)}} | Format-Table -AutoSize",
            ],
            { timeout: 5000, windowsHide: true, env: safeEnv },
          );
          if (stdout.trim()) diskLine = `\nDisk:\n${stdout.trim()}`;
        } catch {
          /* ignore */
        }
      } else {
        try {
          const { stdout } = await execFileAsync("df", ["-h", "/", os.homedir()], { timeout: 3000, env: safeEnv });
          diskLine = `\nDisk:\n${stdout.trim()}`;
        } catch {
          /* non-POSIX */
        }
      }
      return {
        ok: true,
        text: [
          `Host: ${os.hostname()} | OS: ${os.type()} ${os.release()} (${os.arch()})`,
          `CPU: ${cpus.length} cores (${cpus[0]?.model ?? "unknown"}) | Load avg: ${load}`,
          `Memory: ${formatBytes(totalMem - freeMem)} used / ${formatBytes(totalMem)} total (${formatBytes(freeMem)} free)`,
          `Uptime: ${(os.uptime() / 3600).toFixed(1)} h | Node: ${process.version}`,
        ].join("\n") + diskLine,
      };
    }

    if (action === "gpu_status") {
      const safeEnv = scrubbedTerminalEnv();
      try {
        const { stdout } = await execFileAsync(
          "nvidia-smi",
          ["--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw", "--format=csv,noheader"],
          { timeout: 5000, windowsHide: true, env: safeEnv },
        );
        let procs = "";
        try {
          const p = await execFileAsync(
            "nvidia-smi",
            ["--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader"],
            { timeout: 5000, windowsHide: true, env: safeEnv },
          );
          if (p.stdout.trim()) procs = `\nActive GPU compute processes:\n${p.stdout.trim()}`;
        } catch {
          /* ignore */
        }
        return { ok: true, text: `GPUs:\n${stdout.trim()}${procs}` };
      } catch {
        return { ok: false, text: "nvidia-smi is not available on this host." };
      }
    }

    if (action === "process_list") {
      const query = str(args["query"], 100).toLowerCase();
      const safeEnv = scrubbedTerminalEnv();
      if (process.platform === "win32") {
        try {
          const { stdout } = await execFileAsync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 80 Id,ProcessName,@{N='CPU';E={[math]::Round($_.CPU,1)}},@{N='MemMB';E={[math]::Round($_.WorkingSet64/1MB,1)}} | Format-Table -AutoSize",
            ],
            { timeout: 8000, windowsHide: true, env: safeEnv },
          );
          const lines = stdout.trim().split(/\r?\n/);
          const header = lines.slice(0, 2);
          const body = lines.slice(2).filter((l) => !query || l.toLowerCase().includes(query)).slice(0, 35);
          return { ok: true, text: [...header, ...body].join("\n") };
        } catch {
          const { stdout } = await execFileAsync("tasklist", ["/FO", "TABLE"], { timeout: 5000, windowsHide: true, env: safeEnv });
          const lines = stdout.trim().split(/\r?\n/);
          const header = lines.slice(0, 2);
          const body = lines.slice(2).filter((l) => !query || l.toLowerCase().includes(query)).slice(0, 35);
          return { ok: true, text: [...header, ...body].join("\n") };
        }
      }
      const psArgs =
        process.platform === "darwin"
          ? ["-eo", "pid,ppid,pcpu,pmem,etime,comm,args", "-m"]
          : ["-eo", "pid,ppid,pcpu,pmem,etime,comm,args", "--sort=-pmem"];
      const { stdout } = await execFileAsync("ps", psArgs, { timeout: 5000, env: safeEnv });
      const lines = stdout.trim().split(/\r?\n/);
      const header = lines[0] ?? "";
      const body = lines.slice(1).filter((l) => !query || l.toLowerCase().includes(query)).slice(0, 35);
      return { ok: true, text: [header, ...body].join("\n") };
    }

    if (action === "ports") {
      const safeEnv = scrubbedTerminalEnv();
      if (process.platform === "win32") {
        try {
          const { stdout } = await execFileAsync("netstat", ["-ano"], { timeout: 5000, windowsHide: true, env: safeEnv });
          const lines = stdout.trim().split(/\r?\n/);
          const header = lines.slice(0, 4);
          const listening = lines.slice(4).filter((l) => /\b(?:LISTENING|UDP)\b/i.test(l));
          return { ok: true, text: truncateHeadTail([...header, ...listening].join("\n").trim() || stdout.trim(), 10_000) };
        } catch (err) {
          return { ok: false, text: `Could not inspect listening ports on Windows: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      if (process.platform === "darwin") {
        try {
          const { stdout } = await execFileAsync("lsof", ["-i", "-P", "-n", "-sTCP:LISTEN"], { timeout: 5000, env: safeEnv });
          return { ok: true, text: truncateHeadTail(stdout.trim() || "(no listening TCP sockets)", 10_000) };
        } catch {
          const res = await this.deps.terminal.exec({ command: "netstat -an -p tcp | grep LISTEN", timeoutMs: 5000 });
          return { ok: res.ok, text: res.combined || "Could not inspect listening ports." };
        }
      }
      try {
        const { stdout } = await execFileAsync("ss", ["-tulpn"], { timeout: 5000, env: safeEnv });
        return { ok: true, text: truncateHeadTail(stdout.trim(), 10_000) };
      } catch {
        const res = await this.deps.terminal.exec({ command: "lsof -i -P -n | grep LISTEN || netstat -tulpn", timeoutMs: 5000 });
        return { ok: res.ok, text: res.combined || "Could not inspect listening ports." };
      }
    }

    if (action === "service_status" || action === "service_logs") {
      const defaultUnit = process.platform === "win32" ? "AncillaServer" : process.platform === "darwin" ? "com.ancilla.server" : "ancilla-server.service";
      const unit = str(args["service"] ?? args["query"], 120) || defaultUnit;
      if (!SAFE_UNIT_NAME_RE.test(unit)) return { ok: false, text: `Invalid service unit name "${unit}".` };
      const lineCount = num(args["lines"], 40, 5, 200);

      const safeEnv = scrubbedTerminalEnv();
      if (process.platform === "win32") {
        if (action === "service_status") {
          try {
            const { stdout } = await execFileAsync("sc.exe", ["queryex", unit], { timeout: 6000, windowsHide: true, env: safeEnv });
            return { ok: true, text: truncateHeadTail(stdout.trim() || "(no output)", 10_000) };
          } catch (err) {
            const res = await this.deps.terminal.exec({
              command: `Get-Service -Name '${unit}' -ErrorAction SilentlyContinue | Format-List Name,DisplayName,Status,StartType`,
              timeoutMs: 8000,
            });
            return { ok: Boolean(res.stdout.trim()), text: res.combined || (err instanceof Error ? err.message : `Service "${unit}" not found.`) };
          }
        }
        try {
          const { stdout } = await execFileAsync(
            "wevtutil.exe",
            ["qe", "Application", `/q:*[System[Provider[@Name='${unit}']]]`, `/c:${lineCount}`, "/rd:true", "/f:text"],
            { timeout: 8000, windowsHide: true, env: safeEnv },
          );
          if (stdout.trim()) return { ok: true, text: truncateHeadTail(stdout.trim(), 12_000) };
          const sysRes = await execFileAsync(
            "wevtutil.exe",
            ["qe", "System", `/q:*[System[Provider[@Name='${unit}']]]`, `/c:${lineCount}`, "/rd:true", "/f:text"],
            { timeout: 8000, windowsHide: true, env: safeEnv },
          );
          return { ok: true, text: truncateHeadTail(sysRes.stdout.trim() || `(no Windows Event Log entries for "${unit}")`, 12_000) };
        } catch (err) {
          return { ok: false, text: `Could not read Windows event logs for "${unit}": ${err instanceof Error ? err.message : String(err)}` };
        }
      }

      if (process.platform === "darwin") {
        if (action === "service_status") {
          try {
            const { stdout } = await execFileAsync("launchctl", ["list", unit], { timeout: 5000, env: safeEnv });
            return { ok: true, text: truncateHeadTail(stdout.trim() || "(no output)", 10_000) };
          } catch (err) {
            return { ok: false, text: `launchctl list ${unit} failed: ${err instanceof Error ? err.message : String(err)}` };
          }
        }
        try {
          const { stdout } = await execFileAsync(
            "log",
            ["show", "--predicate", `process == "${unit}" OR subsystem CONTAINS "${unit}"`, "--last", "1h", "--style", "compact"],
            { timeout: 8000, env: safeEnv },
          );
          const tail = stdout.trim().split(/\r?\n/).slice(-lineCount).join("\n");
          return { ok: true, text: truncateHeadTail(tail || `(no recent macOS unified logs for "${unit}")`, 12_000) };
        } catch (err) {
          return { ok: false, text: `Could not read macOS logs for "${unit}": ${err instanceof Error ? err.message : String(err)}` };
        }
      }

      const uid = process.getuid?.() ?? 1000;
      const systemdEnv: Record<string, string> = {
        DBUS_SESSION_BUS_ADDRESS: process.env["DBUS_SESSION_BUS_ADDRESS"] || `unix:path=/run/user/${uid}/bus`,
        XDG_RUNTIME_DIR: process.env["XDG_RUNTIME_DIR"] || `/run/user/${uid}`,
      };
      if (action === "service_status") {
        const cmd = `systemctl --user status ${unit} --no-pager -n 15 2>&1 || systemctl status ${unit} --no-pager -n 15 2>&1`;
        const res = await this.deps.terminal.exec({ command: cmd, env: systemdEnv, timeoutMs: 8000 });
        return { ok: true, text: res.combined || "(no output)" };
      }
      const cmd = `journalctl --user -u ${unit} -n ${lineCount} --no-pager 2>&1 || journalctl -u ${unit} -n ${lineCount} --no-pager 2>&1`;
      const res = await this.deps.terminal.exec({ command: cmd, env: systemdEnv, timeoutMs: 8000 });
      return { ok: true, text: res.combined || "(no logs)" };
    }

    if (action === "service_control") {
      const unit = str(args["service"] ?? args["query"], 120);
      const op = args["operation"] === "start" || args["operation"] === "stop" || args["operation"] === "restart" ? args["operation"] : "";
      if (!unit || !SAFE_UNIT_NAME_RE.test(unit)) return { ok: false, text: "Provide a valid service/unit name." };
      if (!op) return { ok: false, text: "Provide operation: start, stop, or restart." };

      if (process.platform === "win32") {
        return await this.queueOrAuthorize({
          title: `Windows Service ${op} ${unit}`,
          detail: `${op} Windows service ${unit}`,
          turn,
          execute: async () => {
            if (op === "restart") {
              const res = await this.deps.terminal.exec({
                command: `Restart-Service -Name '${unit}' -Force`,
                timeoutMs: 15_000,
              });
              if (!res.ok) throw new Error(res.combined || `Restart-Service ${unit} failed`);
              return `Restarted Windows service "${unit}".`;
            }
            const { stdout, stderr } = await execFileAsync("sc.exe", [op, unit], { timeout: 15_000, windowsHide: true, env: scrubbedTerminalEnv() });
            return (stdout || stderr || `Executed sc.exe ${op} ${unit}.`).trim();
          },
        });
      }

      if (process.platform === "darwin") {
        const uid = process.getuid?.() ?? 501;
        return await this.queueOrAuthorize({
          title: `launchctl ${op} ${unit}`,
          detail: `launchctl ${op} ${unit}`,
          turn,
          execute: async () => {
            const lcArgs = op === "restart" ? ["kickstart", "-k", `gui/${uid}/${unit}`] : [op, unit];
            await execFileAsync("launchctl", lcArgs, { timeout: 15_000, env: scrubbedTerminalEnv() });
            return `Executed launchctl ${lcArgs.join(" ")} cleanly.`;
          },
        });
      }

      const uid = process.getuid?.() ?? 1000;
      const systemdEnv: Record<string, string> = {
        DBUS_SESSION_BUS_ADDRESS: process.env["DBUS_SESSION_BUS_ADDRESS"] || `unix:path=/run/user/${uid}/bus`,
        XDG_RUNTIME_DIR: process.env["XDG_RUNTIME_DIR"] || `/run/user/${uid}`,
      };
      return await this.queueOrAuthorize({
        title: `systemd --user ${op} ${unit}`,
        detail: `systemctl --user ${op} ${unit}`,
        turn,
        execute: async () => {
          const res = await this.deps.terminal.exec({
            command: `systemctl --user ${op} ${unit}`,
            env: systemdEnv,
            timeoutMs: 15_000,
          });
          if (!res.ok) throw new Error(res.combined || `systemctl --user ${op} ${unit} failed`);
          return `Executed systemctl --user ${op} ${unit} cleanly.`;
        },
      });
    }

    if (action === "process_kill") {
      const pid = num(args["pid"], 0, 0, 4_194_304);
      if (pid <= 1 || pid === process.pid) {
        return { ok: false, text: `Refusing to signal protected PID ${pid}.` };
      }
      const sig = args["signal"] === "SIGKILL" || args["signal"] === "SIGINT" ? args["signal"] : "SIGTERM";
      return await this.queueOrAuthorize({
        title: `Send ${sig} to PID ${pid}`,
        detail: `kill -s ${sig} ${pid}`,
        turn,
        execute: async () => {
          process.kill(pid, sig);
          return `Sent ${sig} to PID ${pid}.`;
        },
      });
    }

    // Browser automation actions via integrated CDP browser
    if (action.startsWith("browser_")) {
      const browser = this.deps.ancilla?.browser;
      if (!browser) return { ok: false, text: "Integrated browser automation is not available in this host." };
      const ready = await browser.available();
      if (!ready.ok) return { ok: false, text: `Browser unavailable: ${ready.reason ?? "not installed"}` };
      if (action === "browser_snapshot") {
        const snap = await browser.snapshot();
        return { ok: true, text: `${snap.title || "(untitled)"} — ${snap.url}\n${truncateHeadTail(snap.snapshot, 10_000)}` };
      }
      if (action === "browser_screenshot") {
        const res = await browser.screenshot();
        return { ok: res.ok, text: res.path ? `Saved browser screenshot to ${res.path}` : res.detail };
      }
      if (action === "browser_open") {
        const url = str(args["target"] ?? args["url"], 1000);
        if (!url) return { ok: false, text: "Provide target URL for browser_open." };
        return await this.queueOrAuthorize({
          title: `Open URL in browser: ${url.slice(0, 64)}`,
          detail: url,
          turn,
          execute: async () => {
            const res = await browser.open(url);
            return `Opened ${res.url} (${res.title || "untitled"})\n${truncateHeadTail(res.snapshot, 6000)}`;
          },
        });
      }
      if (action === "browser_click") {
        const selector = str(args["target"], 400);
        if (!selector) return { ok: false, text: "Provide CSS selector in target for browser_click." };
        return await this.queueOrAuthorize({
          title: `Click browser element: ${selector.slice(0, 60)}`,
          detail: selector,
          turn,
          execute: async () => (await browser.click(selector)).detail,
        });
      }
      if (action === "browser_type") {
        const selector = str(args["target"], 400);
        const text = typeof args["text"] === "string" ? args["text"] : "";
        if (!selector) return { ok: false, text: "Provide CSS selector in target for browser_type." };
        return await this.queueOrAuthorize({
          title: `Type into browser element: ${selector.slice(0, 60)}`,
          detail: `${selector} <- ${text.slice(0, 120)}`,
          turn,
          execute: async () => (await browser.type(selector, text, bool(args["submit"], false))).detail,
        });
      }
      if (action === "browser_eval") {
        const expr = str(args["target"] ?? args["text"], 4000);
        if (!expr) return { ok: false, text: "Provide JavaScript expression in target for browser_eval." };
        return await this.queueOrAuthorize({
          title: `Evaluate JS in browser`,
          detail: expr.slice(0, 200),
          turn,
          execute: async () => (await browser.evaluate(expr)).value,
        });
      }
    }

    // Desktop clipboard / screenshot / windows / GUI input (gracefully capability-checked)
    if (action === "clipboard_read") {
      const safeEnv = scrubbedTerminalEnv();
      if (process.platform === "win32") {
        try {
          const { stdout } = await execFileAsync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard"],
            { timeout: 4000, windowsHide: true, env: safeEnv },
          );
          return { ok: true, text: truncateHeadTail(stdout, 8000) || "(clipboard empty)" };
        } catch (err) {
          return { ok: false, text: `Could not read Windows clipboard: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      for (const [bin, bArgs] of [
        ["wl-paste", ["--no-newline"]],
        ["xclip", ["-o", "-selection", "clipboard"]],
        ["xsel", ["--clipboard", "--output"]],
        ["pbpaste", []],
      ] as const) {
        if (await whichBin(bin)) {
          const { stdout } = await execFileAsync(bin, [...bArgs], { timeout: 3000, env: safeEnv });
          return { ok: true, text: truncateHeadTail(stdout, 8000) || "(clipboard empty)" };
        }
      }
      return { ok: false, text: "No clipboard utility (wl-paste, xclip, xsel, pbpaste) is installed on this host." };
    }

    if (action === "clipboard_write") {
      const text = typeof args["text"] === "string" ? args["text"] : "";
      if (process.platform === "win32") {
        return await this.queueOrAuthorize({
          title: `Write clipboard (${text.length} chars)`,
          detail: text.slice(0, 120),
          turn,
          execute: async () => {
            await new Promise<void>((res, rej) => {
              const p = spawn("clip.exe", [], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true, env: scrubbedTerminalEnv() });
              p.on("error", rej);
              p.on("close", (code) => (code === 0 ? res() : rej(new Error(`clip.exe exited ${code}`))));
              p.stdin.end(text, "utf8");
            });
            return `Copied ${text.length} characters to clipboard via clip.exe.`;
          },
        });
      }
      const clipBin = (await whichBin("wl-copy")) ? "wl-copy" : (await whichBin("xclip")) ? "xclip" : (await whichBin("xsel")) ? "xsel" : (await whichBin("pbcopy")) ? "pbcopy" : null;
      if (!clipBin) return { ok: false, text: "No clipboard utility (wl-copy, xclip, xsel, pbcopy) is installed on this host." };
      return await this.queueOrAuthorize({
        title: `Write clipboard (${text.length} chars)`,
        detail: text.slice(0, 120),
        turn,
        execute: async () => {
          const cArgs = clipBin === "xclip" ? ["-selection", "clipboard"] : clipBin === "xsel" ? ["--clipboard", "--input"] : [];
          await new Promise<void>((res, rej) => {
            const p = spawn(clipBin, cArgs, { stdio: ["pipe", "ignore", "pipe"], env: scrubbedTerminalEnv() });
            p.on("error", rej);
            p.on("close", (code) => (code === 0 ? res() : rej(new Error(`${clipBin} exited ${code}`))));
            p.stdin.end(text, "utf8");
          });
          return `Copied ${text.length} characters to clipboard via ${clipBin}.`;
        },
      });
    }

    if (action === "screenshot") {
      if (str(args["target"], 40).toLowerCase() === "browser" && this.deps.ancilla?.browser) {
        const res = await this.deps.ancilla.browser.screenshot();
        return { ok: res.ok, text: res.path ? `Saved browser screenshot to ${res.path}` : res.detail };
      }
      const outPath = str(args["outputPath"], 500) || join(os.tmpdir(), `ancilla-screen-${Date.now()}.png`);
      for (const [bin, bArgs] of [
        ["grim", [outPath]],
        ["scrot", [outPath]],
        ["gnome-screenshot", ["-f", outPath]],
        ["import", ["-window", "root", outPath]],
        ["screencapture", ["-x", outPath]],
      ] as const) {
        if (await whichBin(bin)) {
          await execFileAsync(bin, [...bArgs], { timeout: 10_000, env: scrubbedTerminalEnv() });
          return { ok: true, text: `Captured desktop screenshot to ${outPath} using ${bin}.` };
        }
      }
      return {
        ok: false,
        text: "No desktop screenshot tool (grim, scrot, gnome-screenshot, import, screencapture) is installed on this host. Pass target: 'browser' to screenshot Ancilla's integrated browser instead.",
      };
    }

    if (action === "list_windows") {
      const safeEnv = scrubbedTerminalEnv();
      if (await whichBin("wmctrl")) {
        const { stdout } = await execFileAsync("wmctrl", ["-lG"], { timeout: 4000, env: safeEnv });
        return { ok: true, text: stdout.trim() || "(no open windows)" };
      }
      if (await whichBin("xdotool")) {
        const { stdout } = await execFileAsync("xdotool", ["search", "--onlyvisible", "--name", "."], { timeout: 4000, env: safeEnv });
        return { ok: true, text: stdout.trim() || "(no visible windows)" };
      }
      return { ok: false, text: "Window listing requires wmctrl or xdotool on a graphical display session." };
    }

    if (action === "focus_window" || action === "click" || action === "double_click" || action === "move_mouse" || action === "type_text" || action === "press_key" || action === "scroll") {
      const xdo = await whichBin("xdotool");
      if (!xdo) {
        return {
          ok: false,
          text: `Desktop GUI input "${action}" requires xdotool (and an active X11/XWayland DISPLAY). For web UIs, use browser_click / browser_type / browser_open instead.`,
        };
      }
      const xdoArgs: string[] = [];
      if (action === "focus_window") {
        const q = str(args["query"] ?? args["target"], 200);
        if (!q) return { ok: false, text: "Provide window title query for focus_window." };
        xdoArgs.push("search", "--name", q, "windowactivate", "--sync");
      } else if (action === "move_mouse") {
        xdoArgs.push("mousemove", String(num(args["x"], 0, 0, 16_000)), String(num(args["y"], 0, 0, 16_000)));
      } else if (action === "click" || action === "double_click") {
        if (typeof args["x"] === "number" && typeof args["y"] === "number") {
          xdoArgs.push("mousemove", String(num(args["x"], 0, 0, 16_000)), String(num(args["y"], 0, 0, 16_000)));
        }
        const btn = String(num(args["button"], 1, 1, 5));
        xdoArgs.push("click", ...(action === "double_click" ? ["--repeat", "2"] : []), btn);
      } else if (action === "type_text") {
        const txt = typeof args["text"] === "string" ? args["text"] : "";
        if (!txt) return { ok: false, text: "Provide text for type_text." };
        xdoArgs.push("type", "--clearmodifiers", "--", txt);
      } else if (action === "press_key") {
        const key = str(args["key"], 80);
        if (!key) return { ok: false, text: "Provide key combo for press_key (e.g. Return, ctrl+c)." };
        xdoArgs.push("key", "--clearmodifiers", key);
      } else if (action === "scroll") {
        const delta = num(args["delta"], 3, -50, 50);
        const btn = delta >= 0 ? "5" : "4";
        xdoArgs.push("click", "--repeat", String(Math.abs(delta) || 1), btn);
      }
      return await this.queueOrAuthorize({
        title: `Desktop GUI: ${action}`,
        detail: `xdotool ${xdoArgs.join(" ")}`,
        turn,
        execute: async () => {
          await execFileAsync(xdo, xdoArgs, { timeout: 5000, env: scrubbedTerminalEnv() });
          return `Executed desktop action ${action}.`;
        },
      });
    }

    if (action === "open_app" || action === "open_url") {
      const openCheck = validateOpenTargetArgs(action === "open_url" ? { ...args, kind: "url" } : args);
      if (!openCheck.ok) {
        return { ok: false, text: openCheck.message };
      }
      const rawTarget = args["target"] ?? args["url"];
      if (typeof rawTarget === "string" && ASCII_CONTROL_CHARS_RE.test(rawTarget)) {
        return { ok: false, text: `Invalid control characters in target for ${action}.` };
      }
      const target = str(rawTarget, 500);
      if (!target) return { ok: false, text: `Provide target for ${action}.` };
      if (ASCII_CONTROL_CHARS_RE.test(target)) {
        return { ok: false, text: `Invalid control characters in target for ${action}.` };
      }
      if (action === "open_url" || hasUriSchemeRequiringUrlValidation(target)) {
        try {
          const parsedUrl = new URL(target);
          if (!ALLOWED_OPEN_URL_PROTOCOLS.has(parsedUrl.protocol)) {
            return { ok: false, text: `Unsupported URL protocol "${parsedUrl.protocol}" for ${action}.` };
          }
        } catch {
          return { ok: false, text: `Invalid URL "${target}" for ${action}.` };
        }
      }
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "powershell.exe" : (await whichBin("xdg-open"));
      if (!opener) return { ok: false, text: `No system opener available for ${action}.` };
      return await this.queueOrAuthorize({
        title: `${action === "open_url" ? "Open URL" : "Open app"}: ${target.slice(0, 64)}`,
        detail: target,
        turn,
        execute: async () => {
          const openArgs =
            process.platform === "win32"
              ? ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:LAUNCH_TARGET_PATH"]
              : [target];
          const child = spawn(opener, openArgs, {
            detached: process.platform !== "win32",
            stdio: "ignore",
            windowsHide: true,
            env: process.platform === "win32" ? scrubbedTerminalEnv({ LAUNCH_TARGET_PATH: target }) : scrubbedTerminalEnv(),
          });
          child.unref();
          return `Launched "${target}" via ${opener}.`;
        },
      });
    }

    return { ok: false, text: `Unknown computer_use action "${action}".` };
  }
}

/**
 * Helper to search & rank Ancilla project records with spelled-letter expansion + fuzzy/phonetic matching.
 */
export function searchProjectsFuzzy<T extends { name: string; cwd?: string; displayCwd?: string; threads?: number }>(
  projects: readonly T[],
  rawQuery: string,
  limit = 20,
): Array<{ project: T; score: number }> {
  const query = collapseSpelledLetters(rawQuery).trim();
  if (!query) {
    return projects.slice(0, limit).map((project) => ({ project, score: 1 }));
  }
  const qLower = query.toLowerCase();
  const scored = projects
    .map((project) => {
      const nameLower = project.name.toLowerCase();
      const base = (project.displayCwd ?? project.cwd ?? project.name).split(/[\\/]/).filter(Boolean).pop() ?? project.name;
      let score = Math.max(scoreNameMatch(project.name, query), scoreNameMatch(base, query));
      if (nameLower === qLower || base.toLowerCase() === qLower) score = 1;
      else if (nameLower.includes(qLower) || base.toLowerCase().includes(qLower)) score = Math.max(score, 0.9);
      return { project, score };
    })
    .filter((e) => e.score >= 0.55)
    .sort((a, b) => b.score - a.score || (b.project.threads ?? 0) - (a.project.threads ?? 0));
  return scored.slice(0, limit);
}

export function resolveProjectFuzzy<T extends { name: string; cwd?: string; displayCwd?: string }>(
  projects: readonly T[],
  rawQuery: string,
): T | null {
  const query = collapseSpelledLetters(rawQuery).trim();
  if (!query) return null;
  const direct = resolveByFuzzyName(projects, (p) => p.name, query, 0.6);
  if (direct) return direct;
  const ranked = searchProjectsFuzzy(projects, query, 2);
  if (ranked.length === 0) return null;
  if (ranked.length === 1 && ranked[0]!.score >= 0.6) return ranked[0]!.project;
  if (ranked.length > 1 && ranked[0]!.score >= 0.62 && ranked[0]!.score - ranked[1]!.score >= 0.06) {
    return ranked[0]!.project;
  }
  return null;
}
