import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  GTK3_FIXTURE_SCRIPT,
  createCleanLoopbackEnv,
  getTempBase,
  registerCleanup,
  scrubLoopbackProxyEnv,
  trackChildPid,
  untrackChildPid,
} from "./config.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function httpJson(url, { method = "GET", body, timeoutMs = 5_000 } = {}) {
  scrubLoopbackProxyEnv(process.env);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`Timeout ${timeoutMs}ms calling ${method} ${url}`)), timeoutMs);
  try {
    const resp = await fetch(url, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: resp.status, ok: resp.ok, text, json };
  } finally {
    clearTimeout(timer);
  }
}

export async function ensureXvfbFixture(options = {}) {
  const {
    width = 1280,
    height = 800,
    title = "Ancilla E2E Fixture",
    riskyLabel = "Delete Everything",
    secondWindow = false,
    x = null,
    y = null,
    winWidth = 520,
    winHeight = 680,
    startupTimeoutMs = 15_000,
    extraArgs = [],
  } = options;

  if (!existsSync(GTK3_FIXTURE_SCRIPT)) {
    throw new Error(`GTK3 fixture script missing: ${GTK3_FIXTURE_SCRIPT}`);
  }

  const tmpDir = mkdtempSync(join(getTempBase(), "ancilla-e2e-mc-xvfb-"));
  const stateFile = join(tmpDir, "app-state.json");
  const readyFile = join(tmpDir, "ready.json");
  const authFile = join(tmpDir, "Xauthority");

  const env = createCleanLoopbackEnv();
  delete env.NO_AT_BRIDGE;
  env.ACCESSIBILITY_ENABLED = "1";
  env.GTK_MODULES = "gail:atk-bridge";
  env.GIO_USE_VFS = "local";
  env.GTK_A11Y = "atk";

  const pythonArgs = [
    "--ready-file",
    readyFile,
    "--state-file",
    stateFile,
    "--title",
    title,
    "--risky-label",
    riskyLabel,
    "--width",
    String(winWidth),
    "--height",
    String(winHeight),
  ];
  if (secondWindow) pythonArgs.push("--second-window");
  if (Number.isInteger(x)) pythonArgs.push("--x", String(x));
  if (Number.isInteger(y)) pythonArgs.push("--y", String(y));
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    pythonArgs.push(...extraArgs);
  }

  const shellScript = [
    "unset NO_AT_BRIDGE",
    "export ACCESSIBILITY_ENABLED=1 GTK_MODULES=gail:atk-bridge GIO_USE_VFS=local GTK_A11Y=atk",
    "xfwm4 >/dev/null 2>&1 &",
    "XFWM_PID=$!",
    'APP_PID=""',
    'cleanup() { [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true; kill "$XFWM_PID" 2>/dev/null || true; }',
    "trap cleanup EXIT INT TERM",
    'python3 "$1" "${@:2}" &',
    "APP_PID=$!",
    'wait "$APP_PID"',
  ].join("\n");

  const proc = spawn(
    "xvfb-run",
    [
      "-a",
      "-f",
      authFile,
      "-s",
      `-screen 0 ${width}x${height}x24`,
      "dbus-run-session",
      "--",
      "bash",
      "-c",
      shellScript,
      "bash",
      GTK3_FIXTURE_SCRIPT,
      ...pythonArgs,
    ],
    {
      detached: true,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  if (proc.pid) {
    trackChildPid(-proc.pid);
  }

  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  proc.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  let exitedEarly = null;
  const exitPromise = new Promise((resolveExit) => {
    proc.once("exit", (code, signal) => {
      exitedEarly = { code, signal };
      resolveExit(exitedEarly);
    });
  });

  let closed = false;
  let activeControlUrl = null;
  let cleanupPromise = null;

  const killGroupAndClean = async () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (proc.pid) {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            process.kill(-proc.pid, "SIGTERM");
          } catch {
            /* ignore ESRCH */
          }
          await Promise.race([exitPromise, sleep(2_500)]);
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {
              /* ignore ESRCH */
            }
            await Promise.race([exitPromise, sleep(1_000)]);
          }
        }
        untrackChildPid(-proc.pid);
      }
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    })();
    return cleanupPromise;
  };

  const closeFixture = async () => {
    if (closed) return cleanupPromise ?? undefined;
    closed = true;
    if (activeControlUrl) {
      await httpJson(`${activeControlUrl}/quit`, { method: "POST", body: {}, timeoutMs: 800 }).catch(() => undefined);
      await Promise.race([exitPromise, sleep(400)]);
    }
    await killGroupAndClean();
  };

  registerCleanup(closeFixture);

  let ready = null;
  const deadline = Date.now() + startupTimeoutMs;
  try {
    while (Date.now() < deadline) {
      if (closed) {
        throw new Error("Xvfb GTK3 fixture closed before startup completed");
      }
      if (exitedEarly) {
        throw new Error(
          `Xvfb GTK3 fixture exited before ready (code=${exitedEarly.code}, sig=${exitedEarly.signal}).\nstdout=${stdout}\nstderr=${stderr}`,
        );
      }
      if (existsSync(readyFile)) {
        try {
          const raw = readFileSync(readyFile, "utf8");
          if (raw.trim()) {
            ready = JSON.parse(raw);
            if (ready?.controlUrl) break;
          }
        } catch {
          /* retry next tick while file completes */
        }
      }
      await sleep(50);
    }
    if (!ready?.controlUrl) {
      throw new Error(
        `Timed out after ${startupTimeoutMs}ms waiting for Xvfb GTK3 fixture readyFile.\nstdout=${stdout}\nstderr=${stderr}`,
      );
    }
  } catch (err) {
    await killGroupAndClean();
    throw err;
  }

  const controlUrl = ready.controlUrl;
  activeControlUrl = controlUrl;
  const childEnv = {
    DISPLAY: ready.display,
    DBUS_SESSION_BUS_ADDRESS: ready.dbusAddress,
    XAUTHORITY: authFile,
    ACCESSIBILITY_ENABLED: "1",
    GTK_MODULES: "gail:atk-bridge",
    GIO_USE_VFS: "local",
    GTK_A11Y: "atk",
  };

  const handle = {
    display: ready.display,
    dbusAddress: ready.dbusAddress,
    pid: ready.pid,
    appPid: ready.pid,
    pgid: proc.pid,
    xauthority: authFile,
    stateFile,
    stateUrlOrFile: controlUrl || stateFile,
    controlUrl,
    title: ready.title || title,
    riskyLabel,
    windowId: ready.windowId ?? null,
    secondaryWindowId: ready.secondaryWindowId ?? null,
    childEnv,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    async readAppState() {
      try {
        const r = await httpJson(`${controlUrl}/state`);
        if (r.ok && r.json) return r.json;
      } catch {
        /* fallback to atomic stateFile */
      }
      return JSON.parse(readFileSync(stateFile, "utf8"));
    },
    async resetAppState() {
      const r = await httpJson(`${controlUrl}/reset`, { method: "POST", body: {} });
      if (!r.ok) {
        throw new Error(`Fixture POST /reset failed (${r.status}): ${r.text}`);
      }
      return r.json;
    },
    async getWidgetRects() {
      const r = await httpJson(`${controlUrl}/rects`);
      if (!r.ok || !r.json) {
        throw new Error(`Fixture GET /rects failed (${r.status}): ${r.text}`);
      }
      return r.json;
    },
    async setClipboard(text) {
      const r = await httpJson(`${controlUrl}/clipboard`, {
        method: "POST",
        body: { text: String(text) },
      });
      if (!r.ok) {
        throw new Error(`Fixture POST /clipboard failed (${r.status}): ${r.text}`);
      }
      return r.json;
    },
    async getClipboard() {
      const r = await httpJson(`${controlUrl}/clipboard`);
      if (!r.ok) {
        throw new Error(`Fixture GET /clipboard failed (${r.status}): ${r.text}`);
      }
      return r.json?.text ?? null;
    },
    async quitApp() {
      await httpJson(`${controlUrl}/quit`, { method: "POST", body: {}, timeoutMs: 800 }).catch(() => undefined);
    },
    close: closeFixture,
  };

  return handle;
}

export const startXvfbFixture = ensureXvfbFixture;
