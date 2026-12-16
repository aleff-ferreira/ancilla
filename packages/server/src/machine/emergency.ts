import { spawn, type ChildProcess } from "node:child_process";
import type { MouseButton, Point } from "./types.js";

export interface HeldInputEntry {
  kind: "mouse" | "key";
  input: string;
  dragOrigin?: Point;
}

export interface EmergencyStopState {
  halted: boolean;
  haltedAt: number | null;
  reason: string | null;
  triggeredBy: string | null;
  triggerCount: number;
  lastResetAt: number | null;
  lastReleasedInputs: HeldInputEntry[];
}

export interface SafetyEventRecord {
  id: number;
  type:
    | "emergency_triggered"
    | "emergency_reset"
    | "esc_first"
    | "esc_double"
    | "release_all"
    | "monitor_degraded"
    | "lease_acquired"
    | "lease_rejected"
    | "binding_broken"
    | "loop_warn"
    | "loop_stuck"
    | "safety_blocked"
    | "safety_confirm";
  timestampMs: number;
  reason?: string;
  detail?: Record<string, unknown>;
}

export interface KeyEventInput {
  key: string;
  type?: "press" | "down" | "up";
  isRepeat?: boolean;
  isAgentInjected?: boolean;
  timestampMs?: number;
}

export interface DoubleEscapeResult {
  action: "none" | "ignored" | "first_escape" | "triggered";
  count: number;
}

export interface DoubleEscapeDetectorOptions {
  windowMs?: number;
  nowMs?: () => number;
  onFirstEscape?: (timestampMs: number) => void;
  onDoubleEscape: (timestampMs: number) => void;
}

const ESCAPE_KEY_NAMES = new Set(["esc", "escape", "0xff1b", "key_escape", "vk_escape"]);

function isEscapeKeyName(raw: string): boolean {
  if (typeof raw !== "string") return false;
  return ESCAPE_KEY_NAMES.has(raw.trim().toLowerCase());
}

export class DoubleEscapeDetector {
  private readonly windowMs: number;
  private readonly nowMs: () => number;
  private readonly onFirstEscape?: (timestampMs: number) => void;
  private readonly onDoubleEscape: (timestampMs: number) => void;
  private lastEscapeAt = 0;

  constructor(options: DoubleEscapeDetectorOptions) {
    this.windowMs =
      options.windowMs !== undefined && Number.isFinite(options.windowMs) && options.windowMs > 0
        ? options.windowMs
        : 1000;
    this.nowMs = options.nowMs ?? Date.now;
    this.onFirstEscape = options.onFirstEscape;
    this.onDoubleEscape = options.onDoubleEscape;
  }

  feedKeyEvent(ev: KeyEventInput): DoubleEscapeResult {
    if (!ev || typeof ev.key !== "string") {
      return { action: "ignored", count: 0 };
    }
    if (ev.type === "up" || ev.isRepeat === true || ev.isAgentInjected === true) {
      return { action: "ignored", count: 0 };
    }

    const ts =
      ev.timestampMs !== undefined && Number.isFinite(ev.timestampMs) ? ev.timestampMs : this.nowMs();

    if (!isEscapeKeyName(ev.key)) {
      this.lastEscapeAt = 0;
      return { action: "none", count: 0 };
    }

    if (this.lastEscapeAt > 0 && ts - this.lastEscapeAt >= 0 && ts - this.lastEscapeAt <= this.windowMs) {
      this.lastEscapeAt = 0;
      this.onDoubleEscape(ts);
      return { action: "triggered", count: 2 };
    }

    this.lastEscapeAt = ts;
    this.onFirstEscape?.(ts);
    return { action: "first_escape", count: 1 };
  }

  reset(): void {
    this.lastEscapeAt = 0;
  }
}

export interface EmergencyStopControllerOptions {
  windowMs?: number;
  maxEvents?: number;
  nowMs?: () => number;
  releaseHandler?: (opts: { dragOrigin?: Point }) => Promise<void>;
}

export class EmergencyStopController {
  private readonly nowMs: () => number;
  private readonly maxEvents: number;
  private readonly detector: DoubleEscapeDetector;

  private halted = false;
  private haltedAt: number | null = null;
  private reason: string | null = null;
  private triggeredBy: string | null = null;
  private triggerCount = 0;
  private lastResetAt: number | null = null;
  private lastReleasedInputs: HeldInputEntry[] = [];

  private readonly heldButtons = new Set<MouseButton>();
  private readonly heldKeys: string[] = [];
  private dragOrigin: Point | null = null;

  private readonly activeRuns = new Set<AbortController>();
  private readonly listeners = new Set<(ev: SafetyEventRecord) => void>();
  private readonly events: SafetyEventRecord[] = [];
  private nextEventId = 1;

  private releaseHandler?: (opts: { dragOrigin?: Point }) => Promise<void>;
  private pendingReleasePromise: Promise<void> | null = null;

  constructor(options: EmergencyStopControllerOptions = {}) {
    this.nowMs = options.nowMs ?? Date.now;
    this.maxEvents =
      options.maxEvents !== undefined && Number.isFinite(options.maxEvents) && options.maxEvents >= 1
        ? Math.floor(options.maxEvents)
        : 100;
    this.releaseHandler = options.releaseHandler;
    this.detector = new DoubleEscapeDetector({
      windowMs: options.windowMs ?? 1000,
      nowMs: this.nowMs,
      onFirstEscape: (ts) => {
        this.recordEvent("esc_first", ts, "First Escape observed");
      },
      onDoubleEscape: (ts) => {
        this.recordEvent("esc_double", ts, "Double Escape detected within window");
        void this.trigger("esc_double_press", { triggeredBy: "esc_double_press" });
      },
    });
  }

  setReleaseHandler(fn: (opts: { dragOrigin?: Point }) => Promise<void>): void {
    this.releaseHandler = fn;
  }

  isHalted(): boolean {
    return this.halted;
  }

  assertNotStopped(): void {
    if (this.halted) {
      const err = new Error(this.reason ? `Emergency stop is active: ${this.reason}` : "Emergency stop is active") as Error & {
        code: string;
      };
      err.code = "emergency_stopped";
      throw err;
    }
  }

  getState(): EmergencyStopState {
    return {
      halted: this.halted,
      haltedAt: this.haltedAt,
      reason: this.reason,
      triggeredBy: this.triggeredBy,
      triggerCount: this.triggerCount,
      lastResetAt: this.lastResetAt,
      lastReleasedInputs: this.lastReleasedInputs.map((entry) => ({
        ...entry,
        ...(entry.dragOrigin ? { dragOrigin: { ...entry.dragOrigin } } : {}),
      })),
    };
  }

  subscribe(listener: (ev: SafetyEventRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRecentEvents(limit = 50): SafetyEventRecord[] {
    const cap = Math.max(0, Math.floor(limit));
    if (cap === 0) return [];
    return this.events.slice(-cap).map((e) => ({
      ...e,
      ...(e.detail ? { detail: { ...e.detail } } : {}),
    }));
  }

  recordExternalEvent(
    type: SafetyEventRecord["type"],
    reason?: string,
    detail?: Record<string, unknown>,
  ): SafetyEventRecord {
    return this.recordEvent(type, this.nowMs(), reason, detail);
  }

  private recordEvent(
    type: SafetyEventRecord["type"],
    timestampMs: number,
    reason?: string,
    detail?: Record<string, unknown>,
  ): SafetyEventRecord {
    const ev: SafetyEventRecord = {
      id: this.nextEventId++,
      type,
      timestampMs,
      ...(reason !== undefined ? { reason } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
    this.events.push(ev);
    while (this.events.length > this.maxEvents) {
      this.events.shift();
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(ev);
      } catch {
        /* ignore subscriber errors */
      }
    }
    return ev;
  }

  recordHeldInput(kind: "mouse" | "key", keyOrButton: string, dragOrigin?: Point): void {
    if (kind === "mouse") {
      const btn = keyOrButton as MouseButton;
      this.heldButtons.add(btn);
      if (dragOrigin && !this.dragOrigin) {
        this.dragOrigin = { x: dragOrigin.x, y: dragOrigin.y };
      }
      return;
    }
    if (!this.heldKeys.includes(keyOrButton)) {
      this.heldKeys.push(keyOrButton);
    }
  }

  clearHeldInput(kind: "mouse" | "key", keyOrButton?: string): void {
    if (kind === "mouse") {
      if (keyOrButton) {
        this.heldButtons.delete(keyOrButton as MouseButton);
      } else {
        this.heldButtons.clear();
      }
      if (this.heldButtons.size === 0) {
        this.dragOrigin = null;
      }
      return;
    }
    if (!keyOrButton) {
      this.heldKeys.length = 0;
      return;
    }
    const idx = this.heldKeys.lastIndexOf(keyOrButton);
    if (idx >= 0) {
      this.heldKeys.splice(idx, 1);
    }
  }

  getHeldInputs(): HeldInputEntry[] {
    const entries: HeldInputEntry[] = [];
    for (const btn of this.heldButtons) {
      entries.push({
        kind: "mouse",
        input: btn,
        ...(this.dragOrigin ? { dragOrigin: { ...this.dragOrigin } } : {}),
      });
    }
    for (const key of this.heldKeys) {
      entries.push({ kind: "key", input: key });
    }
    return entries;
  }

  createActionAbortSignal(callerSignal?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController();
    this.activeRuns.add(controller);

    const makeStopError = (): Error & { code: string } => {
      const err = new Error(this.reason ? `Emergency stop is active: ${this.reason}` : "Emergency stop is active") as Error & {
        code: string;
      };
      err.code = "emergency_stopped";
      return err;
    };

    if (this.halted) {
      controller.abort(makeStopError());
    } else if (callerSignal?.aborted) {
      controller.abort(callerSignal.reason);
    }

    const onCallerAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(callerSignal?.reason);
      }
    };
    if (callerSignal && !callerSignal.aborted) {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    return {
      signal: controller.signal,
      dispose: () => {
        this.activeRuns.delete(controller);
        if (callerSignal) {
          callerSignal.removeEventListener("abort", onCallerAbort);
        }
      },
    };
  }

  feedKeyEvent(ev: KeyEventInput): DoubleEscapeResult {
    return this.detector.feedKeyEvent(ev);
  }

  async trigger(
    reason = "emergency_stop",
    opts?: { triggeredBy?: string },
  ): Promise<{ ok: true; haltedAt: number; reason: string; releasedInputs: HeldInputEntry[] }> {
    const now = this.nowMs();
    const cleanReason = typeof reason === "string" && reason.trim() ? reason.trim() : "emergency_stop";
    const capturedHeld = this.getHeldInputs();
    const capturedOrigin = this.dragOrigin ? { ...this.dragOrigin } : undefined;

    this.halted = true;
    this.haltedAt = now;
    this.reason = cleanReason;
    this.triggeredBy = opts?.triggeredBy ?? "api";
    this.triggerCount += 1;

    const stopErr = new Error(`Emergency stop triggered: ${cleanReason}`) as Error & { code: string };
    stopErr.code = "emergency_stopped";

    // Synchronously abort every active run before awaiting releaseAll
    for (const ac of [...this.activeRuns]) {
      if (!ac.signal.aborted) {
        try {
          ac.abort(stopErr);
        } catch {
          /* ignore abort listener errors */
        }
      }
    }

    this.recordEvent("emergency_triggered", now, cleanReason, {
      triggeredBy: this.triggeredBy,
      heldCount: capturedHeld.length,
      ...(capturedOrigin ? { dragOrigin: capturedOrigin } : {}),
    });

    if (this.releaseHandler) {
      if (!this.pendingReleasePromise) {
        this.pendingReleasePromise = (async () => {
          try {
            await this.releaseHandler!({ ...(capturedOrigin ? { dragOrigin: capturedOrigin } : {}) });
            this.recordEvent("release_all", this.nowMs(), "Released held inputs on emergency stop", {
              releasedCount: capturedHeld.length,
            });
          } catch (err) {
            if (capturedHeld.length > 0) {
              this.recordEvent("release_all", this.nowMs(), "Emergency releaseAll encountered backend error", {
                error: err instanceof Error ? err.message : String(err),
              });
            }
          } finally {
            this.pendingReleasePromise = null;
          }
        })();
      }
      await this.pendingReleasePromise;
    }

    this.heldButtons.clear();
    this.heldKeys.length = 0;
    this.dragOrigin = null;
    this.lastReleasedInputs = capturedHeld;

    return {
      ok: true,
      haltedAt: now,
      reason: cleanReason,
      releasedInputs: capturedHeld,
    };
  }

  reset(): { ok: true; resetAt: number } {
    const now = this.nowMs();
    this.halted = false;
    this.reason = null;
    this.lastResetAt = now;
    this.detector.reset();
    this.recordEvent("emergency_reset", now, "Emergency stop reset");
    return { ok: true, resetAt: now };
  }
}

export interface LinuxEscapeMonitorOptions {
  controller: EmergencyStopController;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pythonBin?: string;
  spawnFn?: typeof spawn;
  onDegraded?: (reason: string) => void;
}

const LINUX_ESCAPE_MONITOR_PY = `
import ctypes, ctypes.util, os, sys, json

dpy_name = os.environ.get("DISPLAY")
if not dpy_name:
    print(json.dumps({"degraded": "missing_display"}), flush=True)
    sys.exit(0)

x11_path = ctypes.util.find_library("X11") or "libX11.so.6"
xi_path = ctypes.util.find_library("Xi") or "libXi.so.6"
try:
    x11 = ctypes.CDLL(x11_path)
    xi = ctypes.CDLL(xi_path)
except OSError as e:
    print(json.dumps({"degraded": f"missing_lib:{e}"}), flush=True)
    sys.exit(0)

x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
dpy = x11.XOpenDisplay(dpy_name.encode("utf-8"))
if not dpy:
    print(json.dumps({"degraded": "xopen_display_failed"}), flush=True)
    sys.exit(0)

x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
root = x11.XDefaultRootWindow(dpy)

x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XKeysymToKeycode.restype = ctypes.c_ubyte
esc_kc = int(x11.XKeysymToKeycode(dpy, 0xff1b))

class XIAnyHierarchyChangeInfo(ctypes.Structure):
    pass

class XIEventMask(ctypes.Structure):
    _fields_ = [("deviceid", ctypes.c_int), ("mask_len", ctypes.c_int), ("mask", ctypes.POINTER(ctypes.c_ubyte))]

class XIDeviceInfo(ctypes.Structure):
    _fields_ = [
        ("deviceid", ctypes.c_int),
        ("name", ctypes.c_char_p),
        ("use", ctypes.c_int),
        ("attachment", ctypes.c_int),
        ("enabled", ctypes.c_int),
        ("num_classes", ctypes.c_int),
        ("classes", ctypes.c_void_p),
    ]

opcode = ctypes.c_int()
event_base = ctypes.c_int()
error_base = ctypes.c_int()
x11.XQueryExtension.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
if not x11.XQueryExtension(dpy, b"XInputExtension", ctypes.byref(opcode), ctypes.byref(event_base), ctypes.byref(error_base)):
    print(json.dumps({"degraded": "no_xinput2"}), flush=True)
    sys.exit(0)

xi.XIQueryDevice.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
xi.XIQueryDevice.restype = ctypes.POINTER(XIDeviceInfo)
xi.XIFreeDeviceInfo.argtypes = [ctypes.POINTER(XIDeviceInfo)]

xtest_ids = set()
ndevices = ctypes.c_int()
devs = xi.XIQueryDevice(dpy, 0, ctypes.byref(ndevices))
if devs:
    for i in range(ndevices.value):
        nm = (devs[i].name or b"").decode("utf-8", errors="ignore")
        if "xtest" in nm.lower():
            xtest_ids.add(int(devs[i].deviceid))
    xi.XIFreeDeviceInfo(devs)

# XI_RawKeyPress = 13 -> bit 13 in mask[1] (1 << 5 = 32)
mask_bytes = (ctypes.c_ubyte * 4)(0, 1 << (13 - 8), 0, 0)
evmask = XIEventMask(deviceid=1, mask_len=4, mask=mask_bytes)  # XIAllMasterDevices = 1
xi.XISelectEvents.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XIEventMask), ctypes.c_int]
xi.XISelectEvents(dpy, root, ctypes.byref(evmask), 1)
x11.XFlush(dpy)

class XGenericEventCookie(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("extension", ctypes.c_int),
        ("evtype", ctypes.c_int),
        ("cookie", ctypes.c_uint),
        ("data", ctypes.c_void_p),
    ]

class XEvent(ctypes.Union):
    _fields_ = [("type", ctypes.c_int), ("xcookie", XGenericEventCookie), ("pad", ctypes.c_long * 24)]

class XIRawEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("extension", ctypes.c_int),
        ("evtype", ctypes.c_int),
        ("time", ctypes.c_ulong),
        ("deviceid", ctypes.c_int),
        ("sourceid", ctypes.c_int),
        ("detail", ctypes.c_int),
        ("flags", ctypes.c_int),
    ]

x11.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.POINTER(XEvent)]
x11.XGetEventData.argtypes = [ctypes.c_void_p, ctypes.POINTER(XGenericEventCookie)]
x11.XFreeEventData.argtypes = [ctypes.c_void_p, ctypes.POINTER(XGenericEventCookie)]

print(json.dumps({"ready": True, "escKeycode": esc_kc}), flush=True)
ev = XEvent()
while True:
    x11.XNextEvent(dpy, ctypes.byref(ev))
    if ev.type == 35 and ev.xcookie.extension == opcode.value and ev.xcookie.evtype == 13:
        if x11.XGetEventData(dpy, ctypes.byref(ev.xcookie)):
            raw = ctypes.cast(ev.xcookie.data, ctypes.POINTER(XIRawEvent)).contents
            if raw.detail == esc_kc and raw.sourceid not in xtest_ids:
                print(json.dumps({"escape": True, "sourceid": raw.sourceid}), flush=True)
            x11.XFreeEventData(dpy, ctypes.byref(ev.xcookie))
`;

export class LinuxEscapeMonitor {
  private readonly controller: EmergencyStopController;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly pythonBin: string;
  private readonly spawnFn: typeof spawn;
  private readonly onDegraded?: (reason: string) => void;

  private child: ChildProcess | null = null;
  private running = false;
  private degradedReason: string | null = null;
  private stdoutBuf = "";

  constructor(options: LinuxEscapeMonitorOptions) {
    this.controller = options.controller;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.pythonBin = options.pythonBin ?? "python3";
    this.spawnFn = options.spawnFn ?? spawn;
    this.onDegraded = options.onDegraded;
  }

  isRunning(): boolean {
    return this.running;
  }

  getDegradedReason(): string | null {
    return this.degradedReason;
  }

  private markDegraded(reason: string): void {
    if (this.degradedReason === reason && !this.running) return;
    this.degradedReason = reason;
    this.running = false;
    this.controller.recordExternalEvent("monitor_degraded", reason);
    this.onDegraded?.(reason);
  }

  start(): boolean {
    if (this.running) return true;
    if (this.platform !== "linux") {
      this.markDegraded(`unsupported_platform:${this.platform}`);
      return false;
    }
    const display = this.env.DISPLAY?.trim();
    if (!display) {
      this.markDegraded("missing_display");
      return false;
    }

    try {
      const child = this.spawnFn(this.pythonBin, ["-u", "-c", LINUX_ESCAPE_MONITOR_PY], {
        env: { ...this.env, DISPLAY: display },
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.child = child;
      this.running = true;
      this.degradedReason = null;
      this.stdoutBuf = "";

      child.stdout?.on("data", (chunk: Buffer) => {
        this.stdoutBuf += chunk.toString("utf8");
        const lines = this.stdoutBuf.split(/\r?\n/);
        this.stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed) as { ready?: boolean; escape?: boolean; degraded?: string };
            if (msg.degraded) {
              this.markDegraded(msg.degraded);
              this.stop();
            } else if (msg.escape) {
              this.controller.feedKeyEvent({ key: "Escape", type: "press", isAgentInjected: false });
            }
          } catch {
            /* ignore malformed line */
          }
        }
      });

      child.once("error", (err) => {
        this.child = null;
        this.markDegraded(`spawn_error:${err.message}`);
      });

      child.once("exit", (code) => {
        if (this.child === child) {
          this.child = null;
        }
        if (this.running) {
          this.markDegraded(`monitor_exited:${code ?? "null"}`);
        }
      });

      return true;
    } catch (err) {
      this.markDegraded(`spawn_exception:${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.running = false;
    if (!child) return;
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore kill errors */
    }
  }
}
