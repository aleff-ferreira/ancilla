import { execFile, execFileSync, spawn } from "node:child_process";
import dns from "node:dns/promises";
import { existsSync } from "node:fs";
import https from "node:https";
import { promisify } from "node:util";
import { ANDROID_TOOLCHAIN, runWindowsPowerShell, windowsPathToLocal } from "../lib/config.mjs";

const execFileAsync = promisify(execFile);

export function extractTryCloudflareUrl(text) {
  const matches = String(text).matchAll(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com/gi);
  for (const m of matches) {
    if (m[1].toLowerCase() === "api") continue;
    return m[0];
  }
  return null;
}

export async function probeCloudflared() {
  const localPath = windowsPathToLocal(ANDROID_TOOLCHAIN.cloudflaredExe);
  const present = process.platform === "win32"
    ? existsSync(ANDROID_TOOLCHAIN.cloudflaredExe)
    : existsSync(localPath);
  if (!present) {
    return { present: false, version: null, path: ANDROID_TOOLCHAIN.cloudflaredExe };
  }
  try {
    const { stdout } = process.platform === "win32"
      ? await execFileAsync(ANDROID_TOOLCHAIN.cloudflaredExe, ["--version"], { timeout: 10_000 })
      : await runWindowsPowerShell(`& '${ANDROID_TOOLCHAIN.cloudflaredExe}' --version`, 10_000);
    return { present: true, version: stdout.trim(), path: ANDROID_TOOLCHAIN.cloudflaredExe };
  } catch (err) {
    return { present: true, version: null, error: String(err), path: ANDROID_TOOLCHAIN.cloudflaredExe };
  }
}

function getTaskkillExe() {
  if (process.platform === "win32") return "taskkill.exe";
  if (existsSync("/mnt/c/Windows/System32/taskkill.exe")) return "/mnt/c/Windows/System32/taskkill.exe";
  return "taskkill.exe";
}

function killWindowsPidSync(winPid) {
  if (!winPid || !Number.isInteger(winPid) || winPid <= 0) return;
  try {
    execFileSync(getTaskkillExe(), ["/PID", String(winPid), "/T", "/F"], { stdio: "ignore", timeout: 5000 });
  } catch {
    /* already exited */
  }
}

async function killWindowsPidAsync(winPid) {
  if (!winPid || !Number.isInteger(winPid) || winPid <= 0) return;
  try {
    await execFileAsync(getTaskkillExe(), ["/PID", String(winPid), "/T", "/F"], { timeout: 5000 });
  } catch {
    /* already exited */
  }
}

const TRANSIENT_TUNNEL_HTTP_STATUSES = new Set([502, 503, 530]);
const RETRYABLE_TUNNEL_ERROR_CODES = new Set([
  "ENOTFOUND",
  "ENODATA",
  "EAI_AGAIN",
  "ETIMEOUT",
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
]);

async function probeHttpsReachable(urlStr, timeoutMs = 4000) {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        method: "GET",
        hostname: u.hostname,
        port: Number(u.port || 443),
        path: "/api/health",
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode || 0);
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("HTTPS probe timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.end();
  });
}

export async function waitForTunnelReady(urlStr, maxWaitMs = 45_000, deps = {}) {
  const hostname = new URL(urlStr).hostname;
  const deadline = Date.now() + maxWaitMs;
  let defaultResolver = null;
  const resolve4 = deps.resolve4 || ((host) => {
    if (!defaultResolver) {
      defaultResolver = new dns.Resolver();
      defaultResolver.setServers(["1.1.1.1", "8.8.8.8"]);
    }
    return defaultResolver.resolve4(host);
  });
  const lookup = deps.lookup || ((host) => dns.lookup(host));
  const probe = deps.probe || probeHttpsReachable;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const maxDelayMs = deps.maxDelayMs ?? 2000;
  let delayMs = deps.initialDelayMs ?? 500;
  let lastErr = null;
  let cfResolved = false;

  while (Date.now() < deadline) {
    try {
      if (!cfResolved) {
        // Query authoritative/public DNS first so the OS/WSL stub resolver does not negative-cache NXDOMAIN.
        await resolve4(hostname);
        cfResolved = true;
      }
      await lookup(hostname);
      const status = await probe(urlStr, Math.min(5000, Math.max(1000, deadline - Date.now())));
      if ((status >= 200 && status < 300) || status === 401 || status === 403) {
        return;
      }
      if (TRANSIENT_TUNNEL_HTTP_STATUSES.has(status)) {
        lastErr = new Error(`Tunnel edge returned HTTP ${status}`);
      } else {
        throw Object.assign(
          new Error(`Tunnel readiness probe failed with non-transient HTTP ${status}`),
          { nonRetryable: true, status },
        );
      }
    } catch (err) {
      if (err?.nonRetryable) {
        throw err;
      }
      lastErr = err;
      const code = err?.code || err?.cause?.code || "";
      if (!RETRYABLE_TUNNEL_ERROR_CODES.has(code)) {
        throw err;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(delayMs, remaining));
    delayMs = Math.min(maxDelayMs, Math.round(delayMs * 1.4));
  }
  throw lastErr || new Error(`Timed out waiting for DNS/TLS readiness of ${hostname}`);
}

export async function startQuickTunnel(localTargetUrl, timeoutMs = 25_000) {
  const probe = await probeCloudflared();
  if (!probe.present) {
    throw new Error(`cloudflared.exe not found at ${ANDROID_TOOLCHAIN.cloudflaredExe}`);
  }

  let child;
  let winPid = null;

  if (process.platform === "win32") {
    child = spawn(ANDROID_TOOLCHAIN.cloudflaredExe, ["tunnel", "--url", localTargetUrl, "--no-autoupdate"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    winPid = child.pid ?? null;
  } else {
    const psExe = existsSync("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")
      ? "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
      : "powershell.exe";
    const escapedTarget = String(localTargetUrl).replace(/'/g, "''");
    const psScript = `
$id = [Guid]::NewGuid().ToString('N').Substring(0, 10)
$outFile = Join-Path $env:TEMP "ancilla-cf-$id.out"
$errFile = Join-Path $env:TEMP "ancilla-cf-$id.err"
$null = New-Item -ItemType File -Path $outFile -Force
$null = New-Item -ItemType File -Path $errFile -Force
$p = $null
try {
  $p = Start-Process -FilePath '${ANDROID_TOOLCHAIN.cloudflaredExe}' -ArgumentList @('tunnel', '--url', '${escapedTarget}', '--no-autoupdate') -RedirectStandardOutput $outFile -RedirectStandardError $errFile -WindowStyle Hidden -PassThru
  [Console]::Out.WriteLine("ANCILLA_CLOUDFLARED_PID=$($p.Id)")
  [Console]::Out.Flush()
  $outFs = [System.IO.File]::Open($outFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  $errFs = [System.IO.File]::Open($errFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  $outSr = New-Object System.IO.StreamReader($outFs)
  $errSr = New-Object System.IO.StreamReader($errFs)
  try {
    while (-not $p.HasExited) {
      $chunkOut = $outSr.ReadToEnd()
      if ($chunkOut) { [Console]::Out.Write($chunkOut); [Console]::Out.Flush() }
      $chunkErr = $errSr.ReadToEnd()
      if ($chunkErr) { [Console]::Error.Write($chunkErr); [Console]::Error.Flush() }
      Start-Sleep -Milliseconds 100
    }
    $chunkOut = $outSr.ReadToEnd()
    if ($chunkOut) { [Console]::Out.Write($chunkOut); [Console]::Out.Flush() }
    $chunkErr = $errSr.ReadToEnd()
    if ($chunkErr) { [Console]::Error.Write($chunkErr); [Console]::Error.Flush() }
  } finally {
    $outSr.Dispose(); $errSr.Dispose(); $outFs.Dispose(); $errFs.Dispose()
  }
  exit $p.ExitCode
} finally {
  if ($p -and -not $p.HasExited) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
  }
  Remove-Item -LiteralPath $outFile,$errFile -Force -ErrorAction SilentlyContinue
}
`;
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const safeCwd = existsSync("/mnt/c/Windows") ? "/mnt/c/Windows" : undefined;
    child = spawn(psExe, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      cwd: safeCwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  const exitKillHook = () => {
    killWindowsPidSync(winPid);
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  };
  process.once("exit", exitKillHook);

  let logs = "";
  let url;
  try {
    url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        exitKillHook();
        reject(new Error(`Timed out waiting for trycloudflare.com URL after ${timeoutMs}ms. Logs:\n${logs}`));
      }, timeoutMs);

      const onData = (chunk) => {
        const text = chunk.toString("utf8");
        logs += text;
        const pidMatch = /ANCILLA_CLOUDFLARED_PID=(\d+)/.exec(logs);
        if (pidMatch) {
          winPid = Number(pidMatch[1]);
        }
        const found = extractTryCloudflareUrl(logs);
        if (found) {
          clearTimeout(timer);
          resolve(found);
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.once("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`cloudflared exited with code ${code} before returning tunnel URL. Logs:\n${logs}`));
      });
    });

    await waitForTunnelReady(url, 60_000);
  } catch (err) {
    process.off("exit", exitKillHook);
    await killWindowsPidAsync(winPid);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
    throw err;
  }

  return {
    url,
    winPid,
    logs: () => logs,
    async stop() {
      process.off("exit", exitKillHook);
      await killWindowsPidAsync(winPid);
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((r) => child.once("close", r));
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        const ok = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
        if (!ok && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
          await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
        }
      }
    },
  };
}
