import { execFile } from "node:child_process";
import { join } from "node:path";

/**
 * The only way the Sentinel changes the network: `netsh wlan connect name=<profile>` and `netsh wlan disconnect`, both of which
 * a standard user may run (neither asks for elevation, neither changes a setting). The runner takes a list of arguments, never a
 * line of text, accepts exactly those two shapes and nothing else, and starts `netsh.exe` by its full path with no shell: a
 * profile name is one argument and cannot become a second command, and a command that is not one of the two shapes (a profile
 * deleted, a network reset, an adapter or power setting changed, a service stopped) has no way through, whoever asked for it.
 */

export class Refused extends Error {
  constructor(readonly why: string) {
    super(why);
    this.name = "Refused";
  }
}

export const PROFILE_MAX = 64;
const NETSH_TIMEOUT_MS = 20_000;
const OUTPUT_MAX = 64 * 1024;

/** True when `name` can be passed to `netsh` as one argument without surprises: no quote, backslash or control character, no outer spaces. */
export function validProfile(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0 || name.length > PROFILE_MAX || name !== name.trim()) return false;
  for (const char of name) {
    const code = char.codePointAt(0) as number;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) return false;
    if (char === '"' || char === "\\") return false;
  }
  return true;
}

export function connectArgv(profile: string): string[] {
  return ["wlan", "connect", `name=${profile}`];
}

export function disconnectArgv(): string[] {
  return ["wlan", "disconnect"];
}

/** Why a list of arguments may not run, or null when it is one of the two allowed shapes on a profile the order names. */
export function refusalFor(argv: readonly unknown[], profiles: readonly string[]): string | null {
  if (!Array.isArray(argv) || argv.some((part) => typeof part !== "string")) return "the arguments are not a list of text";
  if (argv.length === 2 && argv[0] === "wlan" && argv[1] === "disconnect") return null;
  if (argv.length === 3 && argv[0] === "wlan" && argv[1] === "connect" && (argv[2] as string).startsWith("name=")) {
    const profile = (argv[2] as string).slice("name=".length);
    if (!validProfile(profile)) return "the profile name is not one that can be passed safely";
    return profiles.includes(profile) ? null : "the profile is not one the order names";
  }
  return "this command is not one the order may run";
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type Exec = (file: string, args: string[], timeoutMs: number) => Promise<ExecResult>;

export const defaultExec: Exec = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, shell: false, encoding: "utf8", maxBuffer: OUTPUT_MAX }, (error, stdout, stderr) => {
      const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      resolve({ code: failure === null ? 0 : typeof failure.code === "number" ? failure.code : null, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), timedOut: failure?.killed === true });
    });
  });

export interface RunResult extends ExecResult {
  ms: number;
}

export interface NetshRunnerOptions {
  /** The profiles the approved order names: a connect to any other profile is refused here, whatever the caller asked. */
  profiles: () => readonly string[];
  exec?: Exec;
  now?: () => number;
  platform?: NodeJS.Platform;
}

export class NetshRunner {
  private readonly exec: Exec;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: NetshRunnerOptions) {
    this.exec = options.exec ?? defaultExec;
    this.now = options.now ?? Date.now;
    this.platform = options.platform ?? process.platform;
  }

  /** Runs one allowed command. Anything else throws `Refused` and nothing is started. */
  async run(argv: readonly string[]): Promise<RunResult> {
    const why = refusalFor(argv, this.options.profiles());
    if (why !== null) throw new Refused(why);
    if (this.platform !== "win32") throw new Refused("the order acts on Windows only");
    const root = process.env["SystemRoot"] ?? "C:\\Windows";
    const started = this.now();
    const result = await this.exec(join(root, "System32", "netsh.exe"), [...argv], NETSH_TIMEOUT_MS);
    return { ...result, ms: this.now() - started };
  }
}

/**
 * What needs administrator rights: restarting the Wi-Fi adapter and restarting the WLAN service. Nothing here asks for them. The
 * interface is where a helper that the person approved once (with the system's own consent prompt) would plug in; until there is
 * one, `NO_ADMIN_HELPER` is used and the rungs report that they are unavailable.
 */
export interface AdminHelper {
  available(): boolean;
  restartAdapter(): Promise<{ ok: boolean; detail: string }>;
  restartWlanService(): Promise<{ ok: boolean; detail: string }>;
}

export const NO_ADMIN_HELPER: AdminHelper = {
  available: () => false,
  restartAdapter: () => Promise.resolve({ ok: false, detail: "unavailable: needs the admin helper" }),
  restartWlanService: () => Promise.resolve({ ok: false, detail: "unavailable: needs the admin helper" }),
};
