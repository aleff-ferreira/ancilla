import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ValidationError } from "../assistant/store.js";
import { ConnectorError, type LiveConnection } from "./connection.js";
import type { ServerTool } from "./manifest.js";

/**
 * Multi-host OpenSSH connector using the operating system's native `ssh` and `ssh-keygen` binaries (zero `.node` addons).
 *
 * Security invariants:
 * - Every tool call names an enabled host from `ssh-hosts.json` by `id` or `alias`; the model can never dial arbitrary IPs or domains.
 * - `ssh` is always spawned via `execFile` with a strict argv array (`BatchMode=yes`, `StrictHostKeyChecking=accept-new`, `--` before destination)
 *   and every host/user/jump/key value is checked so leading `-` or control characters can never smuggle `-o ProxyCommand=...` options.
 * - Read tools escape remote paths with POSIX single-quoting so metacharacters in filenames never execute commands on the remote host.
 * - `run_remote_command` is classed `destructive` and held by `WriteGate` with full SHA-256 argument binding.
 */

export const SSH_SENTINEL_TOKEN = "ancilla-ssh-configured-hosts-v1";

export interface SshHostEntry {
  id: string;
  alias: string;
  host: string;
  port: number;
  user?: string;
  identityFile?: string;
  jumpHost?: string;
  defaultPath?: string;
  source: "manual" | "ssh_config";
  enabled: boolean;
  addedAt: number;
  lastCheckedAt?: number;
  lastOk?: boolean;
  lastMessage?: string;
}

export interface DiscoveredSshHost {
  alias: string;
  host: string;
  port: number;
  user?: string;
  identityFile?: string;
  jumpHost?: string;
  configPath: string;
}

export interface SshSetupView {
  sshAvailable: boolean;
  publicKey: string | null;
  keyPath: string;
  hosts: SshHostEntry[];
  discovered: DiscoveredSshHost[];
}

export interface SshCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type SshRunner = (bin: string, args: string[], options: { stdin?: string; timeoutMs?: number; signal?: AbortSignal }) => Promise<SshCommandResult>;

const DEFAULT_SSH_RUNNER: SshRunner = (bin, args, options) =>
  new Promise((resolveRun, rejectRun) => {
    const child = execFile(
      bin,
      args,
      {
        timeout: options.timeoutMs ?? 20_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          rejectRun(new ConnectorError(`OpenSSH (${bin}) was not found on PATH. Install the system OpenSSH client first.`));
          return;
        }
        if (error && (error.killed || (error as NodeJS.ErrnoException).code === "ABORT_ERR" || /timed? ?out/i.test(error.message))) {
          rejectRun(new ConnectorError("The SSH connection timed out before the remote machine answered."));
          return;
        }
        const exitCode = typeof error?.code === "number" ? error.code : error ? 1 : 0;
        resolveRun({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          exitCode,
        });
      },
    );
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdin, "utf8");
    } else if (child.stdin) {
      child.stdin.end();
    }
  });

let writeSeq = 0;

function safeSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "host";
}

function assertSafeToken(value: string, field: string, pattern: RegExp): string {
  const trimmed = value.trim();
  if (!trimmed) throw new ValidationError(field, `SSH ${field} is required.`);
  if (trimmed.startsWith("-")) throw new ValidationError(field, `SSH ${field} cannot start with "-".`);
  if (/[\0\r\n\t]/.test(trimmed)) throw new ValidationError(field, `SSH ${field} cannot contain control characters.`);
  if (!pattern.test(trimmed)) throw new ValidationError(field, `SSH ${field} has invalid characters.`);
  return trimmed;
}

export function validateSshHostInput(raw: Record<string, unknown>, now = Date.now()): Omit<SshHostEntry, "id" | "addedAt"> {
  let hostInput = typeof raw["host"] === "string" ? raw["host"].trim() : "";
  let userInput = typeof raw["user"] === "string" ? raw["user"].trim() : "";
  let portInput = raw["port"];

  // Allow convenient `ssh://user@host:2222` or `user@host:2222` or `ssh user@host -p 2222` paste formats!
  if (/^ssh:\/\//i.test(hostInput)) {
    try {
      const parsed = new URL(hostInput);
      hostInput = parsed.hostname;
      if (!userInput && parsed.username) userInput = decodeURIComponent(parsed.username);
      if ((portInput === undefined || portInput === "" || portInput === null) && parsed.port) portInput = Number(parsed.port);
    } catch {
      throw new ValidationError("host", "That SSH URL could not be parsed. Use user@hostname or hostname.");
    }
  } else {
    const stripped = hostInput.replace(/^ssh\s+/i, "").trim();
    const portFlag = stripped.match(/(?:^|\s)-p\s+(\d+)(?:\s|$)/);
    let targetPart = stripped;
    if (portFlag) {
      if (portInput === undefined || portInput === "" || portInput === null) portInput = Number(portFlag[1]);
      targetPart = stripped.replace(portFlag[0], " ").trim();
    }
    const atIdx = targetPart.lastIndexOf("@");
    if (atIdx > 0) {
      if (!userInput) userInput = targetPart.slice(0, atIdx).trim();
      hostInput = targetPart.slice(atIdx + 1).trim();
    } else {
      hostInput = targetPart;
    }
    const colonPort = hostInput.match(/^([A-Za-z0-9._-]+):(\d+)$/);
    if (colonPort) {
      hostInput = colonPort[1]!;
      if (portInput === undefined || portInput === "" || portInput === null) portInput = Number(colonPort[2]);
    }
  }

  const host = assertSafeToken(hostInput, "hostname", /^[A-Za-z0-9._:%[\]-]{1,253}$/);
  const aliasRaw = typeof raw["alias"] === "string" && raw["alias"].trim() ? raw["alias"].trim() : (userInput ? `${userInput}@${host}` : host);
  const alias = assertSafeToken(aliasRaw.replace(/\s+/g, "-"), "alias", /^[A-Za-z0-9._@-]{1,80}$/);
  const user = userInput ? assertSafeToken(userInput, "user", /^[A-Za-z0-9._-]{1,64}$/) : undefined;

  const portNum = portInput === undefined || portInput === null || portInput === "" ? 22 : Number(portInput);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new ValidationError("port", "SSH port must be a whole number between 1 and 65535.");
  }

  let identityFile: string | undefined;
  if (typeof raw["identityFile"] === "string" && raw["identityFile"].trim()) {
    const candidate = expandHome(raw["identityFile"].trim());
    if (candidate.startsWith("-") || /[\0\r\n]/.test(candidate)) {
      throw new ValidationError("identityFile", "Invalid SSH identity file path.");
    }
    identityFile = candidate;
  }

  let jumpHost: string | undefined;
  if (typeof raw["jumpHost"] === "string" && raw["jumpHost"].trim()) {
    jumpHost = assertSafeToken(raw["jumpHost"], "jumpHost", /^[A-Za-z0-9._@:-]{1,253}$/);
  }

  let defaultPath: string | undefined;
  if (typeof raw["defaultPath"] === "string" && raw["defaultPath"].trim()) {
    const dp = raw["defaultPath"].trim();
    if (/[\0\r\n]/.test(dp)) throw new ValidationError("defaultPath", "Invalid default remote path.");
    defaultPath = dp;
  }

  const source = raw["source"] === "ssh_config" ? "ssh_config" : "manual";
  const enabled = raw["enabled"] !== false;
  void now;

  return {
    alias,
    host,
    port: portNum,
    ...(user ? { user } : {}),
    ...(identityFile ? { identityFile } : {}),
    ...(jumpHost ? { jumpHost } : {}),
    ...(defaultPath ? { defaultPath } : {}),
    source,
    enabled,
  };
}

export function expandHome(p: string, home = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(home, p.slice(2));
  return p;
}

/** Escapes a single POSIX shell argument inside single quotes (`'foo'\''bar'`). */
export function posixQuote(value: string): string {
  if (/[\0]/.test(value)) throw new ConnectorError("Remote argument cannot contain null bytes.");
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Builds the strict `ssh` argv array without any local shell interpolation. */
export function buildSshArgv(entry: SshHostEntry, remoteCommand: string): string[] {
  const args: string[] = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ServerAliveInterval=15",
    "-p",
    String(entry.port || 22),
  ];
  if (entry.identityFile && !entry.identityFile.startsWith("-")) {
    args.push("-i", entry.identityFile);
  } else {
    const defaultKey = ancillaSshKeyPath();
    if (existsSync(defaultKey)) {
      args.push("-i", defaultKey);
    }
  }
  if (entry.jumpHost && !entry.jumpHost.startsWith("-")) {
    args.push("-J", entry.jumpHost);
  }
  const destination = entry.user ? `${entry.user}@${entry.host}` : entry.host;
  if (destination.startsWith("-")) {
    throw new ConnectorError("Invalid SSH destination.");
  }
  args.push("--", destination, remoteCommand);
  return args;
}

export function ancillaSshKeyPath(home = homedir()): string {
  return join(home, ".ssh", "ancilla_ed25519");
}

/** Parses standard OpenSSH `~/.ssh/config` blocks, skipping wildcard entries (`*`, `?`, `!`) and unsafe tokens. */
export function parseSshConfigText(text: string, configPath: string, home = homedir()): DiscoveredSshHost[] {
  const discovered: DiscoveredSshHost[] = [];
  interface Block {
    aliases: string[];
    hostName?: string;
    user?: string;
    port?: number;
    identityFile?: string;
    proxyJump?: string;
  }
  let current: Block | null = null;

  const flush = () => {
    if (!current) return;
    for (const alias of current.aliases) {
      if (!alias || /[*?!]/.test(alias) || alias.startsWith("-") || alias.toLowerCase() === "localhost") continue;
      if (/^(github\.com|gitlab\.com|bitbucket\.org|ssh\.dev\.azure\.com)$/i.test(alias)) continue;
      const host = current.hostName?.trim() || alias;
      if (host.startsWith("-") || /^(github\.com|gitlab\.com|bitbucket\.org)$/i.test(host)) continue;
      const port = current.port && current.port >= 1 && current.port <= 65535 ? current.port : 22;
      discovered.push({
        alias,
        host,
        port,
        ...(current.user && !current.user.startsWith("-") ? { user: current.user } : {}),
        ...(current.identityFile && !current.identityFile.startsWith("-") ? { identityFile: expandHome(current.identityFile, home) } : {}),
        ...(current.proxyJump && !current.proxyJump.startsWith("-") ? { jumpHost: current.proxyJump } : {}),
        configPath,
      });
    }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, "").trim();
    if (!stripped) continue;
    const match = stripped.match(/^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.+)$/);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim().replace(/^"(.*)"$/, "$1");
    if (key === "host") {
      flush();
      current = { aliases: val.split(/\s+/).filter(Boolean) };
      continue;
    }
    if (key === "match") {
      flush();
      current = null;
      continue;
    }
    if (!current) continue;
    if (key === "hostname") current.hostName = val;
    else if (key === "user") current.user = val;
    else if (key === "port") {
      const n = Number(val);
      if (Number.isInteger(n)) current.port = n;
    } else if (key === "identityfile" && !current.identityFile) current.identityFile = val;
    else if (key === "proxyjump") current.proxyJump = val;
  }
  flush();
  return discovered;
}

export function discoverSshConfigHosts(home = homedir()): DiscoveredSshHost[] {
  const sshDir = join(home, ".ssh");
  const mainConfig = join(sshDir, "config");
  const out: DiscoveredSshHost[] = [];
  const seen = new Set<string>();

  const collectFile = (filePath: string) => {
    if (!existsSync(filePath)) return;
    try {
      const content = readFileSync(filePath, "utf8");
      for (const item of parseSshConfigText(content, filePath, home)) {
        const k = item.alias.toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          out.push(item);
        }
      }
    } catch {
      /* ignore unreadable ssh config */
    }
  };

  collectFile(mainConfig);
  const configD = join(sshDir, "config.d");
  if (existsSync(configD)) {
    try {
      for (const name of readdirSync(configD).sort()) {
        if (!name.startsWith(".")) collectFile(join(configD, name));
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}

export class SshHostStore {
  private entries: SshHostEntry[] | null = null;

  constructor(
    private readonly filePath: string | null,
    private readonly now: () => number = Date.now,
    private readonly runner: SshRunner = DEFAULT_SSH_RUNNER,
    private readonly home: string = homedir(),
  ) {}

  private load(): SshHostEntry[] {
    if (this.entries) return this.entries;
    const loaded: SshHostEntry[] = [];
    if (this.filePath && existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as { version?: number; hosts?: unknown[] };
        if (parsed && Array.isArray(parsed.hosts)) {
          for (const raw of parsed.hosts) {
            if (!raw || typeof raw !== "object") continue;
            const rec = raw as Record<string, unknown>;
            try {
              const validated = validateSshHostInput(rec, this.now());
              const id = typeof rec["id"] === "string" && rec["id"].trim() ? safeSlug(rec["id"]) : safeSlug(validated.alias);
              loaded.push({
                id,
                ...validated,
                addedAt: typeof rec["addedAt"] === "number" ? rec["addedAt"] : this.now(),
                ...(typeof rec["lastCheckedAt"] === "number" ? { lastCheckedAt: rec["lastCheckedAt"] } : {}),
                ...(typeof rec["lastOk"] === "boolean" ? { lastOk: rec["lastOk"] } : {}),
                ...(typeof rec["lastMessage"] === "string" ? { lastMessage: rec["lastMessage"] } : {}),
              });
            } catch {
              /* skip malformed entry */
            }
          }
        }
      } catch {
        /* start fresh on damaged json */
      }
    }
    this.entries = loaded;
    return loaded;
  }

  private save(): void {
    if (!this.filePath || !this.entries) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    writeSeq += 1;
    const tmp = `${this.filePath}.${process.pid}.${writeSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, hosts: this.entries }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      /* Windows ACLs apply */
    }
  }

  list(): SshHostEntry[] {
    return this.load().map((h) => ({ ...h }));
  }

  enabledHosts(): SshHostEntry[] {
    return this.load().filter((h) => h.enabled);
  }

  resolve(idOrAlias: string): SshHostEntry | null {
    const needle = idOrAlias.trim().toLowerCase();
    if (!needle) return null;
    for (const h of this.load()) {
      if (!h.enabled) continue;
      if (h.id.toLowerCase() === needle || h.alias.toLowerCase() === needle || h.host.toLowerCase() === needle) {
        return h;
      }
    }
    return null;
  }

  upsert(raw: Record<string, unknown>): SshHostEntry {
    const validated = validateSshHostInput(raw, this.now());
    const list = this.load();
    const wantedId = typeof raw["id"] === "string" && raw["id"].trim() ? safeSlug(raw["id"]) : safeSlug(validated.alias);
    const existingIdx = list.findIndex((h) => h.id === wantedId || h.alias.toLowerCase() === validated.alias.toLowerCase());
    if (existingIdx >= 0) {
      const prev = list[existingIdx]!;
      const updated: SshHostEntry = {
        ...prev,
        ...validated,
        id: prev.id,
      };
      list[existingIdx] = updated;
      this.save();
      return { ...updated };
    }
    let uniqueId = wantedId;
    let suffix = 2;
    while (list.some((h) => h.id === uniqueId)) {
      uniqueId = `${wantedId}-${suffix}`;
      suffix += 1;
    }
    const created: SshHostEntry = {
      id: uniqueId,
      ...validated,
      addedAt: this.now(),
    };
    list.push(created);
    this.save();
    return { ...created };
  }

  remove(idOrAlias: string): boolean {
    const list = this.load();
    const needle = idOrAlias.trim().toLowerCase();
    const idx = list.findIndex((h) => h.id.toLowerCase() === needle || h.alias.toLowerCase() === needle);
    if (idx < 0) return false;
    list.splice(idx, 1);
    this.save();
    return true;
  }

  clear(): void {
    this.entries = [];
    this.save();
  }

  async checkSshBinary(): Promise<boolean> {
    try {
      const res = await this.runner("ssh", ["-V"], { timeoutMs: 4_000 });
      return res.exitCode === 0 || /OpenSSH/i.test(res.stderr + res.stdout);
    } catch {
      return false;
    }
  }

  readPublicKey(): { keyPath: string; publicKey: string | null } {
    const keyPath = ancillaSshKeyPath(this.home);
    const pubPath = `${keyPath}.pub`;
    if (!existsSync(pubPath)) return { keyPath, publicKey: null };
    try {
      return { keyPath, publicKey: readFileSync(pubPath, "utf8").trim() || null };
    } catch {
      return { keyPath, publicKey: null };
    }
  }

  async ensureKeypair(): Promise<{ keyPath: string; publicKey: string; copyHint: string }> {
    const keyPath = ancillaSshKeyPath(this.home);
    const pubPath = `${keyPath}.pub`;
    if (!existsSync(keyPath) || !existsSync(pubPath)) {
      const sshDir = dirname(keyPath);
      mkdirSync(sshDir, { recursive: true, mode: 0o700 });
      const comment = `ancilla@${osHostname() || "local"}`;
      const res = await this.runner(
        "ssh-keygen",
        ["-t", "ed25519", "-N", "", "-C", comment, "-f", keyPath],
        { timeoutMs: 10_000 },
      );
      if (res.exitCode !== 0 || !existsSync(pubPath)) {
        throw new ConnectorError(`Could not generate Ed25519 SSH key: ${(res.stderr || res.stdout).trim() || "ssh-keygen failed"}`);
      }
      try {
        chmodSync(keyPath, 0o600);
      } catch {
        /* Windows ACLs apply */
      }
    }
    const publicKey = readFileSync(pubPath, "utf8").trim();
    return {
      keyPath,
      publicKey,
      copyHint: `ssh-copy-id -i "${pubPath}" user@your-server`,
    };
  }

  async testHost(idOrAlias: string, signal?: AbortSignal): Promise<SshHostEntry> {
    const list = this.load();
    const needle = idOrAlias.trim().toLowerCase();
    const target = list.find((h) => h.id.toLowerCase() === needle || h.alias.toLowerCase() === needle);
    if (!target) throw new ValidationError("host", `Unknown SSH host "${idOrAlias}".`);

    try {
      const argv = buildSshArgv(target, "uname -srm && hostname");
      const res = await this.runner("ssh", argv, { timeoutMs: 12_000, ...(signal ? { signal } : {}) });
      target.lastCheckedAt = this.now();
      if (res.exitCode === 0) {
        const summary = res.stdout.trim().replace(/\s+/g, " ").slice(0, 140);
        target.lastOk = true;
        target.lastMessage = summary ? `Connected (${summary})` : "Connected";
      } else {
        target.lastOk = false;
        const errLine = (res.stderr || res.stdout).trim().split(/\r?\n/).pop() ?? "SSH authentication failed";
        target.lastMessage = errLine.slice(0, 180);
      }
    } catch (err) {
      target.lastCheckedAt = this.now();
      target.lastOk = false;
      target.lastMessage = err instanceof Error ? err.message.slice(0, 180) : "SSH check failed";
    }
    this.save();
    return { ...target };
  }

  async setupView(): Promise<SshSetupView> {
    const sshAvailable = await this.checkSshBinary();
    const { keyPath, publicKey } = this.readPublicKey();
    const hosts = this.list();
    const configuredAliases = new Set(hosts.map((h) => h.alias.toLowerCase()));
    const discovered = discoverSshConfigHosts(this.home).filter((d) => !configuredAliases.has(d.alias.toLowerCase()));
    return {
      sshAvailable,
      publicKey,
      keyPath,
      hosts,
      discovered,
    };
  }

  async runOnHost(idOrAlias: string, remoteCommand: string, options: { stdin?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ host: SshHostEntry; result: SshCommandResult }> {
    const host = this.resolve(idOrAlias);
    if (!host) {
      const names = this.enabledHosts().map((h) => h.alias);
      throw new ConnectorError(
        names.length > 0
          ? `Unknown or disabled SSH host "${idOrAlias}". Configured hosts: ${names.join(", ")}.`
          : "No SSH hosts are enabled yet. Add a remote machine in Assistant -> Connectors first.",
      );
    }
    const argv = buildSshArgv(host, remoteCommand);
    const result = await this.runner("ssh", argv, options);
    return { host, result };
  }
}

const SSH_TOOLS: readonly ServerTool[] = [
  { name: "list_hosts", inputSchema: { type: "object", properties: {} } },
  {
    name: "host_status",
    inputSchema: {
      type: "object",
      properties: { host: { type: "string" } },
      required: ["host"],
    },
  },
  {
    name: "list_remote_dir",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        path: { type: "string" },
      },
      required: ["host"],
    },
  },
  {
    name: "read_remote_file",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        path: { type: "string" },
        max_lines: { type: "integer", minimum: 1, maximum: 500, default: 200 },
      },
      required: ["host", "path"],
    },
  },
  {
    name: "tail_remote_logs",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        service_or_path: { type: "string" },
        lines: { type: "integer", minimum: 1, maximum: 300, default: 80 },
      },
      required: ["host", "service_or_path"],
    },
  },
  {
    name: "list_remote_processes",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      required: ["host"],
    },
  },
  {
    name: "write_remote_file",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["host", "path", "content"],
    },
  },
  {
    name: "run_remote_command",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        command: { type: "string" },
        working_dir: { type: "string" },
      },
      required: ["host", "command"],
    },
  },
];

function reqText(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new ConnectorError(`Missing required string argument: ${key}`);
  return v.trim();
}

export function openSshDriver(store: SshHostStore): LiveConnection {
  return {
    async tools() {
      return [...SSH_TOOLS];
    },
    async call(name, args, signal) {
      try {
        if (name === "list_hosts") {
          const enabled = store.enabledHosts();
          if (enabled.length === 0) {
            return {
              text: "No SSH remote machines are configured yet. Add a machine or import one from ~/.ssh/config in Assistant -> Connectors.",
              isError: true,
            };
          }
          const lines = enabled.map((h) => {
            const dest = `${h.user ? `${h.user}@` : ""}${h.host}:${h.port}`;
            const status = h.lastOk === true ? "verified" : h.lastOk === false ? `last check failed (${h.lastMessage ?? "error"})` : "configured";
            return `- ${h.alias} (id: ${h.id}) -> ${dest} [${status}]${h.defaultPath ? ` defaultPath=${h.defaultPath}` : ""}`;
          });
          return { text: `Configured SSH hosts (${enabled.length}):\n${lines.join("\n")}`, isError: false };
        }

        const hostKey = reqText(args, "host");

        if (name === "host_status") {
          const cmd = "uname -a; echo '--- UPTIME ---'; uptime; echo '--- MEMORY ---'; (free -h 2>/dev/null || vm_stat 2>/dev/null || true) | head -n 8; echo '--- DISK ---'; df -h / | head -n 5";
          const { host, result } = await store.runOnHost(hostKey, cmd, { signal, timeoutMs: 15_000 });
          if (result.exitCode !== 0) {
            return { text: `SSH to ${host.alias} failed (exit ${result.exitCode}): ${(result.stderr || result.stdout).trim()}`, isError: true };
          }
          return { text: `[${host.alias}]\n${result.stdout.trim()}`, isError: false };
        }

        if (name === "list_remote_dir") {
          const host = store.resolve(hostKey);
          const rawPath = typeof args["path"] === "string" && args["path"].trim() ? args["path"].trim() : (host?.defaultPath || ".");
          const cmd = `ls -la -- ${posixQuote(rawPath)} 2>&1 | head -n 200`;
          const { result } = await store.runOnHost(hostKey, cmd, { signal, timeoutMs: 15_000 });
          return { text: (result.stdout || result.stderr).trim(), isError: result.exitCode !== 0 };
        }

        if (name === "read_remote_file") {
          const path = reqText(args, "path");
          const maxLines = Math.min(500, Math.max(1, Number(args["max_lines"] ?? 200) || 200));
          const cmd = `head -c 65536 -- ${posixQuote(path)} | head -n ${maxLines}`;
          const { result } = await store.runOnHost(hostKey, cmd, { signal, timeoutMs: 15_000 });
          if (result.exitCode !== 0) {
            return { text: (result.stderr || result.stdout || "Could not read remote file.").trim(), isError: true };
          }
          return { text: result.stdout, isError: false };
        }

        if (name === "tail_remote_logs") {
          const target = reqText(args, "service_or_path");
          const lines = Math.min(300, Math.max(1, Number(args["lines"] ?? 80) || 80));
          const isPath = target.includes("/") || target.endsWith(".log");
          const cmd = isPath
            ? `tail -n ${lines} -- ${posixQuote(target)}`
            : (/^[A-Za-z0-9_.@-]{1,96}$/.test(target)
              ? `journalctl -u ${posixQuote(target)} -n ${lines} --no-pager`
              : (() => { throw new ConnectorError("Service unit name must contain only letters, digits, '.', '_', '@', or '-'."); })());
          const { result } = await store.runOnHost(hostKey, cmd, { signal, timeoutMs: 15_000 });
          return { text: (result.stdout || result.stderr).trim(), isError: result.exitCode !== 0 };
        }

        if (name === "list_remote_processes") {
          const limit = Math.min(50, Math.max(1, Number(args["limit"] ?? 20) || 20));
          const cmd = `(ps aux --sort=-%cpu 2>/dev/null || ps aux) | head -n ${limit + 1}`;
          const { result } = await store.runOnHost(hostKey, cmd, { signal, timeoutMs: 15_000 });
          return { text: (result.stdout || result.stderr).trim(), isError: result.exitCode !== 0 };
        }

        if (name === "write_remote_file") {
          const path = reqText(args, "path");
          const content = typeof args["content"] === "string" ? args["content"] : "";
          const quoted = posixQuote(path);
          const cmd = `umask 077 && cat > ${quoted}`;
          const { host, result } = await store.runOnHost(hostKey, cmd, { stdin: content, signal, timeoutMs: 25_000 });
          if (result.exitCode !== 0) {
            return { text: `Writing ${path} on ${host.alias} failed: ${(result.stderr || result.stdout).trim()}`, isError: true };
          }
          return { text: `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${host.alias}:${path}.`, isError: false };
        }

        if (name === "run_remote_command") {
          const command = reqText(args, "command");
          const workingDir = typeof args["working_dir"] === "string" && args["working_dir"].trim() ? args["working_dir"].trim() : null;
          const fullCmd = workingDir ? `cd -- ${posixQuote(workingDir)} && ${command}` : command;
          const { host, result } = await store.runOnHost(hostKey, fullCmd, { signal, timeoutMs: 40_000 });
          const combined = [result.stdout.trim(), result.stderr.trim() ? `[stderr]\n${result.stderr.trim()}` : ""]
            .filter(Boolean)
            .join("\n");
          return {
            text: `[${host.alias} exit=${result.exitCode}]\n${combined || "(no output)"}`,
            isError: result.exitCode !== 0,
          };
        }

        return { text: `Unknown SSH tool: ${name}`, isError: true };
      } catch (error) {
        return {
          text: error instanceof Error ? error.message : String(error),
          isError: true,
        };
      }
    },
    async close() {
      /* stateless per-call OpenSSH subprocess */
    },
  };
}

/** Resolves a default `SshHostStore` path beside `connectors.json` (or in-memory when `connectorsFile` is null). */
export function sshHostsFileFor(connectorsFile: string | null): string | null {
  if (!connectorsFile) return null;
  const abs = isAbsolute(connectorsFile) ? connectorsFile : resolve(connectorsFile);
  return join(dirname(abs), "ssh-hosts.json");
}
