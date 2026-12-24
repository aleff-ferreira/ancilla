import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ALLOWED_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

/**
 * Normalizes and validates whether a workspace-relative path targets sensitive repository metadata
 * or secret environment files (`.git/`, `.githooks/`, or `.env*` other than safe templates).
 */
export function isProtectedProjectPath(relPath: string): string | null {
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length === 0) return "A file path is required.";
  const lowerParts = parts.map((p) => p.toLowerCase());
  if (lowerParts.includes(".git")) return "Files inside .git cannot be accessed or modified.";
  if (lowerParts.includes(".githooks")) return "Files inside .githooks cannot be accessed or modified.";
  const leaf = lowerParts[lowerParts.length - 1] ?? "";
  if ((leaf === ".env" || leaf.startsWith(".env.")) && !ALLOWED_ENV_TEMPLATES.has(leaf)) {
    return "Environment secret files (.env*) cannot be accessed or modified automatically.";
  }
  return null;
}

export interface KillableChildProcess {
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on?(event: "exit", listener: () => void): unknown;
  off?(event: "exit", listener: () => void): unknown;
  removeListener?(event: "exit", listener: () => void): unknown;
}

export interface KillProcessTreeOptions {
  graceMs?: number;
  detached?: boolean;
  platform?: NodeJS.Platform;
}

function waitForChildExit(child: KillableChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null && child.exitCode !== undefined) return Promise.resolve(true);
  if (child.signalCode !== null && child.signalCode !== undefined) return Promise.resolve(true);
  if (typeof child.on !== "function") return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof child.off === "function") {
        child.off("exit", onExit);
      } else if (typeof child.removeListener === "function") {
        child.removeListener("exit", onExit);
      }
      resolve(exited);
    };
    const onExit = (): void => done(true);
    const timer = setTimeout(() => done(false), Math.max(50, timeoutMs));
    timer.unref?.();
    child.on!("exit", onExit);
  });
}

function signalTarget(child: KillableChildProcess, signal: NodeJS.Signals, detached: boolean): void {
  if (detached && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      /* fall through to direct child signal */
    }
  }
  try {
    child.kill(signal);
  } catch {
    /* ignore */
  }
}

/** Whether anything is left in the process group that `pgid` led. */
function groupHasMembers(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A group can outlive its leader: what the leader started may ignore SIGTERM, or need longer to end. */
async function endGroupStragglers(pgid: number, killAt: number): Promise<void> {
  while (groupHasMembers(pgid)) {
    if (Date.now() >= killAt) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        /* the last one ended meanwhile */
      }
      return;
    }
    // Not unref'd: with the leader gone nothing else may be holding the event loop, and the kill is still owed.
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Cleanly terminates a spawned child process and any descendants without using PowerShell or native addons.
 * On Windows, invokes `taskkill.exe /PID <pid> /T /F`; on POSIX, signals the process group when detached
 * and escalates from SIGTERM to SIGKILL after `graceMs`, for what is left of the group even if the child itself
 * has ended by then. A child that had already ended when this is called is left alone, with whatever it started.
 */
export async function killProcessTree(
  child: KillableChildProcess | null | undefined,
  options: KillProcessTreeOptions = {},
): Promise<void> {
  if (!child) return;
  if (child.exitCode !== null && child.exitCode !== undefined) return;
  if (child.signalCode !== null && child.signalCode !== undefined) return;

  const platform = options.platform ?? process.platform;
  const graceMs = Math.max(50, options.graceMs ?? 1_500);
  const detached = options.detached === true;

  if (platform === "win32") {
    const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : null;
    if (pid !== null) {
      await new Promise<void>((resolve) => {
        execFile(
          "taskkill.exe",
          ["/PID", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: Math.max(2_000, graceMs) },
          () => resolve(),
        );
      });
    }
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    await waitForChildExit(child, graceMs);
    return;
  }

  signalTarget(child, "SIGTERM", detached);
  const killAt = Date.now() + graceMs;
  const exitedGracefully = await waitForChildExit(child, graceMs);
  if (!exitedGracefully) {
    signalTarget(child, "SIGKILL", detached);
    await waitForChildExit(child, Math.min(500, graceMs));
  } else if (detached && typeof child.pid === "number" && child.pid > 0) {
    await endGroupStragglers(child.pid, killAt);
  }
}

let cachedBwrapAvailability: boolean | null = null;

/**
 * Probes once per process whether Linux bubblewrap (`bwrap`) can create an unprivileged
 * network-isolated mount namespace on this host. Always returns `false` on non-Linux hosts.
 */
export function probeBwrapAvailability(forceRefresh = false): boolean {
  if (!forceRefresh && cachedBwrapAvailability !== null) {
    return cachedBwrapAvailability;
  }
  if (process.platform !== "linux") {
    cachedBwrapAvailability = false;
    return false;
  }
  try {
    execFileSync("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "--die-with-parent", "--", "/bin/true"], {
      stdio: "ignore",
      timeout: 3_000,
    });
    cachedBwrapAvailability = true;
  } catch {
    cachedBwrapAvailability = false;
  }
  return cachedBwrapAvailability;
}

export function resetBwrapProbeCache(): void {
  cachedBwrapAvailability = null;
}

export interface BwrapSandboxOptions {
  /** Writable working directory (e.g. ephemeral worktree or Harbor checkout). */
  writableRoot: string;
  /** Optional git common dir bound read-only so git metadata works without mutating main repo .git. */
  gitCommonDir?: string | null;
  /** Optional read-only external link roots (e.g. M/node_modules) required by Shallow-Shadow symlinks. */
  roLinkRoots?: readonly string[];
  /** Optional read-only binds overlaid BEFORE secret tmpfs hides (e.g. Vault baseline test dirs/files). */
  roOverlays?: ReadonlyArray<{ source: string; target: string }>;
  /** Optional extra writable directory (e.g. worktree temp dir). */
  extraWritableDirs?: readonly string[];
  /** Optional Ancilla dataDir to mask with an empty tmpfs after roOverlays are mounted. */
  maskDataDir?: string | null;
  /** Disable network access via --unshare-net (default true). */
  unshareNet?: boolean;
  /** Working directory inside the sandbox (defaults to writableRoot). */
  chdir?: string;
}

/**
 * Constructs Linux `bwrap` arguments enforcing a read-only root filesystem, writable `writableRoot`,
 * immutable Vault overlays mounted BEFORE `--tmpfs` secret masks, and optional network isolation.
 */
export function buildBwrapArgs(options: BwrapSandboxOptions, command: string, args: readonly string[]): string[] {
  const bwrapArgs: string[] = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--bind",
    options.writableRoot,
    options.writableRoot,
  ];

  if (options.extraWritableDirs) {
    for (const dir of options.extraWritableDirs) {
      if (dir && dir !== options.writableRoot && existsSync(dir)) {
        bwrapArgs.push("--bind", dir, dir);
      }
    }
  }

  if (options.gitCommonDir && existsSync(options.gitCommonDir)) {
    bwrapArgs.push("--ro-bind", options.gitCommonDir, options.gitCommonDir);
  }

  if (options.roLinkRoots) {
    for (const root of options.roLinkRoots) {
      if (root && existsSync(root)) {
        bwrapArgs.push("--ro-bind", root, root);
      }
    }
  }

  // Mount immutable overlays (e.g. Vault baseline test directories/files) BEFORE masking maskDataDir!
  // Linux bind mounts retain references to the underlying dentry even after the source parent is covered by --tmpfs.
  if (options.roOverlays) {
    for (const overlay of options.roOverlays) {
      if (overlay.source && overlay.target && existsSync(overlay.source)) {
        bwrapArgs.push("--ro-bind", overlay.source, overlay.target);
      }
    }
  }

  const home = homedir();
  const secretDirs = [
    options.maskDataDir ?? null,
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".claude"),
    join(home, ".codex"),
  ];
  const seenMasked = new Set<string>();
  const protectedAncestors = [
    options.writableRoot,
    options.gitCommonDir ?? "",
    ...(options.roLinkRoots ?? []),
    ...(options.extraWritableDirs ?? []),
  ].filter(Boolean);
  for (const dir of secretDirs) {
    if (!dir || seenMasked.has(dir)) continue;
    // Never mask an ancestor of writableRoot, gitCommonDir, or roLinkRoots.
    if (protectedAncestors.some((anc) => anc === dir || anc.startsWith(`${dir}/`))) {
      continue;
    }
    if (existsSync(dir)) {
      seenMasked.add(dir);
      bwrapArgs.push("--tmpfs", dir);
    }
  }

  if (options.unshareNet !== false) {
    bwrapArgs.push("--unshare-net");
  }
  bwrapArgs.push("--die-with-parent", "--chdir", options.chdir ?? options.writableRoot, "--", command, ...args);
  return bwrapArgs;
}
