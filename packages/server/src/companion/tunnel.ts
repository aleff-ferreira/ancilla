import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { normalizeAllowHost } from "../admission.js";

const execFileAsync = promisify(execFile);

export type TunnelMode = "off" | "cloudflared" | "tailscale" | "external";
export type TunnelStatus = "inactive" | "running" | "error";

export interface TunnelSnapshot {
  mode: TunnelMode;
  remoteUrl?: string;
  tunnelStatus: TunnelStatus;
  error?: string;
}

export type TunnelExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

export interface TunnelAdapterOptions {
  log: (line: string) => void;
  onRemoteHostChanged: (prevHost: string | null, nextHost: string | null) => void;
  exec?: TunnelExecFn;
}

export interface TailscaleServeRoute {
  port: number;
  proxyTarget: string;
  url: string;
}

function normalizeProxyTarget(target: string): string {
  return target.trim().replace(/\/+$/, "").toLowerCase();
}

export function tailscaleUrlForPort(dnsName: string, port: number): string {
  const host = dnsName.trim().replace(/\.$/, "");
  return port === 443 ? `https://${host}` : `https://${host}:${port}`;
}

export function matchesLocalServeTarget(proxyTarget: string, localPort: number): boolean {
  const norm = normalizeProxyTarget(proxyTarget);
  return (
    norm === `http://127.0.0.1:${localPort}` ||
    norm === `http://localhost:${localPort}` ||
    norm === `http://[::1]:${localPort}`
  );
}

export function parseTailscaleServeStatus(
  jsonText: string,
  fallbackDnsName?: string,
): { routes: TailscaleServeRoute[]; occupiedPorts: Set<number> } {
  const routes: TailscaleServeRoute[] = [];
  const occupiedPorts = new Set<number>();
  const trimmed = jsonText.trim();
  if (!trimmed) {
    return { routes, occupiedPorts };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { routes, occupiedPorts };
  }
  if (!parsed || typeof parsed !== "object") {
    return { routes, occupiedPorts };
  }
  const rec = parsed as {
    TCP?: Record<string, unknown>;
    Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown }> }>;
  };

  if (rec.TCP && typeof rec.TCP === "object") {
    for (const rawPort of Object.keys(rec.TCP)) {
      if (/^\d+$/.test(rawPort)) {
        const port = Number(rawPort);
        if (port >= 1 && port <= 65535) occupiedPorts.add(port);
      }
    }
  }

  if (rec.Web && typeof rec.Web === "object") {
    for (const [hostPort, entry] of Object.entries(rec.Web)) {
      const m = /^([^:]+):(\d+)$/.exec(hostPort);
      const port = m ? Number(m[2]) : 443;
      const host = (m ? m[1] : hostPort) || fallbackDnsName || "";
      if (port >= 1 && port <= 65535) {
        occupiedPorts.add(port);
      }
      const handlers = entry?.Handlers;
      if (!handlers || typeof handlers !== "object") continue;
      let proxy: string | undefined;
      const rootProxy = handlers["/"]?.Proxy;
      if (typeof rootProxy === "string" && rootProxy.trim()) {
        proxy = rootProxy.trim();
      } else {
        for (const h of Object.values(handlers)) {
          if (typeof h?.Proxy === "string" && h.Proxy.trim()) {
            proxy = h.Proxy.trim();
            break;
          }
        }
      }
      if (proxy && host) {
        routes.push({
          port,
          proxyTarget: proxy,
          url: tailscaleUrlForPort(host, port),
        });
      }
    }
  }

  return { routes, occupiedPorts };
}

function extractHost(url: string | undefined): string | null {
  if (!url) return null;
  return normalizeAllowHost(url);
}

export function extractTryCloudflareUrl(text: string): string | null {
  for (const match of text.matchAll(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com/gi)) {
    const subdomain = match[1]?.toLowerCase() ?? "";
    if (!subdomain || subdomain === "api") continue;
    return match[0].toLowerCase();
  }
  return null;
}

/**
 * Starts the tunnel binary. Node refuses to run a Windows batch file without a shell, so a `.cmd` or `.bat`
 * shim (a package manager's wrapper around cloudflared, for one) goes through `cmd.exe`; the arguments are
 * fixed and built from a port number, never from user text, so nothing reaches the shell that was not ours.
 */
function spawnTunnelBinary(bin: string, args: string[]): ChildProcess {
  const options = { stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], windowsHide: true };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    return spawn(`"${bin}"`, args, { ...options, shell: true });
  }
  return spawn(bin, args, options);
}

function findCloudflaredBinary(): string | null {
  const candidates = [
    process.env["ANCILLA_CLOUDFLARED_PATH"],
    process.platform === "win32" ? "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe" : undefined,
    process.platform === "win32" ? "C:\\Program Files\\cloudflared\\cloudflared.exe" : undefined,
    "cloudflared",
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    if (cand === "cloudflared") return cand;
    if (existsSync(cand)) return cand;
  }
  return null;
}

export function findTailscaleBinary(): string | null {
  const candidates = [
    process.env["ANCILLA_TAILSCALE_PATH"],
    process.platform === "win32" ? "C:\\Program Files\\Tailscale\\tailscale.exe" : undefined,
    "tailscale",
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    if (cand === "tailscale") return cand;
    if (existsSync(cand)) return cand;
  }
  return null;
}

export class CompanionTunnelAdapter {
  private mode: TunnelMode = "off";
  private status: TunnelStatus = "inactive";
  private remoteUrl: string | undefined;
  private registeredHost: string | null = null;
  private errorMessage: string | undefined;
  private child: ChildProcess | null = null;
  private managedTailscalePort: number | null = null;
  private managedTailscaleBin: string | null = null;
  private closing = false;
  private readonly exec: TunnelExecFn;

  constructor(private readonly opts: TunnelAdapterOptions) {
    this.exec = opts.exec ?? ((file, args, options) => execFileAsync(file, args, options));
  }

  snapshot(): TunnelSnapshot {
    return {
      mode: this.mode,
      ...(this.remoteUrl ? { remoteUrl: this.remoteUrl } : {}),
      tunnelStatus: this.status,
      ...(this.errorMessage ? { error: this.errorMessage } : {}),
    };
  }

  private setRemoteUrl(nextUrl: string | undefined): void {
    const prevHost = this.registeredHost;
    const nextHost = extractHost(nextUrl);
    this.remoteUrl = nextUrl;
    this.registeredHost = nextHost;
    if (prevHost !== nextHost) {
      this.opts.onRemoteHostChanged(prevHost, nextHost);
    }
  }

  private pickTailscalePort(
    localPort: number,
    requestedPort: number | undefined,
    serveState: { routes: TailscaleServeRoute[]; occupiedPorts: Set<number> },
  ): { port?: number; reused?: boolean; error?: string } {
    if (requestedPort !== undefined) {
      if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
        return { error: "Tailscale Serve port must be an integer between 1 and 65535." };
      }
      const existingOnPort = serveState.routes.find((r) => r.port === requestedPort);
      if (existingOnPort && matchesLocalServeTarget(existingOnPort.proxyTarget, localPort)) {
        return { port: requestedPort, reused: true };
      }
      if (serveState.occupiedPorts.has(requestedPort)) {
        const owner = existingOnPort ? ` (${existingOnPort.proxyTarget})` : "";
        return { error: `Tailscale Serve port ${requestedPort} is already in use${owner}.` };
      }
      return { port: requestedPort, reused: false };
    }

    const existingForLocal = serveState.routes.find((r) => matchesLocalServeTarget(r.proxyTarget, localPort));
    if (existingForLocal) {
      return { port: existingForLocal.port, reused: true };
    }

    const candidates = [443, localPort];
    for (let port = 8787; port <= 8799; port++) {
      candidates.push(port);
    }
    for (const candidate of candidates) {
      if (candidate >= 1 && candidate <= 65535 && !serveState.occupiedPorts.has(candidate)) {
        return { port: candidate, reused: false };
      }
    }
    return { error: "No free Tailscale Serve HTTPS port is available." };
  }

  async start(opts: {
    mode: TunnelMode;
    localPort: number;
    remoteUrl?: string;
    tailscalePort?: number;
    startupTimeoutMs?: number;
  }): Promise<TunnelSnapshot> {
    await this.stop();
    this.closing = false;
    this.mode = opts.mode;
    this.errorMessage = undefined;

    if (opts.mode === "off") {
      this.status = "inactive";
      this.setRemoteUrl(undefined);
      return this.snapshot();
    }

    if (opts.mode === "external") {
      const clean = opts.remoteUrl?.trim();
      if (!clean || !clean.startsWith("https://")) {
        this.status = "error";
        this.errorMessage = "External tunnel requires an https:// remoteUrl.";
        this.setRemoteUrl(undefined);
        return this.snapshot();
      }
      this.status = "running";
      this.setRemoteUrl(clean.replace(/\/+$/, ""));
      return this.snapshot();
    }

    if (opts.mode === "tailscale") {
      const bin = findTailscaleBinary();
      if (!bin) {
        this.status = "error";
        this.errorMessage = "tailscale binary not found.";
        this.setRemoteUrl(undefined);
        return this.snapshot();
      }
      try {
        const { stdout } = await this.exec(bin, ["status", "--json"], { timeout: 3000, windowsHide: true });
        const parsed = JSON.parse(stdout) as { BackendState?: string; Self?: { DNSName?: string } };
        const dnsName = parsed.Self?.DNSName?.replace(/\.$/, "");
        if (parsed.BackendState !== "Running" || !dnsName) {
          this.status = "error";
          this.errorMessage = `Tailscale backend state is ${parsed.BackendState ?? "unknown"}.`;
          this.setRemoteUrl(undefined);
          return this.snapshot();
        }

        let serveStdout = "";
        try {
          const serveOut = await this.exec(bin, ["serve", "status", "--json"], { timeout: 3000, windowsHide: true });
          serveStdout = serveOut.stdout;
        } catch {
          serveStdout = "";
        }
        const serveState = parseTailscaleServeStatus(serveStdout, dnsName);
        const choice = this.pickTailscalePort(opts.localPort, opts.tailscalePort, serveState);
        if (!choice.port) {
          this.status = "error";
          this.errorMessage = choice.error ?? "Unable to select Tailscale Serve port.";
          this.setRemoteUrl(undefined);
          return this.snapshot();
        }

        if (!choice.reused) {
          await this.exec(
            bin,
            ["serve", "--bg", "--yes", `--https=${choice.port}`, `http://127.0.0.1:${opts.localPort}`],
            { timeout: 8000, windowsHide: true },
          );
          this.managedTailscalePort = choice.port;
          this.managedTailscaleBin = bin;
        } else {
          this.managedTailscalePort = null;
          this.managedTailscaleBin = null;
        }

        const url = tailscaleUrlForPort(dnsName, choice.port);
        this.status = "running";
        this.setRemoteUrl(url);
        this.opts.log(
          choice.reused
            ? `companion Tailscale Serve reusing ${url} -> http://127.0.0.1:${opts.localPort}`
            : `companion Tailscale Serve running at ${url} -> http://127.0.0.1:${opts.localPort}`,
        );
        return this.snapshot();
      } catch (err) {
        this.managedTailscalePort = null;
        this.managedTailscaleBin = null;
        this.status = "error";
        this.errorMessage = err instanceof Error ? err.message : String(err);
        this.setRemoteUrl(undefined);
        return this.snapshot();
      }
    }

    // mode === "cloudflared"
    const bin = findCloudflaredBinary();
    if (!bin) {
      this.status = "error";
      this.errorMessage = "cloudflared binary not found.";
      this.setRemoteUrl(undefined);
      return this.snapshot();
    }
    const targetUrl = `http://127.0.0.1:${opts.localPort}`;
    const timeoutMs = opts.startupTimeoutMs ?? 20_000;

    return await new Promise<TunnelSnapshot>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this.snapshot());
      };

      let child: ChildProcess;
      try {
        child = spawnTunnelBinary(bin, ["tunnel", "--url", targetUrl, "--no-autoupdate"]);
      } catch (err) {
        // A binary the OS refuses to start must surface as a tunnel error, not as a rejected start().
        settled = true;
        this.child = null;
        this.status = "error";
        this.errorMessage = err instanceof Error ? err.message : String(err);
        this.setRemoteUrl(undefined);
        resolve(this.snapshot());
        return;
      }
      this.child = child;

      let logBuffer = "";
      const handleChunk = (chunk: Buffer | string): void => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        logBuffer = (logBuffer + text).slice(-16_384);
        const url = extractTryCloudflareUrl(logBuffer);
        if (url && !settled && this.child === child) {
          this.status = "running";
          this.errorMessage = undefined;
          this.setRemoteUrl(url);
          this.opts.log(`companion tunnel running at ${url}`);
          done();
        }
      };

      child.stdout?.on("data", handleChunk);
      child.stderr?.on("data", handleChunk);

      child.on("error", (err) => {
        if (this.child === child) {
          this.child = null;
          this.status = this.closing ? "inactive" : "error";
          this.errorMessage = this.closing ? undefined : err.message;
          this.setRemoteUrl(undefined);
        }
        done();
      });

      child.on("close", (code) => {
        if (this.child === child) {
          this.child = null;
          if (!this.closing) {
            this.status = "error";
            this.errorMessage = this.errorMessage ?? `cloudflared exited with code ${code ?? "null"}`;
            this.setRemoteUrl(undefined);
          }
        }
        done();
      });

      const timer = setTimeout(() => {
        if (!settled && this.child === child) {
          this.closing = true;
          this.child = null;
          this.setRemoteUrl(undefined);
          this.status = "error";
          this.errorMessage = `cloudflared tunnel timed out after ${timeoutMs}ms.`;
          void this.terminateChild(child).then(done);
        }
      }, timeoutMs);
      timer.unref?.();
    });
  }

  async stop(): Promise<void> {
    this.closing = true;
    const child = this.child;
    this.child = null;
    const managedPort = this.managedTailscalePort;
    const managedBin = this.managedTailscaleBin;
    this.managedTailscalePort = null;
    this.managedTailscaleBin = null;
    this.setRemoteUrl(undefined);
    this.status = "inactive";
    this.errorMessage = undefined;
    if (managedPort !== null && managedBin) {
      await this.exec(managedBin, ["serve", `--https=${managedPort}`, "off"], {
        timeout: 5000,
        windowsHide: true,
      }).catch(() => undefined);
    }
    await this.terminateChild(child);
  }

  private async terminateChild(child: ChildProcess | null): Promise<void> {
    if (!child) return;

    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once("close", done);
      child.once("error", done);
      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        done();
      }, 2000);
      killTimer.unref?.();
    });
  }
}
