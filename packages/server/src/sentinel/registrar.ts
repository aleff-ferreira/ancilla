import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, win32 } from "node:path";
import { ConflictError } from "../errors.js";

/**
 * Starting the standalone Sentinel at sign-in. This is persistent configuration on the person's PC, so it exists only because the
 * person clicked the switch in Settings, and the same switch (or uninstalling Ancilla) takes it away again. Two ways, tried in
 * this order: a scheduled task that starts at the person's own sign-in with their own rights and no admin prompt (restarted by
 * Windows if it fails and started again every few minutes if it is not running), and, when Windows refuses that to a standard
 * account, a value in the person's own Run key. Nothing else is ever run: the commands are the few listed in `allowed`, run by
 * full path with an argument list and no shell.
 */

export const TASK_NAME = "Ancilla Sentinel";
export const RUN_VALUE = "Ancilla Sentinel";
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const LAUNCH_FILE = "launch.ps1";
const TASK_FILE = "task.xml";
const RECORD_FILE = "registration.json";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (file: string, args: string[]) => Promise<ExecResult>;

export interface RegistrarPaths {
  /** The node that runs the bundle: the one that ships with Ancilla. */
  node: string;
  /** The bundled `sentinel.cjs`. */
  bundle: string;
  /** The Sentinel's folder: history, audit, lock, token, and the files the registration needs. */
  dir: string;
}

export type Via = "task" | "run-key";

export interface RegistrarStatus {
  registered: boolean;
  via: Via | null;
  /** It is registered, but for another install of Ancilla than this one (or this one moved). */
  stale: boolean;
}

export interface Registrar {
  status(): Promise<RegistrarStatus>;
  /** Registers the start at sign-in. Throws a ConflictError that says why when neither way works. */
  install(): Promise<{ via: Via; note: string | null }>;
  /** Starts the standalone Sentinel now, so that nobody has to sign out and in. */
  start(): Promise<void>;
  /** Stops it and removes the registration and the files it made. */
  remove(): Promise<void>;
}

// --------------------------------------------------------------------------------------------------------------- the allowlist

/** Exactly the commands the registrar may run; anything else is refused, whoever asks. */
export function allowed(file: string, args: readonly string[]): boolean {
  const name = win32.basename(file).toLowerCase();
  const [verb, ...rest] = args;
  if (name === "schtasks.exe") {
    if (verb === "/Create") return rest.length === 5 && rest[0] === "/TN" && rest[1] === TASK_NAME && rest[2] === "/XML" && typeof rest[3] === "string" && rest[3].endsWith(TASK_FILE) && rest[4] === "/F";
    if (verb === "/Delete") return rest.length === 3 && rest[0] === "/TN" && rest[1] === TASK_NAME && rest[2] === "/F";
    if (verb === "/Run" || verb === "/End" || verb === "/Query") return rest.length === 2 && rest[0] === "/TN" && rest[1] === TASK_NAME;
    return false;
  }
  if (name === "reg.exe") {
    if (rest[0] !== RUN_KEY || rest[1] !== "/v" || rest[2] !== RUN_VALUE) return false;
    if (verb === "add") return rest.length === 8 && rest[3] === "/t" && rest[4] === "REG_SZ" && rest[5] === "/d" && typeof rest[6] === "string" && rest[6] !== "" && !rest[6].includes("\n") && rest[7] === "/f";
    if (verb === "delete") return rest.length === 4 && rest[3] === "/f";
    if (verb === "query") return rest.length === 3;
    return false;
  }
  return false;
}

function defaultExec(file: string, args: string[]): Promise<ExecResult> {
  return new Promise((resolve) => {
    if (!allowed(file, args)) {
      resolve({ code: 126, stdout: "", stderr: "That command is not one the Sentinel's registration may run." });
      return;
    }
    execFile(file, args, { windowsHide: true, timeout: 20_000, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// ------------------------------------------------------------------------------------------------------------------- the files

/** A path that can be put inside a quoted argument, an XML text and a single-quoted PowerShell string without being able to break out of any of them. */
function checked(path: string, what: string): string {
  // eslint-disable-next-line no-control-regex
  if (path === "" || !win32.isAbsolute(path) || /["\u0000-\u001f]/.test(path)) throw new ConflictError(`The ${what} is not a path the Sentinel can be started from.`);
  return path;
}

/** What a command said when it failed, as the end of a sentence: ": the words", or nothing. */
function reason(output: string): string {
  const text = output.trim().replace(/\s+/g, " ").replace(/\.+$/, "").slice(0, 200);
  return text === "" ? "" : `: ${text}`;
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Runs the standalone Sentinel with no console window, and waits for it so that the task is seen running and is restarted if it fails. */
export function launchScript(paths: RegistrarPaths): string {
  const quote = (text: string): string => `'${text.replace(/'/g, "''")}'`;
  return [
    "# Ancilla: starts the Sentinel that keeps watching this PC after the window is closed. Made from Ancilla's Settings;",
    "# turning that switch off, or uninstalling Ancilla, removes it.",
    "$ErrorActionPreference = 'Stop'",
    `$node = ${quote(paths.node)}`,
    `$bundle = ${quote(paths.bundle)}`,
    `$dir = ${quote(paths.dir)}`,
    "if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $bundle)) { exit 0 }",
    // The Sentinel is told which process started it and ends, cleanly, when that one is gone: Task Scheduler ends this script, and what the script started is not always ended with it.
    "$p = Start-Process -FilePath $node -ArgumentList @(('\"' + $bundle + '\"'), '--dir', ('\"' + $dir + '\"'), '--parent-pid', [string]$PID) -WindowStyle Hidden -PassThru -Wait",
    "exit $p.ExitCode",
    "",
  ].join("\r\n");
}

function powershellPath(systemRoot: string): string {
  return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function powershellArguments(launch: string): string {
  return `-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launch}"`;
}

/** The task: at this person's sign-in, with their own rights, no time limit, restarted if it fails, started again every five minutes if it is not running. */
export function taskXml(options: { user: string; powershell: string; launch: string }): string {
  const user = xml(options.user);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Keeps Ancilla's Sentinel watching this PC after the Ancilla window is closed. Made from Ancilla's Settings; turning that switch off, or uninstalling Ancilla, removes it.</Description>
    <URI>\\${xml(TASK_NAME)}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(options.powershell)}</Command>
      <Arguments>${xml(powershellArguments(options.launch))}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** Task Scheduler reads a task file most reliably as UTF-16 with a byte order mark. */
function utf16(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

/** PowerShell 5.1 reads a script as the system code page unless it starts with a byte order mark, which would garble a user name with an accent. */
function utf8WithMark(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
}

function accountName(): string {
  const user = userInfo().username;
  const domain = process.env["USERDOMAIN"];
  return domain && domain !== "" ? `${domain}\\${user}` : user;
}

/** What this copy of Ancilla can offer for "keep running when the window is closed": a registrar for the Sentinel bundled beside the server, or the reason there is none. */
export function standaloneSupport(options: { dir: string | null; platform?: NodeJS.Platform; entry?: string; node?: string; exists?: (path: string) => boolean }): { registrar: Registrar | null; unavailable: string | null } {
  const none = (unavailable: string): { registrar: null; unavailable: string } => ({ registrar: null, unavailable });
  if ((options.platform ?? process.platform) !== "win32") return none("The Sentinel can be kept running in the background on Windows only.");
  if (options.dir === null) return none("This Ancilla keeps its data in memory, so there is nothing for a background Sentinel to keep.");
  const entry = options.entry ?? process.argv[1] ?? "";
  // The installed app runs `server.cjs`, and `sentinel.cjs` sits beside it. A copy run from source has no bundle.
  const bundle = win32.basename(entry).toLowerCase() === "server.cjs" ? win32.join(win32.dirname(entry), "sentinel.cjs") : null;
  if (bundle === null || !(options.exists ?? existsSync)(bundle)) return none("This copy of Ancilla has no bundled Sentinel to keep running in the background: use the installed app.");
  return { registrar: new WindowsRegistrar({ paths: { node: options.node ?? process.execPath, bundle, dir: options.dir } }), unavailable: null };
}

// ---------------------------------------------------------------------------------------------------------------- the registrar

export interface WindowsRegistrarOptions {
  paths: RegistrarPaths;
  exec?: Exec;
  platform?: NodeJS.Platform;
  systemRoot?: string;
  /** `DOMAIN\user`, as the task names the person. */
  account?: string;
  /** Starts the launch script directly (the Run key has no scheduler to ask). */
  launch?: (command: string, args: string[]) => void;
}

export class WindowsRegistrar implements Registrar {
  private readonly exec: Exec;
  private readonly platform: NodeJS.Platform;
  private readonly systemRoot: string;

  constructor(private readonly options: WindowsRegistrarOptions) {
    this.exec = options.exec ?? defaultExec;
    this.platform = options.platform ?? process.platform;
    this.systemRoot = options.systemRoot ?? process.env["SystemRoot"] ?? "C:\\Windows";
  }

  private tool(name: "schtasks.exe" | "reg.exe"): string {
    return join(this.systemRoot, "System32", name);
  }

  private file(name: string): string {
    return join(this.options.paths.dir, name);
  }

  private runCommand(): string {
    return `"${powershellPath(this.systemRoot)}" ${powershellArguments(this.file(LAUNCH_FILE))}`;
  }

  private readRecord(): { via: Via; node: string; bundle: string; dir: string } | null {
    try {
      const record = JSON.parse(readFileSync(this.file(RECORD_FILE), "utf8")) as { via?: unknown; node?: unknown; bundle?: unknown; dir?: unknown };
      if ((record.via !== "task" && record.via !== "run-key") || typeof record.node !== "string" || typeof record.bundle !== "string" || typeof record.dir !== "string") return null;
      return { via: record.via, node: record.node, bundle: record.bundle, dir: record.dir };
    } catch {
      return null;
    }
  }

  async status(): Promise<RegistrarStatus> {
    if (this.platform !== "win32") return { registered: false, via: null, stale: false };
    let via: Via | null = null;
    if ((await this.exec(this.tool("schtasks.exe"), ["/Query", "/TN", TASK_NAME])).code === 0) via = "task";
    else if ((await this.exec(this.tool("reg.exe"), ["query", RUN_KEY, "/v", RUN_VALUE])).code === 0) via = "run-key";
    if (via === null) return { registered: false, via: null, stale: false };
    const record = this.readRecord();
    const { node, bundle, dir } = this.options.paths;
    return { registered: true, via, stale: !record || record.node !== node || record.bundle !== bundle || record.dir !== dir };
  }

  async install(): Promise<{ via: Via; note: string | null }> {
    if (this.platform !== "win32") throw new ConflictError("The Sentinel can be started at sign-in on Windows only.");
    const { node, bundle, dir } = this.options.paths;
    checked(node, "node program");
    checked(bundle, "Sentinel bundle");
    checked(dir, "Sentinel folder");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(this.file(LAUNCH_FILE), utf8WithMark(launchScript(this.options.paths)));
    writeFileSync(this.file(TASK_FILE), utf16(taskXml({ user: this.options.account ?? accountName(), powershell: powershellPath(this.systemRoot), launch: this.file(LAUNCH_FILE) })));
    const made = await this.exec(this.tool("schtasks.exe"), ["/Create", "/TN", TASK_NAME, "/XML", this.file(TASK_FILE), "/F"]);
    let via: Via;
    let note: string | null = null;
    if (made.code === 0) {
      via = "task";
    } else {
      // Windows would not let this account make the task: the person's own Run key does the same job (it starts the Sentinel at sign-in, but nothing restarts it if it stops).
      const key = await this.exec(this.tool("reg.exe"), ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", this.runCommand(), "/f"]);
      if (key.code !== 0) {
        rmSync(this.file(TASK_FILE), { force: true });
        rmSync(this.file(LAUNCH_FILE), { force: true });
        throw new ConflictError(`Windows would not register the Sentinel to start at sign-in${reason(made.stderr || made.stdout || key.stderr || key.stdout)}.`);
      }
      via = "run-key";
      note = "Windows did not let this account create a scheduled task, so the Sentinel starts at sign-in through the Run key instead. Nothing restarts it if it stops.";
    }
    writeFileSync(this.file(RECORD_FILE), JSON.stringify({ via, node, bundle, dir, at: Date.now() }), { mode: 0o600 });
    return { via, note };
  }

  async start(): Promise<void> {
    const status = await this.status();
    if (!status.registered) throw new ConflictError("The Sentinel is not registered to start at sign-in.");
    if (status.via === "task") {
      const run = await this.exec(this.tool("schtasks.exe"), ["/Run", "/TN", TASK_NAME]);
      if (run.code !== 0) throw new ConflictError(`Windows would not start the Sentinel's task${reason(run.stderr || run.stdout)}.`);
      return;
    }
    const launch = this.options.launch ?? ((command: string, args: string[]) => void spawn(command, args, { detached: true, windowsHide: true, stdio: "ignore" }).unref());
    launch(powershellPath(this.systemRoot), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", this.file(LAUNCH_FILE)]);
  }

  async remove(): Promise<void> {
    if (this.platform === "win32") {
      // Each step is tried whatever the one before said: a half-removed registration is the worst outcome.
      await this.exec(this.tool("schtasks.exe"), ["/End", "/TN", TASK_NAME]);
      await this.exec(this.tool("schtasks.exe"), ["/Delete", "/TN", TASK_NAME, "/F"]);
      await this.exec(this.tool("reg.exe"), ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"]);
    }
    for (const name of [TASK_FILE, LAUNCH_FILE, RECORD_FILE]) rmSync(this.file(name), { force: true });
  }
}
