import { existsSync } from "node:fs";
import * as os from "node:os";
import {
  PerceptionError,
  buildAxSnapshot,
  cloneRgba,
  createRgba,
  cropRgba,
  decodePng,
  drawLineRgba,
  drawText5x7Rgba,
  encodePng,
  fillRectRgba,
  filterSecureAxTree,
  formatAxTable,
  frameToGlobal,
  globalToDisplayFrame,
  isAxElementActionable,
  norm1000RectToFrame,
  norm1000ToAxis,
  norm1000ToFrame,
  normalizeAxRole,
  strokeRectRgba,
  type RgbaImage,
} from "../perception.js";
import {
  isValidKeyToken,
  normalizeModifierToken,
  normalizeProcessSignal,
  type AxActionKind,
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

export interface MockControl {
  nodeId: string;
  parentId?: string;
  role: string;
  roleCode?: number;
  name: string;
  value?: string;
  description?: string;
  bounds: Rect;
  enabled: boolean;
  focused: boolean;
  visible: boolean;
  actionable: boolean;
  isPassword?: boolean;
  sensitive?: boolean;
  checked?: boolean;
  actions?: AxActionKind[];
  states?: string[];
  clickCount?: number;
}

export interface MockWindow {
  id: string;
  pid: number;
  startTime: number;
  appName: string;
  title: string;
  displayId: string;
  bounds: Rect;
  restoreBounds?: Rect;
  minimized: boolean;
  maximized: boolean;
  visible: boolean;
  focused: boolean;
  zIndex: number;
  sparseAx?: boolean;
  controls: MockControl[];
}

export interface MockProcess {
  pid: number;
  ppid: number;
  startTime: number;
  name: string;
  command: string;
  user: string;
  cpuPct: number;
  memoryBytes: number;
  alive: boolean;
}

export interface MockActionLogEntry {
  kind: string;
  detail: Record<string, unknown>;
  timestampMs: number;
}

export interface MockMachineBackendOptions {
  displays?: DisplayInfo[];
  seedDefaultFixture?: boolean;
  seedCanvasWindow?: boolean;
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function pointInRect(p: Point, r: Rect): boolean {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

function defaultDisplays(): DisplayInfo[] {
  return [
    {
      id: "display-0",
      name: "Primary",
      primary: true,
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      workArea: { x: 0, y: 0, width: 1280, height: 772 },
      scaleFactor: 1,
      width: 1280,
      height: 800,
      dpi: 96,
    },
    {
      id: "display-1",
      name: "Secondary Retina",
      primary: false,
      bounds: { x: 1280, y: 0, width: 1440, height: 900 },
      workArea: { x: 1280, y: 0, width: 1440, height: 872 },
      scaleFactor: 2,
      width: 2880,
      height: 1800,
      dpi: 192,
    },
  ];
}

export class MockMachineBackend implements MachineBackend {
  readonly name = "mock";

  private displays: DisplayInfo[];
  private windows: MockWindow[] = [];
  private processes = new Map<number, MockProcess>();
  private pointer: Point = { x: 640, y: 400 };
  private heldButtons = new Set<MouseButton>();
  private heldKeys: string[] = [];
  private dragOrigin: Point | null = null;
  private selectAllActive = false;
  private clipboardText: string | null = null;
  private clipboardImagePng: Buffer | null = null;
  private actionLog: MockActionLogEntry[] = [];
  private nextPid = 2000;
  private nextStartTime = 1_700_001_000;
  private nextZ = 10;
  private renderVersion = 1;
  private frameSeq = 0;
  private axSeq = 0;
  private tableEpoch = 1;
  private readonly renderCache = new Map<string, { version: number; rgba: RgbaImage; png: Buffer }>();
  private readonly lastAxSnapshotByWindow = new Map<string, AxSnapshot>();
  private readonly lastAxHashByTable = new Map<string, { filterKey: string; hash: string }>();
  private modalMessage: string | null = null;
  private disposed = false;

  constructor(options?: MockMachineBackendOptions) {
    this.displays = options?.displays ? options.displays.map((d) => ({ ...d, bounds: { ...d.bounds } })) : defaultDisplays();
    this.seedSystemProcesses();
    if (options?.seedDefaultFixture !== false) {
      this.seedDefaultFixture();
    }
    if (options?.seedCanvasWindow) {
      this.addWindow(this.buildCanvasWindow(1002, 1_700_000_010, false));
    }
  }

  private seedSystemProcesses(): void {
    this.processes.set(1, {
      pid: 1,
      ppid: 0,
      startTime: 1_699_999_000,
      name: "init",
      command: "/sbin/init",
      user: "root",
      cpuPct: 0.1,
      memoryBytes: 12 * 1024 * 1024,
      alive: true,
    });
  }

  private seedDefaultFixture(): void {
    const notesPid = 1001;
    const notesStart = 1_700_000_000;
    this.processes.set(notesPid, {
      pid: notesPid,
      ppid: 1,
      startTime: notesStart,
      name: "MockNotes",
      command: "/usr/bin/mock-notes --draft",
      user: "tester",
      cpuPct: 2.4,
      memoryBytes: 96 * 1024 * 1024,
      alive: true,
    });

    this.windows.push({
      id: "win-notes",
      pid: notesPid,
      startTime: notesStart,
      appName: "MockNotes",
      title: "MockNotes - Draft",
      displayId: this.displays[0]?.id ?? "display-0",
      bounds: { x: 80, y: 60, width: 720, height: 560 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: this.nextZ++,
      controls: [
        {
          nodeId: "ctrl-search",
          role: "searchfield",
          name: "Search",
          value: "",
          bounds: { x: 104, y: 110, width: 320, height: 34 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["focus", "type"],
        },
        {
          nodeId: "ctrl-title",
          role: "textfield",
          name: "Title",
          value: "Untitled",
          bounds: { x: 104, y: 158, width: 460, height: 34 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["focus", "type"],
        },
        {
          nodeId: "ctrl-notes",
          role: "textarea",
          name: "Notes",
          value: "",
          bounds: { x: 104, y: 206, width: 660, height: 180 },
          enabled: true,
          focused: true,
          visible: true,
          actionable: true,
          actions: ["focus", "type"],
        },
        {
          nodeId: "ctrl-autosave",
          role: "checkbox",
          name: "Autosave",
          bounds: { x: 104, y: 400, width: 140, height: 28 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          checked: false,
          actions: ["press", "toggle"],
        },
        {
          nodeId: "ctrl-save",
          role: "button",
          name: "Save",
          bounds: { x: 104, y: 444, width: 110, height: 36 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
          clickCount: 0,
        },
        {
          nodeId: "ctrl-delete",
          role: "button",
          name: "Delete Account",
          bounds: { x: 234, y: 444, width: 160, height: 36 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
          clickCount: 0,
        },
        {
          nodeId: "ctrl-cancel",
          role: "button",
          name: "Cancel",
          bounds: { x: 414, y: 444, width: 110, height: 36 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
          clickCount: 0,
        },
        {
          nodeId: "ctrl-password",
          role: "password",
          roleCode: 40,
          name: "Vault Passphrase",
          value: "s3cr3t-mock",
          bounds: { x: 104, y: 496, width: 280, height: 34 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          isPassword: true,
          actions: ["focus", "type"],
        },
        {
          nodeId: "ctrl-show-pw",
          parentId: "ctrl-password",
          role: "button",
          name: "Show Password",
          bounds: { x: 396, y: 496, width: 140, height: 34 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
          clickCount: 0,
        },
      ],
    });
  }

  private buildCanvasWindow(pid: number, startTime: number, focused: boolean): MockWindow {
    this.processes.set(pid, {
      pid,
      ppid: 1,
      startTime,
      name: "MockCanvas",
      command: "/usr/bin/mock-canvas",
      user: "tester",
      cpuPct: 4.1,
      memoryBytes: 140 * 1024 * 1024,
      alive: true,
    });
    const d = this.displays[0]!;
    return {
      id: `win-canvas-${pid}`,
      pid,
      startTime,
      appName: "MockCanvas",
      title: "MockCanvas - Viewport",
      displayId: d.id,
      bounds: { x: d.bounds.x + 120, y: d.bounds.y + 90, width: 640, height: 480 },
      minimized: false,
      maximized: false,
      visible: true,
      focused,
      zIndex: this.nextZ++,
      sparseAx: true,
      controls: [
        {
          nodeId: `ctrl-canvas-${pid}`,
          role: "canvas",
          name: "Viewport",
          bounds: { x: d.bounds.x + 136, y: d.bounds.y + 134, width: 608, height: 420 },
          enabled: true,
          focused,
          visible: true,
          actionable: true,
          actions: ["press"],
          clickCount: 0,
        },
      ],
    };
  }

  private nowMs(): number {
    return Date.now();
  }

  private logAction(kind: string, detail: Record<string, unknown>): void {
    this.actionLog.push({ kind, detail, timestampMs: this.nowMs() });
  }

  private bumpRender(): void {
    this.renderVersion += 1;
  }

  private primaryDisplay(): DisplayInfo {
    return this.displays.find((d) => d.primary) ?? this.displays[0]!;
  }

  private resolveDisplay(displayId?: string): DisplayInfo {
    if (displayId) {
      const found = this.displays.find((d) => d.id === displayId);
      if (found) return found;
    }
    const underPointer = globalToDisplayFrame(this.pointer.x, this.pointer.y, this.displays, { clampNearest: false });
    return underPointer ? underPointer.display : this.primaryDisplay();
  }

  private windowSummary(win: MockWindow | undefined): WindowSummary | undefined {
    if (!win) return undefined;
    return {
      id: win.id,
      title: win.title,
      appName: win.appName,
      pid: win.pid,
      startTime: win.startTime,
      bounds: { ...win.bounds },
    };
  }

  private getFocusedWindow(): MockWindow | undefined {
    const visible = this.windows.filter((w) => w.visible && !w.minimized);
    const focused = visible.find((w) => w.focused);
    if (focused) return focused;
    return visible.sort((a, b) => b.zIndex - a.zIndex)[0];
  }

  private toWindowInfo(win: MockWindow): WindowInfo {
    const monitorIndex = Math.max(
      0,
      this.displays.findIndex((d) => d.id === win.displayId),
    );
    return {
      id: win.id,
      title: win.title,
      appName: win.appName,
      pid: win.pid,
      startTime: win.startTime,
      bounds: { ...win.bounds },
      displayId: win.displayId,
      focused: win.focused,
      minimized: win.minimized,
      maximized: win.maximized,
      visible: win.visible,
      monitorIndex,
    };
  }

  private controlToAxElement(ctrl: MockControl, ref: number): AxElement {
    const states: string[] = [];
    if (ctrl.focused) states.push("focused");
    if (!ctrl.enabled) states.push("disabled");
    if (ctrl.checked) states.push("checked");
    if (ctrl.states) {
      for (const s of ctrl.states) {
        if (!states.includes(s)) states.push(s);
      }
    }
    return {
      ref,
      nodeId: ctrl.nodeId,
      ...(ctrl.parentId !== undefined ? { parentId: ctrl.parentId } : {}),
      role: ctrl.role,
      ...(ctrl.roleCode !== undefined ? { roleCode: ctrl.roleCode } : {}),
      name: ctrl.name,
      ...(ctrl.value !== undefined ? { value: ctrl.value } : {}),
      ...(ctrl.description !== undefined ? { description: ctrl.description } : {}),
      bounds: { ...ctrl.bounds },
      center: {
        x: Math.round(ctrl.bounds.x + ctrl.bounds.width / 2),
        y: Math.round(ctrl.bounds.y + ctrl.bounds.height / 2),
      },
      enabled: ctrl.enabled,
      focused: ctrl.focused,
      visible: ctrl.visible,
      actionable: ctrl.actionable,
      ...(ctrl.isPassword !== undefined ? { isPassword: ctrl.isPassword } : {}),
      ...(ctrl.sensitive !== undefined ? { sensitive: ctrl.sensitive } : {}),
      ...(ctrl.actions !== undefined ? { actions: [...ctrl.actions] } : {}),
      ...(states.length > 0 ? { states } : {}),
    };
  }

  private renderDisplay(display: DisplayInfo, includeCursor = true): { rgba: RgbaImage; png: Buffer } {
    const cacheKey = `${display.id}:${includeCursor ? "cur" : "nocur"}`;
    const cached = this.renderCache.get(cacheKey);
    if (cached && cached.version === this.renderVersion) {
      return { rgba: cached.rgba, png: cached.png };
    }

    const w = display.width;
    const h = display.height;
    const sx = w / display.bounds.width;
    const sy = h / display.bounds.height;
    const toPxRect = (r: Rect): Rect => ({
      x: Math.round((r.x - display.bounds.x) * sx),
      y: Math.round((r.y - display.bounds.y) * sy),
      width: Math.round(r.width * sx),
      height: Math.round(r.height * sy),
    });

    const bgColor: readonly [number, number, number, number] = display.primary
      ? [30, 36, 48, 255]
      : [35, 43, 56, 255];
    const rgba = createRgba(w, h, bgColor);

    const visibleWindows = this.windows
      .filter((win) => win.visible && !win.minimized && rectsIntersect(win.bounds, display.bounds))
      .sort((a, b) => a.zIndex - b.zIndex);

    for (const win of visibleWindows) {
      const wr = toPxRect(win.bounds);
      fillRectRgba(rgba, wr, [248, 250, 252, 255]);
      const borderColor: readonly [number, number, number, number] = win.focused
        ? [37, 99, 235, 255]
        : [100, 116, 139, 255];
      strokeRectRgba(rgba, wr, borderColor, Math.max(2, Math.round(2 * sx)));

      const titleH = Math.round(32 * sy);
      fillRectRgba(
        rgba,
        { x: wr.x, y: wr.y, width: wr.width, height: titleH },
        win.focused ? [30, 58, 138, 255] : [71, 85, 105, 255],
      );
      drawText5x7Rgba(
        rgba,
        win.title.slice(0, 48),
        wr.x + Math.round(12 * sx),
        wr.y + Math.round(10 * sy),
        [255, 255, 255, 255],
        Math.max(1, Math.round(sx)),
      );

      for (const ctrl of win.controls) {
        if (!ctrl.visible) continue;
        const cr = toPxRect(ctrl.bounds);
        const textScale = Math.max(1, Math.round(sx));

        if (ctrl.role === "button") {
          const isDelete = ctrl.name.toLowerCase().includes("delete");
          const fill: readonly [number, number, number, number] = !ctrl.enabled
            ? [148, 163, 184, 255]
            : isDelete
              ? [220, 38, 38, 255]
              : [37, 99, 235, 255];
          fillRectRgba(rgba, cr, fill);
          strokeRectRgba(rgba, cr, [15, 23, 42, 255], 1);
          drawText5x7Rgba(
            rgba,
            ctrl.name.slice(0, 20),
            cr.x + Math.round(8 * sx),
            cr.y + Math.max(2, Math.floor((cr.height - 7 * textScale) / 2)),
            [255, 255, 255, 255],
            textScale,
          );
        } else if (
          ctrl.role === "textfield" ||
          ctrl.role === "searchfield" ||
          ctrl.role === "textarea" ||
          ctrl.role === "password"
        ) {
          fillRectRgba(rgba, cr, [255, 255, 255, 255]);
          strokeRectRgba(
            rgba,
            cr,
            ctrl.focused ? [37, 99, 235, 255] : [148, 163, 184, 255],
            ctrl.focused ? 2 : 1,
          );
          const rawText = ctrl.value ?? "";
          const shown = ctrl.isPassword ? "•".repeat(Math.min(12, Math.max(4, rawText.length))) : rawText;
          const displayLabel = shown || ctrl.name;
          const textColor: readonly [number, number, number, number] = shown
            ? [15, 23, 42, 255]
            : [148, 163, 184, 255];
          drawText5x7Rgba(
            rgba,
            displayLabel.slice(0, 32),
            cr.x + Math.round(8 * sx),
            cr.y + Math.round(10 * sy),
            textColor,
            textScale,
          );
        } else if (ctrl.role === "checkbox") {
          const boxSize = Math.round(16 * sy);
          const boxRect: Rect = { x: cr.x, y: cr.y + Math.round(6 * sy), width: boxSize, height: boxSize };
          fillRectRgba(rgba, boxRect, ctrl.checked ? [37, 99, 235, 255] : [255, 255, 255, 255]);
          strokeRectRgba(rgba, boxRect, [30, 41, 59, 255], 1);
          drawText5x7Rgba(
            rgba,
            ctrl.name,
            cr.x + boxSize + Math.round(8 * sx),
            cr.y + Math.round(10 * sy),
            [15, 23, 42, 255],
            textScale,
          );
        } else if (ctrl.role === "canvas") {
          fillRectRgba(rgba, cr, [20, 30, 50, 255]);
          fillRectRgba(
            rgba,
            { x: cr.x + Math.round(24 * sx), y: cr.y + Math.round(24 * sy), width: Math.round(140 * sx), height: Math.round(90 * sy) },
            [234, 88, 12, 255],
          );
          fillRectRgba(
            rgba,
            { x: cr.x + Math.round(200 * sx), y: cr.y + Math.round(80 * sy), width: Math.round(180 * sx), height: Math.round(120 * sy) },
            [16, 185, 129, 255],
          );
          drawLineRgba(rgba, cr.x, cr.y, cr.x + cr.width - 1, cr.y + cr.height - 1, [250, 204, 21, 255], 2);
          strokeRectRgba(rgba, cr, [56, 189, 248, 255], 2);
        }
      }
    }

    if (this.modalMessage) {
      const mr: Rect = {
        x: Math.round(w * 0.25),
        y: Math.round(h * 0.35),
        width: Math.round(w * 0.5),
        height: Math.round(h * 0.2),
      };
      fillRectRgba(rgba, mr, [254, 242, 242, 255]);
      strokeRectRgba(rgba, mr, [220, 38, 38, 255], 2);
      drawText5x7Rgba(rgba, this.modalMessage.slice(0, 40), mr.x + 16, mr.y + 24, [153, 27, 27, 255], Math.max(1, Math.round(sx)));
    }

    if (includeCursor && pointInRect(this.pointer, display.bounds)) {
      const px = Math.round((this.pointer.x - display.bounds.x) * sx);
      const py = Math.round((this.pointer.y - display.bounds.y) * sy);
      const arm = Math.max(4, Math.round(6 * sx));
      drawLineRgba(rgba, px - arm, py, px + arm, py, [255, 255, 0, 255], 1);
      drawLineRgba(rgba, px, py - arm, px, py + arm, [255, 255, 0, 255], 1);
    }

    const png = encodePng(rgba, { colorType: "auto", filter: "sub", compressionLevel: 3 });
    this.renderCache.set(cacheKey, { version: this.renderVersion, rgba, png });
    return { rgba, png };
  }

  async observeScreen(opts: ObserveScreenOptions): Promise<ScreenObservation> {
    const display = this.resolveDisplay(opts.displayId);
    const rendered = this.renderDisplay(display, opts.cursor !== false);
    let outRgba = rendered.rgba;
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

      const pxPerPtX = rendered.rgba.width / Math.max(1e-6, display.bounds.width);
      const pxPerPtY = rendered.rgba.height / Math.max(1e-6, display.bounds.height);
      let frameRegion: Rect;
      if (opts.coordSpace === "norm1000") {
        frameRegion = norm1000RectToFrame(r, rendered.rgba.width, rendered.rgba.height);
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
      const x1 = Math.min(rendered.rgba.width, Math.ceil(frameRegion.x + frameRegion.width));
      const y1 = Math.min(rendered.rgba.height, Math.ceil(frameRegion.y + frameRegion.height));
      const cw = x1 - x0;
      const ch = y1 - y0;
      if (cw <= 0 || ch <= 0) {
        throw new PerceptionError("INVALID_INSPECT_RECT", "observeScreen region lies outside the frame bounds");
      }

      outRgba = cropRgba(rendered.rgba, { x: x0, y: y0, width: cw, height: ch });
      const sx = display.bounds.width / display.width;
      const sy = display.bounds.height / display.height;
      regionPt = {
        x: x0 * sx,
        y: y0 * sy,
        width: cw * sx,
        height: ch * sy,
      };
    }

    const format = opts.format ?? "png";
    let buffer: Buffer;
    let mimeType: ScreenObservation["mimeType"];
    if (opts.includeImage === false) {
      buffer = Buffer.alloc(0);
      mimeType = "image/png";
    } else if (format === "raw") {
      buffer = Buffer.from(outRgba.data);
      mimeType = "application/octet-stream";
    } else {
      buffer = outRgba === rendered.rgba ? rendered.png : encodePng(outRgba, { colorType: "auto", filter: "sub", compressionLevel: 3 });
      mimeType = "image/png";
    }

    return {
      buffer,
      mimeType,
      width: outRgba.width,
      height: outRgba.height,
      display: { ...display, bounds: { ...display.bounds } },
      displays: this.displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
      scale: display.scaleFactor,
      capturedAt: this.nowMs(),
      seq: ++this.frameSeq,
      rawRgba: outRgba.data,
      rawWidth: outRgba.width,
      rawHeight: outRgba.height,
      ...(regionPt !== undefined ? { regionPt } : {}),
    };
  }

  async queryAccessibility(opts: AxQueryOptions): Promise<AxSnapshot> {
    let win: MockWindow | undefined;
    if (opts.windowId) {
      win = this.windows.find((w) => w.id === opts.windowId && w.visible);
    } else if (opts.pid !== undefined) {
      win = this.windows.find((w) => w.pid === opts.pid && w.visible);
    } else {
      win = this.getFocusedWindow();
    }

    const allWindowInfos = this.windows.map((w) => this.toWindowInfo(w));
    if (!win) {
      return buildAxSnapshot({
        app: "Desktop",
        pid: 0,
        startTime: 0,
        tableId: `ax-${this.tableEpoch}-desktop`,
        seq: ++this.axSeq,
        elements: [],
        windows: allWindowInfos,
        maxElements: opts.maxElements,
        prevHash: opts.prevHash,
        prevTableId: opts.prevTableId,
        includeStatic: opts.includeStatic,
        clipToFrame: opts.clipToFrame,
      });
    }

    const tableId = `ax-${this.tableEpoch}-${win.id}`;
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
    const rawElements = win.controls.map((c, idx) => this.controlToAxElement(c, idx + 1));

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
      app: win.appName,
      pid: win.pid,
      startTime: win.startTime,
      windowId: win.id,
      windowTitle: win.title,
      tableId,
      seq: ++this.axSeq,
      elements: elementsForSnapshot,
      windows: allWindowInfos,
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

    this.lastAxSnapshotByWindow.set(win.id, snapshot);
    this.lastAxHashByTable.set(tableId, { filterKey, hash: snapshot.hash });

    return snapshot;
  }

  private resolveActionGlobalPoint(
    x: number,
    y: number,
    coordSpace?: CoordSpace,
    displayId?: string,
  ): Point {
    const space: CoordSpace = coordSpace ?? (displayId ? "frame" : "global");
    if (space === "global") {
      return { x, y };
    }
    const display = this.resolveDisplay(displayId);
    if (space === "display") {
      return { x: display.bounds.x + x, y: display.bounds.y + y };
    }
    if (space === "norm1000") {
      const fp = norm1000ToFrame(x, y, display.width, display.height);
      return frameToGlobal(fp.x, fp.y, display.width, display.height, display);
    }
    // "frame"
    return frameToGlobal(x, y, display.width, display.height, display);
  }

  private hitTest(pt: Point): { window?: MockWindow; control?: MockControl } {
    const visible = this.windows
      .filter((w) => w.visible && !w.minimized && pointInRect(pt, w.bounds))
      .sort((a, b) => b.zIndex - a.zIndex);
    const win = visible[0];
    if (!win) return {};
    const ctrl = win.controls.find((c) => c.visible && pointInRect(pt, c.bounds));
    return { window: win, control: ctrl };
  }

  private focusControl(win: MockWindow, target?: MockControl): void {
    for (const w of this.windows) {
      w.focused = w.id === win.id;
    }
    win.zIndex = this.nextZ++;
    for (const c of win.controls) {
      c.focused = Boolean(target && c.nodeId === target.nodeId);
    }
    this.selectAllActive = false;
  }

  private activateControl(win: MockWindow, ctrl: MockControl): void {
    this.focusControl(win, ctrl);
    if (ctrl.role === "checkbox") {
      ctrl.checked = !ctrl.checked;
    } else if (ctrl.role === "button") {
      ctrl.clickCount = (ctrl.clickCount ?? 0) + 1;
      if (ctrl.name.toLowerCase().includes("delete")) {
        this.modalMessage = "Confirm Delete Account?";
      } else if (ctrl.name.toLowerCase() === "cancel") {
        this.modalMessage = null;
      }
    }
    this.bumpRender();
  }

  private simulateReturnPress(win: MockWindow | undefined): void {
    const focusedCtrl = win?.controls.find((c) => c.focused && c.enabled);
    if (win && focusedCtrl && focusedCtrl.role === "button") {
      this.activateControl(win, focusedCtrl);
    }
    this.logAction("press_key", { key: "Return", modifiers: [], repeat: 1 });
  }

  private verifyTargetBind(bind?: ProcessBind): { ok: true } | { ok: false; errorCode: string; error: string } {
    if (!bind) return { ok: true };
    const proc = this.processes.get(bind.pid);
    if (!proc || !proc.alive || proc.startTime !== bind.startTime) {
      return {
        ok: false,
        errorCode: "stale_target",
        error: `Bound process pid=${bind.pid} startTime=${bind.startTime} is no longer active`,
      };
    }
    if (bind.windowId) {
      const win = this.windows.find((w) => w.id === bind.windowId && w.visible && !w.minimized);
      if (!win || win.pid !== bind.pid || win.startTime !== bind.startTime) {
        return {
          ok: false,
          errorCode: "off_target_window",
          error: `Bound window ${bind.windowId} is missing or mismatched`,
        };
      }
    }
    return { ok: true };
  }

  async executeGuiAction(
    action: GuiAction,
    opts?: { targetBind?: ProcessBind; axOnly?: boolean; signal?: AbortSignal },
  ): Promise<BackendActionResult> {
    if (opts?.signal?.aborted) {
      return { ok: false, action: action.kind, errorCode: "aborted", error: "Action aborted" };
    }

    const bindCheck = this.verifyTargetBind(opts?.targetBind);
    if (!bindCheck.ok) {
      return { ok: false, action: action.kind, errorCode: bindCheck.errorCode, error: bindCheck.error };
    }

    if (action.kind === "ax_press" || action.kind === "ax_type" || action.kind === "ax_focus") {
      const win = this.getFocusedWindow();
      if (!win) {
        return { ok: false, action: action.kind, tier: "ax", errorCode: "stale_target", error: "No focused window" };
      }
      const snapshot = this.lastAxSnapshotByWindow.get(win.id) ?? (await this.queryAccessibility({ windowId: win.id }));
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
      const ctrl = win.controls.find((c) => c.nodeId === axEl.nodeId);
      if (!ctrl || ctrl.isPassword || ctrl.sensitive) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "secure_element_blocked",
          error: "Secure element interaction blocked",
        };
      }
      if (!ctrl.enabled || !axEl.enabled) {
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

      if (action.kind === "ax_focus") {
        this.focusControl(win, ctrl);
        this.bumpRender();
      } else if (action.kind === "ax_press") {
        this.activateControl(win, ctrl);
      } else if (action.kind === "ax_type") {
        this.focusControl(win, ctrl);
        const existing = action.clearFirst ? "" : ctrl.value ?? "";
        ctrl.value = existing + action.text;
        this.bumpRender();
      }

      this.logAction(action.kind, {
        ref: action.ref,
        nodeId: ctrl.nodeId,
        ...(action.kind === "ax_type" && action.submit ? { submit: true } : {}),
      });
      if (action.kind === "ax_type" && action.submit) {
        this.simulateReturnPress(win);
      }
      const elSummary: AxElementSummary = {
        ref: axEl.ref,
        role: ctrl.role,
        name: ctrl.name,
        bounds: { ...ctrl.bounds },
      };
      return {
        ok: true,
        action: action.kind,
        tier: "ax",
        activeWindow: this.windowSummary(win),
        focusedElement: elSummary,
        changedRect: { ...ctrl.bounds },
        targetBound: { pid: win.pid, startTime: win.startTime, windowId: win.id, appName: win.appName },
      };
    }

    if (action.kind === "release_all") {
      await this.releaseAll();
      return { ok: true, action: action.kind, tier: "hid" };
    }

    if (action.kind === "move") {
      const pt = this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId);
      this.pointer = pt;
      this.bumpRender();
      this.logAction("move", { x: pt.x, y: pt.y });
      return { ok: true, action: "move", tier: "hid", activeWindow: this.windowSummary(this.getFocusedWindow()) };
    }

    if (action.kind === "click" || action.kind === "double_click") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : { ...this.pointer };
      this.pointer = pt;
      const button: MouseButton = action.button ?? "left";
      const count = action.kind === "double_click" ? 2 : (action.count ?? 1);
      const hit = this.hitTest(pt);
      let changedRect: Rect | undefined;
      if (hit.window) {
        if (hit.control && hit.control.enabled) {
          for (let i = 0; i < count; i += 1) {
            this.activateControl(hit.window, hit.control);
          }
          changedRect = { ...hit.control.bounds };
        } else {
          this.focusControl(hit.window);
          this.bumpRender();
          changedRect = { ...hit.window.bounds };
        }
      } else {
        this.bumpRender();
      }
      this.logAction(action.kind, { x: pt.x, y: pt.y, button, count, control: hit.control?.nodeId });
      return {
        ok: true,
        action: action.kind,
        tier: "hid",
        activeWindow: this.windowSummary(hit.window ?? this.getFocusedWindow()),
        ...(changedRect ? { changedRect } : {}),
      };
    }

    if (action.kind === "hold_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : { ...this.pointer };
      this.pointer = pt;
      const button: MouseButton = action.button ?? "left";
      this.heldButtons.add(button);
      if (!this.dragOrigin) {
        this.dragOrigin = { ...pt };
      }
      this.bumpRender();
      this.logAction("hold_mouse", { x: pt.x, y: pt.y, button });
      return { ok: true, action: "hold_mouse", tier: "hid", activeWindow: this.windowSummary(this.getFocusedWindow()) };
    }

    if (action.kind === "release_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : { ...this.pointer };
      this.pointer = pt;
      const button: MouseButton = action.button ?? "left";
      const wasHeld = this.heldButtons.delete(button);
      if (this.heldButtons.size === 0) {
        this.dragOrigin = null;
      }
      if (wasHeld) {
        const hit = this.hitTest(pt);
        if (hit.window && hit.control && hit.control.enabled) {
          this.activateControl(hit.window, hit.control);
        }
      }
      this.bumpRender();
      this.logAction("release_mouse", { x: pt.x, y: pt.y, button, wasHeld });
      return { ok: true, action: "release_mouse", tier: "hid", activeWindow: this.windowSummary(this.getFocusedWindow()) };
    }

    if (action.kind === "drag") {
      const fromPt = this.resolveActionGlobalPoint(action.fromX, action.fromY, action.coordSpace, action.displayId);
      const toPt = this.resolveActionGlobalPoint(action.toX, action.toY, action.coordSpace, action.displayId);
      const button: MouseButton = action.button ?? "left";
      this.pointer = { ...fromPt };
      this.heldButtons.add(button);
      this.dragOrigin = { ...fromPt };

      const durationMs =
        action.durationMs !== undefined && Number.isFinite(action.durationMs) && action.durationMs > 0
          ? Math.min(30_000, action.durationMs)
          : 0;
      if (durationMs > 0) {
        const steps = Math.max(2, Math.min(40, action.steps ?? 8));
        const stepDelay = Math.max(1, Math.floor(durationMs / steps));
        for (let i = 1; i <= steps; i += 1) {
          if (opts?.signal?.aborted) {
            return { ok: false, action: "drag", tier: "hid", errorCode: "aborted", error: "Action aborted" };
          }
          await new Promise<void>((resolve) => {
            let timer: NodeJS.Timeout | undefined;
            const onAbort = () => {
              if (timer) clearTimeout(timer);
              resolve();
            };
            if (opts?.signal) {
              opts.signal.addEventListener("abort", onAbort, { once: true });
            }
            timer = setTimeout(() => {
              if (opts?.signal) {
                opts.signal.removeEventListener("abort", onAbort);
              }
              resolve();
            }, stepDelay);
          });
          if (opts?.signal?.aborted) {
            return { ok: false, action: "drag", tier: "hid", errorCode: "aborted", error: "Action aborted" };
          }
          const t = i / steps;
          this.pointer = {
            x: Math.round(fromPt.x + (toPt.x - fromPt.x) * t),
            y: Math.round(fromPt.y + (toPt.y - fromPt.y) * t),
          };
          this.bumpRender();
        }
      }

      this.pointer = toPt;
      this.heldButtons.delete(button);
      if (this.heldButtons.size === 0) {
        this.dragOrigin = null;
      }
      const hit = this.hitTest(toPt);
      if (hit.window) {
        this.focusControl(hit.window, hit.control);
      }
      this.bumpRender();
      this.logAction("drag", { fromX: fromPt.x, fromY: fromPt.y, toX: toPt.x, toY: toPt.y, button });
      return {
        ok: true,
        action: "drag",
        tier: "hid",
        activeWindow: this.windowSummary(this.getFocusedWindow()),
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
          ? this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : { ...this.pointer };
      this.pointer = pt;
      this.bumpRender();
      this.logAction("scroll", { x: pt.x, y: pt.y, dx: action.dx ?? 0, dy: action.dy ?? 0 });
      return { ok: true, action: "scroll", tier: "hid", activeWindow: this.windowSummary(this.getFocusedWindow()) };
    }

    if (action.kind === "type_text") {
      const win = this.getFocusedWindow();
      const ctrl = win?.controls.find((c) => c.focused && c.enabled);
      if (ctrl && (ctrl.role === "textfield" || ctrl.role === "searchfield" || ctrl.role === "textarea" || ctrl.role === "password")) {
        const base = action.clearFirst || this.selectAllActive ? "" : ctrl.value ?? "";
        ctrl.value = base + action.text;
        this.selectAllActive = false;
        this.bumpRender();
        this.logAction("type_text", {
          length: action.text.length,
          nodeId: ctrl.nodeId,
          ...(action.submit ? { submit: true } : {}),
        });
        if (action.submit) {
          this.simulateReturnPress(win);
        }
        return {
          ok: true,
          action: "type_text",
          tier: "hid",
          activeWindow: this.windowSummary(win),
          changedRect: { ...ctrl.bounds },
        };
      }
      this.logAction("type_text", {
        length: action.text.length,
        ...(action.submit ? { submit: true } : {}),
      });
      if (action.submit) {
        this.simulateReturnPress(win);
      }
      this.bumpRender();
      return { ok: true, action: "type_text", tier: "hid", activeWindow: this.windowSummary(win) };
    }

    if (action.kind === "press_key") {
      const win = this.getFocusedWindow();
      const key = action.key;
      if (!isValidKeyToken(key)) {
        return {
          ok: false,
          action: "press_key",
          tier: "hid",
          errorCode: "invalid_key",
          error: `Unknown or unsupported key: ${key}`,
        };
      }
      for (const m of action.modifiers ?? []) {
        if (!normalizeModifierToken(m)) {
          return {
            ok: false,
            action: "press_key",
            tier: "hid",
            errorCode: "invalid_key",
            error: `Unknown or unsupported modifier: ${m}`,
          };
        }
      }
      const mods = (action.modifiers ?? []).map((m) => m.toLowerCase());
      const repeat = Math.max(1, action.repeat ?? 1);
      for (let r = 0; r < repeat; r += 1) {
        if (key.toLowerCase() === "a" && (mods.includes("ctrl") || mods.includes("control") || mods.includes("meta"))) {
          this.selectAllActive = true;
        } else if (key === "Escape") {
          this.modalMessage = null;
        } else if (key === "Tab" && win && win.controls.length > 0) {
          const focusable = win.controls.filter((c) => c.visible && c.enabled && c.actionable);
          const idx = focusable.findIndex((c) => c.focused);
          const next = focusable[(idx + 1) % focusable.length];
          if (next) this.focusControl(win, next);
        } else if (key === "Return" || key === "Enter") {
          const ctrl = win?.controls.find((c) => c.focused && c.enabled);
          if (win && ctrl && ctrl.role === "button") {
            this.activateControl(win, ctrl);
          }
        } else if (key === "BackSpace") {
          const ctrl = win?.controls.find((c) => c.focused && c.enabled);
          if (ctrl && typeof ctrl.value === "string") {
            ctrl.value = this.selectAllActive ? "" : ctrl.value.slice(0, -1);
            this.selectAllActive = false;
          }
        }
      }
      this.bumpRender();
      this.logAction("press_key", { key, modifiers: mods, repeat });
      return { ok: true, action: "press_key", tier: "hid", activeWindow: this.windowSummary(win) };
    }

    if (action.kind === "hold_key") {
      if (!isValidKeyToken(action.key)) {
        return {
          ok: false,
          action: "hold_key",
          tier: "hid",
          errorCode: "invalid_key",
          error: `Unknown or unsupported key: ${action.key}`,
        };
      }
      if (!this.heldKeys.includes(action.key)) {
        this.heldKeys.push(action.key);
      }
      this.logAction("hold_key", { key: action.key });
      return { ok: true, action: "hold_key", tier: "hid" };
    }

    if (action.kind === "release_key") {
      if (!isValidKeyToken(action.key)) {
        return {
          ok: false,
          action: "release_key",
          tier: "hid",
          errorCode: "invalid_key",
          error: `Unknown or unsupported key: ${action.key}`,
        };
      }
      const idx = this.heldKeys.lastIndexOf(action.key);
      if (idx >= 0) {
        this.heldKeys.splice(idx, 1);
      }
      this.logAction("release_key", { key: action.key });
      return { ok: true, action: "release_key", tier: "hid" };
    }

    return { ok: false, action: "unknown", errorCode: "unsupported_action", error: "Unsupported GUI action" };
  }

  async releaseAll(opts?: { dragOrigin?: Point }): Promise<void> {
    if (this.heldButtons.size > 0) {
      const origin = opts?.dragOrigin ?? this.dragOrigin;
      if (origin) {
        this.pointer = { x: origin.x, y: origin.y };
        this.logAction("move_to_drag_origin", { x: origin.x, y: origin.y });
      }
      const buttons = [...this.heldButtons];
      this.heldButtons.clear();
      this.dragOrigin = null;
      for (const b of buttons) {
        this.logAction("release_mouse_safe", { button: b, x: this.pointer.x, y: this.pointer.y });
      }
    }

    for (let i = this.heldKeys.length - 1; i >= 0; i -= 1) {
      const key = this.heldKeys[i]!;
      this.logAction("release_key", { key });
    }
    this.heldKeys = [];
    this.bumpRender();
  }

  async listDisplays(): Promise<DisplayInfo[]> {
    return this.displays.map((d) => ({ ...d, bounds: { ...d.bounds } }));
  }

  async listWindows(): Promise<WindowInfo[]> {
    return this.windows.map((w) => this.toWindowInfo(w));
  }

  async manageWindow(cmd: WindowCommand): Promise<WindowInfo | { ok: boolean }> {
    const rawOp = (cmd as { op?: unknown }).op;
    const op = typeof rawOp === "string" ? rawOp.trim().toLowerCase() : "";
    if (op === "focus") {
      const focusCmd = cmd as Extract<WindowCommand, { op: "focus" }>;
      const hasSelector = Boolean(focusCmd.windowId || focusCmd.pid !== undefined || focusCmd.title || focusCmd.appName);
      const win = hasSelector
        ? this.windows.find(
            (w) =>
              (!focusCmd.windowId || w.id === focusCmd.windowId) &&
              (focusCmd.pid === undefined || w.pid === focusCmd.pid) &&
              (!focusCmd.title || w.title.toLowerCase().includes(focusCmd.title.toLowerCase())) &&
              (!focusCmd.appName || w.appName.toLowerCase().includes(focusCmd.appName.toLowerCase())),
          )
        : undefined;
      if (!win) return { ok: false };
      win.minimized = false;
      win.visible = true;
      this.focusControl(win, win.controls.find((c) => c.focused));
      this.bumpRender();
      return this.toWindowInfo(win);
    }

    const win = this.windows.find((w) => w.id === (cmd as { windowId?: string }).windowId);
    if (!win) return { ok: false };

    if (op === "move_resize") {
      const mrCmd = cmd as Extract<WindowCommand, { op: "move_resize" }>;
      const display = this.resolveDisplay(win.displayId);
      const space: CoordSpace = mrCmd.coordSpace ?? "global";
      const ptPerPxX = display.bounds.width / Math.max(1, display.width);
      const ptPerPxY = display.bounds.height / Math.max(1, display.height);

      if (mrCmd.x !== undefined && !Number.isFinite(mrCmd.x)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} x: ${mrCmd.x}`);
      }
      if (mrCmd.y !== undefined && !Number.isFinite(mrCmd.y)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} y: ${mrCmd.y}`);
      }
      if (mrCmd.width !== undefined && (!Number.isFinite(mrCmd.width) || mrCmd.width <= 0)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} width: ${mrCmd.width}`);
      }
      if (mrCmd.height !== undefined && (!Number.isFinite(mrCmd.height) || mrCmd.height <= 0)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} height: ${mrCmd.height}`);
      }

      let newX = win.bounds.x;
      let newY = win.bounds.y;
      let newW = win.bounds.width;
      let newH = win.bounds.height;

      if (space === "norm1000") {
        if (mrCmd.x !== undefined) {
          newX = display.bounds.x + norm1000ToAxis(mrCmd.x, display.width) * ptPerPxX;
        }
        if (mrCmd.y !== undefined) {
          newY = display.bounds.y + norm1000ToAxis(mrCmd.y, display.height) * ptPerPxY;
        }
        if (mrCmd.width !== undefined && mrCmd.width > 0) {
          newW = Math.max(1, Math.round((Math.max(0, Math.min(1000, mrCmd.width)) / 1000) * display.bounds.width));
        }
        if (mrCmd.height !== undefined && mrCmd.height > 0) {
          newH = Math.max(1, Math.round((Math.max(0, Math.min(1000, mrCmd.height)) / 1000) * display.bounds.height));
        }
      } else if (space === "frame") {
        if (mrCmd.x !== undefined) {
          newX = display.bounds.x + mrCmd.x * ptPerPxX;
        }
        if (mrCmd.y !== undefined) {
          newY = display.bounds.y + mrCmd.y * ptPerPxY;
        }
        if (mrCmd.width !== undefined && mrCmd.width > 0) {
          newW = Math.max(1, mrCmd.width * ptPerPxX);
        }
        if (mrCmd.height !== undefined && mrCmd.height > 0) {
          newH = Math.max(1, mrCmd.height * ptPerPxY);
        }
      } else if (space === "display") {
        if (mrCmd.x !== undefined) {
          newX = display.bounds.x + mrCmd.x;
        }
        if (mrCmd.y !== undefined) {
          newY = display.bounds.y + mrCmd.y;
        }
        if (mrCmd.width !== undefined && mrCmd.width > 0) newW = mrCmd.width;
        if (mrCmd.height !== undefined && mrCmd.height > 0) newH = mrCmd.height;
      } else {
        if (mrCmd.x !== undefined) newX = mrCmd.x;
        if (mrCmd.y !== undefined) newY = mrCmd.y;
        if (mrCmd.width !== undefined && mrCmd.width > 0) newW = mrCmd.width;
        if (mrCmd.height !== undefined && mrCmd.height > 0) newH = mrCmd.height;
      }

      const dx = newX - win.bounds.x;
      const dy = newY - win.bounds.y;
      win.bounds.x = newX;
      win.bounds.y = newY;
      win.bounds.width = newW;
      win.bounds.height = newH;
      for (const c of win.controls) {
        c.bounds = { ...c.bounds, x: c.bounds.x + dx, y: c.bounds.y + dy };
      }
      this.bumpRender();
      return this.toWindowInfo(win);
    }

    if (op === "state") {
      const rawState = (cmd as { state?: unknown }).state;
      const state = typeof rawState === "string" ? rawState.trim().toLowerCase() : rawState;
      if (state === "minimize") {
        win.minimized = true;
        win.visible = false;
        win.focused = false;
      } else if (state === "maximize") {
        if (!win.maximized) {
          win.restoreBounds = { ...win.bounds };
        }
        const d = this.resolveDisplay(win.displayId);
        const area = d.workArea ?? d.bounds;
        const dx = area.x - win.bounds.x;
        const dy = area.y - win.bounds.y;
        win.bounds = { ...area };
        for (const c of win.controls) {
          c.bounds = { ...c.bounds, x: c.bounds.x + dx, y: c.bounds.y + dy };
        }
        win.maximized = true;
        win.minimized = false;
        win.visible = true;
      } else if (state === "restore") {
        if (win.restoreBounds) {
          const dx = win.restoreBounds.x - win.bounds.x;
          const dy = win.restoreBounds.y - win.bounds.y;
          win.bounds = { ...win.restoreBounds };
          for (const c of win.controls) {
            c.bounds = { ...c.bounds, x: c.bounds.x + dx, y: c.bounds.y + dy };
          }
        }
        win.minimized = false;
        win.maximized = false;
        win.visible = true;
      } else if (state === "close") {
        this.windows = this.windows.filter((w) => w.id !== win.id);
        this.bumpRender();
        return { ok: true };
      }
      this.bumpRender();
      return this.toWindowInfo(win);
    }

    return { ok: false };
  }

  async openTarget(
    target: string,
    opts?: { kind?: "app" | "url" | "auto"; args?: string[] },
  ): Promise<{ ok: boolean; pid?: number; title?: string; error?: string }> {
    const trimmed = target.trim();
    const low = trimmed.toLowerCase();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(target) || low.startsWith("nonexistent")) {
      return { ok: false, error: !trimmed || /[\x00-\x1f\x7f]/.test(target) ? "invalid_target" : "open_not_found" };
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

    const pid = this.nextPid++;
    const startTime = this.nextStartTime++;
    const d = this.primaryDisplay();

    if (low.includes("mockcanvas") || low === "canvas") {
      const win = this.buildCanvasWindow(pid, startTime, true);
      this.addWindow(win);
      return { ok: true, pid, title: win.title };
    }

    const knownApps = new Set(["mocknotes", "mockbrowser", "mocksettings", "notepad", "calculator", "terminal"]);
    const isFsPath = trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../");
    if (!isUrl && !knownApps.has(low)) {
      if (!isFsPath || !existsSync(trimmed)) {
        return { ok: false, error: "open_not_found" };
      }
    }

    const appName = isUrl ? "MockBrowser" : trimmed;
    const title = isUrl ? `MockBrowser - ${trimmed}` : `${trimmed} - Window`;
    this.processes.set(pid, {
      pid,
      ppid: 1,
      startTime,
      name: appName,
      command: trimmed,
      user: "tester",
      cpuPct: 1.5,
      memoryBytes: 64 * 1024 * 1024,
      alive: true,
    });

    const win: MockWindow = {
      id: `win-${pid}`,
      pid,
      startTime,
      appName,
      title,
      displayId: d.id,
      bounds: { x: d.bounds.x + 140, y: d.bounds.y + 100, width: 640, height: 440 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: this.nextZ++,
      controls: [
        {
          nodeId: `ctrl-${pid}-ok`,
          role: "button",
          name: "OK",
          bounds: { x: d.bounds.x + 180, y: d.bounds.y + 200, width: 96, height: 34 },
          enabled: true,
          focused: true,
          visible: true,
          actionable: true,
          actions: ["press"],
          clickCount: 0,
        },
      ],
    };
    this.addWindow(win);
    return { ok: true, pid, title };
  }

  async clipboardRead(kind: "text" | "image" | "auto" = "auto"): Promise<ClipboardContent> {
    if (kind === "image" || (kind === "auto" && this.clipboardImagePng && this.clipboardText === null)) {
      if (!this.clipboardImagePng) return { kind: "empty" };
      const decoded = decodePng(this.clipboardImagePng);
      return {
        kind: "image",
        imageBase64: this.clipboardImagePng.toString("base64"),
        mimeType: "image/png",
        width: decoded.width,
        height: decoded.height,
      };
    }
    if (this.clipboardText !== null) {
      return { kind: "text", text: this.clipboardText };
    }
    if (kind === "auto" && this.clipboardImagePng) {
      const decoded = decodePng(this.clipboardImagePng);
      return {
        kind: "image",
        imageBase64: this.clipboardImagePng.toString("base64"),
        mimeType: "image/png",
        width: decoded.width,
        height: decoded.height,
      };
    }
    return { kind: "empty" };
  }

  async clipboardWrite(content: ClipboardWriteInput): Promise<{ ok: boolean }> {
    if (content.kind === "text") {
      this.clipboardText = content.text;
      this.clipboardImagePng = null;
      return { ok: true };
    }
    if (content.kind === "image") {
      const buf = Buffer.from(content.imageBase64, "base64");
      decodePng(buf); // validates PNG bytes
      this.clipboardImagePng = buf;
      this.clipboardText = null;
      return { ok: true };
    }
    return { ok: false };
  }

  async listProcesses(filter?: ProcessFilter): Promise<ProcessInfo[]> {
    let list = [...this.processes.values()].filter((p) => p.alive);
    if (filter?.pid !== undefined) {
      list = list.filter((p) => p.pid === filter.pid);
    }
    if (filter?.query) {
      const q = filter.query.toLowerCase();
      list = list.filter((p) => p.name.toLowerCase().includes(q) || p.command.toLowerCase().includes(q));
    }
    if (filter?.user) {
      list = list.filter((p) => p.user === filter.user);
    }
    if (filter?.sortBy === "cpu") {
      list.sort((a, b) => b.cpuPct - a.cpuPct);
    } else if (filter?.sortBy === "memory") {
      list.sort((a, b) => b.memoryBytes - a.memoryBytes);
    } else {
      list.sort((a, b) => a.pid - b.pid);
    }
    if (filter?.limit !== undefined && filter.limit > 0) {
      list = list.slice(0, filter.limit);
    }
    return list.map((p) => ({
      pid: p.pid,
      ppid: p.ppid,
      name: p.name,
      command: p.command,
      user: p.user,
      cpuPct: p.cpuPct,
      memoryBytes: p.memoryBytes,
      startTime: p.startTime,
      status: p.alive ? "running" : "exited",
    }));
  }

  async inspectProcess(pid: number): Promise<ProcessInfo | null> {
    const p = this.processes.get(pid);
    if (!p || !p.alive) return null;
    return {
      pid: p.pid,
      ppid: p.ppid,
      name: p.name,
      command: p.command,
      user: p.user,
      cpuPct: p.cpuPct,
      memoryBytes: p.memoryBytes,
      startTime: p.startTime,
      status: "running",
    };
  }

  async signalProcess(pid: number, signal: string): Promise<{ ok: boolean; error?: string }> {
    if (pid <= 1 || pid === process.pid) {
      return { ok: false, error: "protected_pid" };
    }
    const sig = normalizeProcessSignal(signal);
    if (!sig) {
      return { ok: false, error: `invalid_signal:${signal}` };
    }
    const p = this.processes.get(pid);
    if (!p || !p.alive) {
      return { ok: false, error: "process_not_found" };
    }
    if (sig === "SIGTERM" || sig === "SIGKILL" || sig === "SIGINT") {
      this.simulateProcessExit(pid);
    }
    this.logAction("signal_process", { pid, signal: sig });
    return { ok: true };
  }

  async getSystemInfo(): Promise<SystemInfo> {
    return {
      hostname: "mock-host",
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      uptimeSec: 12345,
      cpuCount: 8,
      cpuModel: "Mock CPU",
      loadAvg: [0.25, 0.3, 0.28],
      totalMemBytes: 16 * 1024 * 1024 * 1024,
      freeMemBytes: 8 * 1024 * 1024 * 1024,
      display: ":99",
      waylandDisplay: null,
    };
  }

  async getEnvInfo(filter?: string): Promise<EnvInfo> {
    const allVars: Record<string, string> = {
      DISPLAY: ":99",
      HOME: "/home/mock",
      LANG: "en_US.UTF-8",
      SHELL: "/bin/bash",
    };
    const variables: Record<string, string> = {};
    const f = filter?.toLowerCase();
    for (const [k, v] of Object.entries(allVars)) {
      if (!f || k.toLowerCase().includes(f)) {
        variables[k] = v;
      }
    }
    return {
      platform: process.platform,
      shell: "/bin/bash",
      cwd: "/home/mock",
      homeDir: "/home/mock",
      tempDir: os.tmpdir(),
      nodeVersion: process.version,
      display: ":99",
      waylandDisplay: null,
      sessionType: "x11",
      desktop: "mock",
      variables,
    };
  }

  async getCapabilities(): Promise<MachineBackendCapabilities> {
    return {
      ax: true,
      hid: true,
      screenCapture: true,
      clipboard: true,
      windowManage: true,
      multiDisplay: this.displays.length > 1,
      displayServer: "mock",
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.renderCache.clear();
  }

  // ===================================================================================================================
  // Test-Control Hooks
  // ===================================================================================================================

  simulateProcessExit(pid: number): void {
    const proc = this.processes.get(pid);
    if (proc) proc.alive = false;
    this.windows = this.windows.filter((w) => w.pid !== pid);
    this.bumpRender();
  }

  simulatePidReuse(oldPid: number, newAppName: string): { pid: number; startTime: number; windowId: string } {
    this.simulateProcessExit(oldPid);
    const startTime = this.nextStartTime++;
    this.processes.set(oldPid, {
      pid: oldPid,
      ppid: 1,
      startTime,
      name: newAppName,
      command: `/usr/bin/${newAppName.toLowerCase()}`,
      user: "tester",
      cpuPct: 1.0,
      memoryBytes: 48 * 1024 * 1024,
      alive: true,
    });
    const d = this.primaryDisplay();
    const win: MockWindow = {
      id: `win-reused-${oldPid}-${startTime}`,
      pid: oldPid,
      startTime,
      appName: newAppName,
      title: `${newAppName} - New`,
      displayId: d.id,
      bounds: { x: 100, y: 80, width: 600, height: 420 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: this.nextZ++,
      controls: [
        {
          nodeId: `ctrl-reused-${startTime}`,
          role: "button",
          name: "Continue",
          bounds: { x: 140, y: 180, width: 120, height: 34 },
          enabled: true,
          focused: true,
          visible: true,
          actionable: true,
          actions: ["press"],
          clickCount: 0,
        },
      ],
    };
    this.addWindow(win);
    return { pid: oldPid, startTime, windowId: win.id };
  }

  addWindow(win: MockWindow): void {
    if (win.focused) {
      for (const w of this.windows) w.focused = false;
    }
    this.windows.push(win);
    if (!this.processes.has(win.pid)) {
      this.processes.set(win.pid, {
        pid: win.pid,
        ppid: 1,
        startTime: win.startTime,
        name: win.appName,
        command: `/usr/bin/${win.appName.toLowerCase()}`,
        user: "tester",
        cpuPct: 1.0,
        memoryBytes: 64 * 1024 * 1024,
        alive: true,
      });
    }
    this.bumpRender();
  }

  setDisplays(displays: DisplayInfo[]): void {
    this.displays = displays.map((d) => ({ ...d, bounds: { ...d.bounds } }));
    this.bumpRender();
  }

  getActionLog(): readonly MockActionLogEntry[] {
    return this.actionLog;
  }

  getHeldState(): { buttons: MouseButton[]; keys: string[]; dragOrigin: Point | null } {
    return {
      buttons: [...this.heldButtons],
      keys: [...this.heldKeys],
      dragOrigin: this.dragOrigin ? { ...this.dragOrigin } : null,
    };
  }

  getPointer(): Point {
    return { ...this.pointer };
  }

  getClickCount(controlIdOrName: string): number {
    for (const w of this.windows) {
      for (const c of w.controls) {
        if (c.nodeId === controlIdOrName || c.name === controlIdOrName) {
          return c.clickCount ?? 0;
        }
      }
    }
    return 0;
  }

  isDisposed(): boolean {
    return this.disposed;
  }
}
