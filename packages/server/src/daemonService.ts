import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Opt-in user-space service installer for running `ancilla-server` as a persistent background resident daemon
 * (`systemd --user` on Linux, `LaunchAgents` on macOS, or user Scheduled Task on Windows).
 *
 * Never runs with root/admin elevation, never enables itself without an explicit `ancilla-server service install`,
 * and binds strictly to `127.0.0.1` with a generated 256-bit `--token` stored in `<dataDir>/resident.token` (mode 0600)
 * so desktop or local web sessions can re-attach cleanly without `EXIT_DATA_DIR_OWNED` collisions.
 */

export type ServiceAction = "install" | "status" | "uninstall";

export interface DaemonServiceOptions {
  dataDir: string;
  port?: number;
  host?: string;
  nodePath?: string;
  serverEntryPath?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  dryRun?: boolean;
  execImpl?: (cmd: string, args: readonly string[]) => { ok: boolean; stdout: string; stderr: string };
}

export interface DaemonServiceStatus {
  platform: NodeJS.Platform;
  installed: boolean;
  running: boolean;
  unitPath: string;
  dataDir: string;
  port: number;
  detail: string;
}

function defaultExec(cmd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(cmd, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    const err = error as { stdout?: unknown; stderr?: unknown; message?: string };
    return {
      ok: false,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : err.message ?? String(error),
    };
  }
}

function assertSafeServiceValue(label: string, value: string): void {
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`Invalid resident service ${label}: control characters are not permitted.`);
  }
}

function validateHostAndPort(host: string, port: number): void {
  assertSafeServiceValue("host", host);
  if (!host.trim() || /\s|["']/.test(host)) {
    throw new Error("Invalid resident service host: must be a single bind address without whitespace or quotes.");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid resident service port ${String(port)}: expected an integer in 1..65535.`);
  }
}

function xmlEscape(value: string): string {
  assertSafeServiceValue("field", value);
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function systemdQuote(value: string): string {
  assertSafeServiceValue("path", value);
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")
    .replace(/\$/g, () => "$$")}"`;
}

export function unitPathForPlatform(platform: NodeJS.Platform, home: string, dataDir: string): string {
  if (platform === "darwin") {
    return join(home, "Library", "LaunchAgents", "app.ancilla.server.plist");
  }
  if (platform === "win32") {
    return join(dataDir, "service", "ancilla-resident-task.xml");
  }
  return join(home, ".config", "systemd", "user", "ancilla.service");
}

export function renderSystemdUnit(opts: {
  nodePath: string;
  serverEntryPath: string;
  dataDir: string;
  host: string;
  port: number;
  tokenPath: string;
}): string {
  validateHostAndPort(opts.host, opts.port);
  const execStart = [
    systemdQuote(opts.nodePath),
    systemdQuote(opts.serverEntryPath),
    "--host",
    systemdQuote(opts.host),
    "--port",
    String(opts.port),
    "--data-dir",
    systemdQuote(opts.dataDir),
    "--token-file",
    systemdQuote(opts.tokenPath),
    "--resident",
  ].join(" ");

  return [
    "[Unit]",
    "Description=Ancilla Resident Companion Daemon",
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=3",
    "Environment=NODE_ENV=production",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function renderLaunchdPlist(opts: {
  nodePath: string;
  serverEntryPath: string;
  dataDir: string;
  host: string;
  port: number;
  tokenPath: string;
  logPath: string;
}): string {
  validateHostAndPort(opts.host, opts.port);
  const args = [
    opts.nodePath,
    opts.serverEntryPath,
    "--host",
    opts.host,
    "--port",
    String(opts.port),
    "--data-dir",
    opts.dataDir,
    "--token-file",
    opts.tokenPath,
    "--resident",
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  <string>app.ancilla.server</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((a) => `    <string>${xmlEscape(a)}</string>`),
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(opts.logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function renderWindowsTaskXml(opts: {
  nodePath: string;
  serverEntryPath: string;
  dataDir: string;
  host: string;
  port: number;
  tokenPath: string;
}): string {
  validateHostAndPort(opts.host, opts.port);
  for (const [label, p] of [
    ["nodePath", opts.nodePath],
    ["serverEntryPath", opts.serverEntryPath],
    ["dataDir", opts.dataDir],
    ["tokenPath", opts.tokenPath],
  ] as const) {
    assertSafeServiceValue(label, p);
    if (p.includes('"')) {
      throw new Error(`Invalid resident service ${label}: double quotes are not permitted in Windows paths.`);
    }
  }
  const cmdArgs = [
    `"${opts.serverEntryPath}"`,
    `--host ${opts.host}`,
    `--port ${opts.port}`,
    `--data-dir "${opts.dataDir}"`,
    `--token-file "${opts.tokenPath}"`,
    "--resident",
  ].join(" ");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${xmlEscape(opts.nodePath)}</Command>`,
    `      <Arguments>${xmlEscape(cmdArgs)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n");
}

export async function runDaemonServiceCommand(
  action: ServiceAction,
  options: DaemonServiceOptions,
): Promise<DaemonServiceStatus> {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const dataDir = resolve(options.dataDir);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3127;
  const nodePath = options.nodePath ?? process.execPath;
  const serverEntryPath = options.serverEntryPath ?? resolve(process.argv[1] ?? "cli.js");
  const exec = options.execImpl ?? defaultExec;
  const unitPath = unitPathForPlatform(platform, home, dataDir);
  const tokenPath = join(dataDir, "resident.token");

  if (action === "install") {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(unitPath), { recursive: true });
    if (!existsSync(tokenPath)) {
      const { randomBytes } = await import("node:crypto");
      writeFileSync(tokenPath, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
      try {
        chmodSync(tokenPath, 0o600);
      } catch {
        /* Windows ACLs apply */
      }
    }
    const content =
      platform === "darwin"
        ? renderLaunchdPlist({
            nodePath,
            serverEntryPath,
            dataDir,
            host,
            port,
            tokenPath,
            logPath: join(dataDir, "resident-server.log"),
          })
        : platform === "win32"
          ? renderWindowsTaskXml({ nodePath, serverEntryPath, dataDir, host, port, tokenPath })
          : renderSystemdUnit({ nodePath, serverEntryPath, dataDir, host, port, tokenPath });

    writeFileSync(unitPath, content, "utf8");
    if (options.dryRun) {
      return { platform, installed: true, running: false, unitPath, dataDir, port, detail: "Service definition written (dry run)." };
    }
    if (platform === "linux") {
      exec("systemctl", ["--user", "daemon-reload"]);
      const enabled = exec("systemctl", ["--user", "enable", "--now", "ancilla.service"]);
      return {
        platform,
        installed: true,
        running: enabled.ok,
        unitPath,
        dataDir,
        port,
        detail: enabled.ok ? "systemd --user ancilla.service enabled and started." : `Unit written; systemctl reported: ${enabled.stderr.trim()}`,
      };
    }
    if (platform === "darwin") {
      exec("launchctl", ["unload", unitPath]);
      const loaded = exec("launchctl", ["load", "-w", unitPath]);
      return {
        platform,
        installed: true,
        running: loaded.ok,
        unitPath,
        dataDir,
        port,
        detail: loaded.ok ? "LaunchAgent app.ancilla.server loaded." : `Plist written; launchctl reported: ${loaded.stderr.trim()}`,
      };
    }
    const created = exec("schtasks", ["/Create", "/TN", "AncillaResidentServer", "/XML", unitPath, "/F"]);
    if (created.ok) exec("schtasks", ["/Run", "/TN", "AncillaResidentServer"]);
    return {
      platform,
      installed: true,
      running: created.ok,
      unitPath,
      dataDir,
      port,
      detail: created.ok ? "Scheduled Task AncillaResidentServer registered." : `Task XML written; schtasks reported: ${created.stderr.trim()}`,
    };
  }

  if (action === "uninstall") {
    if (!options.dryRun) {
      if (platform === "linux") {
        exec("systemctl", ["--user", "disable", "--now", "ancilla.service"]);
        exec("systemctl", ["--user", "daemon-reload"]);
      } else if (platform === "darwin") {
        exec("launchctl", ["unload", "-w", unitPath]);
      } else {
        exec("schtasks", ["/Delete", "/TN", "AncillaResidentServer", "/F"]);
      }
    }
    rmSync(unitPath, { force: true });
    return { platform, installed: false, running: false, unitPath, dataDir, port, detail: "Resident service removed." };
  }

  // status
  const installed = existsSync(unitPath);
  let running = false;
  let detail = installed ? "Installed (inactive)." : "Not installed.";
  const ownerPath = join(dataDir, "ancilla.owner");
  if (existsSync(ownerPath)) {
    try {
      const rec = JSON.parse(readFileSync(ownerPath, "utf8")) as { pid?: number; port?: number | null; mode?: string };
      if (typeof rec.pid === "number") {
        try {
          process.kill(rec.pid, 0);
          running = true;
          detail = `Running (pid ${rec.pid}${rec.port ? `, port ${rec.port}` : ""}${rec.mode ? `, ${rec.mode}` : ""}).`;
        } catch {
          running = false;
        }
      }
    } catch {
      /* ignore malformed owner lock */
    }
  } else if (installed && !options.dryRun && platform === "linux") {
    const active = exec("systemctl", ["--user", "is-active", "ancilla.service"]);
    running = active.ok && active.stdout.trim() === "active";
    if (running) detail = "Running under systemd --user.";
  }
  return { platform, installed, running, unitPath, dataDir, port, detail };
}
