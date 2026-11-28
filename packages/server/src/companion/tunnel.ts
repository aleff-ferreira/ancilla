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

export interface TunnelAdapterOptions {
  log: (line: string) => void;
  onRemoteHostChanged: (prevHost: string | null, nextHost: string | null) => void;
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

function findTailscaleBinary(): string | null {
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
  private closing = false;

  constructor(private readonly opts: TunnelAdapterOptions) {}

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

  async start(opts: {
    mode: TunnelMode;
    localPort: number;
    remoteUrl?: string;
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
        const { stdout } = await execFileAsync(bin, ["status", "--json"], { timeout: 3000, windowsHide: true });
        const parsed = JSON.parse(stdout) as { BackendState?: string; Self?: { DNSName?: string } };
        const dnsName = parsed.Self?.DNSName?.replace(/\.$/, "");
        if (parsed.BackendState === "Running" && dnsName) {
          this.status = "running";
          this.setRemoteUrl(`https://${dnsName}`);
          return this.snapshot();
        }
        this.status = "error";
        this.errorMessage = `Tailscale backend state is ${parsed.BackendState ?? "unknown"}.`;
        this.setRemoteUrl(undefined);
        return this.snapshot();
      } catch (err) {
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
    this.setRemoteUrl(undefined);
    this.status = "inactive";
    this.errorMessage = undefined;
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
