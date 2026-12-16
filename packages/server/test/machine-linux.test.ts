import assert from "node:assert/strict";
import { execFile as nodeExecFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  EMBEDDED_LINUX_WORKER_PY,
  LinuxMachineBackend,
  resolveLinuxWorkerPath,
  type WorkerChildLike,
} from "../src/machine/backends/linux.js";
import { createRgba, decodePng, encodePng } from "../src/machine/perception.js";

const execFileAsync = promisify(nodeExecFile);

function findRepoWorkerPath(): string {
  const candidates = [
    join(__dirname, "linux_worker.py"),
    join(__dirname, "../../src/machine/backends/linux_worker.py"),
    join(__dirname, "../../../packages/server/src/machine/backends/linux_worker.py"),
    join(process.cwd(), "packages/server/src/machine/backends/linux_worker.py"),
    join(process.cwd(), "src/machine/backends/linux_worker.py"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`Could not locate src linux_worker.py from ${__dirname}`);
}

function findXvfbBinary(): string | null {
  const candidates = [
    "/usr/bin/Xvfb",
    "/usr/local/bin/Xvfb",
    join(os.homedir(), ".local/lib/nomachine-headless/Xvfb"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function hasBinary(name: string): Promise<boolean> {
  try {
    await execFileAsync("which", [name], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

async function hasPythonGtkAtspi(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    await execFileAsync(
      "python3",
      [
        "-c",
        "import gi; gi.require_version('Gtk', '3.0'); gi.require_version('Atspi', '2.0'); from gi.repository import Gtk, GLib, Atspi; from PIL import Image",
      ],
      { timeout: 3000 },
    );
    return true;
  } catch {
    return false;
  }
}

function pickUnusedDisplay(): string | null {
  for (let n = 100; n <= 129; n += 1) {
    if (!existsSync(`/tmp/.X11-unix/X${n}`) && !existsSync(`/tmp/.X${n}-lock`)) {
      return `:${n}`;
    }
  }
  return null;
}

async function waitForFile(path: string, timeoutMs = 6000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = await fs.readFile(path, "utf8");
      if (text.trim().length > 0) return text;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for file ${path}`);
}

async function waitForCondition(
  fn: () => Promise<boolean>,
  timeoutMs = 6000,
  describeFailure?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  const detail = describeFailure ? `: ${describeFailure()}` : "";
  throw new Error(`Timed out waiting for condition${detail}`);
}

function killTree(child: ChildProcess | null): void {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
}

describe("Linux worker packaging, fallback staging & crash recovery", () => {
  it("keeps EMBEDDED_LINUX_WORKER_PY byte-for-byte identical to linux_worker.py", () => {
    const srcPath = findRepoWorkerPath();
    const diskContent = readFileSync(srcPath, "utf8");
    const normalizedDisk = process.platform === "win32" ? diskContent.replace(/\r\n/g, "\n") : diskContent;
    assert.equal(EMBEDDED_LINUX_WORKER_PY, normalizedDisk);
    assert.ok(!diskContent.includes('"/tmp/ancilla-scrot-'), "scrot must use tempfile.NamedTemporaryFile instead of hardcoded /tmp path");
    assert.ok(diskContent.includes("tempfile.NamedTemporaryFile"));
    assert.ok(!diskContent.includes('"startTime": self._proc_start_time_ms(pid)'), "list_windows must omit startTime when unavailable instead of emitting null");
  });

  it("resolves workerPath precedence and stages embedded fallback with 0o700 dir and 0o600 file permissions", async () => {
    const tmpRoot = await fs.mkdtemp(join(os.tmpdir(), "ancilla-stage-"));
    try {
      const staged = resolveLinuxWorkerPath({
        forceEmbeddedFallback: true,
        runtimeDir: tmpRoot,
      });
      assert.equal(staged.staged, true);
      assert.ok(existsSync(staged.path));
      if (process.platform !== "win32") {
        const dirMode = statSync(dirname(staged.path)).mode & 0o777;
        const fileMode = statSync(staged.path).mode & 0o777;
        assert.equal(dirMode, 0o700);
        assert.equal(fileMode, 0o600);
      }
      assert.equal(readFileSync(staged.path, "utf8"), EMBEDDED_LINUX_WORKER_PY);

      // Explicit workerPath precedence
      const explicit = resolveLinuxWorkerPath({ workerPath: staged.path });
      assert.equal(explicit.staged, false);
      assert.equal(explicit.path, staged.path);

      // Env var ANCILLA_LINUX_WORKER_PATH precedence
      const fromEnv = resolveLinuxWorkerPath({
        env: { ANCILLA_LINUX_WORKER_PATH: staged.path },
      });
      assert.equal(fromEnv.staged, false);
      assert.equal(fromEnv.path, staged.path);

      // Run real python3 worker from staged embedded path
      if (process.platform === "linux") {
        const backend = new LinuxMachineBackend({
          forceEmbeddedFallback: true,
          runtimeDir: tmpRoot,
          env: { DISPLAY: "" },
        });
        try {
          const caps = await backend.getCapabilities();
          assert.equal(caps.displayServer, "x11");
          assert.ok(caps.degradedReasons?.includes("no_display_server"));
          const sys = await backend.getSystemInfo();
          assert.equal(sys.platform, "linux");
          assert.ok(sys.cpuCount >= 1);
          assert.ok(sys.totalMemBytes > 0);
        } finally {
          await backend.dispose();
        }
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("auto-restarts the real Python worker after an unexpected crash", async (t) => {
    if (process.platform !== "linux") {
      t.skip("Linux worker crash-restart test requires Linux");
      return;
    }
    const tmpRoot = await fs.mkdtemp(join(os.tmpdir(), "ancilla-crash-"));
    const backend = new LinuxMachineBackend({
      forceEmbeddedFallback: true,
      runtimeDir: tmpRoot,
      maxBackoffMs: 50,
      env: { DISPLAY: "" },
    });
    try {
      const caps1 = await backend.getCapabilities();
      assert.equal(caps1.displayServer, "x11");

      // Locate and kill the underlying python3 worker child process
      const internalWorker = (backend as unknown as { worker: { pid?: number } | null }).worker;
      assert.ok(internalWorker?.pid);
      process.kill(internalWorker.pid, "SIGKILL");
      await new Promise((r) => setTimeout(r, 150));

      const caps2 = await backend.getCapabilities();
      assert.equal(caps2.displayServer, "x11");
      const newWorker = (backend as unknown as { worker: { pid?: number } | null }).worker;
      assert.ok(newWorker?.pid && newWorker.pid !== internalWorker.pid);
    } finally {
      await backend.dispose();
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("defaults queryAccessibility timeout to 30_000ms while preserving explicit requestTimeoutMs", async (t) => {
    const createStubWorker = (onReq: (req: { id: number; op: string }, emit: (obj: unknown) => void) => void): WorkerChildLike => {
      const child = new EventEmitter() as EventEmitter & WorkerChildLike;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const emit = (obj: unknown) => {
        stdout.write(`${JSON.stringify(obj)}\n`);
      };
      Object.assign(child, {
        pid: 51515,
        stdout,
        stderr,
        exitCode: null,
        stdin: {
          write: (chunk: string) => {
            for (const line of chunk.split("\n")) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const req = JSON.parse(trimmed) as { id: number; op: string };
              if (req.op === "shutdown") {
                emit({ id: req.id, ok: true, result: { shutdown: true } });
                child.exitCode = 0;
                child.emit("exit", 0, null);
              } else {
                onReq(req, emit);
              }
            }
            return true;
          },
          end: () => undefined,
        },
        kill: () => {
          child.exitCode = 0;
          child.emit("exit", 0, null);
          return true;
        },
      });
      setImmediate(() =>
        emit({
          ready: true,
          capabilities: {
            ax: true,
            hid: true,
            screenCapture: true,
            clipboard: true,
            windowManage: true,
            multiDisplay: false,
            displayServer: "x11",
          },
        }),
      );
      return child;
    };

    const recordedTimeouts: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => {
      if (typeof args[1] === "number") {
        recordedTimeouts.push(args[1]);
      }
      return Reflect.apply(origSetTimeout, globalThis, args);
    }) as typeof setTimeout);

    const defaultBackend = new LinuxMachineBackend({
      spawnWorker: () =>
        createStubWorker((req, emit) => {
          if (req.op === "list_windows") {
            emit({ id: req.id, ok: true, result: { windows: [] } });
          } else if (req.op === "query_ax") {
            emit({ id: req.id, ok: true, result: { app: "Desktop", pid: 0, elements: [] } });
          }
        }),
    });
    try {
      await defaultBackend.queryAccessibility({});
      assert.ok(recordedTimeouts.includes(15_000), `Expected 15_000ms for list_windows, got ${JSON.stringify(recordedTimeouts)}`);
      assert.ok(recordedTimeouts.includes(30_000), `Expected 30_000ms for query_ax, got ${JSON.stringify(recordedTimeouts)}`);
    } finally {
      await defaultBackend.dispose();
    }

    const explicitBackend = new LinuxMachineBackend({
      requestTimeoutMs: 120,
      spawnWorker: () =>
        createStubWorker((req, emit) => {
          if (req.op === "list_windows") {
            emit({ id: req.id, ok: true, result: { windows: [] } });
          }
          // Intentionally omit query_ax reply to verify explicit 120ms requestTimeoutMs is honored
        }),
    });
    try {
      await assert.rejects(() => explicitBackend.queryAccessibility({}), /timed out after 120ms/);
    } finally {
      await explicitBackend.dispose();
    }
  });
});

describe("Linux live display & isolated Xvfb integration", () => {
  it("performs non-destructive live DISPLAY=:1 inspection with an isolated temp GTK3 window when available", async (t) => {
    let displayReachable = false;
    try {
      const res = await execFileAsync(
        "python3",
        ["-c", "import gi; gi.require_version('Gdk','3.0'); from gi.repository import Gdk; import sys; sys.exit(0 if Gdk.Display.get_default() else 1)"],
        { env: { ...process.env, DISPLAY: ":1" }, timeout: 3000 },
      );
      displayReachable = res !== undefined;
    } catch {
      displayReachable = false;
    }
    if (!displayReachable) {
      t.skip("DISPLAY=:1 is not reachable in this session");
      return;
    }

    const tmpDir = await fs.mkdtemp(join(os.tmpdir(), "ancilla-live1-"));
    const readyFile = join(tmpDir, "win.ready");
    const appScript = join(tmpDir, "live_win.py");
    await fs.writeFile(
      appScript,
      `import gi, sys
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib
win = Gtk.Window(title='AncillaLiveProbe')
win.set_default_size(240, 140)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
btn = Gtk.Button(label='LiveProbeBtn')
box.pack_start(btn, False, False, 0)
win.add(box)
win.show_all()
GLib.timeout_add(150, lambda: (open(${JSON.stringify(readyFile)}, 'w').write('ready'), False)[1])
Gtk.main()
`,
      "utf8",
    );

    const appChild = spawn("python3", [appScript], {
      env: { ...process.env, DISPLAY: ":1", GIO_USE_VFS: "local" },
      stdio: "ignore",
      detached: true,
    });

    const backend = new LinuxMachineBackend({ env: { ...process.env, DISPLAY: ":1" } });
    try {
      await waitForFile(readyFile, 5000);
      const displays = await backend.listDisplays();
      assert.ok(displays.length >= 1);
      assert.ok(displays[0]!.width > 0 && displays[0]!.height > 0);

      const obs = await backend.observeScreen({
        region: { x: 0, y: 0, width: 120, height: 80 },
        coordSpace: "frame",
        format: "png",
      });
      assert.equal(obs.width, 120);
      assert.equal(obs.height, 80);
      assert.ok(obs.rawRgba && obs.rawRgba.length === 120 * 80 * 4);

      const proc = await backend.inspectProcess(appChild.pid!);
      assert.ok(proc);
      assert.ok(typeof proc.startTime === "number" && proc.startTime > 0);

      const envInfo = await backend.getEnvInfo("DISPLAY");
      assert.equal(envInfo.display, ":1");
      assert.equal(envInfo.variables.DISPLAY, ":1");
    } finally {
      await backend.dispose();
      killTree(appChild);
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("exercises full GUI, AT-SPI password exclusion, XTEST, dragOrigin releaseAll, window manage, and clipboard in isolated Xvfb", async (t) => {
    const xvfbBin = findXvfbBinary();
    const hasDbus = await hasBinary("dbus-run-session");
    const hasGtkAtspi = await hasPythonGtkAtspi();
    const hasXfwm4 = await hasBinary("xfwm4");
    if (!xvfbBin || !hasDbus || !hasGtkAtspi) {
      t.skip("Xvfb, dbus-run-session, or Python GTK3/AT-SPI runtime not available");
      return;
    }

    const display = pickUnusedDisplay();
    if (!display) {
      t.skip("No unused X display available in :100..:129");
      return;
    }
    const displayNum = display.slice(1);
    // Keep XDG_RUNTIME_DIR short (<60 bytes) for UNIX socket path limits
    const xrDir = await fs.mkdtemp(join(os.tmpdir(), "axr-"));
    await fs.chmod(xrDir, 0o700);
    const workDir = await fs.mkdtemp(join(os.tmpdir(), "axv-"));
    const cacheDir = join(workDir, "cache");
    const configDir = join(workDir, "config");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    const readyFile = join(workDir, "session.ready");
    const logFile = join(workDir, "app.log");
    const appPy = join(workDir, "gtk_app.py");
    const harnessSh = join(workDir, "run_session.sh");

    await fs.writeFile(
      appPy,
      `import gi, os, sys
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

log_path = ${JSON.stringify(logFile)}
def log(msg):
    with open(log_path, 'a', encoding='utf-8') as f:
        f.write(msg + '\\n')
        f.flush()

win = Gtk.Window(title='AncillaXvfbTarget')
win.set_default_size(320, 220)
win.move(100, 80)

box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
btn = Gtk.Button(label='ActionBtn')
btn.connect('clicked', lambda _w: log('CLICKED'))
entry = Gtk.Entry()
entry.set_placeholder_text('InputField')
entry.connect('changed', lambda w: log('ENTRY=' + w.get_text()))
pw = Gtk.Entry()
pw.set_visibility(False)
pw.set_text('SuperSecretPassword99')

box.pack_start(btn, False, False, 0)
box.pack_start(entry, False, False, 0)
box.pack_start(pw, False, False, 0)
win.add(box)
win.connect('destroy', Gtk.main_quit)
win.show_all()
GLib.timeout_add(150, lambda: (log('APP_READY'), False)[1])
Gtk.main()
`,
      "utf8",
    );

    const xfwmLine = hasXfwm4 ? `xfwm4 --display="${display}" --daemon >/dev/null 2>&1 || true` : "";
    await fs.writeFile(
      harnessSh,
      `#!/bin/sh
set -e
XVFB_PID=""
APP_PID=""
cleanup() {
  if [ -n "$APP_PID" ]; then kill "$APP_PID" >/dev/null 2>&1 || true; fi
  if [ -n "$XVFB_PID" ]; then kill "$XVFB_PID" >/dev/null 2>&1 || true; fi
  rm -f "/tmp/.X${displayNum}-lock" "/tmp/.X11-unix/X${displayNum}" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
${xvfbBin} "${display}" -screen 0 1024x768x24 -nolisten tcp >/dev/null 2>&1 &
XVFB_PID=$!
i=0
while [ ! -S "/tmp/.X11-unix/X${displayNum}" ] && [ "$i" -lt 40 ]; do
  sleep 0.1
  i=$((i + 1))
done
export DISPLAY="${display}"
${xfwmLine}
dbus-send --session --dest=org.a11y.Bus --type=method_call --print-reply /org/a11y/bus org.freedesktop.DBus.Properties.Set string:org.a11y.Status string:IsEnabled variant:boolean:true >/dev/null 2>&1 || true
AT_ADDR=$(gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus --method org.a11y.Bus.GetAddress 2>/dev/null | sed -n "s/.*'\\([^']*\\)'.*/\\1/p")
python3 "${appPy}" &
APP_PID=$!
printf "DBUS=%s\\nATSPI=%s\\nAPP_PID=%s\\nXVFB_PID=%s\\n" "$DBUS_SESSION_BUS_ADDRESS" "$AT_ADDR" "$APP_PID" "$XVFB_PID" > "${readyFile}"
wait "$APP_PID" || true
`,
      { encoding: "utf8", mode: 0o700 },
    );

    const sessionEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DISPLAY: display,
      HOME: workDir,
      XDG_CACHE_HOME: cacheDir,
      XDG_CONFIG_HOME: configDir,
      XDG_RUNTIME_DIR: xrDir,
      GIO_USE_VFS: "local",
      GSETTINGS_BACKEND: "memory",
      GTK_MODULES: "gail:atk-bridge",
      NO_AT_BRIDGE: "0",
    };
    delete sessionEnv.SESSION_MANAGER;
    delete sessionEnv.DESKTOP_AUTOSTART_ID;
    delete sessionEnv.AT_SPI_BUS_ADDRESS;

    const sessionChild = spawn("dbus-run-session", ["--", "/bin/sh", harnessSh], {
      env: sessionEnv,
      stdio: "ignore",
      detached: true,
    });

    let backend: LinuxMachineBackend | null = null;
    try {
      const infoRaw = await waitForFile(readyFile, 12000);
      await waitForCondition(
        async () => existsSync(logFile) && (await fs.readFile(logFile, "utf8")).includes("APP_READY"),
        8000,
      );

      const kv: Record<string, string> = {};
      for (const line of infoRaw.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1);
      }
      const appPid = Number(kv.APP_PID);
      assert.ok(appPid > 0);

      backend = new LinuxMachineBackend({
        requestTimeoutMs: 30_000,
        startupTimeoutMs: 20_000,
        env: {
          ...process.env,
          HOME: workDir,
          XDG_CACHE_HOME: cacheDir,
          XDG_CONFIG_HOME: configDir,
          DISPLAY: display,
          DBUS_SESSION_BUS_ADDRESS: kv.DBUS,
          ...(kv.ATSPI ? { AT_SPI_BUS_ADDRESS: kv.ATSPI } : {}),
          XDG_RUNTIME_DIR: xrDir,
          GIO_USE_VFS: "local",
          GSETTINGS_BACKEND: "memory",
          NO_AT_BRIDGE: "1",
        },
      });

      const caps = await backend.getCapabilities();
      assert.equal(caps.displayServer, "x11");
      assert.equal(caps.ax, true, `Expected AT-SPI ax=true in isolated Xvfb, got degradedReasons=${JSON.stringify(caps.degradedReasons)}`);
      assert.equal(caps.hid, true);
      assert.equal(caps.screenCapture, true);
      assert.equal(caps.clipboard, true);
      assert.equal(caps.windowManage, true);

      // 1. Displays & Screen Observation
      const displays = await backend.listDisplays();
      assert.equal(displays.length, 1);
      assert.equal(displays[0]!.width, 1024);
      assert.equal(displays[0]!.height, 768);

      const obsPng = await backend.observeScreen({
        region: { x: 50, y: 50, width: 300, height: 200 },
        coordSpace: "frame",
        format: "png",
      });
      assert.equal(obsPng.width, 300);
      assert.equal(obsPng.height, 200);
      assert.ok(obsPng.rawRgba && obsPng.rawRgba.length === 300 * 200 * 4);

      const obsJpg = await backend.observeScreen({ format: "jpeg", quality: 75, maxWidth: 512 });
      assert.equal(obsJpg.mimeType, "image/jpeg");
      assert.equal(obsJpg.width, 512);

      // 2. Window listing & management
      const wins = await backend.listWindows();
      const targetWin = wins.find((w) => w.pid === appPid || w.title.includes("AncillaXvfbTarget"));
      assert.ok(targetWin, `Expected AncillaXvfbTarget window in ${JSON.stringify(wins)}`);
      assert.ok(typeof targetWin.startTime === "number" && targetWin.startTime > 0);

      await backend.manageWindow({ op: "focus", windowId: targetWin.id });
      const resized = await backend.manageWindow({
        op: "move_resize",
        windowId: targetWin.id,
        x: 120,
        y: 90,
        width: 360,
        height: 260,
        coordSpace: "global",
      });
      assert.ok("bounds" in resized);

      // 3. AT-SPI query & password widget exclusion (wait for async atk-bridge registration under load)
      if (caps.ax) {
        let axSnap = await backend.queryAccessibility({ pid: appPid });
        if (axSnap.suppressedSensitiveCount < 1 || axSnap.elements.length < 2) {
          await waitForCondition(
            async () => {
              await new Promise((r) => setTimeout(r, 150));
              axSnap = await backend!.queryAccessibility({ pid: appPid });
              return axSnap.suppressedSensitiveCount >= 1 && axSnap.elements.length >= 2;
            },
            35_000,
            () => `AT-SPI registration incomplete (suppressed=${axSnap.suppressedSensitiveCount}, elements=${axSnap.elements.length}, windowTitle=${axSnap.windowTitle})`,
          );
        }
        assert.ok(axSnap.suppressedSensitiveCount >= 1, "Password entry must be suppressed");
        assert.ok(!JSON.stringify(axSnap.elements).includes("SuperSecretPassword99"));

        const btnEl = axSnap.elements.find((e) => e.role === "button" && e.name.includes("ActionBtn"));
        assert.ok(btnEl, "Expected ActionBtn in AT-SPI tree");
        const pressRes = await backend.executeGuiAction(
          { kind: "ax_press", ref: btnEl.ref, tableId: axSnap.tableId },
          { targetBind: { pid: appPid, startTime: targetWin.startTime! } },
        );
        assert.equal(pressRes.ok, true);
        await waitForCondition(
          async () => (await fs.readFile(logFile, "utf8")).includes("CLICKED"),
          4000,
        );

        const entryEl = axSnap.elements.find((e) => e.role === "textfield" || e.role === "entry");
        if (entryEl) {
          const typeAxRes = await backend.executeGuiAction({
            kind: "ax_type",
            ref: entryEl.ref,
            tableId: axSnap.tableId,
            text: "AtspiText",
            clearFirst: true,
          });
          assert.equal(typeAxRes.ok, true);
          await waitForCondition(
            async () => (await fs.readFile(logFile, "utf8")).includes("ENTRY=AtspiText"),
            4000,
          );

          // Test XTEST Unicode typing into focused entry
          await backend.executeGuiAction({ kind: "ax_focus", ref: entryEl.ref, tableId: axSnap.tableId });
          await backend.executeGuiAction({ kind: "type_text", text: "é🚀" });
          await waitForCondition(
            async () => (await fs.readFile(logFile, "utf8")).includes("é🚀"),
            4000,
          );
        }
      }

      // 4. XTEST pointer + cancel-safe releaseAll({ dragOrigin }) & cooperative drag-abort test
      await backend.executeGuiAction({ kind: "hold_mouse", x: 150, y: 150, button: "left" });
      await backend.executeGuiAction({ kind: "move", x: 300, y: 300 });
      await backend.executeGuiAction({ kind: "hold_key", key: "Shift" });
      await backend.releaseAll({ dragOrigin: { x: 150, y: 150 } });

      const dragAc = new AbortController();
      const dragStartMs = Date.now();
      setTimeout(() => dragAc.abort(), 100);
      const dragRes = await backend.executeGuiAction(
        { kind: "drag", fromX: 100, fromY: 100, toX: 600, toY: 500, durationMs: 1200, steps: 20 },
        { signal: dragAc.signal },
      );
      assert.equal(dragRes.ok, false);
      assert.equal(dragRes.errorCode, "aborted");
      await backend.releaseAll({ dragOrigin: { x: 100, y: 100 } });
      const dragTotalMs = Date.now() - dragStartMs;
      assert.ok(dragTotalMs < 500, `Aborted drag + releaseAll took ${dragTotalMs}ms (expected < 500ms)`);

      const ptrRes = await execFileAsync(
        "python3",
        [
          "-c",
          [
            "import ctypes, ctypes.util, os",
            "x11 = ctypes.CDLL(ctypes.util.find_library('X11') or 'libX11.so.6')",
            "x11.XOpenDisplay.restype = ctypes.c_void_p",
            "x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
            "x11.XDefaultRootWindow.restype = ctypes.c_ulong",
            "dpy = x11.XOpenDisplay(os.environ['DISPLAY'].encode())",
            "root = x11.XDefaultRootWindow(dpy)",
            "rr = ctypes.c_ulong(); cr = ctypes.c_ulong()",
            "rx = ctypes.c_int(); ry = ctypes.c_int(); wx = ctypes.c_int(); wy = ctypes.c_int(); mask = ctypes.c_uint()",
            "x11.XQueryPointer(dpy, root, ctypes.byref(rr), ctypes.byref(cr), ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask))",
            "print(f'{rx.value} {ry.value} {mask.value}')",
          ].join("; "),
        ],
        { env: { ...process.env, DISPLAY: display }, timeout: 3000 },
      );
      assert.equal(ptrRes.stdout.trim(), "100 100 0", "Pointer must return to dragOrigin (100, 100) with button mask 0");

      // 5. Clipboard text + PNG image roundtrip
      await backend.clipboardWrite({ kind: "text", text: "xvfb-clip-€" });
      const clipText = await backend.clipboardRead("text");
      assert.equal(clipText.kind, "text");
      assert.equal(clipText.text, "xvfb-clip-€");

      const tinyPng = encodePng(createRgba(4, 4, [255, 0, 128, 255]), { colorType: "auto", filter: "none" });
      await backend.clipboardWrite({ kind: "image", imageBase64: tinyPng.toString("base64"), mimeType: "image/png" });
      const clipImg = await backend.clipboardRead("image");
      assert.equal(clipImg.kind, "image");
      assert.equal(clipImg.width, 4);
      assert.equal(clipImg.height, 4);
      const decodedImg = decodePng(Buffer.from(clipImg.imageBase64!, "base64"));
      assert.equal(decodedImg.width, 4);

      // 6. Process list / inspect / close
      const procs = await backend.listProcesses({ pid: appPid });
      assert.equal(procs.length, 1);
      assert.equal(procs[0]!.pid, appPid);
    } finally {
      if (backend) {
        await backend.dispose().catch(() => undefined);
      }
      killTree(sessionChild);
      await new Promise((r) => setTimeout(r, 200));
      await fs.rm(`/tmp/.X${displayNum}-lock`, { force: true }).catch(() => undefined);
      await fs.rm(`/tmp/.X11-unix/X${displayNum}`, { force: true }).catch(() => undefined);
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(xrDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
