import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "../../assistant/secrets.js";
import {
  PerceptionError,
  buildAxSnapshot,
  decodePng,
  encodePng,
  filterSecureAxTree,
  formatAxTable,
  frameToGlobal,
  isAxElementActionable,
  isPasswordOrSecureElement,
  norm1000RectToFrame,
  norm1000ToAxis,
  norm1000ToFrame,
  normalizeAxRole,
  scaleRgba,
} from "../perception.js";
import type {
  AxElement,
  AxElementSummary,
  AxQueryOptions,
  AxSnapshot,
  BackendActionResult,
  ClipboardContent,
  ClipboardWriteInput,
  CoordSpace,
  DisplayInfo,
  EnvInfo,
  GuiAction,
  MachineBackend,
  MachineBackendCapabilities,
  MouseButton,
  ObserveScreenOptions,
  Point,
  ProcessBind,
  ProcessFilter,
  ProcessInfo,
  Rect,
  ScreenObservation,
  SystemInfo,
  WindowCommand,
  WindowInfo,
  WindowSummary,
} from "../types.js";

const execFileAsync = promisify(nodeExecFile);

export const MACOS_CGEVENT_TAG = 0x414e434c; // 'ANCL'

const SENSITIVE_ENV_RE =
  /^ANCILLA_|_(?:API_KEY|API_TOKEN|SECRET|SECRET_ACCESS_KEY|SESSION_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|BOT_TOKEN|PERSONAL_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|AUTHKEY|SERVICE_ROLE_KEY)$|^(?:AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GH_TOKEN|GITHUB_TOKEN|COPILOT_GITHUB_TOKEN|HF_TOKEN|NPM_TOKEN|FIREBASE_TOKEN|VERCEL_TOKEN|SLACK_TOKEN|DISCORD_TOKEN|MUSE_TOKEN|CLOUDSDK_AUTH_ACCESS_TOKEN|GOOGLE_APPLICATION_CREDENTIALS|DATABASE_URL|PGPASSWORD|MYSQL_PWD|REDIS_PASSWORD|TAILSCALE_AUTHKEY|TS_AUTHKEY)$/i;

function buildScrubbedEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v !== "string") continue;
      if (SENSITIVE_ENV_RE.test(k)) continue;
      clean[k] = v;
    }
  }
  return clean;
}

export interface MacosExecOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
  encoding?: BufferEncoding | "buffer";
  timeoutMs?: number;
  maxBuffer?: number;
  detached?: boolean;
}

export interface MacosExecResult {
  stdout: string | Buffer;
  stderr: string | Buffer;
  exitCode: number;
  pid?: number;
}

export type MacosExecCommandFn = (
  file: string,
  args: string[],
  opts?: MacosExecOptions,
) => Promise<MacosExecResult>;

export interface MacosBackendOptions {
  execCommand?: MacosExecCommandFn;
  tempDir?: string;
  env?: Record<string, string | undefined>;
  nowMs?: () => number;
}

async function defaultMacosExecCommand(
  file: string,
  args: string[],
  opts?: MacosExecOptions,
): Promise<MacosExecResult> {
  if (opts?.detached) {
    return await new Promise((resolve, reject) => {
      const child = nodeSpawn(file, args, {
        env: opts.env ?? buildScrubbedEnv(),
        detached: true,
        stdio: "ignore",
      });
      let settled = false;
      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      child.once("spawn", () => {
        if (!settled) {
          settled = true;
          const pid = child.pid;
          child.unref();
          resolve({ stdout: "", stderr: "", exitCode: 0, pid });
        }
      });
    });
  }

  if (opts?.input !== undefined) {
    return await new Promise((resolve, reject) => {
      const child = nodeSpawn(file, args, {
        env: opts.env ?? buildScrubbedEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, opts.timeoutMs ?? 12_000);

      child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
      child.stderr?.on("data", (c: Buffer) => errChunks.push(c));
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        const outBuf = Buffer.concat(outChunks);
        const errBuf = Buffer.concat(errChunks);
        if (timedOut) {
          reject(new Error(`Command ${file} timed out`));
          return;
        }
        resolve({
          stdout: opts.encoding === "buffer" ? outBuf : outBuf.toString("utf8"),
          stderr: opts.encoding === "buffer" ? errBuf : errBuf.toString("utf8"),
          exitCode: code ?? 1,
        });
      });
      child.stdin?.end(opts.input, "utf8");
    });
  }

  try {
    const res = await execFileAsync(file, args, {
      env: opts?.env ?? buildScrubbedEnv(),
      encoding: opts?.encoding === "buffer" ? "buffer" : (opts?.encoding ?? "utf8"),
      timeout: opts?.timeoutMs ?? 12_000,
      maxBuffer: opts?.maxBuffer ?? 24 * 1024 * 1024,
    });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; code?: number | string };
    if (typeof e.code === "number") {
      return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: e.code };
    }
    throw err;
  }
}

/**
 * Splits a string into UTF-16 chunks of at most `maxUnits` code units without splitting surrogate pairs,
 * preventing macOS `CGEventKeyboardSetUnicodeString` truncation past 20 UTF-16 code units.
 */
export function chunkUtf16Safe(text: string, maxUnits = 16): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  let cur = "";
  for (const ch of text) {
    if (cur.length + ch.length > maxUnits && cur.length > 0) {
      chunks.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

const MACOS_KEY_CODES: Record<string, { code: number; flag?: number }> = {
  a: { code: 0 }, s: { code: 1 }, d: { code: 2 }, f: { code: 3 }, h: { code: 4 }, g: { code: 5 },
  z: { code: 6 }, x: { code: 7 }, c: { code: 8 }, v: { code: 9 }, b: { code: 11 }, q: { code: 12 },
  w: { code: 13 }, e: { code: 14 }, r: { code: 15 }, y: { code: 16 }, t: { code: 17 },
  "1": { code: 18 }, "2": { code: 19 }, "3": { code: 20 }, "4": { code: 21 }, "6": { code: 22 },
  "5": { code: 23 }, "=": { code: 24 }, "9": { code: 25 }, "7": { code: 26 }, "-": { code: 27 },
  "8": { code: 28 }, "0": { code: 29 }, "]": { code: 30 }, o: { code: 31 }, u: { code: 32 },
  "[": { code: 33 }, i: { code: 34 }, p: { code: 35 },
  return: { code: 36 }, enter: { code: 36 },
  l: { code: 37 }, j: { code: 38 }, "'": { code: 39 }, k: { code: 40 }, ";": { code: 41 },
  "\\": { code: 42 }, ",": { code: 43 }, "/": { code: 44 }, n: { code: 45 }, m: { code: 46 },
  ".": { code: 47 }, tab: { code: 48 }, space: { code: 49 }, " ": { code: 49 }, "`": { code: 50 },
  backspace: { code: 51 }, escape: { code: 53 }, esc: { code: 53 },
  cmd: { code: 55, flag: 1 << 20 }, command: { code: 55, flag: 1 << 20 }, meta: { code: 55, flag: 1 << 20 }, super: { code: 55, flag: 1 << 20 },
  shift: { code: 56, flag: 1 << 17 }, capslock: { code: 57 },
  alt: { code: 58, flag: 1 << 19 }, option: { code: 58, flag: 1 << 19 },
  ctrl: { code: 59, flag: 1 << 18 }, control: { code: 59, flag: 1 << 18 },
  f17: { code: 64 }, f18: { code: 79 }, f19: { code: 80 }, f20: { code: 90 },
  f5: { code: 96 }, f6: { code: 97 }, f7: { code: 98 }, f3: { code: 99 }, f8: { code: 100 },
  f9: { code: 101 }, f11: { code: 103 }, f13: { code: 105 }, f16: { code: 106 }, f14: { code: 107 },
  f10: { code: 109 }, f12: { code: 111 }, f15: { code: 113 },
  help: { code: 114 }, home: { code: 115 }, pageup: { code: 116 }, page_up: { code: 116 },
  delete: { code: 117 }, del: { code: 117 }, f4: { code: 118 }, end: { code: 119 },
  f2: { code: 120 }, pagedown: { code: 121 }, page_down: { code: 121 }, f1: { code: 122 },
  left: { code: 123 }, arrowleft: { code: 123 }, right: { code: 124 }, arrowright: { code: 124 },
  down: { code: 125 }, arrowdown: { code: 125 }, up: { code: 126 }, arrowup: { code: 126 },
};

export function resolveMacosKeyCode(key: string): { code: number; flag: number } | null {
  const exact = Object.prototype.hasOwnProperty.call(MACOS_KEY_CODES, key) ? MACOS_KEY_CODES[key] : undefined;
  const k = key.trim().toLowerCase();
  const entry = exact ?? (Object.prototype.hasOwnProperty.call(MACOS_KEY_CODES, k) ? MACOS_KEY_CODES[k] : undefined);
  if (!entry) return null;
  return { code: entry.code, flag: entry.flag ?? 0 };
}

export class MacosMachineBackend implements MachineBackend {
  readonly name = "macos";

  private readonly execCommandFn: MacosExecCommandFn;
  private readonly tempDir: string;
  private readonly envOverrides?: Record<string, string | undefined>;
  private readonly nowMsFn: () => number;

  private frameSeq = 0;
  private axSeq = 0;
  private tableEpoch = 1;
  private cachedDisplays: DisplayInfo[] = [];
  private readonly lastAxSnapshotByWindow = new Map<string, AxSnapshot>();
  private readonly lastAxHashByTable = new Map<string, { filterKey: string; hash: string }>();
  private readonly heldButtons = new Set<MouseButton>();
  private dragOrigin: Point | null = null;
  private readonly heldKeys: string[] = [];

  constructor(opts: MacosBackendOptions = {}) {
    this.execCommandFn = opts.execCommand ?? defaultMacosExecCommand;
    this.tempDir = opts.tempDir ?? os.tmpdir();
    this.envOverrides = opts.env;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
  }

  private env(extra?: Record<string, string>): NodeJS.ProcessEnv {
    return buildScrubbedEnv({ ...(this.envOverrides ?? {}), ...(extra ?? {}) });
  }

  private async runJxa<T>(script: string, payload?: unknown, timeoutMs = 12_000): Promise<T> {
    const payloadJson = JSON.stringify(payload ?? {});
    const fullScript = `const __ANCILLA_PAYLOAD__ = ${payloadJson};\n${script}`;
    const res = await this.execCommandFn("osascript", ["-l", "JavaScript", "-"], {
      env: this.env({ LC_ALL: "en_US.UTF-8" }),
      input: fullScript,
      timeoutMs,
    });
    const outText = (typeof res.stdout === "string" ? res.stdout : res.stdout.toString("utf8")).trim();
    const errText = (typeof res.stderr === "string" ? res.stderr : res.stderr.toString("utf8")).trim();
    if (res.exitCode !== 0) {
      throw new Error(errText || `osascript exited with code ${res.exitCode}`);
    }
    if (!outText) return {} as T;
    return JSON.parse(outText) as T;
  }

  async getCapabilities(): Promise<MachineBackendCapabilities> {
    try {
      const probe = await this.runJxa<{
        ax: boolean;
        screenCapture: boolean;
        displayCount: number;
      }>(`
        ObjC.import("ApplicationServices");
        ObjC.import("CoreGraphics");
        const ax = Boolean($.AXIsProcessTrusted());
        let sc = true;
        try { sc = Boolean($.CGPreflightScreenCaptureAccess()); } catch (e) { sc = true; }
        const maxD = 16;
        const ids = Ref($.CGDirectDisplayID, maxD);
        const cnt = Ref("uint32");
        $.CGGetActiveDisplayList(maxD, ids, cnt);
        JSON.stringify({ ax, screenCapture: sc, displayCount: Number(cnt[0] || 0) });
      `);
      const degradedReasons: string[] = [];
      if (!probe.ax) degradedReasons.push("accessibility_permission_denied");
      if (!probe.screenCapture) degradedReasons.push("screen_recording_permission_denied");
      return {
        ax: probe.ax,
        hid: probe.ax,
        screenCapture: probe.screenCapture,
        clipboard: true,
        windowManage: probe.ax,
        multiDisplay: probe.displayCount > 1,
        displayServer: "quartz",
        ...(degradedReasons.length > 0 ? { degradedReasons } : {}),
      };
    } catch (err) {
      return {
        ax: false,
        hid: false,
        screenCapture: false,
        clipboard: false,
        windowManage: false,
        multiDisplay: false,
        displayServer: "quartz",
        degradedReasons: [err instanceof Error ? err.message : "macos_probe_failed"],
      };
    }
  }

  async listDisplays(): Promise<DisplayInfo[]> {
    const displays = await this.runJxa<DisplayInfo[]>(`
      ObjC.import("Cocoa");
      ObjC.import("CoreGraphics");
      const maxD = 16;
      const ids = Ref($.CGDirectDisplayID, maxD);
      const cnt = Ref("uint32");
      $.CGGetActiveDisplayList(maxD, ids, cnt);
      const n = Number(cnt[0] || 0);
      const mainId = Number($.CGMainDisplayID());
      const mainBounds = $.CGDisplayBounds(mainId);
      const primaryH = Number(mainBounds.size.height);

      const nsScreens = $.NSScreen.screens;
      const wfById = {};
      for (let i = 0; i < Number(nsScreens.count); i++) {
        const s = nsScreens.objectAtIndex(i);
        const desc = s.deviceDescription;
        const numObj = desc.objectForKey("NSScreenNumber");
        if (numObj) {
          const sid = Number(ObjC.unwrap(numObj));
          const vf = s.visibleFrame;
          wfById[sid] = {
            x: Number(vf.origin.x),
            y: primaryH - (Number(vf.origin.y) + Number(vf.size.height)),
            width: Number(vf.size.width),
            height: Number(vf.size.height)
          };
        }
      }

      const out = [];
      for (let i = 0; i < n; i++) {
        const id = Number(ids[i]);
        const b = $.CGDisplayBounds(id);
        const pxW = Number($.CGDisplayPixelsWide(id));
        const pxH = Number($.CGDisplayPixelsHigh(id));
        const lw = Number(b.size.width);
        const lh = Number(b.size.height);
        const scaleFactor = lw > 0 ? Math.max(1, pxW / lw) : 1;
        out.push({
          id: "display-" + id,
          name: "Display " + id,
          primary: id === mainId,
          bounds: { x: Number(b.origin.x), y: Number(b.origin.y), width: lw, height: lh },
          workArea: wfById[id] || { x: Number(b.origin.x), y: Number(b.origin.y), width: lw, height: lh },
          scaleFactor,
          width: pxW,
          height: pxH,
          dpi: Math.round(72 * scaleFactor)
        });
      }
      if (out.length > 0 && !out.some(d => d.primary)) out[0].primary = true;
      JSON.stringify(out);
    `);

    this.cachedDisplays = displays.map((d) => ({
      ...d,
      bounds: { ...d.bounds },
      ...(d.workArea ? { workArea: { ...d.workArea } } : {}),
    }));
    return displays;
  }

  private async resolveDisplay(displayId?: string): Promise<DisplayInfo> {
    const displays = this.cachedDisplays.length > 0 ? this.cachedDisplays : await this.listDisplays();
    if (displays.length === 0) throw new Error("No displays available");
    if (displayId) {
      const m = displays.find((d) => d.id === displayId);
      if (m) return m;
    }
    return displays.find((d) => d.primary) ?? displays[0]!;
  }

  async observeScreen(opts: ObserveScreenOptions): Promise<ScreenObservation> {
    const displays = await this.listDisplays();
    const display =
      (opts.displayId ? displays.find((d) => d.id === opts.displayId) : undefined) ??
      displays.find((d) => d.primary) ??
      displays[0];
    if (!display) throw new Error("No active display available for observeScreen");

    const pxPerPtX = display.width / Math.max(1e-6, display.bounds.width);
    const pxPerPtY = display.height / Math.max(1e-6, display.bounds.height);
    const ptPerPxX = display.bounds.width / Math.max(1, display.width);
    const ptPerPxY = display.bounds.height / Math.max(1, display.height);

    let capPt: Rect = { ...display.bounds };
    let regionPt: Rect | undefined;

    if (opts.region) {
      const r = opts.region;
      if (
        !Number.isFinite(r.x) ||
        !Number.isFinite(r.y) ||
        !Number.isFinite(r.width) ||
        !Number.isFinite(r.height) ||
        r.width <= 0 ||
        r.height <= 0
      ) {
        throw new PerceptionError(
          "INVALID_INSPECT_RECT",
          "observeScreen region width and height must be positive finite numbers",
        );
      }

      let frameRegion: Rect;
      if (opts.coordSpace === "norm1000") {
        frameRegion = norm1000RectToFrame(r, display.width, display.height);
      } else if (opts.coordSpace === "display") {
        frameRegion = {
          x: r.x * pxPerPtX,
          y: r.y * pxPerPtY,
          width: r.width * pxPerPtX,
          height: r.height * pxPerPtY,
        };
      } else if (opts.coordSpace === "global") {
        frameRegion = {
          x: (r.x - display.bounds.x) * pxPerPtX,
          y: (r.y - display.bounds.y) * pxPerPtY,
          width: r.width * pxPerPtX,
          height: r.height * pxPerPtY,
        };
      } else {
        frameRegion = { ...r };
      }

      const x0 = Math.max(0, Math.floor(frameRegion.x));
      const y0 = Math.max(0, Math.floor(frameRegion.y));
      const x1 = Math.min(display.width, Math.ceil(frameRegion.x + frameRegion.width));
      const y1 = Math.min(display.height, Math.ceil(frameRegion.y + frameRegion.height));
      const cw = x1 - x0;
      const ch = y1 - y0;
      if (cw <= 0 || ch <= 0) {
        throw new PerceptionError("INVALID_INSPECT_RECT", "observeScreen region lies outside the frame bounds");
      }

      regionPt = {
        x: x0 * ptPerPxX,
        y: y0 * ptPerPxY,
        width: cw * ptPerPxX,
        height: ch * ptPerPxY,
      };
      capPt = {
        x: Math.round(display.bounds.x + regionPt.x),
        y: Math.round(display.bounds.y + regionPt.y),
        width: Math.max(1, Math.round(regionPt.width)),
        height: Math.max(1, Math.round(regionPt.height)),
      };
    }

    const format = opts.format ?? "png";
    const includeImage = opts.includeImage !== false;
    if (!includeImage) {
      const outW = regionPt ? Math.max(1, Math.round(regionPt.width * pxPerPtX)) : display.width;
      const outH = regionPt ? Math.max(1, Math.round(regionPt.height * pxPerPtY)) : display.height;
      return {
        buffer: Buffer.alloc(0),
        mimeType: "image/png",
        width: outW,
        height: outH,
        display: { ...display, bounds: { ...display.bounds } },
        displays: displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
        scale: display.scaleFactor,
        capturedAt: this.nowMsFn(),
        seq: ++this.frameSeq,
        ...(regionPt !== undefined ? { regionPt } : {}),
      };
    }

    const tmpPng = join(this.tempDir, `ancilla-cap-${process.pid}-${randomUUID()}.png`);
    const tmpJpg = join(this.tempDir, `ancilla-cap-${process.pid}-${randomUUID()}.jpg`);
    try {
      const scArgs = ["-x"];
      if (opts.cursor !== false) scArgs.push("-C");
      scArgs.push(
        "-t",
        "png",
        "-R",
        `${Math.round(capPt.x)},${Math.round(capPt.y)},${Math.max(1, Math.round(capPt.width))},${Math.max(1, Math.round(capPt.height))}`,
        tmpPng,
      );
      const scRes = await this.execCommandFn("screencapture", scArgs, { env: this.env(), timeoutMs: 8000 });
      if (scRes.exitCode !== 0) {
        throw new Error(`screencapture failed (exit=${scRes.exitCode}): ${String(scRes.stderr)}`);
      }
      const pngBytes = await fs.readFile(tmpPng);
      let rgba = decodePng(pngBytes);
      let outPng: Buffer = pngBytes;

      if (opts.maxWidth !== undefined && opts.maxWidth > 0 && rgba.width > opts.maxWidth) {
        const targetW = Math.max(1, Math.floor(opts.maxWidth));
        const targetH = Math.max(1, Math.round(rgba.height * (targetW / rgba.width)));
        rgba = scaleRgba(rgba, targetW, targetH, "bilinear");
        outPng = encodePng(rgba, { colorType: "auto", filter: "sub", compressionLevel: 1 });
      }

      if (format === "raw") {
        return {
          buffer: Buffer.from(rgba.data),
          mimeType: "application/octet-stream",
          width: rgba.width,
          height: rgba.height,
          display: { ...display, bounds: { ...display.bounds } },
          displays: displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
          scale: display.scaleFactor,
          capturedAt: this.nowMsFn(),
          seq: ++this.frameSeq,
          rawRgba: rgba.data,
          rawWidth: rgba.width,
          rawHeight: rgba.height,
          ...(regionPt !== undefined ? { regionPt } : {}),
        };
      }

      if (format === "jpeg") {
        if (outPng !== pngBytes) {
          await fs.writeFile(tmpPng, outPng);
        }
        const quality = Math.max(1, Math.min(100, opts.quality ?? 80));
        await this.execCommandFn(
          "sips",
          ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), tmpPng, "--out", tmpJpg],
          { env: this.env(), timeoutMs: 6000 },
        );
        const jpgBuf = await fs.readFile(tmpJpg);
        return {
          buffer: jpgBuf,
          mimeType: "image/jpeg",
          width: rgba.width,
          height: rgba.height,
          display: { ...display, bounds: { ...display.bounds } },
          displays: displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
          scale: display.scaleFactor,
          capturedAt: this.nowMsFn(),
          seq: ++this.frameSeq,
          rawRgba: rgba.data,
          rawWidth: rgba.width,
          rawHeight: rgba.height,
          ...(regionPt !== undefined ? { regionPt } : {}),
        };
      }

      return {
        buffer: outPng,
        mimeType: "image/png",
        width: rgba.width,
        height: rgba.height,
        display: { ...display, bounds: { ...display.bounds } },
        displays: displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
        scale: display.scaleFactor,
        capturedAt: this.nowMsFn(),
        seq: ++this.frameSeq,
        rawRgba: rgba.data,
        rawWidth: rgba.width,
        rawHeight: rgba.height,
        ...(regionPt !== undefined ? { regionPt } : {}),
      };
    } finally {
      await fs.rm(tmpPng, { force: true }).catch(() => undefined);
      await fs.rm(tmpJpg, { force: true }).catch(() => undefined);
    }
  }

  async listWindows(): Promise<WindowInfo[]> {
    const [rawWins, displays, procs] = await Promise.all([
      this.runJxa<
        Array<{
          id: string;
          title: string;
          appName: string;
          pid: number;
          bounds: Rect;
          focused: boolean;
          minimized: boolean;
          maximized: boolean;
          visible: boolean;
        }>
      >(`
        ObjC.import("Cocoa");
        ObjC.import("CoreGraphics");
        const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
        const frontPid = front ? Number(front.processIdentifier) : -1;
        const list = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0);
        const arr = ObjC.deepUnwrap(list) || [];
        const out = [];
        let seenFront = false;
        for (let i = 0; i < arr.length; i++) {
          const w = arr[i];
          const layer = Number(w.kCGWindowLayer || 0);
          if (layer !== 0) continue;
          const b = w.kCGWindowBounds || {};
          const bw = Number(b.Width || 0), bh = Number(b.Height || 0);
          if (bw <= 0 || bh <= 0) continue;
          const pid = Number(w.kCGWindowOwnerPID || 0);
          const isFocused = pid === frontPid && !seenFront;
          if (isFocused) seenFront = true;
          out.push({
            id: String(w.kCGWindowNumber || ""),
            title: String(w.kCGWindowName || ""),
            appName: String(w.kCGWindowOwnerName || ""),
            pid,
            bounds: { x: Number(b.X || 0), y: Number(b.Y || 0), width: bw, height: bh },
            focused: isFocused,
            minimized: false,
            maximized: false,
            visible: true
          });
        }
        JSON.stringify(out);
      `),
      this.cachedDisplays.length > 0 ? Promise.resolve(this.cachedDisplays) : this.listDisplays(),
      this.listProcesses().catch(() => [] as ProcessInfo[]),
    ]);

    const startTimeByPid = new Map<number, number>();
    for (const p of procs) {
      if (p.startTime !== undefined) startTimeByPid.set(p.pid, p.startTime);
    }

    return rawWins.map((w) => {
      const cx = w.bounds.x + w.bounds.width / 2;
      const cy = w.bounds.y + w.bounds.height / 2;
      let monIdx = 0;
      let dispId = displays[0]?.id;
      for (let i = 0; i < displays.length; i += 1) {
        const b = displays[i]!.bounds;
        if (cx >= b.x && cx < b.x + b.width && cy >= b.y && cy < b.y + b.height) {
          monIdx = i;
          dispId = displays[i]!.id;
          break;
        }
      }
      const st = startTimeByPid.get(w.pid);
      return {
        ...w,
        ...(st !== undefined ? { startTime: st } : {}),
        ...(dispId !== undefined ? { displayId: dispId, monitorIndex: monIdx } : {}),
      };
    });
  }

  async queryAccessibility(opts: AxQueryOptions): Promise<AxSnapshot> {
    const windows = await this.listWindows();
    let win: WindowInfo | undefined;
    if (opts.windowId) {
      win = windows.find((w) => w.id === opts.windowId);
    } else if (opts.pid !== undefined) {
      win = windows.find((w) => w.pid === opts.pid && w.visible);
    } else {
      win = windows.find((w) => w.focused && w.visible) ?? windows.find((w) => w.visible);
    }

    const tableId = `ax-${this.tableEpoch}-${win?.id ?? "desktop"}`;
    const includeStatic = opts.includeStatic ?? !opts.actionableOnly;
    const filterKey = JSON.stringify({
      role: opts.role?.trim().toLowerCase() ?? null,
      name: opts.name?.trim().toLowerCase() ?? null,
      actionableOnly: Boolean(opts.actionableOnly),
      includeStatic,
      maxElements: opts.maxElements ?? null,
      clipToFrame: opts.clipToFrame ?? null,
    });
    const lastEntry = this.lastAxHashByTable.get(tableId);
    const prevHash =
      opts.prevHash !== undefined
        ? opts.prevHash
        : lastEntry?.filterKey === filterKey
          ? lastEntry.hash
          : undefined;

    const jxaAx = await this.runJxa<{
      app: string;
      pid: number;
      windowTitle?: string;
      elements: AxElement[];
    }>(
      `
      ObjC.import("Cocoa");
      ObjC.import("ApplicationServices");
      const p = __ANCILLA_PAYLOAD__;
      let targetPid = Number(p.pid || 0);
      let appName = String(p.appName || "");
      if (!targetPid) {
        const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
        if (front) {
          targetPid = Number(front.processIdentifier);
          if (!appName) appName = String(ObjC.unwrap(front.localizedName) || "");
        }
      }
      if (!targetPid) {
        JSON.stringify({ app: appName || "Desktop", pid: 0, elements: [] });
      } else {
        const appEl = $.AXUIElementCreateApplication(targetPid);
        function getAttr(el, attr) {
          const out = Ref();
          const err = $.AXUIElementCopyAttributeValue(el, attr, out);
          if (err !== 0 || !out[0]) return null;
          return out[0];
        }
        function getStr(el, attr) {
          const v = getAttr(el, attr);
          if (!v) return "";
          const u = ObjC.unwrap(v);
          return u === undefined || u === null ? "" : String(u);
        }
        function getBool(el, attr, defVal) {
          const v = getAttr(el, attr);
          if (!v) return defVal;
          const u = ObjC.unwrap(v);
          return typeof u === "boolean" ? u : defVal;
        }
        function getBounds(el) {
          const posVal = getAttr(el, "AXPosition");
          const sizeVal = getAttr(el, "AXSize");
          if (!posVal || !sizeVal) return { x: 0, y: 0, width: 0, height: 0 };
          const pt = Ref($.CGPoint);
          const sz = Ref($.CGSize);
          $.AXValueGetValue(posVal, 1, pt);
          $.AXValueGetValue(sizeVal, 2, sz);
          return { x: Number(pt[0].x), y: Number(pt[0].y), width: Number(sz[0].width), height: Number(sz[0].height) };
        }
        function getActions(el) {
          const out = Ref();
          if ($.AXUIElementCopyActionNames(el, out) !== 0 || !out[0]) return [];
          const arr = ObjC.deepUnwrap(out[0]) || [];
          const mapped = [];
          for (const a of arr) {
            if (a === "AXPress" || a === "AXConfirm") { if (mapped.indexOf("press") < 0) mapped.push("press"); }
            else if (a === "AXShowMenu") { if (mapped.indexOf("select") < 0) mapped.push("select"); }
          }
          return mapped;
        }
        let rootWin = getAttr(appEl, "AXFocusedWindow");
        if (!rootWin) {
          const wins = getAttr(appEl, "AXWindows");
          if (wins && Number($.CFArrayGetCount(wins)) > 0) {
            rootWin = $.CFArrayGetValueAtIndex(wins, 0);
          }
        }
        const winTitle = rootWin ? getStr(rootWin, "AXTitle") : String(p.windowTitle || "");
        const elements = [];
        const maxNodes = 400, maxDepth = 25;
        function walk(el, parentId, depth, pathId) {
          if (!el || elements.length >= maxNodes || depth > maxDepth) return;
          const role = getStr(el, "AXRole") || "AXUnknown";
          const subrole = getStr(el, "AXSubrole");
          const isPw = role === "AXSecureTextField" || subrole === "AXSecureTextField";
          const name = getStr(el, "AXTitle") || getStr(el, "AXDescription");
          const desc = getStr(el, "AXDescription");
          const bounds = getBounds(el);
          const enabled = getBool(el, "AXEnabled", true);
          const focused = getBool(el, "AXFocused", false);
          const actions = isPw ? [] : getActions(el);
          let val;
          if (!isPw) {
            const rawVal = getStr(el, "AXValue");
            if (rawVal) val = rawVal.slice(0, 400);
          }
          if (!isPw && (role === "AXTextField" || role === "AXTextArea" || role === "AXComboBox")) {
            if (actions.indexOf("type") < 0) actions.push("type");
          }
          elements.push({
            ref: elements.length + 1,
            nodeId: pathId,
            ...(parentId ? { parentId } : {}),
            role,
            name,
            ...(val !== undefined ? { value: val } : {}),
            ...(desc ? { description: desc } : {}),
            bounds,
            enabled,
            focused,
            visible: bounds.width > 0 && bounds.height > 0,
            actionable: actions.length > 0,
            ...(isPw ? { isPassword: true } : {}),
            ...(actions.length > 0 ? { actions } : {})
          });
          if (isPw) return;
          const children = getAttr(el, "AXChildren");
          if (children) {
            const cnt = Number($.CFArrayGetCount(children));
            for (let i = 0; i < cnt && elements.length < maxNodes; i++) {
              walk($.CFArrayGetValueAtIndex(children, i), pathId, depth + 1, pathId + "." + i);
            }
          }
        }
        if (rootWin) walk(rootWin, null, 0, "0");
        JSON.stringify({ app: appName || "App", pid: targetPid, windowTitle: winTitle, elements });
      }
      `,
      {
        pid: win?.pid ?? opts.pid ?? 0,
        appName: win?.appName ?? "",
        windowTitle: win?.title ?? "",
      },
    );

    const resolvedPid = win?.pid || jxaAx.pid || 0;
    const startTime = win?.startTime ?? (resolvedPid > 0 ? (await this.inspectProcess(resolvedPid))?.startTime ?? 0 : 0);
    const rawElements = jxaAx.elements ?? [];

    const hasElementFilter = Boolean(opts.role || opts.name || opts.actionableOnly);
    let elementsForSnapshot: AxElement[];
    let suppressedFromFull = 0;
    if (hasElementFilter) {
      const { safe, suppressedCount } = filterSecureAxTree(rawElements);
      suppressedFromFull = suppressedCount;
      const roleLow = opts.role?.trim().toLowerCase();
      const roleNorm = opts.role ? normalizeAxRole(opts.role) : null;
      const nameLow = opts.name?.trim().toLowerCase();
      elementsForSnapshot = safe.filter((el) => {
        if (opts.actionableOnly && !isAxElementActionable(el)) return false;
        if (roleLow && el.role.toLowerCase() !== roleLow && normalizeAxRole(el.role) !== roleNorm) return false;
        if (nameLow && !el.name.toLowerCase().includes(nameLow)) return false;
        return true;
      });
    } else {
      elementsForSnapshot = rawElements;
    }

    const snapshot = buildAxSnapshot({
      app: win?.appName || jxaAx.app || "Desktop",
      pid: resolvedPid,
      startTime,
      windowId: win?.id ?? opts.windowId,
      windowTitle: win?.title ?? jxaAx.windowTitle,
      tableId,
      seq: ++this.axSeq,
      elements: elementsForSnapshot,
      windows,
      maxElements: opts.maxElements,
      prevHash,
      prevTableId: opts.prevTableId,
      includeStatic,
      clipToFrame: opts.clipToFrame,
    });

    if (hasElementFilter && suppressedFromFull > 0) {
      snapshot.suppressedSensitiveCount = suppressedFromFull;
      snapshot.textTable = formatAxTable(snapshot);
    }

    if (win) this.lastAxSnapshotByWindow.set(win.id, snapshot);
    this.lastAxSnapshotByWindow.set(tableId, snapshot);
    this.lastAxHashByTable.set(tableId, { filterKey, hash: snapshot.hash });
    return snapshot;
  }

  private async resolveActionGlobalPoint(
    x: number,
    y: number,
    coordSpace?: CoordSpace,
    displayId?: string,
  ): Promise<Point> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new PerceptionError("INVALID_COORDINATE", `Invalid coordinate (${x}, ${y})`);
    }
    const space: CoordSpace = coordSpace ?? (displayId ? "frame" : "global");
    if (space === "global") return { x, y };
    const display = await this.resolveDisplay(displayId);
    if (space === "display") return { x: display.bounds.x + x, y: display.bounds.y + y };
    if (space === "norm1000") {
      const fp = norm1000ToFrame(x, y, display.width, display.height);
      return frameToGlobal(fp.x, fp.y, display.width, display.height, display);
    }
    return frameToGlobal(x, y, display.width, display.height, display);
  }

  private async verifyTargetBind(
    bind?: ProcessBind,
  ): Promise<{ ok: true } | { ok: false; errorCode: string; error: string }> {
    if (!bind) return { ok: true };
    const proc = await this.inspectProcess(bind.pid);
    if (!proc || proc.startTime === undefined || proc.startTime !== bind.startTime) {
      return {
        ok: false,
        errorCode: "stale_target",
        error: `Bound process pid=${bind.pid} startTime=${bind.startTime} is no longer active`,
      };
    }
    if (bind.windowId) {
      const wins = await this.listWindows();
      const win = wins.find((w) => w.id === bind.windowId && w.visible && !w.minimized);
      if (!win || win.pid !== bind.pid || (win.startTime !== undefined && win.startTime !== bind.startTime)) {
        return {
          ok: false,
          errorCode: "off_target_window",
          error: `Bound window ${bind.windowId} is missing or mismatched`,
        };
      }
    }
    return { ok: true };
  }

  private toWindowSummary(win?: WindowInfo): WindowSummary | undefined {
    if (!win) return undefined;
    return {
      id: win.id,
      title: win.title,
      appName: win.appName,
      pid: win.pid,
      ...(win.startTime !== undefined ? { startTime: win.startTime } : {}),
      bounds: { ...win.bounds },
    };
  }

  private async postCgHid(payload: Record<string, unknown>): Promise<{ ok: boolean; errorCode?: string; error?: string }> {
    return await this.runJxa<{ ok: boolean; errorCode?: string; error?: string }>(
      `
      ObjC.import("ApplicationServices");
      ObjC.import("CoreGraphics");
      const p = __ANCILLA_PAYLOAD__;
      const TAG = ${MACOS_CGEVENT_TAG};
      const kCGEventSourceUserData = 42;
      function tagAndPost(ev) {
        if (!ev) return;
        $.CGEventSetIntegerValueField(ev, kCGEventSourceUserData, TAG);
        $.CGEventPost($.kCGHIDEventTap, ev);
      }
      function modMask(mods) {
        let m = 0;
        for (const s of (mods || [])) {
          const l = String(s).toLowerCase();
          if (l === "cmd" || l === "command" || l === "meta" || l === "super") m |= $.kCGEventFlagMaskCommand;
          else if (l === "shift") m |= $.kCGEventFlagMaskShift;
          else if (l === "ctrl" || l === "control") m |= $.kCGEventFlagMaskControl;
          else if (l === "alt" || l === "option") m |= $.kCGEventFlagMaskAlternate;
        }
        return m;
      }
      function mouseTypes(btn) {
        if (btn === "right") return [$.kCGEventRightMouseDown, $.kCGEventRightMouseUp, $.kCGEventRightMouseDragged, $.kCGMouseButtonRight];
        if (btn === "middle") return [$.kCGEventOtherMouseDown, $.kCGEventOtherMouseUp, $.kCGEventOtherMouseDragged, $.kCGMouseButtonCenter];
        return [$.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp, $.kCGEventLeftMouseDragged, $.kCGMouseButtonLeft];
      }
      function currentCursor() {
        const tmp = $.CGEventCreate(null);
        const pt = $.CGEventGetLocation(tmp);
        return { x: Number(pt.x), y: Number(pt.y) };
      }

      const kind = p.kind;
      if (kind === "move") {
        tagAndPost($.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, { x: p.x, y: p.y }, 0));
      } else if (kind === "click") {
        const pt = (p.x !== undefined && p.y !== undefined) ? { x: p.x, y: p.y } : currentCursor();
        const [dn, up, _dr, btn] = mouseTypes(p.button);
        const flags = modMask(p.modifiers);
        const count = Math.max(1, Math.min(3, Number(p.count || 1)));
        tagAndPost($.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, 0));
        for (let i = 1; i <= count; i++) {
          const evD = $.CGEventCreateMouseEvent(null, dn, pt, btn);
          if (flags) $.CGEventSetFlags(evD, flags);
          $.CGEventSetIntegerValueField(evD, $.kCGEventMouseEventClickState, i);
          tagAndPost(evD);
          const evU = $.CGEventCreateMouseEvent(null, up, pt, btn);
          if (flags) $.CGEventSetFlags(evU, flags);
          $.CGEventSetIntegerValueField(evU, $.kCGEventMouseEventClickState, i);
          tagAndPost(evU);
        }
      } else if (kind === "hold_mouse") {
        const pt = (p.x !== undefined && p.y !== undefined) ? { x: p.x, y: p.y } : currentCursor();
        const [dn, _up, _dr, btn] = mouseTypes(p.button);
        tagAndPost($.CGEventCreateMouseEvent(null, dn, pt, btn));
      } else if (kind === "release_mouse") {
        const pt = (p.x !== undefined && p.y !== undefined) ? { x: p.x, y: p.y } : currentCursor();
        const [_dn, up, _dr, btn] = mouseTypes(p.button);
        tagAndPost($.CGEventCreateMouseEvent(null, up, pt, btn));
      } else if (kind === "drag") {
        const [dn, up, dr, btn] = mouseTypes(p.button);
        const steps = Math.max(2, Math.min(60, Number(p.steps || 10)));
        const sleepSec = Math.max(0, Number(p.durationMs || 120)) / 1000.0 / steps;
        tagAndPost($.CGEventCreateMouseEvent(null, dn, { x: p.fromX, y: p.fromY }, btn));
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const cx = p.fromX + (p.toX - p.fromX) * t;
          const cy = p.fromY + (p.toY - p.fromY) * t;
          tagAndPost($.CGEventCreateMouseEvent(null, dr, { x: cx, y: cy }, btn));
          if (sleepSec > 0) delay(sleepSec);
        }
        tagAndPost($.CGEventCreateMouseEvent(null, up, { x: p.toX, y: p.toY }, btn));
      } else if (kind === "scroll") {
        if (p.x !== undefined && p.y !== undefined) {
          tagAndPost($.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, { x: p.x, y: p.y }, 0));
        }
        const dyPx = -Math.round(Number(p.dy || 0) * Number(p.clicks || 1) * 40);
        const dxPx = -Math.round(Number(p.dx || 0) * Number(p.clicks || 1) * 40);
        tagAndPost($.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitPixel, 2, dyPx, dxPx));
      } else if (kind === "press_key") {
        const flags = modMask(p.modifiers);
        const rep = Math.max(1, Math.min(100, Number(p.repeat || 1)));
        for (let r = 0; r < rep; r++) {
          const evD = $.CGEventCreateKeyboardEvent(null, p.keyCode, true);
          if (flags) $.CGEventSetFlags(evD, flags);
          tagAndPost(evD);
          const evU = $.CGEventCreateKeyboardEvent(null, p.keyCode, false);
          if (flags) $.CGEventSetFlags(evU, flags);
          tagAndPost(evU);
        }
      } else if (kind === "hold_key") {
        tagAndPost($.CGEventCreateKeyboardEvent(null, p.keyCode, true));
      } else if (kind === "release_key") {
        tagAndPost($.CGEventCreateKeyboardEvent(null, p.keyCode, false));
      } else if (kind === "type_unicode_chunks") {
        const flags = modMask(p.modifiers);
        const rep = Math.max(1, Math.min(100, Number(p.repeat || 1)));
        for (let r = 0; r < rep; r++) {
          for (const chunk of (p.chunks || [])) {
            const ns = $.NSString.stringWithString(chunk);
            const len = Number(ns.length);
            const buf = Ref("uint16", len);
            ns.getCharactersRange(buf, $.NSMakeRange(0, len));
            const evD = $.CGEventCreateKeyboardEvent(null, 0, true);
            $.CGEventKeyboardSetUnicodeString(evD, len, buf);
            if (flags) $.CGEventSetFlags(evD, flags);
            tagAndPost(evD);
            const evU = $.CGEventCreateKeyboardEvent(null, 0, false);
            $.CGEventKeyboardSetUnicodeString(evU, len, buf);
            if (flags) $.CGEventSetFlags(evU, flags);
            tagAndPost(evU);
          }
        }
      }
      JSON.stringify({ ok: true });
      `,
      payload,
    );
  }

  async executeGuiAction(
    action: GuiAction,
    opts?: { targetBind?: ProcessBind; axOnly?: boolean; signal?: AbortSignal },
  ): Promise<BackendActionResult> {
    if (opts?.signal?.aborted) {
      return { ok: false, action: action.kind, errorCode: "aborted", error: "Action aborted" };
    }

    const bindCheck = await this.verifyTargetBind(opts?.targetBind);
    if (!bindCheck.ok) {
      return { ok: false, action: action.kind, errorCode: bindCheck.errorCode, error: bindCheck.error };
    }

    if (action.kind === "ax_press" || action.kind === "ax_type" || action.kind === "ax_focus") {
      const wins = await this.listWindows();
      const focusedWin = wins.find((w) => w.focused && w.visible) ?? wins.find((w) => w.visible);
      let snapshot: AxSnapshot | undefined = action.tableId
        ? this.lastAxSnapshotByWindow.get(action.tableId)
        : focusedWin
          ? this.lastAxSnapshotByWindow.get(focusedWin.id)
          : undefined;
      if (!snapshot) {
        snapshot = await this.queryAccessibility({ windowId: focusedWin?.id });
      }
      if (action.tableId && action.tableId !== snapshot.tableId) {
        return { ok: false, action: action.kind, tier: "ax", errorCode: "stale_target", error: "AX tableId mismatch" };
      }

      const axEl = snapshot.elements.find((e) => e.ref === action.ref);
      if (!axEl) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "stale_target",
          error: `Element #${action.ref} not found or suppressed`,
        };
      }
      if (isPasswordOrSecureElement(axEl)) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "secure_element_blocked",
          error: "Secure element interaction blocked",
        };
      }
      if (!axEl.enabled) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "element_disabled",
          error: `Element #${action.ref} is disabled`,
        };
      }
      if (opts?.axOnly && !axEl.actionable) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "ax_focus_failed",
          error: `Element #${action.ref} is not actionable in axOnly mode`,
        };
      }

      const res = await this.runJxa<{ ok: boolean; errorCode?: string; error?: string }>(
        `
        ObjC.import("ApplicationServices");
        const p = __ANCILLA_PAYLOAD__;
        const appEl = $.AXUIElementCreateApplication(Number(p.pid));
        function getAttr(el, attr) {
          const out = Ref();
          if ($.AXUIElementCopyAttributeValue(el, attr, out) !== 0 || !out[0]) return null;
          return out[0];
        }
        function getStr(el, attr) {
          const v = getAttr(el, attr);
          return v ? String(ObjC.unwrap(v) || "") : "";
        }
        let rootWin = getAttr(appEl, "AXFocusedWindow");
        if (!rootWin) {
          const wins = getAttr(appEl, "AXWindows");
          if (wins && Number($.CFArrayGetCount(wins)) > 0) rootWin = $.CFArrayGetValueAtIndex(wins, 0);
        }
        let target = rootWin;
        if (target && p.nodeId && p.nodeId !== "0") {
          const parts = String(p.nodeId).split(".").slice(1);
          for (const idxStr of parts) {
            const ch = getAttr(target, "AXChildren");
            const idx = Number(idxStr);
            if (!ch || idx < 0 || idx >= Number($.CFArrayGetCount(ch))) { target = null; break; }
            target = $.CFArrayGetValueAtIndex(ch, idx);
          }
        }
        if (!target) {
          JSON.stringify({ ok: false, errorCode: "stale_target", error: "AX node path no longer valid" });
        } else {
          const role = getStr(target, "AXRole");
          const subrole = getStr(target, "AXSubrole");
          if (role === "AXSecureTextField" || subrole === "AXSecureTextField") {
            JSON.stringify({ ok: false, errorCode: "secure_element_blocked", error: "Secure element blocked" });
          } else if (p.kind === "ax_focus") {
            const err = $.AXUIElementSetAttributeValue(target, "AXFocused", $.kCFBooleanTrue);
            JSON.stringify(err === 0 ? { ok: true } : { ok: false, errorCode: "ax_focus_failed", error: "AXFocused failed: " + err });
          } else if (p.kind === "ax_press") {
            const err = $.AXUIElementPerformAction(target, "AXPress");
            JSON.stringify(err === 0 ? { ok: true } : { ok: false, errorCode: "ax_focus_failed", error: "AXPress failed: " + err });
          } else if (p.kind === "ax_type") {
            $.AXUIElementSetAttributeValue(target, "AXFocused", $.kCFBooleanTrue);
            const cur = p.clearFirst ? "" : getStr(target, "AXValue");
            const err = $.AXUIElementSetAttributeValue(target, "AXValue", $(cur + String(p.text || "")));
            JSON.stringify(err === 0 ? { ok: true } : { ok: false, errorCode: "ax_focus_failed", error: "AXValue set failed: " + err });
          } else {
            JSON.stringify({ ok: false, errorCode: "unsupported_action", error: "Unknown AX action" });
          }
        }
        `,
        {
          kind: action.kind,
          pid: snapshot.pid,
          nodeId: axEl.nodeId ?? "0",
          ...(action.kind === "ax_type" ? { text: action.text, clearFirst: Boolean(action.clearFirst) } : {}),
        },
      );

      if (!res.ok) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: res.errorCode ?? "ax_focus_failed",
          error: res.error ?? "AX action failed",
        };
      }

      if (action.kind === "ax_type" && action.submit) {
        await this.postCgHid({ kind: "press_key", keyCode: 36, modifiers: [], repeat: 1 });
      }

      const elSummary: AxElementSummary = {
        ref: axEl.ref,
        role: axEl.role,
        name: axEl.name,
        bounds: { ...axEl.bounds },
      };
      return {
        ok: true,
        action: action.kind,
        tier: "ax",
        activeWindow: this.toWindowSummary(focusedWin),
        focusedElement: elSummary,
        changedRect: { ...axEl.bounds },
        ...(snapshot.pid > 0
          ? {
              targetBound: {
                pid: snapshot.pid,
                startTime: snapshot.startTime,
                ...(snapshot.windowId ? { windowId: snapshot.windowId } : {}),
                appName: snapshot.app,
              },
            }
          : {}),
      };
    }

    if (action.kind === "release_all") {
      await this.releaseAll();
      return { ok: true, action: "release_all", tier: "hid" };
    }

    if (action.kind === "move") {
      const pt = await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId);
      await this.postCgHid({ kind: "move", x: pt.x, y: pt.y });
      return { ok: true, action: "move", tier: "hid" };
    }

    if (action.kind === "click" || action.kind === "double_click") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      await this.postCgHid({
        kind: "click",
        ...(pt ? { x: pt.x, y: pt.y } : {}),
        button: action.button ?? "left",
        count: action.kind === "double_click" ? 2 : (action.count ?? 1),
        modifiers: action.kind === "click" ? (action.modifiers ?? []) : [],
      });
      return { ok: true, action: action.kind, tier: "hid" };
    }

    if (action.kind === "hold_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const button: MouseButton = action.button ?? "left";
      await this.postCgHid({ kind: "hold_mouse", ...(pt ? { x: pt.x, y: pt.y } : {}), button });
      this.heldButtons.add(button);
      if (!this.dragOrigin && pt) this.dragOrigin = { ...pt };
      return { ok: true, action: "hold_mouse", tier: "hid" };
    }

    if (action.kind === "release_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const button: MouseButton = action.button ?? "left";
      await this.postCgHid({ kind: "release_mouse", ...(pt ? { x: pt.x, y: pt.y } : {}), button });
      this.heldButtons.delete(button);
      if (this.heldButtons.size === 0) this.dragOrigin = null;
      return { ok: true, action: "release_mouse", tier: "hid" };
    }

    if (action.kind === "drag") {
      const fromPt = await this.resolveActionGlobalPoint(action.fromX, action.fromY, action.coordSpace, action.displayId);
      const toPt = await this.resolveActionGlobalPoint(action.toX, action.toY, action.coordSpace, action.displayId);
      const button: MouseButton = action.button ?? "left";
      this.heldButtons.add(button);
      this.dragOrigin = { ...fromPt };
      try {
        await this.postCgHid({
          kind: "drag",
          fromX: fromPt.x,
          fromY: fromPt.y,
          toX: toPt.x,
          toY: toPt.y,
          button,
          steps: action.steps ?? 10,
          durationMs: action.durationMs ?? 120,
        });
      } finally {
        this.heldButtons.delete(button);
        this.dragOrigin = null;
      }
      return {
        ok: true,
        action: "drag",
        tier: "hid",
        changedRect: {
          x: Math.min(fromPt.x, toPt.x),
          y: Math.min(fromPt.y, toPt.y),
          width: Math.max(1, Math.abs(toPt.x - fromPt.x)),
          height: Math.max(1, Math.abs(toPt.y - fromPt.y)),
        },
      };
    }

    if (action.kind === "scroll") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      await this.postCgHid({
        kind: "scroll",
        ...(pt ? { x: pt.x, y: pt.y } : {}),
        dx: action.dx ?? 0,
        dy: action.dy ?? 0,
        clicks: action.clicks ?? 1,
      });
      return { ok: true, action: "scroll", tier: "hid" };
    }

    if (action.kind === "type_text") {
      if (action.clearFirst) {
        await this.postCgHid({ kind: "press_key", keyCode: 0, modifiers: ["cmd"], repeat: 1 });
        await this.postCgHid({ kind: "press_key", keyCode: 51, modifiers: [], repeat: 1 });
      }
      if (action.pasteFastPath && action.text.length > 64) {
        const prev = await this.clipboardRead("text").catch(() => ({ kind: "empty" as const }));
        try {
          await this.clipboardWrite({ kind: "text", text: action.text });
          await this.postCgHid({ kind: "press_key", keyCode: 9, modifiers: ["cmd"], repeat: 1 });
          await new Promise((r) => setTimeout(r, 30));
        } finally {
          if (prev.kind === "text" && prev.text !== undefined) {
            await this.clipboardWrite({ kind: "text", text: prev.text }).catch(() => undefined);
          }
        }
      } else {
        const chunks = chunkUtf16Safe(action.text, 16);
        await this.postCgHid({ kind: "type_unicode_chunks", chunks });
      }
      if (action.submit) {
        await this.postCgHid({ kind: "press_key", keyCode: 36, modifiers: [], repeat: 1 });
      }
      return { ok: true, action: "type_text", tier: "hid" };
    }

    if (action.kind === "press_key") {
      const resolved = resolveMacosKeyCode(action.key);
      if (!resolved) {
        const chunks = chunkUtf16Safe(action.key, 16);
        await this.postCgHid({
          kind: "type_unicode_chunks",
          chunks,
          modifiers: action.modifiers ?? [],
          repeat: action.repeat ?? 1,
        });
        return { ok: true, action: "press_key", tier: "hid" };
      }
      await this.postCgHid({
        kind: "press_key",
        keyCode: resolved.code,
        modifiers: action.modifiers ?? [],
        repeat: action.repeat ?? 1,
      });
      return { ok: true, action: "press_key", tier: "hid" };
    }

    if (action.kind === "hold_key") {
      const resolved = resolveMacosKeyCode(action.key);
      if (!resolved) {
        return { ok: false, action: "hold_key", tier: "hid", errorCode: "unsupported_action", error: `Unknown key: ${action.key}` };
      }
      await this.postCgHid({ kind: "hold_key", keyCode: resolved.code });
      if (!this.heldKeys.includes(action.key)) this.heldKeys.push(action.key);
      return { ok: true, action: "hold_key", tier: "hid" };
    }

    if (action.kind === "release_key") {
      const resolved = resolveMacosKeyCode(action.key);
      if (!resolved) {
        return { ok: false, action: "release_key", tier: "hid", errorCode: "unsupported_action", error: `Unknown key: ${action.key}` };
      }
      await this.postCgHid({ kind: "release_key", keyCode: resolved.code });
      const idx = this.heldKeys.lastIndexOf(action.key);
      if (idx >= 0) this.heldKeys.splice(idx, 1);
      return { ok: true, action: "release_key", tier: "hid" };
    }

    return { ok: false, action: "unknown", errorCode: "unsupported_action", error: "Unsupported GUI action" };
  }

  async releaseAll(opts?: { dragOrigin?: Point }): Promise<void> {
    const origin = opts?.dragOrigin ?? (this.heldButtons.size > 0 ? this.dragOrigin : null);
    const buttons = [...this.heldButtons];
    const keys = [...this.heldKeys];
    this.heldButtons.clear();
    this.dragOrigin = null;
    this.heldKeys.length = 0;

    if (buttons.length > 0 && origin) {
      await this.postCgHid({ kind: "move", x: origin.x, y: origin.y });
    }
    for (const btn of buttons) {
      await this.postCgHid({ kind: "release_mouse", button: btn });
    }
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const resolved = resolveMacosKeyCode(keys[i]!);
      if (resolved) {
        await this.postCgHid({ kind: "release_key", keyCode: resolved.code });
      }
    }
    // Release standard macOS modifier virtual keycodes (Cmd, Shift, Alt/Option, Ctrl)
    for (const modCode of [55, 56, 58, 59, 60, 61, 62]) {
      await this.postCgHid({ kind: "release_key", keyCode: modCode });
    }
  }

  async manageWindow(cmd: WindowCommand): Promise<WindowInfo | { ok: boolean }> {
    if (cmd.op === "focus") {
      const wins = await this.listWindows();
      const win = wins.find(
        (w) =>
          (cmd.windowId && w.id === cmd.windowId) ||
          (cmd.pid !== undefined && w.pid === cmd.pid) ||
          (cmd.title && w.title.toLowerCase().includes(cmd.title.toLowerCase())) ||
          (cmd.appName && w.appName.toLowerCase().includes(cmd.appName.toLowerCase())),
      );
      if (!win) return { ok: false };
      await this.runJxa(
        `
        ObjC.import("Cocoa");
        ObjC.import("ApplicationServices");
        const p = __ANCILLA_PAYLOAD__;
        const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(p.pid));
        if (app) app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
        const appEl = $.AXUIElementCreateApplication(Number(p.pid));
        const out = Ref();
        if ($.AXUIElementCopyAttributeValue(appEl, "AXFocusedWindow", out) === 0 && out[0]) {
          $.AXUIElementPerformAction(out[0], "AXRaise");
        }
        JSON.stringify({ ok: true });
        `,
        { pid: win.pid },
      );
      return { ...win, focused: true };
    }

    if (cmd.op === "move_resize") {
      const space: CoordSpace = cmd.coordSpace ?? "global";
      if (cmd.x !== undefined && !Number.isFinite(cmd.x)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} x: ${cmd.x}`);
      }
      if (cmd.y !== undefined && !Number.isFinite(cmd.y)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} y: ${cmd.y}`);
      }
      if (cmd.width !== undefined && (!Number.isFinite(cmd.width) || cmd.width <= 0)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} width: ${cmd.width}`);
      }
      if (cmd.height !== undefined && (!Number.isFinite(cmd.height) || cmd.height <= 0)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} height: ${cmd.height}`);
      }

      const wins = await this.listWindows();
      const win = wins.find((w) => w.id === cmd.windowId);
      if (!win) return { ok: false };
      const display = await this.resolveDisplay(win.displayId);
      const ptPerPxX = display.bounds.width / Math.max(1, display.width);
      const ptPerPxY = display.bounds.height / Math.max(1, display.height);

      let newX = win.bounds.x;
      let newY = win.bounds.y;
      let newW = win.bounds.width;
      let newH = win.bounds.height;

      if (space === "norm1000") {
        if (cmd.x !== undefined) newX = display.bounds.x + norm1000ToAxis(cmd.x, display.width) * ptPerPxX;
        if (cmd.y !== undefined) newY = display.bounds.y + norm1000ToAxis(cmd.y, display.height) * ptPerPxY;
        if (cmd.width !== undefined) newW = Math.max(1, Math.round((Math.max(0, Math.min(1000, cmd.width)) / 1000) * display.bounds.width));
        if (cmd.height !== undefined) newH = Math.max(1, Math.round((Math.max(0, Math.min(1000, cmd.height)) / 1000) * display.bounds.height));
      } else if (space === "frame") {
        if (cmd.x !== undefined) newX = display.bounds.x + cmd.x * ptPerPxX;
        if (cmd.y !== undefined) newY = display.bounds.y + cmd.y * ptPerPxY;
        if (cmd.width !== undefined) newW = Math.max(1, cmd.width * ptPerPxX);
        if (cmd.height !== undefined) newH = Math.max(1, cmd.height * ptPerPxY);
      } else if (space === "display") {
        if (cmd.x !== undefined) newX = display.bounds.x + cmd.x;
        if (cmd.y !== undefined) newY = display.bounds.y + cmd.y;
        if (cmd.width !== undefined) newW = cmd.width;
        if (cmd.height !== undefined) newH = cmd.height;
      } else {
        if (cmd.x !== undefined) newX = cmd.x;
        if (cmd.y !== undefined) newY = cmd.y;
        if (cmd.width !== undefined) newW = cmd.width;
        if (cmd.height !== undefined) newH = cmd.height;
      }

      await this.runJxa(
        `
        ObjC.import("ApplicationServices");
        const p = __ANCILLA_PAYLOAD__;
        const appEl = $.AXUIElementCreateApplication(Number(p.pid));
        const out = Ref();
        let winEl = null;
        if ($.AXUIElementCopyAttributeValue(appEl, "AXFocusedWindow", out) === 0 && out[0]) {
          winEl = out[0];
        } else {
          const winsOut = Ref();
          if ($.AXUIElementCopyAttributeValue(appEl, "AXWindows", winsOut) === 0 && winsOut[0] && Number($.CFArrayGetCount(winsOut[0])) > 0) {
            winEl = $.CFArrayGetValueAtIndex(winsOut[0], 0);
          }
        }
        if (winEl) {
          const pt = Ref($.CGPoint);
          pt[0].x = p.x; pt[0].y = p.y;
          const sz = Ref($.CGSize);
          sz[0].width = p.width; sz[0].height = p.height;
          $.AXUIElementSetAttributeValue(winEl, "AXPosition", $.AXValueCreate(1, pt));
          $.AXUIElementSetAttributeValue(winEl, "AXSize", $.AXValueCreate(2, sz));
        }
        JSON.stringify({ ok: true });
        `,
        { pid: win.pid, x: newX, y: newY, width: newW, height: newH },
      );

      return { ...win, bounds: { x: newX, y: newY, width: newW, height: newH } };
    }

    if (cmd.op === "state") {
      const wins = await this.listWindows();
      const win = wins.find((w) => w.id === cmd.windowId);
      if (!win) return { ok: false };
      await this.runJxa(
        `
        ObjC.import("ApplicationServices");
        const p = __ANCILLA_PAYLOAD__;
        const appEl = $.AXUIElementCreateApplication(Number(p.pid));
        const out = Ref();
        let winEl = null;
        if ($.AXUIElementCopyAttributeValue(appEl, "AXFocusedWindow", out) === 0 && out[0]) {
          winEl = out[0];
        } else {
          const winsOut = Ref();
          if ($.AXUIElementCopyAttributeValue(appEl, "AXWindows", winsOut) === 0 && winsOut[0] && Number($.CFArrayGetCount(winsOut[0])) > 0) {
            winEl = $.CFArrayGetValueAtIndex(winsOut[0], 0);
          }
        }
        if (winEl) {
          if (p.state === "minimize") {
            $.AXUIElementSetAttributeValue(winEl, "AXMinimized", $.kCFBooleanTrue);
          } else if (p.state === "restore") {
            $.AXUIElementSetAttributeValue(winEl, "AXMinimized", $.kCFBooleanFalse);
          } else if (p.state === "maximize") {
            const btn = Ref();
            if ($.AXUIElementCopyAttributeValue(winEl, "AXZoomButton", btn) === 0 && btn[0]) {
              $.AXUIElementPerformAction(btn[0], "AXPress");
            }
          } else if (p.state === "close") {
            const btn = Ref();
            if ($.AXUIElementCopyAttributeValue(winEl, "AXCloseButton", btn) === 0 && btn[0]) {
              $.AXUIElementPerformAction(btn[0], "AXPress");
            }
          }
        }
        JSON.stringify({ ok: true });
        `,
        { pid: win.pid, state: cmd.state },
      );
      if (cmd.state === "close") return { ok: true };
      return {
        ...win,
        minimized: cmd.state === "minimize",
        maximized: cmd.state === "maximize",
        visible: cmd.state !== "minimize",
      };
    }

    return { ok: false };
  }

  async openTarget(
    target: string,
    opts?: { kind?: "app" | "url" | "auto"; args?: string[] },
  ): Promise<{ ok: boolean; pid?: number; title?: string; error?: string }> {
    const trimmed = target.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(target)) {
      return { ok: false, error: "invalid_target" };
    }
    for (const a of opts?.args ?? []) {
      if (/[\x00-\x1f\x7f]/.test(a)) {
        return { ok: false, error: "invalid_target" };
      }
    }
    const isWinDrivePath = /^[A-Za-z]:[\\/]/.test(trimmed);
    const isUncPath = /^\\\\/.test(trimmed);
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
    const scheme = schemeMatch?.[1]?.toLowerCase() ?? "";
    if (scheme === "javascript" || scheme === "vbscript" || scheme === "data" || scheme === "file") {
      return { ok: false, error: "unsafe_url_scheme" };
    }
    const isUrl = opts?.kind === "url" || (!isWinDrivePath && !isUncPath && schemeMatch !== null && !trimmed.startsWith("/"));
    if (isUrl) {
      if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
        return { ok: false, error: "unsafe_url_scheme" };
      }
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: "invalid_target" };
      }
      if (parsed.protocol === "mailto:" && (/["'`\s]/.test(trimmed) || parsed.pathname.trim().length === 0)) {
        return { ok: false, error: "invalid_target" };
      }
    }

    const args = isUrl ? [trimmed] : ["-a", trimmed, ...(opts?.args && opts.args.length > 0 ? ["--args", ...opts.args] : [])];
    const res = await this.execCommandFn("open", args, { env: this.env(), timeoutMs: 8000 });
    if (res.exitCode !== 0) {
      return { ok: false, error: "open_not_found" };
    }
    return { ok: true, title: trimmed };
  }

  async clipboardRead(kind: "text" | "image" | "auto" = "auto"): Promise<ClipboardContent> {
    if (kind === "image" || kind === "auto") {
      const imgRes = await this.runJxa<{ hasImage: boolean; base64?: string }>(`
        ObjC.import("Cocoa");
        const pb = $.NSPasteboard.generalPasteboard;
        let data = pb.dataForType($.NSPasteboardTypePNG);
        if (!data) {
          const tiff = pb.dataForType($.NSPasteboardTypeTIFF);
          if (tiff) {
            const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
            if (rep) data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
          }
        }
        if (data) {
          JSON.stringify({ hasImage: true, base64: String(ObjC.unwrap(data.base64EncodedStringWithOptions(0))) });
        } else {
          JSON.stringify({ hasImage: false });
        }
      `).catch(() => ({ hasImage: false, base64: undefined }));

      if (imgRes.hasImage && imgRes.base64) {
        const decoded = decodePng(Buffer.from(imgRes.base64, "base64"));
        return {
          kind: "image",
          imageBase64: imgRes.base64,
          mimeType: "image/png",
          width: decoded.width,
          height: decoded.height,
        };
      }
      if (kind === "image") return { kind: "empty" };
    }

    const res = await this.execCommandFn("pbpaste", [], {
      env: this.env({ LC_ALL: "en_US.UTF-8" }),
      timeoutMs: 4000,
    });
    if (res.exitCode !== 0) return { kind: "empty" };
    const raw = typeof res.stdout === "string" ? res.stdout : res.stdout.toString("utf8");
    if (raw.length === 0) return { kind: "empty" };
    const { text, redacted } = redactSecrets(raw);
    return {
      kind: "text",
      text,
      ...(redacted.length > 0 ? { redacted } : {}),
    };
  }

  async clipboardWrite(content: ClipboardWriteInput): Promise<{ ok: boolean }> {
    if (content.kind === "text") {
      const res = await this.execCommandFn("pbcopy", [], {
        env: this.env({ LC_ALL: "en_US.UTF-8" }),
        input: content.text,
        timeoutMs: 4000,
      });
      return { ok: res.exitCode === 0 };
    }
    if (content.kind === "image") {
      const buf = Buffer.from(content.imageBase64, "base64");
      decodePng(buf);
      const res = await this.runJxa<{ ok: boolean }>(
        `
        ObjC.import("Cocoa");
        const p = __ANCILLA_PAYLOAD__;
        const data = $.NSData.alloc.initWithBase64EncodedStringOptions(p.base64, 0);
        const pb = $.NSPasteboard.generalPasteboard;
        pb.clearContents;
        const ok = Boolean(pb.setDataForType(data, $.NSPasteboardTypePNG));
        JSON.stringify({ ok });
        `,
        { base64: content.imageBase64 },
      );
      return { ok: Boolean(res.ok) };
    }
    return { ok: false };
  }

  async listProcesses(filter?: ProcessFilter): Promise<ProcessInfo[]> {
    const res = await this.execCommandFn(
      "ps",
      ["-axo", "pid=,ppid=,pcpu=,rss=,lstart=,user=,comm="],
      { env: this.env({ LC_ALL: "C" }), timeoutMs: 5000 },
    );
    if (res.exitCode !== 0) return [];
    const text = typeof res.stdout === "string" ? res.stdout : res.stdout.toString("utf8");
    let list: ProcessInfo[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // pid ppid pcpu rss <5-token lstart> user comm...
      const m = /^\s*(\d+)\s+(\d+)\s+([0-9.]+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(\S+)\s+(.+)$/.exec(trimmed);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cpuPct = Number(m[3]);
      const memoryBytes = Number(m[4]) * 1024;
      const parsedStart = Date.parse(m[5]!);
      const user = m[6]!;
      const comm = m[7]!.trim();
      const name = comm.split("/").pop() || comm;
      list.push({
        pid,
        ppid,
        name,
        command: comm,
        user,
        cpuPct,
        memoryBytes,
        ...(Number.isFinite(parsedStart) ? { startTime: parsedStart } : {}),
        status: "running",
      });
    }

    if (filter?.pid !== undefined) list = list.filter((p) => p.pid === filter.pid);
    if (filter?.query) {
      const q = filter.query.toLowerCase();
      list = list.filter((p) => p.name.toLowerCase().includes(q) || p.command.toLowerCase().includes(q));
    }
    if (filter?.user) list = list.filter((p) => p.user === filter.user);
    if (filter?.sortBy === "cpu") list.sort((a, b) => (b.cpuPct ?? 0) - (a.cpuPct ?? 0));
    else if (filter?.sortBy === "memory") list.sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0));
    else list.sort((a, b) => a.pid - b.pid);
    if (filter?.limit !== undefined && filter.limit > 0) list = list.slice(0, filter.limit);
    return list;
  }

  async inspectProcess(pid: number): Promise<ProcessInfo | null> {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const list = await this.listProcesses({ pid });
    return list[0] ?? null;
  }

  async signalProcess(pid: number, signal: string): Promise<{ ok: boolean; error?: string }> {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      return { ok: false, error: "protected_pid" };
    }
    const sig = signal.trim().toUpperCase();
    const allowed = new Set(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGUSR1", "SIGUSR2", "SIGSTOP", "SIGCONT"]);
    if (!allowed.has(sig)) return { ok: false, error: `invalid_signal:${signal}` };
    try {
      process.kill(pid, sig as NodeJS.Signals);
      return { ok: true };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ESRCH") return { ok: false, error: "process_not_found" };
      return { ok: false, error: code ?? String(err) };
    }
  }

  async getSystemInfo(): Promise<SystemInfo> {
    let cpuModel = os.cpus()[0]?.model ?? "Apple Silicon";
    try {
      const res = await this.execCommandFn("sysctl", ["-n", "machdep.cpu.brand_string"], {
        env: this.env(),
        timeoutMs: 2500,
      });
      if (res.exitCode === 0) {
        const s = String(res.stdout).trim();
        if (s) cpuModel = s;
      }
    } catch {
      /* ignore */
    }
    const load = os.loadavg();
    return {
      hostname: os.hostname(),
      platform: "darwin",
      release: os.release(),
      arch: process.arch,
      uptimeSec: Math.floor(os.uptime()),
      cpuCount: os.cpus().length,
      cpuModel,
      loadAvg: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      display: null,
      waylandDisplay: null,
    };
  }

  async getEnvInfo(filter?: string): Promise<EnvInfo> {
    const scrubbed = buildScrubbedEnv(this.envOverrides);
    const variables: Record<string, string> = {};
    const f = filter?.toLowerCase();
    for (const [k, v] of Object.entries(scrubbed)) {
      if (v === undefined) continue;
      if (f && !k.toLowerCase().includes(f)) continue;
      variables[k] = redactSecrets(v).text;
    }
    return {
      platform: "darwin",
      shell: scrubbed.SHELL || "/bin/zsh",
      cwd: process.cwd(),
      homeDir: os.homedir(),
      tempDir: this.tempDir,
      nodeVersion: process.version,
      display: null,
      waylandDisplay: null,
      sessionType: "quartz",
      desktop: "Aqua",
      variables,
    };
  }

  async dispose(): Promise<void> {
    this.lastAxSnapshotByWindow.clear();
    this.lastAxHashByTable.clear();
    this.heldButtons.clear();
    this.heldKeys.length = 0;
    this.dragOrigin = null;
  }
}
