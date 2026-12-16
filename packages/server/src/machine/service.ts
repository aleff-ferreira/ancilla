import { createHash } from "node:crypto";
import { isBlockedCaptureWindow } from "../assistant/secrets.js";
import {
  createMachineBackend,
  type CreateMachineBackendOptions,
} from "./backends/index.js";
import {
  EmergencyStopController,
  LinuxEscapeMonitor,
  type HeldInputEntry,
  type SafetyEventRecord,
} from "./emergency.js";
import {
  MachineControlLease,
  LeaseError,
  type ActiveLeaseInfo,
} from "./lease.js";
import {
  FrameRing,
  PerceptionError,
  axQuery as filterAxElements,
  cropChangedRegion,
  decodePng,
  evaluatePerceptionMode,
  formatAxTable,
  frameToGlobal,
  globalToDisplayFrame,
  inspectRegion,
  isPasswordOrSecureElement,
  isSensitiveWindowTitle,
  norm1000ToFrame,
  normalizeAxRole,
  renderSomOverlay,
  type FrameRingConfig,
  type FrameRingEntry,
  type PerceptionDecision,
  type RgbaImage,
} from "./perception.js";
import { MachineRedactor } from "./redact.js";
import {
  MachineSafetyGate,
  computeSafetyHash,
  type SafetyCheckInput,
  type SafetyCheckResult,
} from "./safety.js";
import {
  BATCH_ACTION_KINDS,
  MAX_CLIPBOARD_BYTES,
  MAX_TYPE_TEXT_CHARS,
  isValidKeyToken,
  normalizeModifierToken,
  normalizeProcessSignal,
  type ActionReceipt,
  type ActionTimings,
  type ApprovalDecision,
  type ApprovalRequest,
  type AxElement,
  type AxElementSummary,
  type AxQueryOptions,
  type AxSnapshot,
  type BackendActionResult,
  type BatchOptions,
  type BatchStep,
  type BrowserOsDelegate,
  type ClipboardContent,
  type ClipboardWriteInput,
  type CoordSpace,
  type DisplayInfo,
  type EncodedImage,
  type EnvInfo,
  type FsOpAction,
  type FsOpRequest,
  type FsOsDelegate,
  type GuiAction,
  type ImageMimeType,
  type MachineBackend,
  type MachineBackendCapabilities,
  type MachineCallerContext,
  type MachineControlTier,
  type MachinePolicy,
  type MachineRiskLevel,
  type MachineSafetyEvaluation,
  type MachineSafetyHooks,
  type MachineToolError,
  type MachineToolResult,
  type MouseButton,
  type ObserveScreenOptions,
  type Point,
  type ProcessBind,
  type ProcessFilter,
  type ProcessInfo,
  type Rect,
  type ScreenObservation,
  type SystemInfo,
  type TerminalExecInput,
  type TerminalOsDelegate,
  type TerminalStartInput,
  type WaitForPredicate,
  type WindowCommand,
  type WindowInfo,
  type WindowSummary,
} from "./types.js";

export interface MachineControlServiceOptions {
  backend?: MachineBackend;
  backendOptions?: CreateMachineBackendOptions;
  safetyHooks?: MachineSafetyHooks;
  safetyGate?: MachineSafetyGate;
  emergencyStop?: EmergencyStopController;
  lease?: MachineControlLease;
  redactor?: MachineRedactor;
  enableEscapeMonitor?: boolean;
  terminal?: TerminalOsDelegate;
  fs?: FsOsDelegate;
  browser?: BrowserOsDelegate;
  platform?: NodeJS.Platform;
  pasteThresholdChars?: number;
  pasteOnMultiline?: boolean;
  pasteRestoreSettleMs?: number;
  staleTargetMaxAgeMs?: number;
  maxBatchSteps?: number;
  maxAxCacheEntries?: number;
  frameRingConfig?: FrameRingConfig;
}

export interface ObserveOptions extends ObserveScreenOptions {
  includeScreenshot?: boolean;
  omitUnchangedImage?: boolean;
  forceImage?: boolean;
  axFirst?: boolean;
  skipAx?: boolean;
  windowId?: string;
  pid?: number;
  role?: string;
  name?: string;
  actionableOnly?: boolean;
  maxElements?: number;
  includeStatic?: boolean;
  intent?: "observe" | "act" | "verify" | "visual";
  visualQuery?: boolean;
  minActionableForAxMode?: number;
  sparseCoverageThreshold?: number;
  diffCropThreshold?: number;
}

export interface InspectOptions {
  displayId?: string;
  coordSpace?: CoordSpace;
  maxScale?: number;
  maxEdgePx?: number;
  interpolation?: "bilinear" | "nearest";
  fresh?: boolean;
}

export interface AxQueryServiceOptions extends AxQueryOptions {
  query?: string;
  regex?: string;
  enabledOnly?: boolean;
  focusedOnly?: boolean;
  bounds?: Rect;
  limit?: number;
}

export interface ExecuteGuiActionOptions {
  targetBind?: ProcessBind;
  axOnly?: boolean;
  verifyFresh?: boolean;
  observeAfter?: boolean;
  settleMs?: number;
}

export interface WaitForOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export type BrowserActionRequest =
  | { op: "available" }
  | { op: "open"; url: string }
  | { op: "snapshot" }
  | { op: "click"; selector: string }
  | { op: "type"; selector: string; text: string; submit?: boolean }
  | { op: "evaluate"; expression: string }
  | { op: "screenshot" };

interface CachedAxSnapshot {
  snapshot: AxSnapshot;
  capturedAtMs: number;
  frameSeq?: number;
}

interface PipelineSpec {
  tool: string;
  action: string;
  tier: MachineControlTier;
  mode: "read" | "write";
  args?: Record<string, unknown>;
  safetyArgs?: Record<string, unknown>;
  policyCategory:
    | "gui"
    | "shell"
    | "process_read"
    | "process_signal"
    | "system_read"
    | "cdp"
    | "cdp_read"
    | "fs_read"
    | "fs_write"
    | "open_target"
    | "batch"
    | "release";
  bypassEmergencyStop?: boolean;
  bypassPureInference?: boolean;
  targetBind?: ProcessBind;
  targetWindow?: WindowInfo | null;
  targetElement?: AxElement | null;
  targetSnapshot?: AxSnapshot | null;
  actionSignature?: string;
  skipLease?: boolean;
  skipSafetyGate?: boolean;
  onApprovalDenied?: () => Promise<void>;
  validateArgs?: () => MachineToolResult | null;
  preflightBeforeConfirm?: () => Promise<MachineToolResult | null>;
}

interface StepExecutionContext {
  skipLease?: boolean;
  signal?: AbortSignal;
}

const READ_ONLY_FS_ACTIONS = new Set<FsOpAction>(["list", "stat", "read", "grep", "find"]);

function nowPerf(): number {
  return performance.now();
}

function roundMs(ms: number): number {
  return Math.max(0, Math.round(ms * 1000) / 1000);
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function toWindowSummary(win: WindowInfo | undefined | null): WindowSummary | undefined {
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

function isUrlTarget(target: string, kind?: "app" | "url" | "auto"): boolean {
  if (kind === "url") return true;
  if (kind === "app") return false;
  return /^(https?|ftp|file):\/\//i.test(target.trim());
}

function buildCombinedSignal(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a && !b) return undefined;
  if (a && !b) return a;
  if (!a && b) return b;
  if (a === b) return a;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([a!, b!]);
  }
  const ac = new AbortController();
  if (a!.aborted || b!.aborted) {
    ac.abort(a!.aborted ? a!.reason : b!.reason);
    return ac.signal;
  }
  const onAbortA = () => ac.abort(a!.reason);
  const onAbortB = () => ac.abort(b!.reason);
  a!.addEventListener("abort", onAbortA, { once: true });
  b!.addEventListener("abort", onAbortB, { once: true });
  return ac.signal;
}

async function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
  isStopped?: () => boolean,
): Promise<{ aborted: boolean; stopped: boolean }> {
  if (ms <= 0) {
    return {
      aborted: Boolean(signal?.aborted),
      stopped: Boolean(isStopped?.()),
    };
  }
  if (isStopped?.()) return { aborted: false, stopped: true };
  if (signal?.aborted) return { aborted: true, stopped: false };

  const stepMs = Math.min(ms, 50);
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (isStopped?.()) return { aborted: false, stopped: true };
    if (signal?.aborted) return { aborted: true, stopped: false };
    const remaining = Math.max(0, deadline - Date.now());
    const wait = Math.min(stepMs, remaining);
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve();
      }, wait);
    });
    if (isStopped?.()) return { aborted: false, stopped: true };
    if (signal?.aborted) return { aborted: true, stopped: false };
  }
  return { aborted: false, stopped: false };
}

function classifyErrorRetryable(code: string): boolean {
  return (
    code === "timeout" ||
    code === "stale_target" ||
    code === "off_target_window" ||
    code === "lease_busy" ||
    code === "lease_timeout"
  );
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function hashTextShort(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function computeActionSignature(action: GuiAction): string {
  switch (action.kind) {
    case "ax_press":
    case "ax_focus":
      return `${action.kind}:#${action.ref}:${action.tableId ?? ""}`;
    case "ax_type":
      return `ax_type:#${action.ref}:${action.tableId ?? ""}:${hashTextShort(action.text)}:${Boolean(action.clearFirst)}:${Boolean(action.submit)}`;
    case "type_text":
      return `type_text:${hashTextShort(action.text)}:${Boolean(action.clearFirst)}:${Boolean(action.submit)}`;
    case "press_key":
      return `press_key:${action.key}:${(action.modifiers ?? []).join("+")}:${action.repeat ?? 1}`;
    case "hold_key":
    case "release_key":
      return `${action.kind}:${action.key}`;
    case "move":
      return `move:${action.coordSpace ?? "global"}:${action.displayId ?? ""}:${action.x}:${action.y}`;
    case "click":
    case "double_click":
      return `${action.kind}:${action.button ?? "left"}:${"count" in action ? (action.count ?? 1) : 2}:${action.coordSpace ?? "global"}:${action.displayId ?? ""}:${action.x ?? ""}:${action.y ?? ""}`;
    case "drag":
      return `drag:${action.button ?? "left"}:${action.coordSpace ?? "global"}:${action.displayId ?? ""}:${action.fromX},${action.fromY}->${action.toX},${action.toY}`;
    case "scroll":
      return `scroll:${action.coordSpace ?? "global"}:${action.displayId ?? ""}:${action.x ?? ""},${action.y ?? ""}:${action.dx ?? 0},${action.dy ?? 0}`;
    case "hold_mouse":
    case "release_mouse":
      return `${action.kind}:${action.button ?? "left"}:${action.coordSpace ?? "global"}:${action.displayId ?? ""}:${action.x ?? ""},${action.y ?? ""}`;
    case "release_all":
      return "release_all";
  }
}

function expandAxRoleFilter(role: string): string | string[] {
  const norm = normalizeAxRole(role);
  if (norm === "push_button" || norm === "button") {
    return ["button", "push_button"];
  }
  return role;
}

function extractErrorCode(err: unknown): { code: string; message: string } {
  if (err instanceof PerceptionError || err instanceof LeaseError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof Error) {
    const maybeCode = (err as Error & { code?: unknown }).code;
    return {
      code: typeof maybeCode === "string" && maybeCode.trim() ? maybeCode : "backend_error",
      message: err.message || "Unknown machine control error",
    };
  }
  return { code: "backend_error", message: String(err) };
}

function ensureObservationRgba(obs: ScreenObservation): RgbaImage {
  if (obs.rawRgba && obs.rawRgba.length >= obs.width * obs.height * 4) {
    return {
      width: obs.rawWidth ?? obs.width,
      height: obs.rawHeight ?? obs.height,
      data: obs.rawRgba,
    };
  }
  if (obs.mimeType === "image/png" && obs.buffer.length > 0) {
    return decodePng(obs.buffer);
  }
  if (obs.mimeType === "application/octet-stream" && obs.buffer.length >= obs.width * obs.height * 4) {
    return {
      width: obs.width,
      height: obs.height,
      data: new Uint8Array(obs.buffer.buffer, obs.buffer.byteOffset, obs.buffer.byteLength),
    };
  }
  throw new PerceptionError(
    "UNSUPPORTED_IMAGE_FORMAT",
    `Cannot obtain RGBA pixels from observation mimeType=${obs.mimeType}`,
  );
}

function projectElementsToFrame(
  elements: readonly AxElement[],
  display: DisplayInfo,
  frameWidth: number,
  frameHeight: number,
  regionPt?: Rect,
): AxElement[] {
  const baseX = display.bounds.x + (regionPt ? regionPt.x : 0);
  const baseY = display.bounds.y + (regionPt ? regionPt.y : 0);
  const spanW = Math.max(1e-6, regionPt ? regionPt.width : display.bounds.width);
  const spanH = Math.max(1e-6, regionPt ? regionPt.height : display.bounds.height);
  const scaleX = frameWidth / spanW;
  const scaleY = frameHeight / spanH;

  return elements.map((el) => {
    const bx = (el.bounds.x - baseX) * scaleX;
    const by = (el.bounds.y - baseY) * scaleY;
    const bw = el.bounds.width * scaleX;
    const bh = el.bounds.height * scaleY;
    const cx = el.center ? (el.center.x - baseX) * scaleX : bx + bw / 2;
    const cy = el.center ? (el.center.y - baseY) * scaleY : by + bh / 2;
    return {
      ...el,
      bounds: { x: bx, y: by, width: bw, height: bh },
      center: { x: Math.round(cx), y: Math.round(cy) },
    };
  });
}

export class MachineControlService {
  private readonly backend: MachineBackend;
  private readonly safetyHooks?: MachineSafetyHooks;
  private readonly safetyGate: MachineSafetyGate;
  private readonly emergencyStop: EmergencyStopController;
  private readonly lease: MachineControlLease;
  private readonly redactor: MachineRedactor;
  private readonly escapeMonitor: LinuxEscapeMonitor | null = null;
  private readonly terminal?: TerminalOsDelegate;
  private readonly fs?: FsOsDelegate;
  private readonly browser?: BrowserOsDelegate;
  private readonly platform: NodeJS.Platform;
  private readonly pasteThresholdChars: number;
  private readonly pasteOnMultiline: boolean;
  private readonly pasteRestoreSettleMs: number;
  private readonly staleTargetMaxAgeMs: number;
  private readonly maxBatchSteps: number;
  private readonly maxAxCacheEntries: number;
  private readonly frameRingConfig?: FrameRingConfig;

  private readonly frameRings = new Map<string, FrameRing>();
  private readonly lastObservationByDisplay = new Map<string, { obs: ScreenObservation; rgba: RgbaImage }>();
  private readonly lastProbeFrameHashByDisplay = new Map<string, string>();
  private lastProbeAxHash: string | null = null;
  private readonly axSnapshotsByTableId = new Map<string, CachedAxSnapshot>();
  private readonly lastAxQueryHashByTable = new Map<string, string>();
  private lastAxSnapshot: CachedAxSnapshot | null = null;
  private lastAxSnapshotDirtyAfterMutation = false;
  private cachedCapabilities: MachineBackendCapabilities | null = null;

  private dragOrigin: Point | null = null;
  private heldButtons = new Set<MouseButton>();
  private heldKeys: string[] = [];
  private lastPointerGlobal: Point | null = null;
  private disposed = false;

  constructor(options: MachineControlServiceOptions = {}) {
    this.backend = options.backend ?? createMachineBackend(options.backendOptions);
    this.safetyHooks = options.safetyHooks;
    this.safetyGate = options.safetyGate ?? new MachineSafetyGate();
    this.emergencyStop = options.emergencyStop ?? new EmergencyStopController();
    this.lease =
      options.lease ??
      new MachineControlLease({
        emergencyStop: this.emergencyStop,
        bindingVerifier: this.backend,
      });
    this.redactor = options.redactor ?? new MachineRedactor();
    this.emergencyStop.setReleaseHandler(async ({ dragOrigin }) => {
      await this.safeReleaseAll(dragOrigin);
    });
    if (options.enableEscapeMonitor === true) {
      this.escapeMonitor = new LinuxEscapeMonitor({
        controller: this.emergencyStop,
        platform: options.platform ?? process.platform,
      });
      this.escapeMonitor.start();
    }
    this.terminal = options.terminal;
    this.fs = options.fs;
    this.browser = options.browser;
    this.platform = options.platform ?? process.platform;
    this.pasteThresholdChars = Math.max(1, finiteOr(options.pasteThresholdChars, 64));
    this.pasteOnMultiline = options.pasteOnMultiline ?? true;
    this.pasteRestoreSettleMs = Math.max(0, finiteOr(options.pasteRestoreSettleMs, 250));
    this.staleTargetMaxAgeMs = Math.max(0, finiteOr(options.staleTargetMaxAgeMs, 1500));
    this.maxBatchSteps = Math.max(1, finiteOr(options.maxBatchSteps, 25));
    this.maxAxCacheEntries = Math.max(1, finiteOr(options.maxAxCacheEntries, 24));
    this.frameRingConfig = options.frameRingConfig;
  }

  get safety(): MachineSafetyGate {
    return this.safetyGate;
  }

  getSafetyGate(): MachineSafetyGate {
    return this.safetyGate;
  }

  getEmergencyStopController(): EmergencyStopController {
    return this.emergencyStop;
  }

  getLease(): MachineControlLease {
    return this.lease;
  }

  getMaxBatchSteps(): number {
    return this.maxBatchSteps;
  }

  async evaluateSafety(input: SafetyCheckInput): Promise<SafetyCheckResult> {
    return this.safetyGate.evaluate(input);
  }

  async triggerEmergencyStop(
    reason = "emergency_stop",
    opts?: { triggeredBy?: string },
  ): Promise<{ ok: true; haltedAt: number; reason: string; releasedInputs: HeldInputEntry[] }> {
    return this.emergencyStop.trigger(reason, opts);
  }

  resetEmergencyStop(): { ok: true; resetAt: number } {
    return this.emergencyStop.reset();
  }

  bindPrivateTarget(target: ProcessBind): void {
    this.lease.bindTarget(target);
  }

  unbindPrivateTarget(): void {
    this.lease.unbindTarget();
  }

  getHeldInputsArray(): HeldInputEntry[] {
    const entries: HeldInputEntry[] = [];
    const seen = new Set<string>();
    for (const entry of this.emergencyStop.getHeldInputs()) {
      const k = `${entry.kind}:${entry.input}`;
      if (!seen.has(k)) {
        seen.add(k);
        entries.push(entry);
      }
    }
    for (const btn of this.heldButtons) {
      const k = `mouse:${btn}`;
      if (!seen.has(k)) {
        seen.add(k);
        entries.push({
          kind: "mouse",
          input: btn,
          ...(this.dragOrigin ? { dragOrigin: { ...this.dragOrigin } } : {}),
        });
      }
    }
    for (const key of this.heldKeys) {
      const k = `key:${key}`;
      if (!seen.has(k)) {
        seen.add(k);
        entries.push({ kind: "key", input: key });
      }
    }
    return entries;
  }

  getBackend(): MachineBackend {
    return this.backend;
  }

  getLastAxSnapshot(tableId?: string): AxSnapshot | null {
    if (this.lastAxSnapshotDirtyAfterMutation) {
      return null;
    }
    if (tableId) {
      const entry = this.axSnapshotsByTableId.get(tableId);
      if (entry) return entry.snapshot;
    }
    return this.lastAxSnapshot?.snapshot ?? null;
  }

  async getCapabilities(): Promise<MachineBackendCapabilities> {
    if (this.cachedCapabilities) {
      return {
        ...this.cachedCapabilities,
        ...(this.cachedCapabilities.degradedReasons
          ? { degradedReasons: [...this.cachedCapabilities.degradedReasons] }
          : {}),
      };
    }
    if (typeof this.backend.getCapabilities === "function") {
      const caps = await this.backend.getCapabilities();
      this.cachedCapabilities = caps;
      return {
        ...caps,
        ...(caps.degradedReasons ? { degradedReasons: [...caps.degradedReasons] } : {}),
      };
    }
    const fallback: MachineBackendCapabilities = {
      ax: true,
      hid: true,
      screenCapture: true,
      clipboard: true,
      windowManage: true,
      multiDisplay: false,
    };
    this.cachedCapabilities = fallback;
    return { ...fallback };
  }

  getHeldState(): {
    buttons: MouseButton[];
    keys: string[];
    dragOrigin: Point | null;
    lastPointerGlobal: Point | null;
  } {
    return {
      buttons: [...this.heldButtons],
      keys: [...this.heldKeys],
      dragOrigin: this.dragOrigin ? { ...this.dragOrigin } : null,
      lastPointerGlobal: this.lastPointerGlobal ? { ...this.lastPointerGlobal } : null,
    };
  }

  async getStatus(): Promise<MachineToolResult> {
    const startedAtMs = Date.now();
    const t0 = nowPerf();
    const capabilities = await this.getCapabilities().catch(() => ({
      ax: false,
      hid: false,
      screenCapture: false,
      clipboard: false,
      windowManage: false,
      multiDisplay: false,
    }));
    const emergencyStopped = this.isEmergencyStopped();
    const activeLease: ActiveLeaseInfo | null = this.lease.getActiveLease();
    const heldInputs = this.getHeldInputsArray();
    const boundTarget = this.lease.getBoundTarget();
    const recentSafetyEvents: SafetyEventRecord[] = [
      ...this.emergencyStop.getRecentEvents(25),
      ...this.lease.getRecentEvents(25),
      ...this.safetyGate.getRecentEvents(25),
    ]
      .sort((a, b) => a.timestampMs - b.timestampMs)
      .slice(-40);
    const totalMs = roundMs(nowPerf() - t0);
    const endedAtMs = Math.max(startedAtMs, Date.now());
    return {
      ok: true,
      data: {
        backend: this.backend.name,
        capabilities,
        emergencyStopped,
        emergencyState: this.emergencyStop.getState(),
        heldInputs,
        heldState: this.getHeldState(),
        activeLease,
        boundTarget,
        recentSafetyEvents,
        cachedDisplayFrames: this.frameRings.size,
        cachedAxTables: this.axSnapshotsByTableId.size,
        disposed: this.disposed,
      },
      receipt: {
        action: "status",
        tier: "os",
        elapsedMs: totalMs,
        timings: {
          gateMs: 0,
          leaseMs: 0,
          dispatchMs: totalMs,
          settleMs: 0,
          captureMs: 0,
          totalMs,
          startedAtMs,
          endedAtMs,
        },
      },
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.escapeMonitor?.stop();
    await this.safeReleaseAll().catch(() => undefined);
    if (typeof this.backend.dispose === "function") {
      await this.backend.dispose().catch(() => undefined);
    }
    this.frameRings.clear();
    this.lastObservationByDisplay.clear();
    this.lastProbeFrameHashByDisplay.clear();
    this.lastProbeAxHash = null;
    this.axSnapshotsByTableId.clear();
    this.lastAxQueryHashByTable.clear();
    this.lastAxSnapshot = null;
    this.cachedCapabilities = null;
    this.lastPointerGlobal = null;
  }

  // ===================================================================================================================
  // Internal Safety, Redaction, Policy, Lease & 6-Clock Telemetry Helpers
  // ===================================================================================================================

  private isEmergencyStopped(): boolean {
    if (this.emergencyStop.isHalted()) {
      return true;
    }
    if (this.safetyHooks?.isEmergencyStopped?.()) {
      return true;
    }
    if (this.safetyHooks?.assertNotStopped) {
      try {
        this.safetyHooks.assertNotStopped();
      } catch {
        return true;
      }
    }
    return false;
  }

  private redact(text: string): { text: string; redacted: string[] } {
    if (this.safetyHooks?.redactText) {
      return this.safetyHooks.redactText(text);
    }
    return this.redactor.redactText(text);
  }

  private redactErrorMessage(message: string): string {
    return this.redact(message).text;
  }

  private truncateOutput(text: string, policy?: MachinePolicy): { text: string; truncated: boolean } {
    const maxChars = policy?.maxOutputChars;
    if (maxChars === undefined || !Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) {
      return { text, truncated: false };
    }
    if (maxChars <= 20) {
      return { text: text.slice(0, maxChars), truncated: true };
    }
    return {
      text: `${text.slice(0, maxChars - 15)}\n...[truncated]`,
      truncated: true,
    };
  }

  private isWindowBlocked(appName: string, windowTitle: string): boolean {
    if (this.safetyHooks?.isBlockedWindow) {
      return this.safetyHooks.isBlockedWindow(appName, windowTitle);
    }
    return isSensitiveWindowTitle(appName, windowTitle) || isBlockedCaptureWindow(appName, windowTitle);
  }

  private checkPolicy(spec: PipelineSpec, policy?: MachinePolicy): MachineToolError | null {
    if (!policy) return null;
    if (policy.mode === "pure-inference" && !spec.bypassPureInference) {
      return {
        code: "policy_denied",
        message: `Tool ${spec.tool} is blocked under pure-inference policy`,
        retryable: false,
      };
    }

    const isReadOnly = policy.readOnly === true || policy.mode === "read-only";
    if (isReadOnly && spec.mode === "write" && spec.policyCategory !== "release") {
      return {
        code: "policy_read_only",
        message: `Mutating action ${spec.action} is blocked under read-only policy`,
        retryable: false,
      };
    }

    if (policy.allowGui === false && (spec.policyCategory === "gui" || spec.policyCategory === "open_target")) {
      return {
        code: "policy_denied",
        message: `GUI action ${spec.action} is disabled by policy.allowGui=false`,
        retryable: false,
      };
    }

    if (policy.allowShell === false && spec.policyCategory === "shell") {
      return {
        code: "policy_denied",
        message: `Shell action ${spec.action} is disabled by policy.allowShell=false`,
        retryable: false,
      };
    }

    if (policy.allowProcessSignal === false && spec.policyCategory === "process_signal") {
      return {
        code: "policy_denied",
        message: "Process signaling is disabled by policy.allowProcessSignal=false",
        retryable: false,
      };
    }

    if (policy.allowCdp === false && (spec.policyCategory === "cdp" || spec.policyCategory === "cdp_read")) {
      return {
        code: "policy_denied",
        message: "Browser CDP automation is disabled by policy.allowCdp=false",
        retryable: false,
      };
    }

    if (
      (policy.disableWeb === true || policy.disableNetwork === true) &&
      (spec.policyCategory === "cdp" || spec.policyCategory === "cdp_read")
    ) {
      return {
        code: "policy_denied",
        message: "Browser network/web operations are disabled by policy",
        retryable: false,
      };
    }

    if (spec.policyCategory === "open_target" && (policy.disableWeb === true || policy.disableNetwork === true)) {
      const target = typeof spec.args?.target === "string" ? spec.args.target : "";
      const kind =
        spec.args?.kind === "app" || spec.args?.kind === "url" || spec.args?.kind === "auto"
          ? spec.args.kind
          : undefined;
      if (isUrlTarget(target, kind)) {
        return {
          code: "policy_denied",
          message: "Opening URLs is disabled by policy (disableWeb/disableNetwork)",
          retryable: false,
        };
      }
    }

    return null;
  }

  private async runPipeline(
    spec: PipelineSpec,
    ctx: MachineCallerContext | undefined,
    stepCtx: StepExecutionContext | undefined,
    runner: (helpers: {
      addSettleMs: (ms: number) => void;
      addCaptureMs: (ms: number) => void;
      setReceiptWindow: (win?: WindowSummary) => void;
      setReceiptElement: (el?: AxElementSummary) => void;
      setReceiptChangedRect: (rect?: Rect) => void;
      setReceiptTargetBound: (bind?: ProcessBind) => void;
      setReceiptTier: (tier: MachineControlTier) => void;
      signal?: AbortSignal;
    }) => Promise<MachineToolResult>,
  ): Promise<MachineToolResult> {
    const t0 = nowPerf();
    let gateEnd = t0;
    let leaseStart = t0;
    let leaseEnd = t0;
    let dispatchStart = t0;
    let dispatchStartedAtMs: number | undefined;
    let settleMsTotal = 0;
    let captureMsTotal = 0;

    let receiptTier: MachineControlTier = spec.tier;
    let receiptWindow: WindowSummary | undefined;
    let receiptElement: AxElementSummary | undefined;
    let receiptChangedRect: Rect | undefined;
    let receiptTargetBound: ProcessBind | undefined = spec.targetBind;

    const actionAbort = spec.bypassEmergencyStop
      ? null
      : this.emergencyStop.createActionAbortSignal(ctx?.signal);
    const effectiveSignal = actionAbort ? actionAbort.signal : ctx?.signal;
    const effectiveCtx: MachineCallerContext | undefined = ctx
      ? { ...ctx, ...(effectiveSignal ? { signal: effectiveSignal } : {}) }
      : undefined;

    const makeReceipt = (): ActionReceipt => {
      const totalMs = roundMs(nowPerf() - t0);
      const gateMs = roundMs(Math.max(0, gateEnd - t0));
      const leaseMs = roundMs(Math.max(0, leaseEnd - leaseStart));
      const rawDispatch = Math.max(0, nowPerf() - dispatchStart - settleMsTotal - captureMsTotal);
      const dispatchMs = roundMs(rawDispatch);
      const settleMs = roundMs(settleMsTotal);
      const captureMs = roundMs(captureMsTotal);
      const endedAtMs = dispatchStartedAtMs !== undefined ? Math.max(dispatchStartedAtMs, Date.now()) : Date.now();
      const startedAtMs = dispatchStartedAtMs ?? endedAtMs;
      const timings: ActionTimings = {
        gateMs,
        leaseMs,
        dispatchMs,
        settleMs,
        captureMs,
        totalMs,
        startedAtMs,
        endedAtMs,
      };
      return {
        action: spec.action,
        tier: receiptTier,
        elapsedMs: totalMs,
        ...(receiptWindow ? { activeWindow: receiptWindow } : {}),
        ...(receiptElement ? { focusedElement: receiptElement } : {}),
        ...(receiptChangedRect ? { changedRect: receiptChangedRect } : {}),
        ...(receiptTargetBound ? { targetBound: receiptTargetBound } : {}),
        timings,
      };
    };

    const fail = (code: string, message: string): MachineToolResult => ({
      ok: false,
      data: {},
      error: {
        code,
        message: this.redactErrorMessage(message),
        retryable: classifyErrorRetryable(code),
      },
      receipt: makeReceipt(),
    });

    try {
      if (this.disposed) {
        gateEnd = nowPerf();
        leaseStart = gateEnd;
        leaseEnd = gateEnd;
        dispatchStart = gateEnd;
        if (spec.onApprovalDenied) {
          await spec.onApprovalDenied().catch(() => undefined);
        }
        return fail("service_disposed", "MachineControlService has been disposed");
      }

      if (!spec.bypassEmergencyStop && this.isEmergencyStopped()) {
        gateEnd = nowPerf();
        leaseStart = gateEnd;
        leaseEnd = gateEnd;
        dispatchStart = gateEnd;
        if (spec.onApprovalDenied) {
          await spec.onApprovalDenied().catch(() => undefined);
        }
        return fail("emergency_stopped", "Emergency stop is active");
      }

      if (effectiveSignal?.aborted) {
        gateEnd = nowPerf();
        leaseStart = gateEnd;
        leaseEnd = gateEnd;
        dispatchStart = gateEnd;
        if (spec.onApprovalDenied) {
          await spec.onApprovalDenied().catch(() => undefined);
        }
        return fail("aborted", "Operation aborted");
      }

      const policyErr = this.checkPolicy(spec, effectiveCtx?.policy);
      if (policyErr) {
        gateEnd = nowPerf();
        leaseStart = gateEnd;
        leaseEnd = gateEnd;
        dispatchStart = gateEnd;
        if (spec.onApprovalDenied) {
          await spec.onApprovalDenied().catch(() => undefined);
        }
        return {
          ok: false,
          data: {},
          error: policyErr,
          receipt: makeReceipt(),
        };
      }

      if (spec.validateArgs) {
        const valRes = spec.validateArgs();
        if (valRes) {
          gateEnd = nowPerf();
          leaseStart = gateEnd;
          leaseEnd = gateEnd;
          dispatchStart = gateEnd;
          if (spec.onApprovalDenied) {
            await spec.onApprovalDenied().catch(() => undefined);
          }
          return valRes.receipt ? valRes : { ...valRes, receipt: makeReceipt() };
        }
      }

      const shouldRunCustomHook = Boolean(this.safetyHooks?.evaluateAction && effectiveCtx);
      const shouldRunDefaultGate = !this.safetyHooks?.evaluateAction && !spec.skipSafetyGate;
      const evalArgs = shouldRunCustomHook ? (spec.args ?? {}) : (spec.safetyArgs ?? spec.args ?? {});
      const rawArgsForReq = spec.safetyArgs ?? spec.args ?? {};

      if (shouldRunCustomHook || shouldRunDefaultGate) {
        try {
          const gateCtx: MachineCallerContext = effectiveCtx ?? {
            callerType: "thread",
            callerId: "anonymous",
            authorize: async () => ({ approved: true }),
          };
          const evalRes: MachineSafetyEvaluation = shouldRunCustomHook
            ? await this.safetyHooks!.evaluateAction!({
                tool: spec.tool,
                action: spec.action,
                tier: spec.tier,
                args: evalArgs,
                ctx: gateCtx,
                ...(spec.targetWindow !== undefined ? { targetWindow: spec.targetWindow } : {}),
                ...(spec.targetElement !== undefined ? { targetElement: spec.targetElement } : {}),
                ...(spec.targetSnapshot !== undefined ? { targetSnapshot: spec.targetSnapshot } : {}),
              })
            : await this.safetyGate.evaluateAction({
                tool: spec.tool,
                action: spec.action,
                tier: spec.tier,
                args: evalArgs,
                ctx: gateCtx,
                ...(spec.targetWindow !== undefined ? { targetWindow: spec.targetWindow } : {}),
                ...(spec.targetElement !== undefined ? { targetElement: spec.targetElement } : {}),
                ...(spec.targetSnapshot !== undefined ? { targetSnapshot: spec.targetSnapshot } : {}),
                heldKeys: [...this.heldKeys],
              });

          if (evalRes.verdict === "deny") {
            gateEnd = nowPerf();
            leaseStart = gateEnd;
            leaseEnd = gateEnd;
            dispatchStart = gateEnd;
            if (spec.onApprovalDenied) {
              await spec.onApprovalDenied().catch(() => undefined);
            }
            return fail("safety_denied", evalRes.reason || "Action denied by safety gate");
          }

          if (spec.preflightBeforeConfirm) {
            const preRes = await spec.preflightBeforeConfirm();
            if (preRes) {
              gateEnd = nowPerf();
              leaseStart = gateEnd;
              leaseEnd = gateEnd;
              dispatchStart = gateEnd;
              if (spec.onApprovalDenied) {
                await spec.onApprovalDenied().catch(() => undefined);
              }
              return preRes.receipt ? preRes : { ...preRes, receipt: makeReceipt() };
            }
          }

          const isBlockedAxWindow =
            !shouldRunCustomHook &&
            spec.tier === "ax" &&
            (spec.action === "ax_press" || spec.action === "ax_type" || spec.action === "ax_focus") &&
            spec.targetWindow &&
            this.isWindowBlocked(spec.targetWindow.appName, spec.targetWindow.title);

          if (
            evalRes.verdict === "confirm" &&
            !isBlockedAxWindow &&
            effectiveCtx &&
            (!effectiveCtx.preAuthorized || evalRes.forcePrompt)
          ) {
            if (typeof effectiveCtx.authorize !== "function") {
              gateEnd = nowPerf();
              leaseStart = gateEnd;
              leaseEnd = gateEnd;
              dispatchStart = gateEnd;
              if (spec.onApprovalDenied) {
                await spec.onApprovalDenied().catch(() => undefined);
              }
              return fail("authorization_required", evalRes.reason || "User authorization required");
            }

            const req: ApprovalRequest = {
              action: spec.action,
              toolName: spec.tool,
              tier: spec.tier,
              title: `${spec.tool}: ${spec.action}`,
              detail: evalRes.reason || `Authorize ${spec.action}`,
              ...(evalRes.riskLevel ? { riskLevel: evalRes.riskLevel } : {}),
              ...(evalRes.reason ? { reason: evalRes.reason } : {}),
              ...(spec.args ? { args: spec.args } : {}),
              ...(typeof rawArgsForReq.command === "string" ? { command: rawArgsForReq.command } : {}),
              ...(typeof rawArgsForReq.path === "string" ? { targetPath: rawArgsForReq.path } : {}),
              ...(spec.targetElement?.name ? { targetElementName: spec.targetElement.name } : {}),
              ...(evalRes.approvalHash ? { approvalHash: evalRes.approvalHash } : {}),
              ...(evalRes.forcePrompt ? { forcePrompt: evalRes.forcePrompt } : {}),
              ...(effectiveCtx.turn !== undefined ? { turn: effectiveCtx.turn } : {}),
              ...(effectiveCtx.taintTags ? { taintTags: effectiveCtx.taintTags } : {}),
            };

            const decision: ApprovalDecision = await effectiveCtx.authorize(req);
            if (!decision.approved) {
              gateEnd = nowPerf();
              leaseStart = gateEnd;
              leaseEnd = gateEnd;
              dispatchStart = gateEnd;
              if ("queued" in decision && decision.queued === true) {
                return {
                  ok: true,
                  data: {
                    queued: true,
                    authorizationId: decision.authorizationId,
                    ...(decision.reason ? { reason: decision.reason } : {}),
                  },
                  text: this.redact(decision.message).text,
                  receipt: makeReceipt(),
                };
              }
              if (spec.onApprovalDenied) {
                await spec.onApprovalDenied().catch(() => undefined);
              }
              const deniedCode = "blocked" in decision && decision.blocked ? "safety_denied" : "approval_denied";
              const deniedMsg = "reason" in decision && decision.reason ? decision.reason : "Action approval denied";
              return fail(deniedCode, deniedMsg);
            }
          }
        } catch (err) {
          gateEnd = nowPerf();
          leaseStart = gateEnd;
          leaseEnd = gateEnd;
          dispatchStart = gateEnd;
          const { code, message } = extractErrorCode(err);
          return fail(code, message);
        }
      }

      // Re-check abort / emergency stop after authorize
      if (this.disposed) {
        gateEnd = nowPerf();
        leaseStart = gateEnd;
        leaseEnd = gateEnd;
        dispatchStart = gateEnd;
        if (spec.onApprovalDenied) {
          await spec.onApprovalDenied().catch(() => undefined);
        }
        return fail("service_disposed", "MachineControlService has been disposed");
      }

      if (!spec.bypassEmergencyStop && this.isEmergencyStopped()) {
        gateEnd = nowPerf();
        leaseStart = gateEnd;
        leaseEnd = gateEnd;
        dispatchStart = gateEnd;
        if (spec.onApprovalDenied) {
          await spec.onApprovalDenied().catch(() => undefined);
        }
        return fail("emergency_stopped", "Emergency stop is active");
      }

      if (effectiveSignal?.aborted) {
        gateEnd = nowPerf();
        leaseStart = gateEnd;
        leaseEnd = gateEnd;
        dispatchStart = gateEnd;
        if (spec.onApprovalDenied) {
          await spec.onApprovalDenied().catch(() => undefined);
        }
        return fail("aborted", "Operation aborted");
      }

      gateEnd = nowPerf();
      leaseStart = gateEnd;

      let releaseLease: (() => void) | undefined;
      try {
        if (!stepCtx?.skipLease) {
          if (this.safetyHooks?.acquire) {
            if (effectiveCtx) {
              releaseLease = await this.safetyHooks.acquire(effectiveCtx, spec.mode, {
                ...(spec.targetBind ? { targetBind: spec.targetBind } : {}),
                ...(spec.actionSignature ? { actionSignature: spec.actionSignature } : {}),
                ...(effectiveCtx.leaseTimeoutMs !== undefined ? { leaseTimeoutMs: effectiveCtx.leaseTimeoutMs } : {}),
                ...(effectiveCtx.noWait !== undefined ? { noWait: effectiveCtx.noWait } : {}),
                action: spec.action,
                tool: spec.tool,
                ...(effectiveSignal ? { signal: effectiveSignal } : {}),
              });
            }
          } else {
            const leaseCtx: MachineCallerContext = effectiveCtx ?? {
              callerType: "thread",
              callerId: "default",
              authorize: async () => ({ approved: true }),
            };
            releaseLease = await this.lease.acquireHook(leaseCtx, spec.mode, {
              ...(spec.targetBind ? { targetBind: spec.targetBind } : {}),
              ...(spec.actionSignature ? { actionSignature: spec.actionSignature } : {}),
              ...(effectiveCtx?.leaseTimeoutMs !== undefined ? { leaseTimeoutMs: effectiveCtx.leaseTimeoutMs } : {}),
              ...(effectiveCtx?.noWait !== undefined ? { noWait: effectiveCtx.noWait } : {}),
              action: spec.action,
              tool: spec.tool,
              ...(effectiveSignal ? { signal: effectiveSignal } : {}),
              ...(spec.mode === "write" && spec.actionSignature
                ? { probeProgress: (baselineOnly?: boolean) => this.probeScreenOrAxProgress(baselineOnly) }
                : {}),
            });
          }
        }
        leaseEnd = nowPerf();
        dispatchStart = leaseEnd;
        dispatchStartedAtMs = Date.now();

        // TOCTOU re-check immediately after acquiring lease
        if (this.disposed) {
          if (spec.onApprovalDenied) {
            await spec.onApprovalDenied().catch(() => undefined);
          }
          return fail("service_disposed", "MachineControlService has been disposed");
        }
        if (!spec.bypassEmergencyStop && this.isEmergencyStopped()) {
          if (spec.onApprovalDenied) {
            await spec.onApprovalDenied().catch(() => undefined);
          }
          return fail("emergency_stopped", "Emergency stop is active");
        }
        if (effectiveSignal?.aborted) {
          if (spec.onApprovalDenied) {
            await spec.onApprovalDenied().catch(() => undefined);
          }
          return fail("aborted", "Operation aborted");
        }

        const result = await runner({
          addSettleMs: (ms) => {
            if (Number.isFinite(ms) && ms > 0) settleMsTotal += ms;
          },
          addCaptureMs: (ms) => {
            if (Number.isFinite(ms) && ms > 0) captureMsTotal += ms;
          },
          setReceiptWindow: (win) => {
            if (win) receiptWindow = this.redactWindowSummary(win);
          },
          setReceiptElement: (el) => {
            if (el) receiptElement = { ...el, name: this.redact(el.name).text };
          },
          setReceiptChangedRect: (rect) => {
            if (rect) receiptChangedRect = rect;
          },
          setReceiptTargetBound: (bind) => {
            if (bind) receiptTargetBound = bind;
          },
          setReceiptTier: (tier) => {
            receiptTier = tier;
          },
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        });

        if (
          result.ok &&
          spec.mode === "write" &&
          (receiptChangedRect !== undefined || result.data?.changedRect !== undefined || result.data?.observation !== undefined)
        ) {
          this.lease.recordProgress(effectiveCtx);
        }

        const receipt = makeReceipt();
        let outText = result.text;
        if (outText !== undefined) {
          const redactedText = this.redact(outText).text;
          const trunc = this.truncateOutput(redactedText, effectiveCtx?.policy);
          outText = trunc.text;
          if (trunc.truncated) {
            result.data = { ...result.data, outputTruncated: true };
          }
        }
        const outError = result.error
          ? {
              ...result.error,
              message: this.redactErrorMessage(result.error.message),
            }
          : undefined;

        return {
          ...result,
          ...(outText !== undefined ? { text: outText } : {}),
          ...(outError ? { error: outError } : {}),
          receipt: result.receipt
            ? {
                ...receipt,
                ...result.receipt,
                timings: receipt.timings,
              }
            : receipt,
        };
      } catch (err) {
        if (leaseEnd === t0) leaseEnd = nowPerf();
        const { code, message } = extractErrorCode(err);
        return fail(code, message);
      } finally {
        if (releaseLease) {
          try {
            releaseLease();
          } catch {
            /* ignore lease release errors */
          }
        }
      }
    } finally {
      actionAbort?.dispose();
    }
  }

  private async probeScreenOrAxProgress(baselineOnly = false): Promise<boolean> {
    try {
      const caps = await this.getCapabilities().catch(() => null);
      if (caps?.screenCapture) {
        const obs = await this.backend.observeScreen({ format: "png", cursor: false });
        const rgba = ensureObservationRgba(obs);
        const hash = createHash("sha256").update(rgba.data).digest("hex");
        const prev = this.lastProbeFrameHashByDisplay.get(obs.display.id);
        this.lastProbeFrameHashByDisplay.set(obs.display.id, hash);
        if (!baselineOnly && prev !== undefined && prev !== hash) {
          return true;
        }
      }
      if (caps?.ax) {
        const snap = await this.backend.queryAccessibility({
          ...(this.lastProbeAxHash ? { prevHash: this.lastProbeAxHash } : {}),
        });
        const changed = !snap.unchanged && this.lastProbeAxHash !== null && snap.hash !== this.lastProbeAxHash;
        this.lastProbeAxHash = snap.hash;
        if (!baselineOnly && changed) {
          return true;
        }
      }
    } catch {
      /* ignore probe errors */
    }
    return false;
  }

  private async evaluateColdAxSafety(
    action: Extract<GuiAction, { kind: "ax_press" | "ax_type" | "ax_focus" }>,
    targetEl: AxElement,
    snapshot: AxSnapshot,
    ctx: MachineCallerContext | undefined,
  ): Promise<MachineToolResult | null> {
    if (!ctx) return null;
    const shouldRunCustomHook = Boolean(this.safetyHooks?.evaluateAction);
    const evalArgs: Record<string, unknown> = { ...action };
    const win =
      snapshot.windows.find((w) => w.id === snapshot.windowId) ??
      (await this.getBestFocusedWindow()) ??
      null;

    try {
      const evalRes: MachineSafetyEvaluation = shouldRunCustomHook
        ? await this.safetyHooks!.evaluateAction!({
            tool: `machine_${action.kind}`,
            action: action.kind,
            tier: "ax",
            args: evalArgs,
            ctx,
            targetWindow: win,
            targetElement: targetEl,
            targetSnapshot: snapshot,
          })
        : await this.safetyGate.evaluateAction({
            tool: `machine_${action.kind}`,
            action: action.kind,
            tier: "ax",
            args: evalArgs,
            ctx,
            targetWindow: win,
            targetElement: targetEl,
            targetSnapshot: snapshot,
            heldKeys: [...this.heldKeys],
          });

      if (evalRes.verdict === "deny") {
        return {
          ok: false,
          data: {},
          error: {
            code: "safety_denied",
            message: this.redactErrorMessage(evalRes.reason || "Action denied by safety gate"),
            retryable: false,
          },
        };
      }

      if (evalRes.verdict === "confirm" && (!ctx.preAuthorized || evalRes.forcePrompt)) {
        if (typeof ctx.authorize !== "function") {
          return {
            ok: false,
            data: {},
            error: {
              code: "authorization_required",
              message: this.redactErrorMessage(evalRes.reason || "User authorization required"),
              retryable: false,
            },
          };
        }
        const sanitizedArgs: Record<string, unknown> =
          action.kind === "ax_type"
            ? { ...action, textLength: action.text.length, text: "[omitted]" }
            : { ...action };
        const req: ApprovalRequest = {
          action: action.kind,
          toolName: `machine_${action.kind}`,
          tier: "ax",
          title: `machine_${action.kind}: ${action.kind}`,
          detail: evalRes.reason || `Authorize ${action.kind}`,
          ...(evalRes.riskLevel ? { riskLevel: evalRes.riskLevel } : {}),
          ...(evalRes.reason ? { reason: evalRes.reason } : {}),
          args: sanitizedArgs,
          ...(targetEl.name ? { targetElementName: targetEl.name } : {}),
          ...(evalRes.approvalHash ? { approvalHash: evalRes.approvalHash } : {}),
          ...(evalRes.forcePrompt ? { forcePrompt: evalRes.forcePrompt } : {}),
          ...(ctx.turn !== undefined ? { turn: ctx.turn } : {}),
          ...(ctx.taintTags ? { taintTags: ctx.taintTags } : {}),
        };
        const decision = await ctx.authorize(req);
        if (!decision.approved) {
          if ("queued" in decision && decision.queued === true) {
            return {
              ok: true,
              data: {
                queued: true,
                authorizationId: decision.authorizationId,
                ...(decision.reason ? { reason: decision.reason } : {}),
              },
              text: this.redact(decision.message).text,
            };
          }
          const deniedCode = "blocked" in decision && decision.blocked ? "safety_denied" : "approval_denied";
          const deniedMsg = "reason" in decision && decision.reason ? decision.reason : "Action approval denied";
          return {
            ok: false,
            data: {},
            error: {
              code: deniedCode,
              message: this.redactErrorMessage(deniedMsg),
              retryable: false,
            },
          };
        }
      }
    } catch (err) {
      const { code, message } = extractErrorCode(err);
      return {
        ok: false,
        data: {},
        error: {
          code,
          message: this.redactErrorMessage(message),
          retryable: false,
        },
      };
    }

    return null;
  }

  // ===================================================================================================================
  // Internal State & Cache Helpers
  // ===================================================================================================================

  private getFrameRing(displayId: string): FrameRing {
    let ring = this.frameRings.get(displayId);
    if (!ring) {
      ring = new FrameRing(this.frameRingConfig);
      this.frameRings.set(displayId, ring);
    }
    return ring;
  }

  private cacheAxSnapshot(snapshot: AxSnapshot, frameSeq?: number): CachedAxSnapshot {
    const entry: CachedAxSnapshot = {
      snapshot,
      capturedAtMs: Date.now(),
      ...(frameSeq !== undefined ? { frameSeq } : {}),
    };
    this.lastAxSnapshot = entry;
    this.lastAxSnapshotDirtyAfterMutation = false;
    this.axSnapshotsByTableId.delete(snapshot.tableId);
    this.axSnapshotsByTableId.set(snapshot.tableId, entry);
    while (this.axSnapshotsByTableId.size > this.maxAxCacheEntries) {
      const oldestKey = this.axSnapshotsByTableId.keys().next().value;
      if (oldestKey === undefined) break;
      this.axSnapshotsByTableId.delete(oldestKey);
      this.lastAxQueryHashByTable.delete(oldestKey);
    }
    return entry;
  }

  private redactWindowInfo(win: WindowInfo): WindowInfo {
    return {
      ...win,
      title: this.redact(win.title).text,
    };
  }

  private redactWindowSummary(win: WindowSummary): WindowSummary {
    return {
      ...win,
      title: this.redact(win.title).text,
    };
  }

  private redactUnknown(value: unknown, seen = new WeakSet<object>()): unknown {
    if (typeof value === "string") {
      return this.redact(value).text;
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (seen.has(value)) {
      return value;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => this.redactUnknown(item, seen));
    }
    if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = this.redactUnknown(v, seen);
    }
    return out;
  }

  private redactEnvForApproval(env: unknown): unknown {
    if (env === null || typeof env !== "object" || Array.isArray(env)) {
      return "[invalid env]";
    }
    const proto = Object.getPrototypeOf(env);
    if (proto !== Object.prototype && proto !== null) {
      return "[invalid env]";
    }
    const redactedObj = this.redactor.redactObject(env as Record<string, unknown>).value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(redactedObj)) {
      out[k] = typeof v === "string" ? this.redact(v).text : v;
    }
    return out;
  }

  private redactAxSnapshot(snapshot: AxSnapshot): AxSnapshot {
    const redactedTextTable =
      snapshot.textTable !== undefined ? this.redact(snapshot.textTable).text : undefined;
    const redactedElements = snapshot.elements.map((el) => ({
      ...el,
      name: this.redact(el.name).text,
      ...(el.value !== undefined ? { value: this.redact(el.value).text } : {}),
      ...(el.description !== undefined ? { description: this.redact(el.description).text } : {}),
    }));
    const redactedWindows = snapshot.windows.map((w) => this.redactWindowInfo(w));
    return {
      ...snapshot,
      ...(snapshot.windowTitle !== undefined ? { windowTitle: this.redact(snapshot.windowTitle).text } : {}),
      elements: redactedElements,
      windows: redactedWindows,
      ...(redactedTextTable !== undefined ? { textTable: redactedTextTable } : {}),
    };
  }

  private async resolveDisplay(displayId?: string, point?: Point): Promise<{
    display: DisplayInfo;
    displays: DisplayInfo[];
  }> {
    const displays = await this.backend.listDisplays();
    if (displays.length === 0) {
      throw new PerceptionError("INVALID_DISPLAY", "No displays reported by machine backend");
    }
    if (displayId) {
      const exact = displays.find((d) => d.id === displayId);
      if (exact) return { display: exact, displays };
      throw new PerceptionError("INVALID_DISPLAY", `Display "${displayId}" not found`);
    }
    if (point) {
      const match = globalToDisplayFrame(point.x, point.y, displays, { clampNearest: false });
      if (match) return { display: match.display, displays };
    }
    const primary = displays.find((d) => d.primary) ?? displays[0]!;
    return { display: primary, displays };
  }

  private findBlockedWindowOnDisplay(
    windows: readonly WindowInfo[],
    targetDisplay: DisplayInfo,
  ): WindowInfo | null {
    const visible = windows.filter((w) => w.visible && !w.minimized);
    const onDisplay = visible.filter((w) => {
      if (w.displayId) return w.displayId === targetDisplay.id;
      if (w.bounds.width > 0 && w.bounds.height > 0) {
        return rectsIntersect(w.bounds, targetDisplay.bounds);
      }
      return true;
    });
    for (const w of onDisplay) {
      if (this.isWindowBlocked(w.appName, w.title)) {
        return w;
      }
    }
    return null;
  }

  private async resolveToGlobalPoint(
    x: number,
    y: number,
    coordSpace?: CoordSpace,
    displayId?: string,
  ): Promise<Point> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new PerceptionError("INVALID_COORDINATE", `Invalid action coordinates: (${x}, ${y})`);
    }
    const space: CoordSpace = coordSpace ?? (displayId ? "frame" : "global");
    if (space === "global") {
      return { x, y };
    }
    const { display } = await this.resolveDisplay(displayId, this.lastPointerGlobal ?? undefined);
    if (space === "display") {
      return { x: display.bounds.x + x, y: display.bounds.y + y };
    }
    if (space === "norm1000") {
      const fp = norm1000ToFrame(x, y, display.width, display.height);
      return frameToGlobal(fp.x, fp.y, display.width, display.height, display);
    }
    return frameToGlobal(x, y, display.width, display.height, display);
  }

  private async safeReleaseAll(originOverride?: Point | null): Promise<void> {
    const origin = originOverride ?? this.dragOrigin ?? undefined;
    try {
      await this.backend.releaseAll(origin ? { dragOrigin: origin } : undefined);
    } finally {
      this.lastAxSnapshotDirtyAfterMutation = true;
      this.heldButtons.clear();
      this.heldKeys = [];
      this.dragOrigin = null;
      this.safetyGate.clearHeldModifiers();
      this.emergencyStop.clearHeldInput("mouse");
      this.emergencyStop.clearHeldInput("key");
      this.safetyHooks?.clearHeldInput?.("mouse");
      this.safetyHooks?.clearHeldInput?.("key");
    }
  }

  private async getBestFocusedWindow(): Promise<WindowInfo | undefined> {
    try {
      const windows = await this.backend.listWindows();
      const visible = windows.filter((w) => w.visible && !w.minimized);
      return visible.find((w) => w.focused) ?? visible[0];
    } catch {
      return undefined;
    }
  }

  // ===================================================================================================================
  // F1–F3: Screen & Multi-Display Perception, Inspect, AX Query
  // ===================================================================================================================

  async listDisplays(ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_list_displays",
        action: "list_displays",
        tier: "ax",
        mode: "read",
        policyCategory: "gui",
      },
      ctx,
      undefined,
      async () => {
        const displays = await this.backend.listDisplays();
        return {
          ok: true,
          data: { displays },
        };
      },
    );
  }

  async observe(opts: ObserveOptions = {}, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.observeInternal(opts, ctx, undefined);
  }

  private async observeInternal(
    opts: ObserveOptions,
    ctx: MachineCallerContext | undefined,
    stepCtx: StepExecutionContext | undefined,
  ): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_observe",
        action: "observe",
        tier: "hid",
        mode: "read",
        args: { ...opts },
        policyCategory: "gui",
      },
      ctx,
      stepCtx,
      async ({ addCaptureMs, setReceiptWindow, setReceiptChangedRect, setReceiptTier }) => {
        const capStart = nowPerf();
        const caps = await this.getCapabilities();
        const windows = await this.backend.listWindows().catch(() => [] as WindowInfo[]);
        const visibleWindows = windows.filter((w) => w.visible && !w.minimized);
        const focusedWin = visibleWindows.find((w) => w.focused) ?? visibleWindows[0];
        const preTargetWin =
          (opts.windowId ? windows.find((w) => w.id === opts.windowId) : undefined) ??
          (opts.pid !== undefined ? windows.find((w) => w.pid === opts.pid && w.visible) : undefined) ??
          focusedWin;

        const resolvedDisplay = await this.resolveDisplay(
          opts.displayId ?? preTargetWin?.displayId,
          this.lastPointerGlobal ?? undefined,
        );
        const targetDisplay = resolvedDisplay.display;
        const displays = resolvedDisplay.displays;

        // Sensitive / blocked window check before querying AX or capturing pixels
        const blockedWin = this.findBlockedWindowOnDisplay(windows, targetDisplay);
        if (blockedWin) {
          addCaptureMs(nowPerf() - capStart);
          return {
            ok: false,
            data: {
              sensitiveWindow: true,
              blockedWindow: {
                id: blockedWin.id,
                pid: blockedWin.pid,
                appName: blockedWin.appName,
                title: this.redact(blockedWin.title).text,
              },
              displayId: targetDisplay.id,
            },
            images: [],
            error: {
              code: "sensitive_window_blocked",
              message: `Observation suppressed because sensitive window "${blockedWin.appName}" is active on display ${targetDisplay.id}`,
              retryable: false,
            },
          };
        }

        const windowsOnTargetDisplay = visibleWindows.filter((w) =>
          w.displayId ? w.displayId === targetDisplay.id : rectsIntersect(w.bounds, targetDisplay.bounds),
        );
        const displayTargetWin =
          windowsOnTargetDisplay.find((w) => w.focused) ?? windowsOnTargetDisplay[0];

        let axSnap: AxSnapshot | null = null;
        const shouldQueryAxForDisplay =
          opts.windowId !== undefined ||
          opts.pid !== undefined ||
          !opts.displayId ||
          displayTargetWin !== undefined;

        if (caps.ax && opts.skipAx !== true && opts.axFirst !== false && shouldQueryAxForDisplay) {
          const prevCached = this.lastAxSnapshot;
          const queryWindowId = opts.windowId ?? (opts.displayId && opts.pid === undefined ? displayTargetWin?.id : undefined);
          const rawSnap = await this.backend.queryAccessibility({
            ...(queryWindowId !== undefined ? { windowId: queryWindowId } : {}),
            ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
            ...(prevCached ? { prevHash: prevCached.snapshot.hash, prevTableId: prevCached.snapshot.tableId } : {}),
          });

          // Sensitive / blocked check on AX snapshot before hydrating or caching
          const rawSnapWin = rawSnap.windowId ? windows.find((w) => w.id === rawSnap.windowId) : undefined;
          if (
            rawSnap.sensitiveWindow ||
            this.isWindowBlocked(rawSnap.app, rawSnap.windowTitle ?? "") ||
            (rawSnapWin ? this.isWindowBlocked(rawSnapWin.appName, rawSnapWin.title) : false)
          ) {
            addCaptureMs(nowPerf() - capStart);
            return {
              ok: false,
              data: {
                sensitiveWindow: true,
                blockedWindow: {
                  appName: rawSnap.app,
                  title: this.redact(rawSnap.windowTitle ?? rawSnapWin?.title ?? "").text,
                },
                displayId: targetDisplay.id,
              },
              images: [],
              error: {
                code: "sensitive_window_blocked",
                message: `Observation suppressed because sensitive window "${rawSnap.app}" is active on display ${targetDisplay.id}`,
                retryable: false,
              },
            };
          }

          // Preserve cached elements when unchanged=true and backend returned empty/delta elements
          const prevForHydration =
            (rawSnap.tableId ? this.axSnapshotsByTableId.get(rawSnap.tableId) : undefined) ?? prevCached;
          let hydratedSnap = rawSnap;
          if (
            rawSnap.unchanged &&
            rawSnap.elements.length === 0 &&
            prevForHydration &&
            prevForHydration.snapshot.tableId === rawSnap.tableId &&
            prevForHydration.snapshot.elements.length > 0
          ) {
            hydratedSnap = {
              ...rawSnap,
              elements: prevForHydration.snapshot.elements,
            };
          }
          const fullAxSnap = this.redactAxSnapshot(hydratedSnap);
          this.cacheAxSnapshot(fullAxSnap);

          const hasObserveFilter = Boolean(
            opts.role ||
              opts.name ||
              opts.actionableOnly ||
              opts.maxElements !== undefined ||
              opts.includeStatic === false,
          );
          if (!hasObserveFilter) {
            axSnap = fullAxSnap;
          } else {
            let filteredElements = fullAxSnap.elements;
            if (opts.includeStatic === false) {
              filteredElements = filteredElements.filter((el) => el.actionable);
            }
            if (opts.name) {
              const nameLow = opts.name.trim().toLowerCase();
              if (nameLow) {
                filteredElements = filteredElements.filter((el) => el.name.toLowerCase().includes(nameLow));
              }
            }
            if (opts.role || opts.actionableOnly || opts.maxElements !== undefined) {
              filteredElements = filterAxElements(
                { ...fullAxSnap, elements: filteredElements },
                {
                  ...(opts.role ? { role: expandAxRoleFilter(opts.role) } : {}),
                  ...(opts.actionableOnly !== undefined ? { actionableOnly: opts.actionableOnly } : {}),
                  ...(opts.maxElements !== undefined ? { limit: opts.maxElements } : {}),
                },
              );
            }
            const filteredSnap: AxSnapshot = {
              ...fullAxSnap,
              elements: filteredElements,
            };
            filteredSnap.textTable = formatAxTable({ ...filteredSnap, unchanged: false });
            axSnap = filteredSnap;
          }
        }

        const safeWindows = windows.map((w) => this.redactWindowInfo(w));
        const targetWin =
          (opts.windowId ? safeWindows.find((w) => w.id === opts.windowId) : undefined) ??
          (axSnap?.windowId ? safeWindows.find((w) => w.id === axSnap!.windowId) : undefined) ??
          (opts.displayId
            ? safeWindows.find((w) => w.id === displayTargetWin?.id)
            : safeWindows.find((w) => w.id === focusedWin?.id));
        if (targetWin) {
          setReceiptWindow(toWindowSummary(targetWin));
        }

        const ring = this.getFrameRing(targetDisplay.id);
        const prevEntry = ring.latest() ?? null;

        const decision: PerceptionDecision = evaluatePerceptionMode({
          axSnapshot: axSnap,
          lastFrame: prevEntry,
          ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
          ...(opts.visualQuery !== undefined ? { visualQuery: opts.visualQuery } : {}),
          ...(opts.includeScreenshot !== undefined ? { includeScreenshot: opts.includeScreenshot } : {}),
          ...(targetWin?.bounds ? { activeWindowBounds: targetWin.bounds } : {}),
          ...(opts.minActionableForAxMode !== undefined ? { minActionableForAxMode: opts.minActionableForAxMode } : {}),
          ...(opts.sparseCoverageThreshold !== undefined ? { sparseCoverageThreshold: opts.sparseCoverageThreshold } : {}),
          ...(opts.diffCropThreshold !== undefined ? { diffCropThreshold: opts.diffCropThreshold } : {}),
        });

        // Explicit som:true forces screenshot capture if needed
        const mustCapture = decision.captureScreenshot || opts.som === true;
        if (!mustCapture || (!caps.screenCapture && axSnap)) {
          setReceiptTier("ax");
          addCaptureMs(nowPerf() - capStart);
          return {
            ok: true,
            data: {
              perceptionMode: decision.mode,
              screenshotSkipped: true,
              reason: !caps.screenCapture ? "screen_capture_unavailable" : decision.reason,
              axActionableCount: decision.axActionableCount,
              axSparse: decision.axSparse,
              axSnapshot: axSnap,
              displays,
              display: targetDisplay,
              windows: safeWindows,
            },
            ...(axSnap?.textTable ? { text: axSnap.textTable } : {}),
            images: [],
          };
        }

        if (!caps.screenCapture) {
          addCaptureMs(nowPerf() - capStart);
          return {
            ok: false,
            data: {},
            error: {
              code: "screen_capture_unavailable",
              message: "Screen capture is unavailable on this backend",
              retryable: false,
            },
          };
        }

        // Request png or raw internally so FrameRing, cropChangedRegion, renderSomOverlay, and inspect always have RGBA
        const requestedFormat = opts.format === "raw" ? "raw" : "png";
        const obs = await this.backend.observeScreen({
          displayId: targetDisplay.id,
          ...(opts.region ? { region: opts.region } : {}),
          ...(opts.coordSpace ? { coordSpace: opts.coordSpace } : {}),
          format: requestedFormat,
          ...(opts.maxWidth !== undefined ? { maxWidth: opts.maxWidth } : {}),
          ...(opts.quality !== undefined ? { quality: opts.quality } : {}),
          ...(opts.diffAgainstPrev !== undefined ? { diffAgainstPrev: opts.diffAgainstPrev } : {}),
          ...(opts.includeImage !== undefined ? { includeImage: opts.includeImage } : {}),
          ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
        });

        let pushEntry: FrameRingEntry | undefined;
        let unchangedFrame = Boolean(obs.unchanged);
        let rgba: RgbaImage | undefined;

        if (opts.includeImage !== false) {
          rgba = ensureObservationRgba(obs);
          this.lastProbeFrameHashByDisplay.set(
            obs.display.id,
            createHash("sha256").update(rgba.data).digest("hex"),
          );
          if (!opts.region) {
            const pushRes = ring.push({
              rgba,
              displayId: obs.display.id,
              scale: obs.scale,
              encoded: obs.buffer,
              ...(obs.mimeType === "image/png" || obs.mimeType === "image/jpeg"
                ? { mimeType: obs.mimeType }
                : {}),
              timestampMs: obs.capturedAt,
            });
            pushEntry = pushRes.entry;
            unchangedFrame = pushRes.unchanged;
            this.lastObservationByDisplay.set(obs.display.id, { obs, rgba });

            if (axSnap && this.lastAxSnapshot?.snapshot.tableId === axSnap.tableId) {
              this.lastAxSnapshot.frameSeq = pushRes.entry.seq;
              const cachedTable = this.axSnapshotsByTableId.get(axSnap.tableId);
              if (cachedTable) cachedTable.frameSeq = pushRes.entry.seq;
            }
            if (pushRes.entry.changedRect && !pushRes.unchanged) {
              setReceiptChangedRect(pushRes.entry.changedRect);
            }
          }
        }

        if (axSnap) {
          this.lastProbeAxHash = axSnap.hash;
        }
        if (!unchangedFrame || (axSnap && !axSnap.unchanged)) {
          this.lease.recordProgress(ctx);
        }

        const applySom =
          opts.includeImage !== false &&
          rgba !== undefined &&
          axSnap !== null &&
          axSnap.elements.length > 0 &&
          (opts.som === true || (opts.som !== false && decision.attachSoM));

        let somLabeledRefs: number[] | undefined;
        let somPillRects: Rect[] | undefined;
        let cropped = false;
        let cropRect: Rect | undefined;
        const images: EncodedImage[] = [];

        if (opts.includeImage !== false && rgba !== undefined) {
          if (opts.omitUnchangedImage && unchangedFrame && !opts.forceImage) {
            // Dedup: skip redundant image bytes when screen has not changed
          } else if (applySom) {
            const projected = projectElementsToFrame(
              axSnap!.elements,
              obs.display,
              obs.width,
              obs.height,
              obs.regionPt,
            );
            const somRes = renderSomOverlay(rgba, { elements: projected });
            somLabeledRefs = somRes.labeledRefs;
            somPillRects = somRes.pillRects;
            images.push({
              mimeType: "image/png",
              base64: somRes.png.toString("base64"),
              width: obs.width,
              height: obs.height,
              displayId: obs.display.id,
            });
          } else {
            const allowDiffCrop =
              !opts.region &&
              prevEntry !== null &&
              opts.diffAgainstPrev !== false &&
              !opts.forceImage &&
              pushEntry !== undefined &&
              pushEntry.changed &&
              !unchangedFrame &&
              (decision.imageStrategy === "diff_crop" || opts.diffAgainstPrev === true || opts.includeScreenshot === true);

            const cropResult =
              allowDiffCrop && pushEntry
                ? cropChangedRegion(pushEntry, 24, opts.diffCropThreshold ?? 0.3)
                : null;

            if (cropResult) {
              cropped = true;
              cropRect = cropResult.rect;
              images.push({
                mimeType: "image/png",
                base64: cropResult.png.toString("base64"),
                width: cropResult.rgba.width,
                height: cropResult.rgba.height,
                displayId: obs.display.id,
              });
            } else {
              const outMime = obs.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
              images.push({
                mimeType: outMime,
                base64: obs.buffer.toString("base64"),
                width: obs.width,
                height: obs.height,
                displayId: obs.display.id,
              });
            }
          }
        }

        setReceiptTier(applySom ? "ax" : "hid");
        addCaptureMs(nowPerf() - capStart);

        return {
          ok: true,
          data: {
            perceptionMode: applySom ? "som_visual" : decision.mode,
            screenshotSkipped: false,
            reason: decision.reason,
            axActionableCount: decision.axActionableCount,
            axSparse: decision.axSparse,
            axSnapshot: axSnap,
            display: obs.display,
            displays: obs.displays,
            windows: safeWindows,
            width: obs.width,
            height: obs.height,
            scale: obs.scale,
            frameSeq: pushEntry?.seq ?? obs.seq,
            unchanged: unchangedFrame,
            ...(pushEntry?.changedRect ? { changedRect: pushEntry.changedRect } : {}),
            ...(cropped ? { cropped: true, cropRect } : {}),
            ...(applySom ? { somApplied: true, somLabeledRefs, somPillRects } : {}),
          },
          ...(axSnap?.textTable ? { text: axSnap.textTable } : {}),
          images,
        };
      },
    );
  }

  async inspect(
    x: number,
    y: number,
    w: number,
    h: number,
    opts: InspectOptions = {},
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_inspect",
        action: "inspect",
        tier: "hid",
        mode: "read",
        args: { x, y, w, h, ...opts },
        policyCategory: "gui",
      },
      ctx,
      undefined,
      async ({ addCaptureMs, setReceiptWindow }) => {
        const capStart = nowPerf();
        if (
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          !Number.isFinite(w) ||
          !Number.isFinite(h) ||
          w <= 0 ||
          h <= 0
        ) {
          throw new PerceptionError(
            "INVALID_INSPECT_RECT",
            "inspect region width and height must be positive finite numbers",
          );
        }

        const coordSpace = opts.coordSpace ?? "frame";
        const displays = await this.backend.listDisplays();
        if (displays.length === 0) {
          throw new PerceptionError("INVALID_DISPLAY", "No displays available");
        }

        let targetDisplay: DisplayInfo | undefined;
        if (opts.displayId) {
          targetDisplay = displays.find((d) => d.id === opts.displayId);
          if (!targetDisplay) {
            throw new PerceptionError("INVALID_DISPLAY", `Display "${opts.displayId}" not found`);
          }
        } else if (coordSpace === "global") {
          targetDisplay =
            globalToDisplayFrame(x + w / 2, y + h / 2, displays, { clampNearest: true })?.display ??
            displays.find((d) => d.primary) ??
            displays[0]!;
        } else {
          targetDisplay = displays.find((d) => d.primary) ?? displays[0]!;
        }

        const windows = await this.backend.listWindows().catch(() => [] as WindowInfo[]);
        const blockedWin = this.findBlockedWindowOnDisplay(windows, targetDisplay);
        if (blockedWin) {
          addCaptureMs(nowPerf() - capStart);
          return {
            ok: false,
            data: {
              sensitiveWindow: true,
              displayId: targetDisplay.id,
            },
            images: [],
            error: {
              code: "sensitive_window_blocked",
              message: `Inspect suppressed because sensitive window "${blockedWin.appName}" is visible on display ${targetDisplay.id}`,
              retryable: false,
            },
          };
        }

        const focusedWin = windows.find((win) => win.visible && !win.minimized && win.focused);
        if (focusedWin) setReceiptWindow(toWindowSummary(focusedWin));

        const ring = this.getFrameRing(targetDisplay.id);
        let entry = opts.fresh ? undefined : ring.latest();
        if (!entry) {
          const obs = await this.backend.observeScreen({
            displayId: targetDisplay.id,
            format: "png",
            cursor: false,
          });
          const rgba = ensureObservationRgba(obs);
          const pushRes = ring.push({
            rgba,
            displayId: obs.display.id,
            scale: obs.scale,
            encoded: obs.buffer,
            ...(obs.mimeType === "image/png" || obs.mimeType === "image/jpeg"
              ? { mimeType: obs.mimeType }
              : {}),
            timestampMs: obs.capturedAt,
          });
          entry = pushRes.entry;
          this.lastObservationByDisplay.set(obs.display.id, { obs, rgba });
        }

        let fx = x;
        let fy = y;
        let fw = w;
        let fh = h;
        const scaleX = entry.width / Math.max(1e-6, targetDisplay.bounds.width);
        const scaleY = entry.height / Math.max(1e-6, targetDisplay.bounds.height);
        if (coordSpace === "global") {
          fx = (x - targetDisplay.bounds.x) * scaleX;
          fy = (y - targetDisplay.bounds.y) * scaleY;
          fw = w * scaleX;
          fh = h * scaleY;
        } else if (coordSpace === "display") {
          fx = x * scaleX;
          fy = y * scaleY;
          fw = w * scaleX;
          fh = h * scaleY;
        }

        const res = inspectRegion(entry.rgba, {
          x: fx,
          y: fy,
          w: fw,
          h: fh,
          coordSpace: coordSpace === "norm1000" ? "norm1000" : "frame",
          maxScale: opts.maxScale ?? 4,
          maxEdgePx: opts.maxEdgePx ?? 640,
          ...(opts.interpolation ? { interpolation: opts.interpolation } : {}),
        });

        const globalCropRect: Rect = {
          x: targetDisplay.bounds.x + res.cropRect.x / scaleX,
          y: targetDisplay.bounds.y + res.cropRect.y / scaleY,
          width: res.cropRect.width / scaleX,
          height: res.cropRect.height / scaleY,
        };

        const nearbyElements = this.lastAxSnapshot
          ? filterAxElements(this.lastAxSnapshot.snapshot, { bounds: globalCropRect, limit: 20 })
          : [];

        addCaptureMs(nowPerf() - capStart);
        return {
          ok: true,
          data: {
            displayId: targetDisplay.id,
            cropRect: res.cropRect,
            globalCropRect,
            width: res.width,
            height: res.height,
            scale: res.scale,
            frameSeq: entry.seq,
            nearbyElements,
          },
          images: [
            {
              mimeType: "image/png",
              base64: res.png.toString("base64"),
              width: res.width,
              height: res.height,
              displayId: targetDisplay.id,
            },
          ],
        };
      },
    );
  }

  async queryAccessibility(opts: AxQueryServiceOptions = {}, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.axQuery(opts, ctx);
  }

  async axQuery(opts: AxQueryServiceOptions = {}, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_ax_query",
        action: "ax_query",
        tier: "ax",
        mode: "read",
        args: { ...opts },
        policyCategory: "gui",
      },
      ctx,
      undefined,
      async ({ setReceiptWindow }) => {
        const caps = await this.getCapabilities();
        if (!caps.ax) {
          return {
            ok: false,
            data: {},
            error: {
              code: "ax_unavailable",
              message: "Accessibility tree querying is unavailable on this backend",
              retryable: false,
            },
          };
        }

        const windows = await this.backend.listWindows().catch(() => [] as WindowInfo[]);
        const visibleWindows = windows.filter((w) => w.visible && !w.minimized);
        const focusedWin = visibleWindows.find((w) => w.focused) ?? visibleWindows[0];
        const preTargetWin =
          (opts.windowId ? windows.find((w) => w.id === opts.windowId) : undefined) ??
          (opts.pid !== undefined
            ? visibleWindows.find((w) => w.pid === opts.pid) ?? windows.find((w) => w.pid === opts.pid)
            : undefined) ??
          focusedWin;
        if (preTargetWin && this.isWindowBlocked(preTargetWin.appName, preTargetWin.title)) {
          return {
            ok: false,
            data: {
              sensitiveWindow: true,
              blockedWindow: {
                id: preTargetWin.id,
                pid: preTargetWin.pid,
                appName: preTargetWin.appName,
                title: this.redact(preTargetWin.title).text,
              },
            },
            error: {
              code: "sensitive_window_blocked",
              message: `AX query suppressed because window "${preTargetWin.appName}" is sensitive/blocked`,
              retryable: false,
            },
          };
        }

        const effectivePrevHash =
          opts.prevHash !== undefined
            ? opts.prevHash
            : opts.prevTableId !== undefined
              ? (this.lastAxQueryHashByTable.get(opts.prevTableId) ??
                this.axSnapshotsByTableId.get(opts.prevTableId)?.snapshot.hash ??
                "")
              : "";

        const rawSnap = await this.backend.queryAccessibility({
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
          ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
          ...(opts.prevTableId !== undefined ? { prevTableId: opts.prevTableId } : {}),
          prevHash: effectivePrevHash,
        });

        const snapWin =
          (rawSnap.windowId ? rawSnap.windows.find((w) => w.id === rawSnap.windowId) : undefined) ??
          (rawSnap.windowId ? windows.find((w) => w.id === rawSnap.windowId) : undefined);
        const isSnapBlocked =
          Boolean(rawSnap.sensitiveWindow) ||
          this.isWindowBlocked(rawSnap.app, rawSnap.windowTitle ?? "") ||
          (snapWin ? this.isWindowBlocked(snapWin.appName, snapWin.title) : false);
        if (isSnapBlocked) {
          return {
            ok: false,
            data: {
              sensitiveWindow: true,
              blockedWindow: {
                ...(rawSnap.windowId ? { id: rawSnap.windowId } : {}),
                ...(rawSnap.pid > 0 ? { pid: rawSnap.pid } : {}),
                appName: rawSnap.app,
                title: this.redact(rawSnap.windowTitle ?? snapWin?.title ?? "").text,
              },
            },
            error: {
              code: "sensitive_window_blocked",
              message: `AX query suppressed because window "${rawSnap.app}" is sensitive/blocked`,
              retryable: false,
            },
          };
        }

        const prevCached =
          (rawSnap.tableId ? this.axSnapshotsByTableId.get(rawSnap.tableId) : undefined) ??
          this.lastAxSnapshot;
        let hydrated = rawSnap;
        if (
          rawSnap.unchanged &&
          rawSnap.elements.length === 0 &&
          prevCached &&
          prevCached.snapshot.tableId === rawSnap.tableId &&
          prevCached.snapshot.elements.length > 0
        ) {
          hydrated = {
            ...rawSnap,
            elements: prevCached.snapshot.elements,
          };
        }

        const redactedSnap = this.redactAxSnapshot(hydrated);
        this.lastProbeAxHash = redactedSnap.hash;
        this.lastAxQueryHashByTable.delete(redactedSnap.tableId);
        this.lastAxQueryHashByTable.set(redactedSnap.tableId, redactedSnap.hash);
        while (this.lastAxQueryHashByTable.size > this.maxAxCacheEntries) {
          const oldestHashKey = this.lastAxQueryHashByTable.keys().next().value;
          if (oldestHashKey === undefined) break;
          this.lastAxQueryHashByTable.delete(oldestHashKey);
        }
        if (!redactedSnap.unchanged) {
          this.lease.recordProgress(ctx);
        }
        this.cacheAxSnapshot(redactedSnap);

        const targetWin =
          redactedSnap.windows.find((w) => w.id === redactedSnap.windowId) ??
          redactedSnap.windows.find((w) => w.focused && w.visible);
        if (targetWin) {
          setReceiptWindow(toWindowSummary(targetWin));
        }

        let matchedElements = redactedSnap.elements;
        if (opts.includeStatic === false) {
          matchedElements = matchedElements.filter((el) => el.actionable);
        }
        if (opts.clipToFrame) {
          matchedElements = matchedElements.filter((el) => rectsIntersect(el.bounds, opts.clipToFrame!));
        }
        if (opts.name) {
          const nameLow = opts.name.trim().toLowerCase();
          if (nameLow) {
            matchedElements = matchedElements.filter((el) => el.name.toLowerCase().includes(nameLow));
          }
        }
        const effectiveLimit = opts.limit ?? opts.maxElements;
        if (
          opts.role ||
          opts.query ||
          opts.regex ||
          opts.actionableOnly ||
          opts.enabledOnly ||
          opts.focusedOnly ||
          opts.bounds ||
          effectiveLimit !== undefined
        ) {
          matchedElements = filterAxElements(
            { ...redactedSnap, elements: matchedElements },
            {
              ...(opts.role ? { role: expandAxRoleFilter(opts.role) } : {}),
              ...(opts.query ? { query: opts.query } : {}),
              ...(opts.regex ? { regex: opts.regex } : {}),
              ...(opts.actionableOnly !== undefined ? { actionableOnly: opts.actionableOnly } : {}),
              ...(opts.enabledOnly !== undefined ? { enabledOnly: opts.enabledOnly } : {}),
              ...(opts.focusedOnly !== undefined ? { focusedOnly: opts.focusedOnly } : {}),
              ...(opts.bounds ? { bounds: opts.bounds } : {}),
              ...(effectiveLimit !== undefined ? { limit: effectiveLimit } : {}),
            },
          );
        }

        return {
          ok: true,
          data: {
            snapshot: redactedSnap,
            elements: matchedElements,
            tableId: redactedSnap.tableId,
            unchanged: redactedSnap.unchanged,
          },
          ...(redactedSnap.textTable ? { text: redactedSnap.textTable } : {}),
        };
      },
    );
  }

  // ===================================================================================================================
  // F2, F4, F5: GUI Actions (AX Semantic Verbs + Mouse + Keyboard + Bulk Paste Fast-Path)
  // ===================================================================================================================

  async executeGuiAction(
    action: GuiAction,
    opts: ExecuteGuiActionOptions = {},
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.executeGuiActionInternal(action, opts, ctx, undefined);
  }

  private async executeGuiActionInternal(
    action: GuiAction,
    opts: ExecuteGuiActionOptions,
    ctx: MachineCallerContext | undefined,
    stepCtx: StepExecutionContext | undefined,
  ): Promise<MachineToolResult> {
    const isAxAction = action.kind === "ax_press" || action.kind === "ax_type" || action.kind === "ax_focus";
    const isReleaseAll = action.kind === "release_all";
    const tier: MachineControlTier = isAxAction ? "ax" : "hid";

    // Pre-fetch window/element/snapshot context for safety gate evaluation
    let preTargetWindow: WindowInfo | null = null;
    let preTargetElement: AxElement | null = null;
    let preTargetSnapshot: AxSnapshot | null = null;
    if (!this.disposed) {
      preTargetWindow = (await this.getBestFocusedWindow()) ?? null;
      if (!this.lastAxSnapshotDirtyAfterMutation) {
        if (isAxAction) {
          const snapEntry = action.tableId
            ? (this.axSnapshotsByTableId.get(action.tableId) ?? null)
            : this.lastAxSnapshot;
          preTargetSnapshot = snapEntry?.snapshot ?? null;
          preTargetElement = snapEntry?.snapshot.elements.find((e) => e.ref === action.ref) ?? null;
        } else {
          preTargetSnapshot = this.lastAxSnapshot?.snapshot ?? null;
        }
      }
    }
    const preTargetTableId = preTargetSnapshot?.tableId;
    const preTargetNodeId = preTargetElement?.nodeId;

    const { action: _ignoredAction, ...actionRest } = action as unknown as Record<string, unknown>;
    const safetyArgs: Record<string, unknown> = { ...actionRest, kind: action.kind };
    const sanitizedArgs: Record<string, unknown> =
      action.kind === "type_text" || action.kind === "ax_type"
        ? { ...actionRest, kind: action.kind, textLength: action.text.length, text: "[omitted]" }
        : { ...actionRest, kind: action.kind };

    const onApprovalDenied =
      action.kind === "release_mouse" && (this.dragOrigin !== null || this.heldButtons.size > 0)
        ? async () => {
            await this.safeReleaseAll();
          }
        : undefined;

    const actionSignature = isReleaseAll ? undefined : computeActionSignature(action);

    return this.runPipeline(
      {
        tool: `machine_${action.kind}`,
        action: action.kind,
        tier,
        mode: "write",
        args: sanitizedArgs,
        safetyArgs,
        policyCategory: isReleaseAll ? "release" : "gui",
        bypassEmergencyStop: isReleaseAll,
        bypassPureInference: isReleaseAll,
        targetBind: opts.targetBind,
        targetWindow: preTargetWindow,
        targetElement: preTargetElement,
        targetSnapshot: preTargetSnapshot,
        ...(actionSignature ? { actionSignature } : {}),
        skipLease: stepCtx?.skipLease,
        onApprovalDenied,
        ...(action.kind === "type_text"
          ? {
              validateArgs: () =>
                action.text.length > MAX_TYPE_TEXT_CHARS
                  ? {
                      ok: false,
                      data: {},
                      error: {
                        code: "invalid_arguments",
                        message: `type_text input length (${action.text.length}) exceeds maximum length of ${MAX_TYPE_TEXT_CHARS} characters`,
                        retryable: false,
                      },
                    }
                  : null,
            }
          : {}),
      },
      ctx,
      stepCtx,
      async ({
        addSettleMs,
        addCaptureMs,
        setReceiptWindow,
        setReceiptElement,
        setReceiptChangedRect,
        setReceiptTargetBound,
        signal: pipelineSignal,
      }) => {
        const activeSignal = buildCombinedSignal(pipelineSignal, stepCtx?.signal);
        const dispatchCtx: MachineCallerContext | undefined = ctx
          ? { ...ctx, ...(activeSignal ? { signal: activeSignal } : {}) }
          : undefined;

        if (action.kind === "release_all") {
          await this.safeReleaseAll();
          return {
            ok: true,
            data: { released: true },
          };
        }

        if (isAxAction) {
          return this.dispatchAxAction(
            action,
            opts,
            dispatchCtx,
            {
              setReceiptWindow,
              setReceiptElement,
              setReceiptChangedRect,
              setReceiptTargetBound,
            },
            {
              hadPreTargetElement: preTargetElement !== null,
              preTargetTableId,
              preTargetNodeId,
            },
            activeSignal,
          );
        }

        if (action.kind === "type_text") {
          return this.dispatchTypeText(
            action,
            opts,
            dispatchCtx,
            {
              addSettleMs,
              setReceiptWindow,
              setReceiptChangedRect,
              setReceiptTargetBound,
            },
            activeSignal,
          );
        }

        return this.dispatchHidAction(
          action,
          opts,
          dispatchCtx,
          {
            addSettleMs,
            addCaptureMs,
            setReceiptWindow,
            setReceiptChangedRect,
            setReceiptTargetBound,
          },
          activeSignal,
        );
      },
    );
  }

  private async dispatchAxAction(
    action: Extract<GuiAction, { kind: "ax_press" | "ax_type" | "ax_focus" }>,
    opts: ExecuteGuiActionOptions,
    ctx: MachineCallerContext | undefined,
    receiptHooks: {
      setReceiptWindow: (win?: WindowSummary) => void;
      setReceiptElement: (el?: AxElementSummary) => void;
      setReceiptChangedRect: (rect?: Rect) => void;
      setReceiptTargetBound: (bind?: ProcessBind) => void;
    },
    preTargetInfo: {
      hadPreTargetElement: boolean;
      preTargetTableId?: string;
      preTargetNodeId?: string;
    } = { hadPreTargetElement: true },
    activeSignal?: AbortSignal,
  ): Promise<MachineToolResult> {
    const queryColdLiveSnapshot = async (): Promise<
      { ok: true; snapshot: AxSnapshot } | { ok: false; result: MachineToolResult }
    > => {
      const windows = await this.backend.listWindows().catch(() => [] as WindowInfo[]);
      const visibleWindows = windows.filter((w) => w.visible && !w.minimized);
      const preTargetWin = visibleWindows.find((w) => w.focused) ?? visibleWindows[0];
      if (preTargetWin && this.isWindowBlocked(preTargetWin.appName, preTargetWin.title)) {
        return {
          ok: false,
          result: {
            ok: false,
            data: {
              sensitiveWindow: true,
              blockedWindow: {
                id: preTargetWin.id,
                pid: preTargetWin.pid,
                appName: preTargetWin.appName,
                title: this.redact(preTargetWin.title).text,
              },
            },
            error: {
              code: "sensitive_window_blocked",
              message: `Action blocked because target window "${preTargetWin.appName}" is sensitive/blocked`,
              retryable: false,
            },
          },
        };
      }

      const rawLive = await this.backend.queryAccessibility({});
      const liveWin =
        (rawLive.windowId ? rawLive.windows.find((w) => w.id === rawLive.windowId) : undefined) ??
        (rawLive.windowId ? windows.find((w) => w.id === rawLive.windowId) : undefined);
      if (
        rawLive.sensitiveWindow ||
        this.isWindowBlocked(rawLive.app, rawLive.windowTitle ?? "") ||
        (liveWin ? this.isWindowBlocked(liveWin.appName, liveWin.title) : false)
      ) {
        return {
          ok: false,
          result: {
            ok: false,
            data: {
              sensitiveWindow: true,
              blockedWindow: {
                ...(rawLive.windowId ? { id: rawLive.windowId } : {}),
                ...(rawLive.pid > 0 ? { pid: rawLive.pid } : {}),
                appName: rawLive.app,
                title: this.redact(rawLive.windowTitle ?? liveWin?.title ?? "").text,
              },
            },
            error: {
              code: "sensitive_window_blocked",
              message: `Action blocked because target window "${rawLive.app}" is sensitive/blocked`,
              retryable: false,
            },
          },
        };
      }

      return { ok: true, snapshot: this.redactAxSnapshot(rawLive) };
    };

    let cached: CachedAxSnapshot | null = null;
    if (action.tableId) {
      cached = this.axSnapshotsByTableId.get(action.tableId) ?? null;
      if (!cached) {
        const cold = await queryColdLiveSnapshot();
        if (!cold.ok) return cold.result;
        const live = cold.snapshot;
        this.cacheAxSnapshot(live);
        if (live.tableId === action.tableId) {
          cached = this.lastAxSnapshot;
        } else {
          return {
            ok: false,
            data: { staleReason: "table_not_found", tableId: action.tableId },
            error: {
              code: "stale_target",
              message: `AX table "${action.tableId}" is stale or no longer active`,
              retryable: true,
            },
          };
        }
      }
    } else {
      cached = this.lastAxSnapshot;
      if (!cached) {
        const cold = await queryColdLiveSnapshot();
        if (!cold.ok) return cold.result;
        cached = this.cacheAxSnapshot(cold.snapshot);
      }
    }

    const targetEl = cached!.snapshot.elements.find((e) => e.ref === action.ref);
    if (!targetEl) {
      return {
        ok: false,
        data: { staleReason: "ref_not_found", ref: action.ref },
        error: {
          code: "stale_target",
          message: `Element #${action.ref} not found in AX snapshot`,
          retryable: true,
        },
      };
    }

    if (isPasswordOrSecureElement(targetEl)) {
      return {
        ok: false,
        data: { ref: action.ref },
        error: {
          code: "secure_element_blocked",
          message: `Interaction with password/secure element #${action.ref} is blocked`,
          retryable: false,
        },
      };
    }

    if (!targetEl.enabled) {
      return {
        ok: false,
        data: { ref: action.ref },
        error: {
          code: "element_disabled",
          message: `Element #${action.ref} is disabled`,
          retryable: false,
        },
      };
    }

    // Stale-target check via FrameRing + age + dirty-after-mutation + verifyFresh
    let ringStale = false;
    if (cached!.frameSeq !== undefined) {
      const snapWin = cached!.snapshot.windows.find((w) => w.id === cached!.snapshot.windowId);
      const dispId = snapWin?.displayId ?? this.frameRings.keys().next().value;
      const ring = dispId ? this.frameRings.get(dispId) : undefined;
      const lastObs = dispId ? this.lastObservationByDisplay.get(dispId) : undefined;
      if (ring && lastObs) {
        const scaleX = lastObs.obs.width / Math.max(1e-6, lastObs.obs.display.bounds.width);
        const scaleY = lastObs.obs.height / Math.max(1e-6, lastObs.obs.display.bounds.height);
        const cx = ((targetEl.center?.x ?? targetEl.bounds.x + targetEl.bounds.width / 2) - lastObs.obs.display.bounds.x) * scaleX;
        const cy = ((targetEl.center?.y ?? targetEl.bounds.y + targetEl.bounds.height / 2) - lastObs.obs.display.bounds.y) * scaleY;
        const staleRes = ring.isTargetStale({
          referenceSeq: cached!.frameSeq,
          x: cx,
          y: cy,
          width: targetEl.bounds.width * scaleX,
          height: targetEl.bounds.height * scaleY,
          minAgeMs: this.staleTargetMaxAgeMs,
        });
        ringStale = staleRes.stale;
      }
    }

    let verifiedSnapshot = cached!.snapshot;
    let verifiedElement = targetEl;
    const ageMs = Date.now() - cached!.capturedAtMs;
    if (opts.verifyFresh || ringStale || this.lastAxSnapshotDirtyAfterMutation || ageMs > this.staleTargetMaxAgeMs) {
      const rawFreshSnap = await this.backend.queryAccessibility({
        ...(cached!.snapshot.windowId ? { windowId: cached!.snapshot.windowId } : {}),
        ...(cached!.snapshot.pid > 0 ? { pid: cached!.snapshot.pid } : {}),
      });

      const freshSnapWin = rawFreshSnap.windowId
        ? rawFreshSnap.windows.find((w) => w.id === rawFreshSnap.windowId)
        : undefined;
      if (
        rawFreshSnap.sensitiveWindow ||
        this.isWindowBlocked(rawFreshSnap.app, rawFreshSnap.windowTitle ?? "") ||
        (freshSnapWin ? this.isWindowBlocked(freshSnapWin.appName, freshSnapWin.title) : false)
      ) {
        return {
          ok: false,
          data: { sensitiveWindow: true },
          error: {
            code: "sensitive_window_blocked",
            message: `Action blocked because target window "${rawFreshSnap.app}" is sensitive/blocked`,
            retryable: false,
          },
        };
      }

      if (
        cached!.snapshot.pid > 0 &&
        (rawFreshSnap.pid !== cached!.snapshot.pid || rawFreshSnap.startTime !== cached!.snapshot.startTime)
      ) {
        return {
          ok: false,
          data: { staleReason: "process_reused_or_exited" },
          error: {
            code: "stale_target",
            message: "Target process changed or exited since last observation",
            retryable: true,
          },
        };
      }

      if (cached!.snapshot.windowId && rawFreshSnap.windowId !== cached!.snapshot.windowId) {
        return {
          ok: false,
          data: { staleReason: "window_changed" },
          error: {
            code: "stale_target",
            message: "Target window changed since last observation",
            retryable: true,
          },
        };
      }

      let freshSnap: AxSnapshot;
      if (
        rawFreshSnap.unchanged &&
        rawFreshSnap.elements.length === 0 &&
        rawFreshSnap.tableId === cached!.snapshot.tableId &&
        cached!.snapshot.elements.length > 0
      ) {
        freshSnap = {
          ...this.redactAxSnapshot({ ...rawFreshSnap, elements: [] }),
          elements: cached!.snapshot.elements,
        };
      } else {
        freshSnap = this.redactAxSnapshot(rawFreshSnap);
      }

      const freshEl = targetEl.nodeId
        ? freshSnap.elements.find((e) => e.nodeId === targetEl.nodeId)
        : freshSnap.elements.find((e) => e.ref === targetEl.ref);

      if (!freshEl) {
        return {
          ok: false,
          data: { staleReason: "element_vanished" },
          error: {
            code: "stale_target",
            message: `Element #${action.ref} no longer exists`,
            retryable: true,
          },
        };
      }

      if (freshEl.ref !== targetEl.ref) {
        return {
          ok: false,
          data: {
            staleReason: "ref_shifted",
            previousRef: targetEl.ref,
            currentRef: freshEl.ref,
          },
          error: {
            code: "stale_target",
            message: `Target #${targetEl.ref} shifted to #${freshEl.ref} since last observation`,
            retryable: true,
          },
        };
      }

      if (isPasswordOrSecureElement(freshEl)) {
        return {
          ok: false,
          data: {},
          error: {
            code: "secure_element_blocked",
            message: `Element #${action.ref} became a secure/password element`,
            retryable: false,
          },
        };
      }

      if (!freshEl.enabled) {
        return {
          ok: false,
          data: { staleReason: "element_became_disabled" },
          error: {
            code: "stale_target",
            message: `Element #${action.ref} became disabled`,
            retryable: true,
          },
        };
      }

      const roleMismatch = normalizeAxRole(freshEl.role) !== normalizeAxRole(targetEl.role);
      const nameMismatch = targetEl.name.length > 0 && freshEl.name !== targetEl.name;
      const dx = Math.abs(freshEl.bounds.x - targetEl.bounds.x);
      const dy = Math.abs(freshEl.bounds.y - targetEl.bounds.y);
      const dw = Math.abs(freshEl.bounds.width - targetEl.bounds.width);
      const dh = Math.abs(freshEl.bounds.height - targetEl.bounds.height);
      const drifted = dx > 6 || dy > 6 || dw > 6 || dh > 6;

      if (roleMismatch || nameMismatch || drifted) {
        return {
          ok: false,
          data: { staleReason: drifted ? "bounds_drifted" : "element_changed" },
          error: {
            code: "stale_target",
            message: `Element #${action.ref} changed or moved since last observation`,
            retryable: true,
          },
        };
      }

      this.cacheAxSnapshot(freshSnap);
      verifiedSnapshot = freshSnap;
      verifiedElement = freshEl;
    }

    const needsColdSafetyCheck =
      !preTargetInfo.hadPreTargetElement ||
      verifiedSnapshot.tableId !== preTargetInfo.preTargetTableId ||
      verifiedElement.nodeId !== preTargetInfo.preTargetNodeId;
    if (needsColdSafetyCheck && ctx) {
      const coldSafetyBlock = await this.evaluateColdAxSafety(action, verifiedElement, verifiedSnapshot, ctx);
      if (coldSafetyBlock) {
        return coldSafetyBlock;
      }
    }

    const effectiveBind: ProcessBind | undefined =
      opts.targetBind ??
      (verifiedSnapshot.pid > 0
        ? {
            pid: verifiedSnapshot.pid,
            startTime: verifiedSnapshot.startTime,
            ...(verifiedSnapshot.windowId ? { windowId: verifiedSnapshot.windowId } : {}),
            ...(verifiedSnapshot.app ? { appName: verifiedSnapshot.app } : {}),
          }
        : undefined);

    let backendRes: BackendActionResult;
    try {
      backendRes = await this.backend.executeGuiAction(
        { ...action, tableId: action.tableId ?? verifiedSnapshot.tableId },
        {
          ...(effectiveBind ? { targetBind: effectiveBind } : {}),
          ...(opts.axOnly !== undefined ? { axOnly: opts.axOnly } : {}),
          ...(activeSignal ?? ctx?.signal ? { signal: activeSignal ?? ctx?.signal } : {}),
        },
      );
    } finally {
      this.lastAxSnapshotDirtyAfterMutation = true;
    }

    return this.formatBackendActionResult(backendRes, effectiveBind, receiptHooks);
  }

  private async dispatchTypeText(
    action: Extract<GuiAction, { kind: "type_text" }>,
    opts: ExecuteGuiActionOptions,
    ctx: MachineCallerContext | undefined,
    receiptHooks: {
      addSettleMs: (ms: number) => void;
      setReceiptWindow: (win?: WindowSummary) => void;
      setReceiptChangedRect: (rect?: Rect) => void;
      setReceiptTargetBound: (bind?: ProcessBind) => void;
    },
    activeSignal?: AbortSignal,
  ): Promise<MachineToolResult> {
    if (action.text.length > MAX_TYPE_TEXT_CHARS) {
      return {
        ok: false,
        data: {},
        error: {
          code: "invalid_arguments",
          message: `type_text input length (${action.text.length}) exceeds maximum length of ${MAX_TYPE_TEXT_CHARS} characters`,
          retryable: false,
        },
      };
    }
    const signal = activeSignal ?? ctx?.signal;
    const caps = await this.getCapabilities();
    const shouldUsePaste =
      action.pasteFastPath === true ||
      (action.pasteFastPath !== false &&
        (action.text.length > this.pasteThresholdChars ||
          (this.pasteOnMultiline && /[\r\n]/.test(action.text))));

    if (this.backend.name === "mock") {
      let backendRes: BackendActionResult;
      try {
        backendRes = await this.backend.executeGuiAction(
          { ...action, pasteFastPath: shouldUsePaste },
          {
            ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
            ...(signal ? { signal } : {}),
          },
        );
      } finally {
        this.lastAxSnapshotDirtyAfterMutation = true;
      }
      const formatted = await this.formatBackendActionResult(backendRes, opts.targetBind, receiptHooks);
      formatted.data = {
        ...formatted.data,
        pasteFastPathUsed: shouldUsePaste,
        pasteFallback: false,
      };
      return formatted;
    }

    if (shouldUsePaste && caps.clipboard && caps.hid) {
      const pasteMod = this.platform === "darwin" ? "cmd" : "ctrl";
      let prevClip: ClipboardContent | null = null;
      try {
        prevClip = await this.backend.clipboardRead("auto");
      } catch {
        prevClip = null;
      }
      const willRestoreClipboard = Boolean(
        prevClip &&
          ((prevClip.kind === "text" && prevClip.text !== undefined) ||
            (prevClip.kind === "image" && Boolean(prevClip.imageBase64))),
      );

      let didClear = false;
      let pasted = false;
      let pasteRes: BackendActionResult | null = null;
      let settleOutcome: { aborted: boolean; stopped: boolean } = { aborted: false, stopped: false };
      try {
        try {
          if (action.clearFirst) {
            const selRes = await this.backend.executeGuiAction(
              { kind: "press_key", key: "a", modifiers: [pasteMod] },
              {
                ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
                ...(signal ? { signal } : {}),
              },
            );
            if (!selRes.ok) throw new Error(selRes.error || "Select-all failed");
            const bsRes = await this.backend.executeGuiAction(
              { kind: "press_key", key: "BackSpace" },
              {
                ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
                ...(signal ? { signal } : {}),
              },
            );
            if (!bsRes.ok) throw new Error(bsRes.error || "Clear BackSpace failed");
            didClear = true;
          }

          const writeRes = await this.backend.clipboardWrite({ kind: "text", text: action.text });
          if (!writeRes.ok) {
            throw new Error("clipboardWrite returned ok=false");
          }

          let pRes: BackendActionResult;
          try {
            pRes = await this.backend.executeGuiAction(
              { kind: "press_key", key: "v", modifiers: [pasteMod] },
              {
                ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
                ...(signal ? { signal } : {}),
              },
            );
          } finally {
            this.lastAxSnapshotDirtyAfterMutation = true;
          }
          if (!pRes.ok) {
            throw new Error(pRes.error || "Paste key chord failed");
          }
          pasteRes = pRes;
          pasted = true;

          // Allow target window to read clipboard selection before finally restores prior clipboard
          const settleStart = nowPerf();
          const postPasteSettleMs = willRestoreClipboard ? this.pasteRestoreSettleMs : 50;
          settleOutcome = await sleepAbortable(postPasteSettleMs, signal, () => this.isEmergencyStopped());
          receiptHooks.addSettleMs(nowPerf() - settleStart);
        } catch {
          if (!pasted) {
            let fbRes: BackendActionResult;
            try {
              fbRes = await this.backend.executeGuiAction(
                {
                  kind: "type_text",
                  text: action.text,
                  pasteFastPath: false,
                  clearFirst: didClear ? false : action.clearFirst,
                  submit: action.submit,
                },
                {
                  ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
                  ...(signal ? { signal } : {}),
                },
              );
            } finally {
              this.lastAxSnapshotDirtyAfterMutation = true;
            }
            const formatted = await this.formatBackendActionResult(fbRes, opts.targetBind, receiptHooks);
            formatted.data = {
              ...formatted.data,
              pasteFastPathUsed: false,
              pasteFallback: true,
              clipboardRestored: Boolean(prevClip && prevClip.kind !== "empty"),
            };
            return formatted;
          }
        }
      } finally {
        if (prevClip) {
          if (prevClip.kind === "text" && prevClip.text !== undefined) {
            await this.backend.clipboardWrite({ kind: "text", text: prevClip.text }).catch(() => undefined);
          } else if (prevClip.kind === "image" && prevClip.imageBase64) {
            await this.backend
              .clipboardWrite({
                kind: "image",
                imageBase64: prevClip.imageBase64,
                mimeType: prevClip.mimeType ?? "image/png",
              })
              .catch(() => undefined);
          }
        }
      }

      if (settleOutcome.aborted || settleOutcome.stopped) {
        return {
          ok: false,
          data: {
            action: "type_text",
            pasteFastPathUsed: true,
            pasteChord: `${pasteMod}+v`,
            clipboardRestored: Boolean(prevClip && prevClip.kind !== "empty"),
            pasteFallback: false,
          },
          error: {
            code: settleOutcome.aborted ? "aborted" : "emergency_stopped",
            message: settleOutcome.aborted ? "Paste settle aborted" : "Emergency stop active",
            retryable: false,
          },
        };
      }

      if (action.submit) {
        const retRes = await this.backend.executeGuiAction(
          { kind: "press_key", key: "Return" },
          {
            ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
            ...(signal ? { signal } : {}),
          },
        );
        if (!retRes.ok) {
          const failedRet = await this.formatBackendActionResult(retRes, opts.targetBind, receiptHooks);
          failedRet.data = {
            ...failedRet.data,
            pasteFastPathUsed: true,
            pasteChord: `${pasteMod}+v`,
            clipboardRestored: Boolean(prevClip && prevClip.kind !== "empty"),
            pasteFallback: false,
          };
          return failedRet;
        }
      }

      const formatted = await this.formatBackendActionResult(pasteRes!, opts.targetBind, receiptHooks);
      formatted.data = {
        ...formatted.data,
        action: "type_text",
        pasteFastPathUsed: true,
        pasteChord: `${pasteMod}+v`,
        clipboardRestored: Boolean(prevClip && prevClip.kind !== "empty"),
        pasteFallback: false,
      };
      return formatted;
    }

    let directRes: BackendActionResult;
    try {
      directRes = await this.backend.executeGuiAction(
        { ...action, pasteFastPath: false },
        {
          ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
          ...(signal ? { signal } : {}),
        },
      );
    } finally {
      this.lastAxSnapshotDirtyAfterMutation = true;
    }
    const formatted = await this.formatBackendActionResult(directRes, opts.targetBind, receiptHooks);
    formatted.data = {
      ...formatted.data,
      pasteFastPathUsed: false,
      pasteFallback: false,
    };
    return formatted;
  }

  private async dispatchHidAction(
    action: GuiAction,
    opts: ExecuteGuiActionOptions,
    ctx: MachineCallerContext | undefined,
    receiptHooks: {
      addSettleMs: (ms: number) => void;
      addCaptureMs: (ms: number) => void;
      setReceiptWindow: (win?: WindowSummary) => void;
      setReceiptChangedRect: (rect?: Rect) => void;
      setReceiptTargetBound: (bind?: ProcessBind) => void;
    },
    activeSignal?: AbortSignal,
  ): Promise<MachineToolResult> {
    const signal = activeSignal ?? ctx?.signal;
    if (action.kind === "drag") {
      const fromPt = await this.resolveToGlobalPoint(action.fromX, action.fromY, action.coordSpace, action.displayId);
      const toPt = await this.resolveToGlobalPoint(action.toX, action.toY, action.coordSpace, action.displayId);
      const btn: MouseButton = action.button ?? "left";
      this.dragOrigin = { ...fromPt };
      this.heldButtons.add(btn);
      this.emergencyStop.recordHeldInput("mouse", btn, this.dragOrigin);
      this.safetyHooks?.recordHeldInput?.("mouse", btn, this.dragOrigin);

      let backendRes: BackendActionResult;
      try {
        backendRes = await this.backend.executeGuiAction(action, {
          ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        await this.safeReleaseAll(fromPt);
        throw err;
      } finally {
        this.lastAxSnapshotDirtyAfterMutation = true;
      }

      if (!backendRes.ok || signal?.aborted || this.isEmergencyStopped()) {
        await this.safeReleaseAll(fromPt);
        const code = this.isEmergencyStopped()
          ? "emergency_stopped"
          : signal?.aborted
            ? "aborted"
            : backendRes.errorCode || "drag_failed";
        return {
          ok: false,
          data: { dragOriginRestored: true, dragOrigin: fromPt },
          error: {
            code,
            message:
              code === "emergency_stopped"
                ? "Drag halted by emergency stop and released at origin"
                : backendRes.error || (code === "aborted" ? "Drag aborted and released at origin" : "Drag failed"),
            retryable: classifyErrorRetryable(code),
          },
        };
      }

      this.lastPointerGlobal = toPt;
      this.heldButtons.delete(btn);
      this.emergencyStop.clearHeldInput("mouse", btn);
      this.safetyHooks?.clearHeldInput?.("mouse", btn);
      if (this.heldButtons.size === 0) {
        this.dragOrigin = null;
      }
      return this.finalizeHidResult(backendRes, opts, ctx, receiptHooks);
    }

    if (action.kind === "hold_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveToGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : this.lastPointerGlobal ?? { x: 0, y: 0 };
      this.lastPointerGlobal = pt;
      const btn: MouseButton = action.button ?? "left";
      if (!this.dragOrigin) {
        this.dragOrigin = { ...pt };
      }
      this.heldButtons.add(btn);
      this.emergencyStop.recordHeldInput("mouse", btn, this.dragOrigin);
      this.safetyHooks?.recordHeldInput?.("mouse", btn, this.dragOrigin);

      try {
        const backendRes = await this.backend.executeGuiAction(action, {
          ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
          ...(signal ? { signal } : {}),
        });
        if (!backendRes.ok) {
          await this.safeReleaseAll(pt);
        }
        return this.finalizeHidResult(backendRes, opts, ctx, receiptHooks);
      } catch (err) {
        await this.safeReleaseAll(pt);
        throw err;
      } finally {
        this.lastAxSnapshotDirtyAfterMutation = true;
      }
    }

    if (action.kind === "release_mouse") {
      const btn: MouseButton = action.button ?? "left";
      let backendRes: BackendActionResult;
      try {
        if (action.x !== undefined && action.y !== undefined) {
          this.lastPointerGlobal = await this.resolveToGlobalPoint(
            action.x,
            action.y,
            action.coordSpace,
            action.displayId,
          );
        }
        backendRes = await this.backend.executeGuiAction(action, {
          ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        if (this.heldButtons.size > 0 || this.dragOrigin !== null) {
          await this.safeReleaseAll();
        }
        throw err;
      } finally {
        this.lastAxSnapshotDirtyAfterMutation = true;
      }
      if (backendRes.ok) {
        this.heldButtons.delete(btn);
        this.emergencyStop.clearHeldInput("mouse", btn);
        this.safetyHooks?.clearHeldInput?.("mouse", btn);
        if (this.heldButtons.size === 0) {
          this.dragOrigin = null;
        }
      } else if (this.heldButtons.size > 0 || this.dragOrigin !== null) {
        await this.safeReleaseAll();
      }
      return this.finalizeHidResult(backendRes, opts, ctx, receiptHooks);
    }

    if (action.kind === "hold_key") {
      this.emergencyStop.recordHeldInput("key", action.key);
      this.safetyHooks?.recordHeldInput?.("key", action.key);
      try {
        const backendRes = await this.backend.executeGuiAction(action, {
          ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
          ...(signal ? { signal } : {}),
        });
        if (this.isEmergencyStopped() || signal?.aborted) {
          await this.safeReleaseAll();
          const code = this.isEmergencyStopped() ? "emergency_stopped" : "aborted";
          return {
            ok: false,
            data: {},
            error: {
              code,
              message: code === "emergency_stopped" ? "Emergency stop is active" : "Operation aborted",
              retryable: false,
            },
          };
        }
        if (backendRes.ok) {
          if (!this.heldKeys.includes(action.key)) {
            this.heldKeys.push(action.key);
          }
          this.safetyGate.syncHeldModifiers(this.heldKeys);
        } else {
          this.emergencyStop.clearHeldInput("key", action.key);
          this.safetyHooks?.clearHeldInput?.("key", action.key);
          this.safetyGate.syncHeldModifiers(this.heldKeys);
        }
        return this.finalizeHidResult(backendRes, opts, ctx, receiptHooks);
      } catch (err) {
        this.emergencyStop.clearHeldInput("key", action.key);
        this.safetyHooks?.clearHeldInput?.("key", action.key);
        this.safetyGate.syncHeldModifiers(this.heldKeys);
        throw err;
      } finally {
        this.lastAxSnapshotDirtyAfterMutation = true;
      }
    }

    if (action.kind === "release_key") {
      let backendRes: BackendActionResult;
      try {
        backendRes = await this.backend.executeGuiAction(action, {
          ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
          ...(signal ? { signal } : {}),
        });
      } finally {
        this.lastAxSnapshotDirtyAfterMutation = true;
      }
      if (backendRes.ok) {
        const idx = this.heldKeys.lastIndexOf(action.key);
        if (idx >= 0) this.heldKeys.splice(idx, 1);
        this.safetyGate.syncHeldModifiers(this.heldKeys);
        this.emergencyStop.clearHeldInput("key", action.key);
        this.safetyHooks?.clearHeldInput?.("key", action.key);
      }
      return this.finalizeHidResult(backendRes, opts, ctx, receiptHooks);
    }

    if (action.kind === "move") {
      this.lastPointerGlobal = await this.resolveToGlobalPoint(
        action.x,
        action.y,
        action.coordSpace,
        action.displayId,
      );
    } else if (
      (action.kind === "click" || action.kind === "double_click" || action.kind === "scroll") &&
      action.x !== undefined &&
      action.y !== undefined
    ) {
      this.lastPointerGlobal = await this.resolveToGlobalPoint(
        action.x,
        action.y,
        action.coordSpace,
        action.displayId,
      );
    }

    let backendRes: BackendActionResult;
    try {
      backendRes = await this.backend.executeGuiAction(action, {
        ...(opts.targetBind ? { targetBind: opts.targetBind } : {}),
        ...(signal ? { signal } : {}),
      });
    } finally {
      this.lastAxSnapshotDirtyAfterMutation = true;
    }
    return this.finalizeHidResult(backendRes, opts, ctx, receiptHooks);
  }

  private async finalizeHidResult(
    backendRes: BackendActionResult,
    opts: ExecuteGuiActionOptions,
    ctx: MachineCallerContext | undefined,
    receiptHooks: {
      addSettleMs: (ms: number) => void;
      addCaptureMs: (ms: number) => void;
      setReceiptWindow: (win?: WindowSummary) => void;
      setReceiptChangedRect: (rect?: Rect) => void;
      setReceiptTargetBound: (bind?: ProcessBind) => void;
    },
  ): Promise<MachineToolResult> {
    if (opts.settleMs && opts.settleMs > 0) {
      const s0 = nowPerf();
      await sleepAbortable(Math.min(10_000, opts.settleMs), ctx?.signal, () => this.isEmergencyStopped());
      receiptHooks.addSettleMs(nowPerf() - s0);
    }

    const formatted = await this.formatBackendActionResult(backendRes, opts.targetBind, receiptHooks);
    if (formatted.ok && opts.observeAfter) {
      const c0 = nowPerf();
      const obsRes = await this.observeInternal({ includeScreenshot: true }, ctx, { skipLease: true });
      receiptHooks.addCaptureMs(nowPerf() - c0);
      if (obsRes.ok) {
        if (obsRes.images) formatted.images = obsRes.images;
        if (obsRes.data.changedRect) {
          receiptHooks.setReceiptChangedRect(obsRes.data.changedRect as Rect);
        }
        formatted.data = {
          ...formatted.data,
          observation: obsRes.data,
        };
      }
    }
    return formatted;
  }

  private async formatBackendActionResult(
    backendRes: BackendActionResult,
    targetBind: ProcessBind | undefined,
    receiptHooks: {
      setReceiptWindow: (win?: WindowSummary) => void;
      setReceiptElement?: (el?: AxElementSummary) => void;
      setReceiptChangedRect: (rect?: Rect) => void;
      setReceiptTargetBound: (bind?: ProcessBind) => void;
    },
  ): Promise<MachineToolResult> {
    let activeWin = backendRes.activeWindow;
    if (!activeWin) {
      activeWin = toWindowSummary(await this.getBestFocusedWindow());
    }
    const safeActiveWin = activeWin ? this.redactWindowSummary(activeWin) : undefined;
    if (safeActiveWin) {
      receiptHooks.setReceiptWindow(safeActiveWin);
    }
    const safeFocusedElement = backendRes.focusedElement
      ? {
          ...backendRes.focusedElement,
          name: this.redact(backendRes.focusedElement.name).text,
        }
      : undefined;
    if (safeFocusedElement && receiptHooks.setReceiptElement) {
      receiptHooks.setReceiptElement(safeFocusedElement);
    }
    if (backendRes.changedRect) {
      receiptHooks.setReceiptChangedRect(backendRes.changedRect);
    }
    const resolvedBind =
      backendRes.targetBound ??
      targetBind ??
      (activeWin && activeWin.pid > 0 && activeWin.startTime !== undefined
        ? {
            pid: activeWin.pid,
            startTime: activeWin.startTime,
            windowId: activeWin.id,
            appName: activeWin.appName,
          }
        : undefined);
    if (resolvedBind) {
      receiptHooks.setReceiptTargetBound(resolvedBind);
    }

    if (!backendRes.ok) {
      const code = backendRes.errorCode || "action_failed";
      return {
        ok: false,
        data: {
          action: backendRes.action,
          ...(backendRes.warning ? { warning: backendRes.warning } : {}),
        },
        error: {
          code,
          message: backendRes.error || `GUI action ${backendRes.action} failed`,
          retryable: classifyErrorRetryable(code),
        },
      };
    }

    return {
      ok: true,
      data: {
        action: backendRes.action,
        ...(safeActiveWin ? { activeWindow: safeActiveWin } : {}),
        ...(safeFocusedElement ? { focusedElement: safeFocusedElement } : {}),
        ...(backendRes.changedRect ? { changedRect: backendRes.changedRect } : {}),
        ...(resolvedBind ? { targetBound: resolvedBind } : {}),
        ...(backendRes.warning ? { warning: backendRes.warning } : {}),
      },
    };
  }

  // ===================================================================================================================
  // F6 & F7: Window, Application & Clipboard Operations
  // ===================================================================================================================

  async listWindows(ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_list_windows",
        action: "list_windows",
        tier: "ax",
        mode: "read",
        policyCategory: "gui",
      },
      ctx,
      undefined,
      async () => {
        const raw = await this.backend.listWindows();
        const windows = raw.map((w) => ({
          ...w,
          title: this.redact(w.title).text,
        }));
        return {
          ok: true,
          data: { windows },
        };
      },
    );
  }

  private normalizeWindowCommand(cmd: WindowCommand): WindowCommand {
    const rawOp = (cmd as { op?: unknown }).op;
    const normOp = typeof rawOp === "string" ? rawOp.trim().toLowerCase() : "";
    if (normOp === "state" && "state" in cmd) {
      return {
        ...cmd,
        op: "state",
        state: (typeof cmd.state === "string" ? cmd.state.trim().toLowerCase() : cmd.state) as Extract<
          WindowCommand,
          { op: "state" }
        >["state"],
      };
    }
    if (normOp === "focus" || normOp === "move_resize") {
      return { ...cmd, op: normOp } as WindowCommand;
    }
    return cmd;
  }

  async manageWindow(cmd: WindowCommand, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    const normCmd = this.normalizeWindowCommand(cmd);
    return this.runPipeline(
      {
        tool: "machine_manage_window",
        action: `window_${normCmd.op}`,
        tier: "ax",
        mode: "write",
        args: { ...normCmd },
        policyCategory: "gui",
      },
      ctx,
      undefined,
      async ({ setReceiptWindow }) => {
        let res: WindowInfo | { ok: boolean };
        try {
          res = await this.backend.manageWindow(normCmd);
        } finally {
          this.lastAxSnapshotDirtyAfterMutation = true;
        }
        if ("id" in res) {
          const safeWin: WindowInfo = { ...res, title: this.redact(res.title).text };
          setReceiptWindow(toWindowSummary(safeWin));
          return {
            ok: true,
            data: { window: safeWin },
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            data: {},
            error: {
              code: "window_not_found",
              message: `Window command ${normCmd.op} failed or target window not found`,
              retryable: false,
            },
          };
        }
        return {
          ok: true,
          data: { ok: true },
        };
      },
    );
  }

  async focusWindow(
    selector: { windowId?: string; title?: string; pid?: number; appName?: string },
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.manageWindow({ op: "focus", ...selector }, ctx);
  }

  async moveResizeWindow(
    cmd: Omit<Extract<WindowCommand, { op: "move_resize" }>, "op">,
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.manageWindow({ op: "move_resize", ...cmd }, ctx);
  }

  async windowState(
    windowId: string,
    state: "minimize" | "maximize" | "restore" | "close",
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.manageWindow({ op: "state", windowId, state }, ctx);
  }

  async openTarget(
    target: string,
    opts?: { kind?: "app" | "url" | "auto"; args?: string[] },
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_open_target",
        action: "open_target",
        tier: "os",
        mode: "write",
        args: { target, ...(opts ?? {}) },
        policyCategory: "open_target",
      },
      ctx,
      undefined,
      async () => {
        let res: { ok: boolean; pid?: number; title?: string; error?: string };
        try {
          res = await this.backend.openTarget(target, opts);
        } finally {
          this.lastAxSnapshotDirtyAfterMutation = true;
        }
        if (!res.ok) {
          return {
            ok: false,
            data: {},
            error: {
              code: res.error || "open_target_failed",
              message: res.error || `Failed to open target "${target}"`,
              retryable: false,
            },
          };
        }
        return {
          ok: true,
          data: {
            ...(res.pid !== undefined ? { pid: res.pid } : {}),
            ...(res.title !== undefined ? { title: this.redact(res.title).text } : {}),
          },
        };
      },
    );
  }

  async clipboardRead(kind: "text" | "image" | "auto" = "auto", ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_clipboard_read",
        action: "clipboard_read",
        tier: "os",
        mode: "read",
        args: { kind },
        policyCategory: "gui",
      },
      ctx,
      undefined,
      async () => {
        const caps = await this.getCapabilities();
        if (!caps.clipboard) {
          return {
            ok: false,
            data: {},
            error: {
              code: "clipboard_unavailable",
              message: "Clipboard access is unavailable on this backend",
              retryable: false,
            },
          };
        }
        const content = await this.backend.clipboardRead(kind);
        if (content.kind === "text" && content.text !== undefined) {
          const { text, redacted } = this.redact(content.text);
          const mergedRedacted = [...new Set([...(content.redacted ?? []), ...redacted])];
          const trunc = this.truncateOutput(text, ctx?.policy);
          const safeContent: ClipboardContent = {
            ...content,
            text: trunc.text,
            ...(mergedRedacted.length > 0 ? { redacted: mergedRedacted } : {}),
          };
          return {
            ok: true,
            data: { clipboard: safeContent, ...(trunc.truncated ? { outputTruncated: true } : {}) },
            text: trunc.text,
          };
        }
        if (content.kind === "image" && content.imageBase64) {
          return {
            ok: true,
            data: { clipboard: content },
            images: [
              {
                mimeType: content.mimeType ?? "image/png",
                base64: content.imageBase64,
                width: content.width ?? 0,
                height: content.height ?? 0,
              },
            ],
          };
        }
        return {
          ok: true,
          data: { clipboard: content },
        };
      },
    );
  }

  async clipboardWrite(content: ClipboardWriteInput, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.clipboardWriteInternal(content, ctx, undefined);
  }

  private async clipboardWriteInternal(
    content: ClipboardWriteInput,
    ctx: MachineCallerContext | undefined,
    stepCtx: StepExecutionContext | undefined,
  ): Promise<MachineToolResult> {
    const rawContent = content as unknown as Record<string, unknown>;
    const rawImageBase64 = rawContent["imageBase64"] ?? rawContent["base64"];
    const effectiveKind = rawContent["kind"] ?? (typeof rawImageBase64 === "string" ? "image" : "text");
    let normalizedContent: ClipboardWriteInput = content;

    return this.runPipeline(
      {
        tool: "machine_clipboard_write",
        action: "clipboard_write",
        tier: "os",
        mode: "write",
        args: { kind: effectiveKind === "image" ? "image" : "text" },
        policyCategory: "gui",
        skipLease: stepCtx?.skipLease,
        validateArgs: () => {
          if (effectiveKind === "text") {
            if (typeof rawContent["text"] !== "string") {
              return {
                ok: false,
                data: {},
                error: {
                  code: "invalid_arguments",
                  message: "clipboard_write(text) requires a string text",
                  retryable: false,
                },
              };
            }
            const bytes = Buffer.byteLength(rawContent["text"], "utf8");
            if (bytes > MAX_CLIPBOARD_BYTES) {
              return {
                ok: false,
                data: {},
                error: {
                  code: "invalid_arguments",
                  message: `Clipboard text payload size (${bytes} bytes) exceeds maximum limit of ${MAX_CLIPBOARD_BYTES} bytes`,
                  retryable: false,
                },
              };
            }
            normalizedContent = { kind: "text", text: rawContent["text"] };
            return null;
          }
          if (effectiveKind === "image") {
            if (typeof rawImageBase64 !== "string") {
              return {
                ok: false,
                data: {},
                error: {
                  code: "invalid_arguments",
                  message: "clipboard_write(image) requires imageBase64 string",
                  retryable: false,
                },
              };
            }
            const cleanedB64 = rawImageBase64.replace(/\s+/g, "");
            if (!cleanedB64 || cleanedB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedB64)) {
              return {
                ok: false,
                data: {},
                error: {
                  code: "invalid_arguments",
                  message: "Invalid base64 image payload",
                  retryable: false,
                },
              };
            }
            const decodedLen = Buffer.from(cleanedB64, "base64").length;
            if (decodedLen === 0) {
              return {
                ok: false,
                data: {},
                error: {
                  code: "invalid_arguments",
                  message: "Invalid empty base64 image payload",
                  retryable: false,
                },
              };
            }
            if (decodedLen > MAX_CLIPBOARD_BYTES) {
              return {
                ok: false,
                data: {},
                error: {
                  code: "invalid_arguments",
                  message: `Clipboard image payload size (${decodedLen} bytes) exceeds maximum limit of ${MAX_CLIPBOARD_BYTES} bytes`,
                  retryable: false,
                },
              };
            }
            const mimeRaw = rawContent["mimeType"];
            normalizedContent = {
              kind: "image",
              imageBase64: cleanedB64,
              ...(mimeRaw === "image/png" || mimeRaw === "image/jpeg" ? { mimeType: mimeRaw as ImageMimeType } : {}),
            };
            return null;
          }
          return {
            ok: false,
            data: {},
            error: {
              code: "invalid_arguments",
              message: `Invalid clipboard_write kind "${String(effectiveKind)}"`,
              retryable: false,
            },
          };
        },
      },
      ctx,
      stepCtx,
      async () => {
        const caps = await this.getCapabilities();
        if (!caps.clipboard) {
          return {
            ok: false,
            data: {},
            error: {
              code: "clipboard_unavailable",
              message: "Clipboard access is unavailable on this backend",
              retryable: false,
            },
          };
        }
        const res = await this.backend.clipboardWrite(normalizedContent);
        if (!res.ok) {
          return {
            ok: false,
            data: {},
            error: {
              code: "clipboard_write_failed",
              message: "Failed to write to clipboard",
              retryable: false,
            },
          };
        }
        return {
          ok: true,
          data: { kind: normalizedContent.kind, written: true },
        };
      },
    );
  }

  async releaseAll(opts?: { dragOrigin?: Point }, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_release_all",
        action: "release_all",
        tier: "hid",
        mode: "write",
        policyCategory: "release",
        bypassEmergencyStop: true,
        bypassPureInference: true,
      },
      ctx,
      undefined,
      async () => {
        await this.safeReleaseAll(opts?.dragOrigin);
        return {
          ok: true,
          data: { released: true },
        };
      },
    );
  }

  // ===================================================================================================================
  // F8: Event-Driven waitFor & Batched Macros (batch)
  // ===================================================================================================================

  async waitFor(
    predicate: WaitForPredicate,
    opts: WaitForOptions = {},
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.waitForInternal(predicate, opts, ctx, undefined);
  }

  private async waitForInternal(
    predicate: WaitForPredicate,
    opts: WaitForOptions,
    ctx: MachineCallerContext | undefined,
    stepCtx: StepExecutionContext | undefined,
  ): Promise<MachineToolResult> {
    const combinedSignal = buildCombinedSignal(ctx?.signal, opts.signal);
    const effectiveCtx: MachineCallerContext | undefined = ctx
      ? { ...ctx, signal: combinedSignal }
      : combinedSignal
        ? {
            callerType: "thread",
            callerId: "internal",
            authorize: async () => ({ approved: true }),
            signal: combinedSignal,
          }
        : undefined;

    const tier: MachineControlTier =
      predicate.kind === "process_exit"
        ? "os"
        : predicate.kind === "screen_stable"
          ? "hid"
          : "ax";

    return this.runPipeline(
      {
        tool: "machine_wait_for",
        action: `wait_for:${predicate.kind}`,
        tier,
        mode: "read",
        args: { predicate, timeoutMs: opts.timeoutMs, pollIntervalMs: opts.pollIntervalMs },
        policyCategory: predicate.kind === "process_exit" ? "process_read" : "gui",
        skipLease: stepCtx?.skipLease,
      },
      effectiveCtx,
      stepCtx,
      async ({ addSettleMs, setReceiptWindow, signal: pipelineSignal }) => {
        const activeSignal = buildCombinedSignal(combinedSignal, buildCombinedSignal(pipelineSignal, stepCtx?.signal));
        const timeoutMs = Math.max(20, Math.min(120_000, opts.timeoutMs ?? 10_000));
        const pollIntervalMs = Math.max(10, Math.min(5_000, opts.pollIntervalMs ?? 100));
        const startedAt = Date.now();
        const deadline = startedAt + timeoutMs;

        const stableRing =
          predicate.kind === "screen_stable"
            ? new FrameRing({ minChangedCells: 1, pixelDiffThreshold: 6, heartbeatMs: 0 })
            : null;
        let stableFrameCount = 0;
        let lastUnstableAt = Date.now();

        let attempts = 0;
        while (true) {
          if (this.isEmergencyStopped()) {
            return {
              ok: false,
              data: { matched: false, predicate, attempts },
              error: { code: "emergency_stopped", message: "Emergency stop triggered during waitFor", retryable: false },
            };
          }
          if (activeSignal?.aborted) {
            return {
              ok: false,
              data: { matched: false, predicate, attempts },
              error: { code: "aborted", message: "waitFor aborted", retryable: false },
            };
          }

          attempts += 1;
          const checkStart = nowPerf();

          if (predicate.kind === "ax_element") {
            const windows = await this.backend.listWindows().catch(() => [] as WindowInfo[]);
            const visibleWindows = windows.filter((w) => w.visible && !w.minimized);
            const focusedWin = visibleWindows.find((w) => w.focused) ?? visibleWindows[0];
            const preTargetWin =
              (predicate.windowId ? windows.find((w) => w.id === predicate.windowId) : undefined) ?? focusedWin;
            if (preTargetWin && this.isWindowBlocked(preTargetWin.appName, preTargetWin.title)) {
              return {
                ok: false,
                data: {
                  matched: false,
                  sensitiveWindow: true,
                  predicate,
                  attempts,
                  blockedWindow: {
                    id: preTargetWin.id,
                    pid: preTargetWin.pid,
                    appName: preTargetWin.appName,
                    title: this.redact(preTargetWin.title).text,
                  },
                },
                error: {
                  code: "sensitive_window_blocked",
                  message: `waitFor(ax_element) suppressed because window "${preTargetWin.appName}" is sensitive/blocked`,
                  retryable: false,
                },
              };
            }

            const rawSnap = await this.backend.queryAccessibility({
              ...(predicate.windowId ? { windowId: predicate.windowId } : {}),
            });
            const snapWin =
              (rawSnap.windowId ? rawSnap.windows.find((w) => w.id === rawSnap.windowId) : undefined) ??
              (rawSnap.windowId ? windows.find((w) => w.id === rawSnap.windowId) : undefined);
            if (
              rawSnap.sensitiveWindow ||
              this.isWindowBlocked(rawSnap.app, rawSnap.windowTitle ?? "") ||
              (snapWin ? this.isWindowBlocked(snapWin.appName, snapWin.title) : false)
            ) {
              return {
                ok: false,
                data: {
                  matched: false,
                  sensitiveWindow: true,
                  predicate,
                  attempts,
                  blockedWindow: {
                    ...(rawSnap.windowId ? { id: rawSnap.windowId } : {}),
                    ...(rawSnap.pid > 0 ? { pid: rawSnap.pid } : {}),
                    appName: rawSnap.app,
                    title: this.redact(rawSnap.windowTitle ?? snapWin?.title ?? "").text,
                  },
                },
                error: {
                  code: "sensitive_window_blocked",
                  message: `waitFor(ax_element) suppressed because window "${rawSnap.app}" is sensitive/blocked`,
                  retryable: false,
                },
              };
            }

            const prevCached =
              (rawSnap.tableId ? this.axSnapshotsByTableId.get(rawSnap.tableId) : undefined) ??
              this.lastAxSnapshot;
            const snap =
              rawSnap.unchanged &&
              rawSnap.elements.length === 0 &&
              prevCached &&
              prevCached.snapshot.tableId === rawSnap.tableId &&
              prevCached.snapshot.elements.length > 0
                ? { ...rawSnap, elements: prevCached.snapshot.elements }
                : rawSnap;

            const redacted = this.redactAxSnapshot(snap);
            const matches = filterAxElements(redacted, {
              ...(predicate.role ? { role: expandAxRoleFilter(predicate.role) } : {}),
              ...(predicate.name ? { query: predicate.name } : {}),
              ...(predicate.actionableOnly !== undefined ? { actionableOnly: predicate.actionableOnly } : {}),
            });
            if (matches.length > 0) {
              this.cacheAxSnapshot(redacted);
              const win = redacted.windows.find((w) => w.id === redacted.windowId);
              if (win) setReceiptWindow(toWindowSummary(win));
              return {
                ok: true,
                data: {
                  matched: true,
                  predicate,
                  attempts,
                  elapsedMs: Date.now() - startedAt,
                  elements: matches,
                  tableId: redacted.tableId,
                },
              };
            }
          } else if (predicate.kind === "text") {
            const windows = await this.backend.listWindows().catch(() => [] as WindowInfo[]);
            const visibleWindows = windows.filter((w) => w.visible && !w.minimized);
            const focusedWin = visibleWindows.find((w) => w.focused) ?? visibleWindows[0];
            const preTargetWin =
              (predicate.windowId ? windows.find((w) => w.id === predicate.windowId) : undefined) ?? focusedWin;
            if (preTargetWin && this.isWindowBlocked(preTargetWin.appName, preTargetWin.title)) {
              return {
                ok: false,
                data: {
                  matched: false,
                  sensitiveWindow: true,
                  predicate,
                  attempts,
                  blockedWindow: {
                    id: preTargetWin.id,
                    pid: preTargetWin.pid,
                    appName: preTargetWin.appName,
                    title: this.redact(preTargetWin.title).text,
                  },
                },
                error: {
                  code: "sensitive_window_blocked",
                  message: `waitFor(text) suppressed because window "${preTargetWin.appName}" is sensitive/blocked`,
                  retryable: false,
                },
              };
            }

            const rawSnap = await this.backend.queryAccessibility({
              ...(predicate.windowId ? { windowId: predicate.windowId } : {}),
            });
            const snapWin =
              (rawSnap.windowId ? rawSnap.windows.find((w) => w.id === rawSnap.windowId) : undefined) ??
              (rawSnap.windowId ? windows.find((w) => w.id === rawSnap.windowId) : undefined);
            if (
              rawSnap.sensitiveWindow ||
              this.isWindowBlocked(rawSnap.app, rawSnap.windowTitle ?? "") ||
              (snapWin ? this.isWindowBlocked(snapWin.appName, snapWin.title) : false)
            ) {
              return {
                ok: false,
                data: {
                  matched: false,
                  sensitiveWindow: true,
                  predicate,
                  attempts,
                  blockedWindow: {
                    ...(rawSnap.windowId ? { id: rawSnap.windowId } : {}),
                    ...(rawSnap.pid > 0 ? { pid: rawSnap.pid } : {}),
                    appName: rawSnap.app,
                    title: this.redact(rawSnap.windowTitle ?? snapWin?.title ?? "").text,
                  },
                },
                error: {
                  code: "sensitive_window_blocked",
                  message: `waitFor(text) suppressed because window "${rawSnap.app}" is sensitive/blocked`,
                  retryable: false,
                },
              };
            }

            const prevCached =
              (rawSnap.tableId ? this.axSnapshotsByTableId.get(rawSnap.tableId) : undefined) ??
              this.lastAxSnapshot;
            const snap =
              rawSnap.unchanged &&
              rawSnap.elements.length === 0 &&
              prevCached &&
              prevCached.snapshot.tableId === rawSnap.tableId &&
              prevCached.snapshot.elements.length > 0
                ? { ...rawSnap, elements: prevCached.snapshot.elements }
                : rawSnap;

            const redacted = this.redactAxSnapshot(snap);
            const needle = predicate.caseSensitive ? predicate.text : predicate.text.toLowerCase();
            const haystackParts: string[] = [];
            if (redacted.windowTitle) haystackParts.push(redacted.windowTitle);
            for (const el of redacted.elements) {
              if (isPasswordOrSecureElement(el)) continue;
              if (el.name) haystackParts.push(el.name);
              if (el.value) haystackParts.push(el.value);
              if (el.description) haystackParts.push(el.description);
            }
            const found = haystackParts.some((part) =>
              (predicate.caseSensitive ? part : part.toLowerCase()).includes(needle),
            );
            if (found) {
              this.cacheAxSnapshot(redacted);
              return {
                ok: true,
                data: {
                  matched: true,
                  predicate,
                  attempts,
                  elapsedMs: Date.now() - startedAt,
                },
              };
            }
          } else if (predicate.kind === "window") {
            const wins = await this.backend.listWindows();
            const match = wins.find((w) => {
              if (!w.visible || w.minimized) return false;
              if (predicate.pid !== undefined && w.pid !== predicate.pid) return false;
              if (predicate.focused !== undefined && w.focused !== predicate.focused) return false;
              if (predicate.title && !w.title.toLowerCase().includes(predicate.title.toLowerCase())) return false;
              if (predicate.appName && !w.appName.toLowerCase().includes(predicate.appName.toLowerCase())) return false;
              return true;
            });
            if (match) {
              const safeWin = { ...match, title: this.redact(match.title).text };
              setReceiptWindow(toWindowSummary(safeWin));
              return {
                ok: true,
                data: {
                  matched: true,
                  predicate,
                  attempts,
                  elapsedMs: Date.now() - startedAt,
                  window: safeWin,
                },
              };
            }
          } else if (predicate.kind === "window_title") {
            const wins = await this.backend.listWindows();
            const match = wins.find((w) => {
              if (predicate.windowId && w.id !== predicate.windowId) return false;
              if (!predicate.windowId && (!w.visible || w.minimized)) return false;
              return predicate.exact
                ? w.title === predicate.title
                : w.title.toLowerCase().includes(predicate.title.toLowerCase());
            });
            if (match) {
              const safeWin = { ...match, title: this.redact(match.title).text };
              setReceiptWindow(toWindowSummary(safeWin));
              return {
                ok: true,
                data: {
                  matched: true,
                  predicate,
                  attempts,
                  elapsedMs: Date.now() - startedAt,
                  window: safeWin,
                },
              };
            }
          } else if (predicate.kind === "screen_stable") {
            const obs = await this.backend.observeScreen({ format: "png", cursor: false });
            const rgba = ensureObservationRgba(obs);
            const nowMs = Date.now();
            const pushRes = stableRing!.push({
              rgba,
              displayId: obs.display.id,
              timestampMs: nowMs,
              nowMs,
            });
            stableFrameCount += 1;
            const settleMs = Math.max(0, predicate.settleMs ?? 500);
            const maxDiffRatio = Math.max(0, predicate.maxDiffRatio ?? 0.005);
            if (stableFrameCount === 1) {
              lastUnstableAt = nowMs;
            } else if (!pushRes.unchanged && pushRes.entry.changedFraction > maxDiffRatio) {
              lastUnstableAt = nowMs;
            }
            if (stableFrameCount >= 2 && nowMs - lastUnstableAt >= settleMs) {
              return {
                ok: true,
                data: {
                  matched: true,
                  predicate,
                  attempts,
                  elapsedMs: nowMs - startedAt,
                  stableForMs: nowMs - lastUnstableAt,
                },
              };
            }
          } else if (predicate.kind === "process_exit") {
            const proc = await this.backend.inspectProcess(predicate.pid);
            if (proc === null || proc.status === "exited" || proc.status === "zombie") {
              return {
                ok: true,
                data: {
                  matched: true,
                  predicate,
                  attempts,
                  elapsedMs: Date.now() - startedAt,
                  pid: predicate.pid,
                },
              };
            }
          }

          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return {
              ok: false,
              data: {
                matched: false,
                predicate,
                attempts,
                elapsedMs: Date.now() - startedAt,
              },
              error: {
                code: "timeout",
                message: `waitFor(${predicate.kind}) timed out after ${timeoutMs}ms`,
                retryable: true,
              },
            };
          }

          const sleepDur = Math.min(pollIntervalMs, remaining);
          const s0 = nowPerf();
          const slept = await sleepAbortable(sleepDur, activeSignal, () => this.isEmergencyStopped());
          addSettleMs(nowPerf() - s0 + (nowPerf() - checkStart) * 0);
          if (slept.stopped || this.isEmergencyStopped()) {
            return {
              ok: false,
              data: { matched: false, predicate, attempts },
              error: { code: "emergency_stopped", message: "Emergency stop triggered during waitFor", retryable: false },
            };
          }
          if (slept.aborted) {
            return {
              ok: false,
              data: { matched: false, predicate, attempts },
              error: { code: "aborted", message: "waitFor aborted", retryable: false },
            };
          }
        }
      },
    );
  }

  async batch(options: BatchOptions, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    const stepCount = Array.isArray(options?.steps) ? options.steps.length : 0;
    const maxSteps = ctx?.policy?.maxBatchSteps ?? this.maxBatchSteps;

    return this.runPipeline(
      {
        tool: "machine_batch",
        action: "batch",
        tier: "hid",
        mode: "write",
        args: { stepCount, stopOnError: options?.stopOnError, observeAfter: options?.observeAfter },
        policyCategory: "batch",
        skipSafetyGate: true,
      },
      ctx,
      undefined,
      async ({ addSettleMs, addCaptureMs, setReceiptTier, signal: pipelineSignal }) => {
        if (!Array.isArray(options?.steps) || options.steps.length === 0) {
          return {
            ok: false,
            data: {},
            error: {
              code: "invalid_batch",
              message: "batch requires at least one step",
              retryable: false,
            },
          };
        }

        if (options.steps.length > maxSteps) {
          return {
            ok: false,
            data: { stepCount: options.steps.length, maxBatchSteps: maxSteps },
            error: {
              code: "batch_limit_exceeded",
              message: `Batch step count ${options.steps.length} exceeds limit ${maxSteps}`,
              retryable: false,
            },
          };
        }

        const activeSignal = buildCombinedSignal(ctx?.signal, pipelineSignal);
        const stopOnError = options.stopOnError !== false;

        const isPlainObj = (v: unknown): v is Record<string, unknown> => {
          if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
          const p = Object.getPrototypeOf(v);
          return p === Object.prototype || p === null;
        };
        const nonGuiBatchTools = new Set([
          "observe",
          "machine_observe",
          "screenshot",
          "wait_for",
          "machine_wait_for",
          "focus_window",
          "manage_window",
          "clipboard_write",
        ]);
        const preApprovedByIndex = new Map<
          number,
          {
            decision: ApprovalDecision;
            action: string;
            approvalHash?: string;
            canonicalDigest: string;
            forcePromptMatched: boolean;
            consumed: boolean;
          }
        >();
        let preCheckWin: WindowInfo | null | undefined = undefined;
        let preCheckLiveSnap: AxSnapshot | null | undefined = undefined;

        type BatchCheckSpec = {
          tool: string;
          action: string;
          tier: MachineControlTier;
          args: Record<string, unknown>;
          safetyArgs?: Record<string, unknown>;
          targetWindow?: WindowInfo | null;
          targetElement?: AxElement | null;
          targetSnapshot?: AxSnapshot | null;
        };
        const batchInvalidArgs = (message: string): MachineToolResult => ({
          ok: false,
          data: {},
          error: {
            code: "invalid_arguments",
            message,
            retryable: false,
          },
        });
        const validateModifiersList = (rawMods: unknown, stepIndex: number): MachineToolResult | null => {
          if (rawMods === undefined) return null;
          if (!Array.isArray(rawMods)) {
            return batchInvalidArgs(`modifiers must be an array of strings in batch step ${stepIndex}`);
          }
          for (const m of rawMods) {
            if (typeof m !== "string" || !m.trim()) {
              return batchInvalidArgs(`modifiers entries must be non-empty strings in batch step ${stepIndex}`);
            }
            if (!normalizeModifierToken(m)) {
              return batchInvalidArgs(`Unknown or unsupported key modifier "${m}" in batch step ${stepIndex}`);
            }
          }
          return null;
        };
        const validateChordString = (rawChord: string, stepIndex: number): MachineToolResult | null => {
          const trimmed = rawChord.trim();
          if (trimmed.length > 1 && trimmed.includes("+")) {
            const parts = trimmed.split("+").map((p) => p.trim());
            if (parts.some((p) => !p)) {
              return batchInvalidArgs(`Invalid key chord "${rawChord}" in batch step ${stepIndex}`);
            }
            for (let pIdx = 0; pIdx < parts.length - 1; pIdx += 1) {
              if (!normalizeModifierToken(parts[pIdx]!)) {
                return batchInvalidArgs(`Unknown or unsupported key modifier "${parts[pIdx]}" in batch step ${stepIndex}`);
              }
            }
            const primary = parts[parts.length - 1]!;
            if (!isValidKeyToken(primary)) {
              return batchInvalidArgs(`Unknown or unsupported key "${primary}" in batch step ${stepIndex}`);
            }
            return null;
          }
          if (!isValidKeyToken(rawChord)) {
            return batchInvalidArgs(`Unknown or unsupported key "${rawChord}" in batch step ${stepIndex}`);
          }
          return null;
        };
        const preValidateBatchStepSemantics = (
          stepKindOrTool: string,
          stepArgs: Record<string, unknown>,
          stepIndex: number,
        ): MachineToolResult | null => {
          if (stepKindOrTool === "type_text") {
            if (typeof stepArgs["text"] !== "string") {
              return batchInvalidArgs(`type_text requires a string text in batch step ${stepIndex}`);
            }
            if (stepArgs["text"].length > MAX_TYPE_TEXT_CHARS) {
              return batchInvalidArgs(
                `type_text input length (${stepArgs["text"].length}) exceeds maximum length of ${MAX_TYPE_TEXT_CHARS} characters in batch step ${stepIndex}`,
              );
            }
            return null;
          }
          if (stepKindOrTool === "ax_type") {
            if (typeof stepArgs["text"] !== "string") {
              return batchInvalidArgs(`ax_type requires a string text in batch step ${stepIndex}`);
            }
            return null;
          }
          if (stepKindOrTool === "click") {
            return validateModifiersList(stepArgs["modifiers"], stepIndex);
          }
          if (stepKindOrTool === "press_key") {
            const modErr = validateModifiersList(stepArgs["modifiers"], stepIndex);
            if (modErr) return modErr;
            if (stepArgs["key"] !== undefined) {
              if (typeof stepArgs["key"] !== "string" || (stepArgs["key"] !== " " && !stepArgs["key"].trim())) {
                return batchInvalidArgs(`key must be a non-empty string in batch step ${stepIndex}`);
              }
              return validateChordString(stepArgs["key"], stepIndex);
            }
            if (stepArgs["keys"] !== undefined) {
              const keysArg = stepArgs["keys"];
              if (typeof keysArg === "string") {
                if (keysArg !== " " && !keysArg.trim()) {
                  return batchInvalidArgs(`keys must be non-empty in batch step ${stepIndex}`);
                }
                return validateChordString(keysArg, stepIndex);
              }
              if (Array.isArray(keysArg) && keysArg.length > 0) {
                const strs: string[] = [];
                for (const item of keysArg) {
                  if (typeof item !== "string" || (item !== " " && !item.trim())) {
                    return batchInvalidArgs(`keys array entries must be non-empty strings in batch step ${stepIndex}`);
                  }
                  strs.push(item === " " ? " " : item.trim());
                }
                if (strs.length === 1) {
                  return validateChordString(strs[0]!, stepIndex);
                }
                for (let kIdx = 0; kIdx < strs.length - 1; kIdx += 1) {
                  if (!normalizeModifierToken(strs[kIdx]!)) {
                    return batchInvalidArgs(`Unknown or unsupported key modifier "${strs[kIdx]}" in batch step ${stepIndex}`);
                  }
                }
                const primary = strs[strs.length - 1]!;
                if (!isValidKeyToken(primary)) {
                  return batchInvalidArgs(`Unknown or unsupported key "${primary}" in batch step ${stepIndex}`);
                }
                return null;
              }
              return batchInvalidArgs(`keys must be a string or non-empty array of strings in batch step ${stepIndex}`);
            }
            return batchInvalidArgs(`press_key requires key in batch step ${stepIndex}`);
          }
          if (stepKindOrTool === "hold_key" || stepKindOrTool === "release_key") {
            if (typeof stepArgs["key"] !== "string" || (stepArgs["key"] !== " " && !stepArgs["key"].trim())) {
              return batchInvalidArgs(`${stepKindOrTool} requires a non-empty key string in batch step ${stepIndex}`);
            }
            if (!isValidKeyToken(stepArgs["key"])) {
              return batchInvalidArgs(`Unknown or unsupported key "${stepArgs["key"]}" in batch step ${stepIndex}`);
            }
            return null;
          }
          if (stepKindOrTool === "clipboard_write") {
            const imageBase64 = stepArgs["imageBase64"] ?? stepArgs["base64"];
            const kindRaw = stepArgs["kind"] ?? (typeof imageBase64 === "string" ? "image" : "text");
            if (kindRaw === "text") {
              if (typeof stepArgs["text"] !== "string") {
                return batchInvalidArgs(`clipboard_write(text) requires a string text in batch step ${stepIndex}`);
              }
              const textBytes = Buffer.byteLength(stepArgs["text"], "utf8");
              if (textBytes > MAX_CLIPBOARD_BYTES) {
                return batchInvalidArgs(
                  `Clipboard text payload size (${textBytes} bytes) exceeds maximum limit of ${MAX_CLIPBOARD_BYTES} bytes in batch step ${stepIndex}`,
                );
              }
              return null;
            }
            if (kindRaw === "image") {
              if (typeof imageBase64 !== "string") {
                return batchInvalidArgs(`clipboard_write(image) requires imageBase64 string in batch step ${stepIndex}`);
              }
              const cleanedB64 = imageBase64.replace(/\s+/g, "");
              if (!cleanedB64 || cleanedB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedB64)) {
                return batchInvalidArgs(`Invalid base64 image payload in batch step ${stepIndex}`);
              }
              const decodedLen = Buffer.from(cleanedB64, "base64").length;
              if (decodedLen === 0) {
                return batchInvalidArgs(`Invalid empty base64 image payload in batch step ${stepIndex}`);
              }
              if (decodedLen > MAX_CLIPBOARD_BYTES) {
                return batchInvalidArgs(
                  `Clipboard image payload size (${decodedLen} bytes) exceeds maximum limit of ${MAX_CLIPBOARD_BYTES} bytes in batch step ${stepIndex}`,
                );
              }
              return null;
            }
            return batchInvalidArgs(`Invalid clipboard_write kind "${String(kindRaw)}" in batch step ${stepIndex}`);
          }
          if (stepKindOrTool === "wait_for" || stepKindOrTool === "machine_wait_for") {
            const predObj = isPlainObj(stepArgs["predicate"]) ? stepArgs["predicate"] : stepArgs;
            const predKind = typeof predObj["kind"] === "string" ? predObj["kind"].trim().toLowerCase() : "";
            if (
              predKind !== "ax_element" &&
              predKind !== "text" &&
              predKind !== "window" &&
              predKind !== "window_title" &&
              predKind !== "screen_stable" &&
              predKind !== "process_exit"
            ) {
              return batchInvalidArgs(`Invalid wait_for kind "${String(predObj["kind"])}" in batch step ${stepIndex}`);
            }
            return null;
          }
          if (stepKindOrTool === "focus_window") {
            if (stepArgs["op"] !== undefined) {
              const op = typeof stepArgs["op"] === "string" ? stepArgs["op"].trim().toLowerCase() : "";
              if (op !== "focus") {
                return batchInvalidArgs(
                  `focus_window cannot override op "${String(stepArgs["op"])}" in batch step ${stepIndex}`,
                );
              }
            }
            return null;
          }
          if (stepKindOrTool === "manage_window") {
            const op = typeof stepArgs["op"] === "string" ? stepArgs["op"].trim().toLowerCase() : "";
            if (op !== "focus" && op !== "move_resize" && op !== "state") {
              return batchInvalidArgs(`Invalid manage_window op "${String(stepArgs["op"])}" in batch step ${stepIndex}`);
            }
            if (op === "state") {
              const st = typeof stepArgs["state"] === "string" ? stepArgs["state"].trim().toLowerCase() : "";
              if (st !== "minimize" && st !== "maximize" && st !== "restore" && st !== "close") {
                return batchInvalidArgs(`Invalid window state "${String(stepArgs["state"])}" in batch step ${stepIndex}`);
              }
            }
            return null;
          }
          if (stepKindOrTool === "process_signal" && typeof stepArgs["signal"] === "string") {
            if (!normalizeProcessSignal(stepArgs["signal"])) {
              return batchInvalidArgs(`Invalid or unsupported process signal "${stepArgs["signal"]}" in batch step ${stepIndex}`);
            }
          }
          return null;
        };

        const preparedCheckSpecs: Array<BatchCheckSpec | null> = [];

        // Pass 1: Structural, policy, and semantic pre-validation across all steps before any prompt or execution
        for (let i = 0; i < options.steps.length; i += 1) {
          const rawStep = options.steps[i] as unknown;
          if (!isPlainObj(rawStep)) {
            return batchInvalidArgs(`Batch step ${i} must be an object`);
          }

          let checkSpec: BatchCheckSpec | null = null;

          if (!(typeof rawStep["tool"] === "string" && rawStep["tool"].trim()) && "action" in rawStep && rawStep["action"] !== undefined) {
            const rawAction = rawStep["action"];
            if (!isPlainObj(rawAction) || typeof rawAction["kind"] !== "string") {
              return batchInvalidArgs(`Batch step ${i} action must be an object with kind`);
            }
            const kind = rawAction["kind"].trim().toLowerCase();
            if (!kind || kind === "batch" || kind === "machine_batch") {
              return batchInvalidArgs(
                !kind ? `Batch step ${i} is missing action.kind` : `Nested "${kind}" is not allowed inside batch`,
              );
            }
            if (!BATCH_ACTION_KINDS.has(kind)) {
              return batchInvalidArgs(`Invalid action kind "${kind}" in batch step ${i}`);
            }
            if (ctx?.policy?.allowGui === false && kind !== "release_all") {
              return {
                ok: false,
                data: {},
                error: {
                  code: "policy_denied",
                  message: `GUI action ${kind} is disabled by policy.allowGui=false`,
                  retryable: false,
                },
              };
            }
            const semErr = preValidateBatchStepSemantics(kind, rawAction, i);
            if (semErr) return semErr;

            const isAx = kind === "ax_press" || kind === "ax_type" || kind === "ax_focus";
            const { action: _ignoredAction, ...rawActionRest } = rawAction;
            const baseActionArgs: Record<string, unknown> = { ...rawActionRest, kind };
            const rawActionArgs =
              kind === "press_key" ? this.normalizePressKeyActionArgs(baseActionArgs) : baseActionArgs;
            const sanitizedActionArgs =
              (kind === "type_text" || kind === "ax_type") && typeof rawAction["text"] === "string"
                ? { ...rawActionArgs, textLength: rawAction["text"].length, text: "[omitted]" }
                : rawActionArgs;
            checkSpec = {
              tool: `machine_${kind}`,
              action: kind,
              tier: isAx ? "ax" : "hid",
              args: sanitizedActionArgs,
              safetyArgs: rawActionArgs,
            };
          } else {
            const toolRaw = typeof rawStep["tool"] === "string" ? rawStep["tool"].trim() : "";
            const tool = toolRaw.toLowerCase();
            if (!tool) {
              return batchInvalidArgs(`Batch step ${i} missing tool name`);
            }
            if (tool === "batch" || tool === "machine_batch") {
              return batchInvalidArgs(`Nested "${toolRaw}" is not allowed inside batch`);
            }
            if (!BATCH_ACTION_KINDS.has(tool) && !nonGuiBatchTools.has(tool)) {
              return {
                ok: false,
                data: { tool: toolRaw },
                error: {
                  code: "unsupported_batch_tool",
                  message: `Unsupported tool "${toolRaw}" in batch step`,
                  retryable: false,
                },
              };
            }
            const rawStepObj = rawStep as Record<string, unknown>;
            if (rawStepObj["args"] !== undefined && !isPlainObj(rawStepObj["args"])) {
              return batchInvalidArgs(`Batch step ${i} args must be a plain object`);
            }
            if (rawStepObj["arguments"] !== undefined && !isPlainObj(rawStepObj["arguments"])) {
              return batchInvalidArgs(`Batch step ${i} arguments must be a plain object`);
            }
            const stepArgs = isPlainObj(rawStepObj["args"])
              ? rawStepObj["args"]
              : isPlainObj(rawStepObj["arguments"])
                ? rawStepObj["arguments"]
                : {};
            if (ctx?.policy?.allowGui === false && tool !== "release_all") {
              if (tool === "wait_for" || tool === "machine_wait_for") {
                const predObj = isPlainObj(stepArgs["predicate"]) ? stepArgs["predicate"] : stepArgs;
                const predKind = typeof predObj["kind"] === "string" ? predObj["kind"].trim().toLowerCase() : "";
                if (predKind !== "process_exit") {
                  return {
                    ok: false,
                    data: {},
                    error: {
                      code: "policy_denied",
                      message: `GUI wait_for(${predKind}) is disabled by policy.allowGui=false`,
                      retryable: false,
                    },
                  };
                }
              } else {
                return {
                  ok: false,
                  data: {},
                  error: {
                    code: "policy_denied",
                    message: `GUI action ${tool} is disabled by policy.allowGui=false`,
                    retryable: false,
                  },
                };
              }
            }
            const semErr = preValidateBatchStepSemantics(tool, stepArgs, i);
            if (semErr) return semErr;

            if (BATCH_ACTION_KINDS.has(tool)) {
              const isAx = tool === "ax_press" || tool === "ax_type" || tool === "ax_focus";
              const { action: _ignoredAction, ...stepArgsRest } = stepArgs;
              const baseActionArgs: Record<string, unknown> = { ...stepArgsRest, kind: tool };
              const rawActionArgs =
                tool === "press_key" ? this.normalizePressKeyActionArgs(baseActionArgs) : baseActionArgs;
              const sanitizedActionArgs =
                (tool === "type_text" || tool === "ax_type") && typeof stepArgs["text"] === "string"
                  ? { ...rawActionArgs, textLength: stepArgs["text"].length, text: "[omitted]" }
                  : rawActionArgs;
              checkSpec = {
                tool: `machine_${tool}`,
                action: tool,
                tier: isAx ? "ax" : "hid",
                args: sanitizedActionArgs,
                safetyArgs: rawActionArgs,
              };
            } else if (tool === "focus_window" || tool === "manage_window") {
              if (tool === "focus_window") {
                checkSpec = {
                  tool: "machine_manage_window",
                  action: "window_focus",
                  tier: "ax",
                  args: { ...stepArgs, op: "focus" },
                };
              } else {
                const normOp = typeof stepArgs["op"] === "string" ? stepArgs["op"].trim().toLowerCase() : "focus";
                const normState =
                  normOp === "state" && typeof stepArgs["state"] === "string"
                    ? stepArgs["state"].trim().toLowerCase()
                    : stepArgs["state"];
                checkSpec = {
                  tool: "machine_manage_window",
                  action: `window_${normOp}`,
                  tier: "ax",
                  args: {
                    ...stepArgs,
                    op: normOp,
                    ...(normOp === "state" ? { state: normState } : {}),
                  },
                };
              }
            } else if (tool === "clipboard_write") {
              const imageBase64 = stepArgs["imageBase64"] ?? stepArgs["base64"];
              const kind = stepArgs["kind"] ?? (typeof imageBase64 === "string" ? "image" : "text");
              checkSpec = {
                tool: "machine_clipboard_write",
                action: "clipboard_write",
                tier: "os",
                args: { kind: kind === "image" ? "image" : "text" },
              };
            }
          }
          preparedCheckSpecs.push(checkSpec);
        }

        // Pass 2: Safety evaluation & user pre-approval across all pre-validated steps
        for (let i = 0; i < preparedCheckSpecs.length; i += 1) {
          const checkSpec = preparedCheckSpecs[i];
          if (checkSpec && !this.safetyHooks?.evaluateAction) {
            if (preCheckWin === undefined) {
              preCheckWin = (await this.getBestFocusedWindow().catch(() => null)) ?? null;
            }
            let targetSnap: AxSnapshot | null = this.lastAxSnapshot?.snapshot ?? null;
            let targetEl: AxElement | null = null;
            if (checkSpec.tier === "ax" && (checkSpec.action === "ax_press" || checkSpec.action === "ax_type" || checkSpec.action === "ax_focus")) {
              const tId = typeof checkSpec.args["tableId"] === "string" ? checkSpec.args["tableId"] : undefined;
              const snapEntry = tId ? (this.axSnapshotsByTableId.get(tId) ?? null) : this.lastAxSnapshot;
              targetSnap = snapEntry?.snapshot ?? null;
              if (!targetSnap && preCheckLiveSnap === undefined) {
                const winBlocked = preCheckWin ? this.isWindowBlocked(preCheckWin.appName, preCheckWin.title) : false;
                if (!winBlocked) {
                  const rawLive = await this.backend.queryAccessibility({}).catch(() => null);
                  if (
                    rawLive &&
                    !rawLive.sensitiveWindow &&
                    !this.isWindowBlocked(rawLive.app, rawLive.windowTitle ?? "")
                  ) {
                    preCheckLiveSnap = this.redactAxSnapshot(rawLive);
                  } else {
                    preCheckLiveSnap = null;
                  }
                } else {
                  preCheckLiveSnap = null;
                }
              }
              if (!targetSnap && preCheckLiveSnap) {
                targetSnap = preCheckLiveSnap;
              }
              const refNum = typeof checkSpec.args["ref"] === "number" ? checkSpec.args["ref"] : undefined;
              if (targetSnap && refNum !== undefined) {
                targetEl = targetSnap.elements.find((e) => e.ref === refNum) ?? null;
              }
            }
            const gateCtx: MachineCallerContext = ctx ?? {
              callerType: "thread",
              callerId: "anonymous",
              authorize: async () => ({ approved: true }),
            };
            const evalRes = await this.safetyGate.evaluateAction({
              tool: checkSpec.tool,
              action: checkSpec.action,
              tier: checkSpec.tier,
              args: checkSpec.safetyArgs ?? checkSpec.args,
              ctx: gateCtx,
              targetWindow: preCheckWin,
              targetElement: targetEl,
              targetSnapshot: targetSnap,
              heldKeys: [...this.heldKeys],
            });
            if (evalRes.verdict === "deny") {
              return {
                ok: false,
                data: {},
                error: {
                  code: "safety_denied",
                  message: this.redactErrorMessage(evalRes.reason || "Batch step denied by safety gate"),
                  retryable: false,
                },
              };
            }
            const isBlockedAxWin =
              checkSpec.tier === "ax" &&
              (checkSpec.action === "ax_press" || checkSpec.action === "ax_type" || checkSpec.action === "ax_focus") &&
              preCheckWin &&
              this.isWindowBlocked(preCheckWin.appName, preCheckWin.title);
            if (evalRes.verdict === "confirm" && !isBlockedAxWin && ctx && (!ctx.preAuthorized || evalRes.forcePrompt)) {
              if (typeof ctx.authorize !== "function") {
                return {
                  ok: false,
                  data: {},
                  error: {
                    code: "authorization_required",
                    message: this.redactErrorMessage(evalRes.reason || "User authorization required"),
                    retryable: false,
                  },
                };
              }
              const decision = await ctx.authorize({
                action: checkSpec.action,
                toolName: checkSpec.tool,
                tier: checkSpec.tier,
                title: `${checkSpec.tool}: ${checkSpec.action}`,
                detail: evalRes.reason || `Authorize ${checkSpec.action}`,
                ...(evalRes.riskLevel ? { riskLevel: evalRes.riskLevel } : {}),
                ...(evalRes.reason ? { reason: evalRes.reason } : {}),
                args: checkSpec.args,
                ...(evalRes.approvalHash ? { approvalHash: evalRes.approvalHash } : {}),
                ...(evalRes.forcePrompt ? { forcePrompt: evalRes.forcePrompt } : {}),
                ...(ctx.turn !== undefined ? { turn: ctx.turn } : {}),
                ...(ctx.taintTags ? { taintTags: ctx.taintTags } : {}),
              });
              if (!decision.approved) {
                if ("queued" in decision && decision.queued === true) {
                  return {
                    ok: true,
                    data: {
                      queued: true,
                      authorizationId: decision.authorizationId,
                      ...(decision.reason ? { reason: decision.reason } : {}),
                    },
                    text: this.redact(decision.message).text,
                  };
                }
                const deniedCode = "blocked" in decision && decision.blocked ? "safety_denied" : "approval_denied";
                const deniedMsg = "reason" in decision && decision.reason ? decision.reason : "Action approval denied";
                return {
                  ok: false,
                  data: {},
                  error: {
                    code: deniedCode,
                    message: this.redactErrorMessage(deniedMsg),
                    retryable: false,
                  },
                };
              }
              preApprovedByIndex.set(i, {
                decision,
                action: checkSpec.action,
                ...(evalRes.approvalHash ? { approvalHash: evalRes.approvalHash } : {}),
                canonicalDigest: computeSafetyHash(checkSpec.action, checkSpec.args),
                forcePromptMatched: Boolean(evalRes.forcePrompt),
                consumed: false,
              });
            }
          }
        }

        const summarizeTier = (results: ReadonlyArray<{ result: MachineToolResult }>): MachineControlTier => {
          const rank: Record<MachineControlTier, number> = { os: 1, cdp: 2, ax: 3, hid: 4 };
          let best: MachineControlTier | null = null;
          for (const entry of results) {
            const t = entry.result.receipt?.tier;
            if (t && (!best || rank[t] > rank[best])) {
              best = t;
            }
          }
          return best ?? "os";
        };

        const stepResults: Array<{ index: number; result: MachineToolResult }> = [];
        let completedSteps = 0;

        for (let i = 0; i < options.steps.length; i += 1) {
          if (this.disposed) {
            setReceiptTier(summarizeTier(stepResults));
            await this.safeReleaseAll();
            return {
              ok: false,
              data: { completedSteps, totalSteps: options.steps.length, stepResults, stoppedAtIndex: i },
              error: { code: "service_disposed", message: "MachineControlService has been disposed", retryable: false },
            };
          }
          if (this.isEmergencyStopped()) {
            setReceiptTier(summarizeTier(stepResults));
            await this.safeReleaseAll();
            return {
              ok: false,
              data: { completedSteps, totalSteps: options.steps.length, stepResults, stoppedAtIndex: i },
              error: { code: "emergency_stopped", message: "Emergency stop active during batch", retryable: false },
            };
          }
          if (activeSignal?.aborted) {
            setReceiptTier(summarizeTier(stepResults));
            await this.safeReleaseAll();
            return {
              ok: false,
              data: { completedSteps, totalSteps: options.steps.length, stepResults, stoppedAtIndex: i },
              error: { code: "aborted", message: "Batch aborted", retryable: false },
            };
          }

          const step = options.steps[i]!;
          const preApproved = preApprovedByIndex.get(i);
          const stepExecCtx: MachineCallerContext | undefined =
            ctx && preApproved
              ? {
                  ...ctx,
                  authorize: async (req) => {
                    if (
                      !preApproved.consumed &&
                      req.action === preApproved.action &&
                      (!req.forcePrompt || preApproved.forcePromptMatched) &&
                      (preApproved.approvalHash || req.approvalHash
                        ? Boolean(
                            preApproved.approvalHash &&
                              req.approvalHash &&
                              preApproved.approvalHash === req.approvalHash,
                          )
                        : computeSafetyHash(req.action, req.args) === preApproved.canonicalDigest)
                    ) {
                      preApproved.consumed = true;
                      return preApproved.decision;
                    }
                    return ctx.authorize(req);
                  },
                }
              : ctx;
          const res = await this.executeBatchStep(step, stepExecCtx, activeSignal);
          if (res.ok && res.data?.["queued"] === true) {
            setReceiptTier(summarizeTier(stepResults));
            if (this.dragOrigin !== null || this.heldButtons.size > 0 || this.heldKeys.length > 0) {
              await this.safeReleaseAll();
            }
            return {
              ok: true,
              data: {
                queued: true,
                authorizationId: res.data["authorizationId"],
                ...(res.data["reason"] !== undefined ? { reason: res.data["reason"] } : {}),
                completedSteps,
                totalSteps: options.steps.length,
                stepResults,
                stoppedAtIndex: i,
              },
              ...(res.text !== undefined ? { text: res.text } : {}),
            };
          }
          stepResults.push({ index: i, result: res });
          if (res.ok) {
            completedSteps += 1;
          } else if (stopOnError) {
            setReceiptTier(summarizeTier(stepResults));
            if (this.dragOrigin !== null || this.heldButtons.size > 0 || this.heldKeys.length > 0) {
              await this.safeReleaseAll();
            }
            return {
              ok: false,
              data: {
                completedSteps,
                totalSteps: options.steps.length,
                stepResults,
                stoppedAtIndex: i,
                failedStepIndex: i,
              },
              error: res.error ?? {
                code: "batch_step_failed",
                message: `Batch step ${i} failed`,
                retryable: false,
              },
            };
          }

          if (step.waitAfterMs && step.waitAfterMs > 0) {
            const s0 = nowPerf();
            const slept = await sleepAbortable(
              Math.min(10_000, step.waitAfterMs),
              activeSignal,
              () => this.isEmergencyStopped(),
            );
            addSettleMs(nowPerf() - s0);
            if (slept.stopped || this.isEmergencyStopped() || slept.aborted) {
              setReceiptTier(summarizeTier(stepResults));
              const isEstop = slept.stopped || this.isEmergencyStopped();
              await this.safeReleaseAll();
              return {
                ok: false,
                data: {
                  completedSteps,
                  totalSteps: options.steps.length,
                  stepResults,
                  stoppedAtIndex: i,
                },
                error: {
                  code: isEstop ? "emergency_stopped" : "aborted",
                  message: isEstop ? "Emergency stop active" : "Batch aborted during waitAfterMs",
                  retryable: false,
                },
              };
            }
          }
        }

        let images: EncodedImage[] | undefined;
        let observation: Record<string, unknown> | undefined;
        if (options.observeAfter) {
          const c0 = nowPerf();
          const obsRes = await this.observeInternal(
            { includeScreenshot: true },
            ctx,
            { skipLease: true, ...(activeSignal ? { signal: activeSignal } : {}) },
          );
          addCaptureMs(nowPerf() - c0);
          if (obsRes.ok) {
            images = obsRes.images;
            observation = obsRes.data;
          }
        }

        setReceiptTier(summarizeTier(stepResults));
        const anyFailed = stepResults.some((s) => !s.result.ok);
        return {
          ok: !anyFailed || !stopOnError,
          data: {
            completedSteps,
            totalSteps: options.steps.length,
            failedSteps: stepResults.filter((s) => !s.result.ok).length,
            stepResults,
            ...(observation ? { observation } : {}),
          },
          ...(images ? { images } : {}),
        };
      },
    );
  }

  private normalizePressKeyActionArgs(raw: Record<string, unknown>): Record<string, unknown> {
    const mods: string[] = [];
    const addMod = (m: string) => {
      const canon = normalizeModifierToken(m);
      if (canon && !mods.includes(canon)) mods.push(canon);
    };
    if (Array.isArray(raw["modifiers"])) {
      for (const m of raw["modifiers"]) {
        if (typeof m === "string") addMod(m);
      }
    }
    let primaryKey: string | undefined;
    const keyArg = raw["key"];
    const keysArg = raw["keys"];
    if (typeof keyArg === "string") {
      if (keyArg === " ") {
        primaryKey = " ";
      } else {
        const trimmed = keyArg.trim();
        if (trimmed.length > 1 && trimmed.includes("+")) {
          const parts = trimmed.split("+").map((p) => p.trim());
          for (let i = 0; i < parts.length - 1; i += 1) addMod(parts[i]!);
          primaryKey = parts[parts.length - 1];
        } else {
          primaryKey = trimmed;
        }
      }
    } else if (typeof keysArg === "string") {
      if (keysArg === " ") {
        primaryKey = " ";
      } else {
        const trimmed = keysArg.trim();
        if (trimmed.length > 1 && trimmed.includes("+")) {
          const parts = trimmed.split("+").map((p) => p.trim());
          for (let i = 0; i < parts.length - 1; i += 1) addMod(parts[i]!);
          primaryKey = parts[parts.length - 1];
        } else {
          primaryKey = trimmed;
        }
      }
    } else if (Array.isArray(keysArg) && keysArg.length > 0) {
      const strs = keysArg
        .filter((item): item is string => typeof item === "string")
        .map((item) => (item === " " ? " " : item.trim()));
      if (strs.length === 1 && strs[0]!.length > 1 && strs[0]!.includes("+")) {
        const parts = strs[0]!.split("+").map((p) => p.trim());
        for (let i = 0; i < parts.length - 1; i += 1) addMod(parts[i]!);
        primaryKey = parts[parts.length - 1];
      } else if (strs.length > 0) {
        for (let i = 0; i < strs.length - 1; i += 1) addMod(strs[i]!);
        primaryKey = strs[strs.length - 1];
      }
    }
    const { keys: _ignoredKeys, ...rest } = raw;
    return {
      ...rest,
      ...(primaryKey !== undefined ? { key: primaryKey } : {}),
      ...(mods.length > 0 ? { modifiers: mods } : {}),
    };
  }

  private async executeBatchStep(
    step: BatchStep,
    ctx?: MachineCallerContext,
    signal?: AbortSignal,
  ): Promise<MachineToolResult> {
    const stepCtx: StepExecutionContext = { skipLease: true, ...(signal ? { signal } : {}) };
    if ("action" in step) {
      const { action: _ignoredAction, ...actionRest } = step.action as unknown as Record<string, unknown>;
      const kind = step.action.kind.trim().toLowerCase();
      const baseAction: Record<string, unknown> = { ...actionRest, kind };
      const normAction = (
        kind === "press_key" ? this.normalizePressKeyActionArgs(baseAction) : baseAction
      ) as unknown as GuiAction;
      return this.executeGuiActionInternal(normAction, {}, ctx, stepCtx);
    }

    const tool = step.tool.trim().toLowerCase();
    const stepRec = step as unknown as Record<string, unknown>;
    const args = (
      stepRec["args"] && typeof stepRec["args"] === "object" && !Array.isArray(stepRec["args"])
        ? stepRec["args"]
        : stepRec["arguments"] && typeof stepRec["arguments"] === "object" && !Array.isArray(stepRec["arguments"])
          ? stepRec["arguments"]
          : {}
    ) as Record<string, unknown>;

    if (BATCH_ACTION_KINDS.has(tool)) {
      const { action: _ignoredAction, ...argsRest } = args as Record<string, unknown>;
      const baseAction: Record<string, unknown> = { ...argsRest, kind: tool };
      const normAction = (
        tool === "press_key" ? this.normalizePressKeyActionArgs(baseAction) : baseAction
      ) as unknown as GuiAction;
      return this.executeGuiActionInternal(normAction, {}, ctx, stepCtx);
    }
    if (tool === "observe" || tool === "machine_observe" || tool === "screenshot") {
      return this.observeInternal(args as ObserveOptions, ctx, stepCtx);
    }
    if (tool === "wait_for" || tool === "machine_wait_for") {
      const pred = (args.predicate ?? args) as WaitForPredicate;
      return this.waitForInternal(
        pred,
        {
          timeoutMs: args.timeoutMs as number | undefined,
          pollIntervalMs: args.pollIntervalMs as number | undefined,
        },
        ctx,
        stepCtx,
      );
    }
    if (tool === "focus_window") {
      return this.manageWindowInner({ ...args, op: "focus" } as WindowCommand, ctx, stepCtx);
    }
    if (tool === "manage_window") {
      return this.manageWindowInner(args as unknown as WindowCommand, ctx, stepCtx);
    }
    if (tool === "clipboard_write") {
      const rawArgs = args as Record<string, unknown>;
      const imageBase64 = rawArgs["imageBase64"] ?? rawArgs["base64"];
      const kindRaw = rawArgs["kind"] ?? (typeof imageBase64 === "string" ? "image" : "text");
      const clipInput =
        kindRaw === "image"
          ? ({
              ...rawArgs,
              kind: "image",
              imageBase64,
            } as ClipboardWriteInput)
          : ({
              ...rawArgs,
              kind: kindRaw,
            } as ClipboardWriteInput);
      return this.clipboardWriteInternal(clipInput, ctx, stepCtx);
    }

    return {
      ok: false,
      data: { tool },
      error: {
        code: "unsupported_batch_tool",
        message: `Unsupported tool "${tool}" in batch step`,
        retryable: false,
      },
    };
  }

  private async manageWindowInner(
    cmd: WindowCommand,
    ctx: MachineCallerContext | undefined,
    stepCtx: StepExecutionContext,
  ): Promise<MachineToolResult> {
    const normCmd = this.normalizeWindowCommand(cmd);
    return this.runPipeline(
      {
        tool: "machine_manage_window",
        action: `window_${normCmd.op}`,
        tier: "ax",
        mode: "write",
        args: { ...normCmd },
        policyCategory: "gui",
        skipLease: stepCtx.skipLease,
      },
      ctx,
      stepCtx,
      async ({ setReceiptWindow }) => {
        let res: WindowInfo | { ok: boolean };
        try {
          res = await this.backend.manageWindow(normCmd);
        } finally {
          this.lastAxSnapshotDirtyAfterMutation = true;
        }
        if ("id" in res) {
          const safeWin: WindowInfo = { ...res, title: this.redact(res.title).text };
          setReceiptWindow(toWindowSummary(safeWin));
          return { ok: true, data: { window: safeWin } };
        }
        return res.ok
          ? { ok: true, data: { ok: true } }
          : { ok: false, data: {}, error: { code: "window_not_found", message: "Window not found" } };
      },
    );
  }

  // ===================================================================================================================
  // F9: OS-Level Process, System, Env & Delegate Operations (Terminal, FS, Browser)
  // ===================================================================================================================

  async listProcesses(filter?: ProcessFilter, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_process_list",
        action: "process_list",
        tier: "os",
        mode: "read",
        args: filter ? { ...filter } : {},
        policyCategory: "process_read",
      },
      ctx,
      undefined,
      async () => {
        const raw = await this.backend.listProcesses(filter);
        const processes = raw.map((p) => ({
          ...p,
          command: this.redact(p.command).text,
        }));
        return {
          ok: true,
          data: { processes },
        };
      },
    );
  }

  async inspectProcess(pid: number, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_process_inspect",
        action: "process_inspect",
        tier: "os",
        mode: "read",
        args: { pid },
        policyCategory: "process_read",
      },
      ctx,
      undefined,
      async () => {
        const proc = await this.backend.inspectProcess(pid);
        if (!proc) {
          return {
            ok: false,
            data: { pid },
            error: {
              code: "process_not_found",
              message: `Process pid=${pid} not found`,
              retryable: false,
            },
          };
        }
        const safeProc: ProcessInfo = {
          ...proc,
          command: this.redact(proc.command).text,
        };
        return {
          ok: true,
          data: { process: safeProc },
        };
      },
    );
  }

  async signalProcess(pid: number, signal: string, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    const normSig = normalizeProcessSignal(signal);
    const effectiveSig = normSig ?? signal;
    return this.runPipeline(
      {
        tool: "machine_process_signal",
        action: "process_signal",
        tier: "os",
        mode: "write",
        args: { pid, signal: effectiveSig },
        policyCategory: "process_signal",
        validateArgs: () => {
          if (!normSig) {
            return {
              ok: false,
              data: { pid, signal },
              error: {
                code: "invalid_arguments",
                message: `Invalid or unsupported process signal "${signal}"`,
                retryable: false,
              },
            };
          }
          return null;
        },
        preflightBeforeConfirm: async () => {
          const proc = await this.backend.inspectProcess(pid);
          if (!proc) {
            return {
              ok: false,
              data: { pid, signal: effectiveSig },
              error: {
                code: "process_not_found",
                message: `Process pid=${pid} not found (ESRCH)`,
                retryable: false,
              },
            };
          }
          return null;
        },
      },
      ctx,
      undefined,
      async () => {
        const res = await this.backend.signalProcess(pid, effectiveSig);
        if (!res.ok) {
          return {
            ok: false,
            data: { pid, signal: effectiveSig },
            error: {
              code: res.error || "process_signal_failed",
              message: res.error || `Failed to signal pid=${pid} with ${effectiveSig}`,
              retryable: false,
            },
          };
        }
        return {
          ok: true,
          data: { pid, signal: effectiveSig, ok: true },
        };
      },
    );
  }

  async getSystemInfo(ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_system_info",
        action: "system_info",
        tier: "os",
        mode: "read",
        policyCategory: "system_read",
      },
      ctx,
      undefined,
      async () => {
        const system: SystemInfo = await this.backend.getSystemInfo();
        return {
          ok: true,
          data: { system },
        };
      },
    );
  }

  async getEnvInfo(filter?: string, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "machine_env_info",
        action: "env_info",
        tier: "os",
        mode: "read",
        args: filter ? { filter } : {},
        policyCategory: "system_read",
      },
      ctx,
      undefined,
      async () => {
        let info: EnvInfo;
        if (typeof this.backend.getEnvInfo === "function") {
          info = await this.backend.getEnvInfo(filter);
        } else {
          const all: Record<string, string> = {};
          const f = filter?.toLowerCase();
          for (const [k, v] of Object.entries(process.env)) {
            if (v === undefined) continue;
            if (!f || k.toLowerCase().includes(f)) all[k] = v;
          }
          info = {
            platform: process.platform,
            shell: process.env.SHELL ?? "",
            cwd: process.cwd(),
            homeDir: process.env.HOME ?? "",
            tempDir: process.env.TMPDIR ?? "/tmp",
            nodeVersion: process.version,
            display: process.env.DISPLAY ?? null,
            waylandDisplay: process.env.WAYLAND_DISPLAY ?? null,
            sessionType: process.env.XDG_SESSION_TYPE ?? null,
            desktop: process.env.XDG_CURRENT_DESKTOP ?? null,
            variables: all,
          };
        }

        const redactedVars: Record<string, string> = {};
        for (const [k, v] of Object.entries(info.variables)) {
          if (/secret|token|password|passwd|api[_-]?key|private[_-]?key|credential/i.test(k)) {
            redactedVars[k] = "[REDACTED]";
          } else {
            redactedVars[k] = this.redact(v).text;
          }
        }
        return {
          ok: true,
          data: {
            env: {
              ...info,
              variables: redactedVars,
            },
          },
        };
      },
    );
  }

  // -------------------------------------------------------------------------------------------------------------------
  // TerminalOsDelegate
  // -------------------------------------------------------------------------------------------------------------------

  async terminalExec(input: TerminalExecInput, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    const displayEnv = input.env !== undefined ? this.redactEnvForApproval(input.env) : undefined;
    return this.runPipeline(
      {
        tool: "terminal_exec",
        action: "terminal_exec",
        tier: "os",
        mode: "write",
        args: {
          command: input.command,
          cwd: input.cwd,
          timeoutMs: input.timeoutMs,
          ...(displayEnv !== undefined ? { env: displayEnv } : {}),
        },
        safetyArgs: {
          command: input.command,
          cwd: input.cwd,
          timeoutMs: input.timeoutMs,
          ...(input.env !== undefined ? { env: input.env } : {}),
        },
        policyCategory: "shell",
      },
      ctx,
      undefined,
      async ({ signal: pipelineSignal }) => {
        if (!this.terminal) {
          return {
            ok: false,
            data: {},
            error: {
              code: "delegate_unavailable",
              message: "Terminal delegate is not configured",
              retryable: false,
            },
          };
        }
        const effectiveExecSignal = buildCombinedSignal(input.signal, buildCombinedSignal(ctx?.signal, pipelineSignal));
        const raw = await this.terminal.exec({
          ...input,
          ...(input.cwd === undefined && ctx?.cwd ? { cwd: ctx.cwd } : {}),
          ...(effectiveExecSignal ? { signal: effectiveExecSignal } : {}),
          ...(input.maxOutputChars === undefined && ctx?.policy?.maxOutputChars
            ? { maxOutputChars: ctx.policy.maxOutputChars }
            : {}),
        });
        const stdout = this.truncateOutput(this.redact(raw.stdout).text, ctx?.policy).text;
        const stderr = this.truncateOutput(this.redact(raw.stderr).text, ctx?.policy).text;
        const combined = this.truncateOutput(this.redact(raw.combined).text, ctx?.policy).text;
        return {
          ok: raw.ok,
          data: {
            ...raw,
            stdout,
            stderr,
            combined,
          },
          text: combined,
          ...(!raw.ok
            ? {
                error: {
                  code: raw.timedOut ? "timeout" : "terminal_exec_failed",
                  message: raw.timedOut ? `Command timed out after ${raw.durationMs}ms` : `Command exited with code ${raw.exitCode}`,
                  retryable: raw.timedOut,
                },
              }
            : {}),
        };
      },
    );
  }

  async terminalStartSession(input: TerminalStartInput, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    const displayEnv = input.env !== undefined ? this.redactEnvForApproval(input.env) : undefined;
    return this.runPipeline(
      {
        tool: "terminal_session",
        action: "terminal_start_session",
        tier: "os",
        mode: "write",
        args: {
          command: input.command,
          cwd: input.cwd,
          pty: input.pty,
          ...(displayEnv !== undefined ? { env: displayEnv } : {}),
        },
        safetyArgs: {
          command: input.command,
          cwd: input.cwd,
          pty: input.pty,
          ...(input.env !== undefined ? { env: input.env } : {}),
        },
        policyCategory: "shell",
      },
      ctx,
      undefined,
      async () => {
        if (!this.terminal) {
          return {
            ok: false,
            data: {},
            error: { code: "delegate_unavailable", message: "Terminal delegate is not configured", retryable: false },
          };
        }
        const res = await this.terminal.startSession({
          ...input,
          ...(input.cwd === undefined && ctx?.cwd ? { cwd: ctx.cwd } : {}),
        });
        const initialOutput = this.redact(res.initialOutput).text;
        return {
          ok: true,
          data: { summary: res.summary, initialOutput },
          text: initialOutput,
        };
      },
    );
  }

  async terminalWriteSession(
    id: string,
    input: string,
    opts?: { waitMs?: number; appendNewline?: boolean },
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "terminal_session",
        action: "terminal_write_session",
        tier: "os",
        mode: "write",
        args: { id, inputLength: input.length, ...(opts ?? {}) },
        safetyArgs: { id, input, inputLength: input.length, ...(opts ?? {}) },
        policyCategory: "shell",
      },
      ctx,
      undefined,
      async () => {
        if (!this.terminal) {
          return {
            ok: false,
            data: {},
            error: { code: "delegate_unavailable", message: "Terminal delegate is not configured", retryable: false },
          };
        }
        const res = await this.terminal.writeSession(id, input, opts);
        const output = this.redact(res.output).text;
        return {
          ok: true,
          data: { summary: res.summary, output },
          text: output,
        };
      },
    );
  }

  async terminalReadSession(
    id: string,
    opts?: { tailChars?: number; waitMs?: number },
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "terminal_session",
        action: "terminal_read_session",
        tier: "os",
        mode: "read",
        args: { id, ...(opts ?? {}) },
        policyCategory: "shell",
      },
      ctx,
      undefined,
      async () => {
        if (!this.terminal) {
          return {
            ok: false,
            data: {},
            error: { code: "delegate_unavailable", message: "Terminal delegate is not configured", retryable: false },
          };
        }
        const res = await this.terminal.readSession(id, opts);
        const output = this.redact(res.output).text;
        return {
          ok: true,
          data: { summary: res.summary, output },
          text: output,
        };
      },
    );
  }

  async terminalSignalSession(
    id: string,
    sig?: "SIGINT" | "SIGTERM" | "SIGKILL",
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "terminal_session",
        action: "terminal_signal_session",
        tier: "os",
        mode: "write",
        args: { id, sig },
        policyCategory: "shell",
      },
      ctx,
      undefined,
      async () => {
        if (!this.terminal) {
          return {
            ok: false,
            data: {},
            error: { code: "delegate_unavailable", message: "Terminal delegate is not configured", retryable: false },
          };
        }
        const summary = this.terminal.signalSession(id, sig);
        return {
          ok: true,
          data: { summary },
        };
      },
    );
  }

  async terminalKillSession(id: string, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "terminal_session",
        action: "terminal_kill_session",
        tier: "os",
        mode: "write",
        args: { id },
        policyCategory: "shell",
      },
      ctx,
      undefined,
      async () => {
        if (!this.terminal) {
          return {
            ok: false,
            data: {},
            error: { code: "delegate_unavailable", message: "Terminal delegate is not configured", retryable: false },
          };
        }
        const summary = this.terminal.killSession(id);
        return {
          ok: true,
          data: { summary },
        };
      },
    );
  }

  async terminalListSessions(ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.runPipeline(
      {
        tool: "terminal_session",
        action: "terminal_list_sessions",
        tier: "os",
        mode: "read",
        policyCategory: "shell",
      },
      ctx,
      undefined,
      async () => {
        if (!this.terminal) {
          return {
            ok: false,
            data: {},
            error: { code: "delegate_unavailable", message: "Terminal delegate is not configured", retryable: false },
          };
        }
        const sessions = this.terminal.listSessions();
        return {
          ok: true,
          data: { sessions },
        };
      },
    );
  }

  // -------------------------------------------------------------------------------------------------------------------
  // FsOsDelegate
  // -------------------------------------------------------------------------------------------------------------------

  async fsOp(req: FsOpRequest, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    const isRead = READ_ONLY_FS_ACTIONS.has(req.action);
    return this.runPipeline(
      {
        tool: "fs_ops",
        action: `fs_${req.action}`,
        tier: "os",
        mode: isRead ? "read" : "write",
        args: { ...req, ...(req.content !== undefined ? { contentLength: req.content.length, content: "[omitted]" } : {}) },
        safetyArgs: { ...req },
        policyCategory: isRead ? "fs_read" : "fs_write",
      },
      ctx,
      undefined,
      async () => {
        if (!this.fs) {
          return {
            ok: false,
            data: {},
            error: { code: "delegate_unavailable", message: "Filesystem delegate is not configured", retryable: false },
          };
        }
        const res = await this.fs.execute(req, ctx);
        const safeText = this.redact(res.text).text;
        const safeData = res.data ? (this.redactUnknown(res.data) as Record<string, unknown>) : {};
        const propagatedErrorCode =
          typeof safeData["errorCode"] === "string" && safeData["errorCode"].trim()
            ? safeData["errorCode"].trim()
            : "fs_op_failed";
        return {
          ok: res.ok,
          data: {
            ...safeData,
            action: req.action,
          },
          text: safeText,
          ...(!res.ok
            ? {
                error: {
                  code: propagatedErrorCode,
                  message: safeText || `Filesystem action ${req.action} failed`,
                  retryable: false,
                },
              }
            : {}),
        };
      },
    );
  }

  // -------------------------------------------------------------------------------------------------------------------
  // BrowserOsDelegate
  // -------------------------------------------------------------------------------------------------------------------

  async browserAction(req: BrowserActionRequest, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    const isRead = req.op === "available" || req.op === "snapshot" || req.op === "screenshot";
    const sanitizedArgs: Record<string, unknown> =
      req.op === "type"
        ? { ...req, textLength: req.text.length, text: "[omitted]" }
        : { ...req };
    return this.runPipeline(
      {
        tool: `browser_${req.op}`,
        action: `browser_${req.op}`,
        tier: "cdp",
        mode: isRead ? "read" : "write",
        args: sanitizedArgs,
        safetyArgs: { ...req },
        policyCategory: isRead ? "cdp_read" : "cdp",
      },
      ctx,
      undefined,
      async () => {
        if (!this.browser) {
          return {
            ok: false,
            data: {},
            error: { code: "delegate_unavailable", message: "Browser delegate is not configured", retryable: false },
          };
        }
        if (req.op === "available") {
          const r = await this.browser.available();
          return { ok: r.ok, data: { ...r } };
        }
        if (req.op === "open") {
          const r = await this.browser.open(req.url);
          const snapshot = this.redact(r.snapshot).text;
          const title = this.redact(r.title).text;
          return { ok: true, data: { url: r.url, title, snapshot }, text: snapshot };
        }
        if (req.op === "snapshot") {
          const r = await this.browser.snapshot();
          const snapshot = this.redact(r.snapshot).text;
          const title = this.redact(r.title).text;
          return { ok: true, data: { url: r.url, title, snapshot }, text: snapshot };
        }
        if (req.op === "click") {
          const r = await this.browser.click(req.selector);
          const detail = this.redact(r.detail).text;
          return { ok: r.ok, data: { detail }, text: detail };
        }
        if (req.op === "type") {
          const r = await this.browser.type(req.selector, req.text, req.submit);
          const detail = this.redact(r.detail).text;
          return { ok: r.ok, data: { detail }, text: detail };
        }
        if (req.op === "evaluate") {
          const r = await this.browser.evaluate(req.expression);
          const value = this.redact(r.value).text;
          return { ok: r.ok, data: { value }, text: value };
        }
        if (req.op === "screenshot") {
          const r = await this.browser.screenshot();
          const detail = this.redact(r.detail).text;
          return { ok: r.ok, data: { ...(r.path ? { path: r.path } : {}), detail }, text: detail };
        }
        return {
          ok: false,
          data: {},
          error: { code: "unsupported_browser_op", message: "Unsupported browser op", retryable: false },
        };
      },
    );
  }

  async browserAvailable(ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.browserAction({ op: "available" }, ctx);
  }

  async browserOpen(url: string, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.browserAction({ op: "open", url }, ctx);
  }

  async browserSnapshot(ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.browserAction({ op: "snapshot" }, ctx);
  }

  async browserClick(selector: string, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.browserAction({ op: "click", selector }, ctx);
  }

  async browserType(
    selector: string,
    text: string,
    submit?: boolean,
    ctx?: MachineCallerContext,
  ): Promise<MachineToolResult> {
    return this.browserAction({ op: "type", selector, text, ...(submit !== undefined ? { submit } : {}) }, ctx);
  }

  async browserEvaluate(expression: string, ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.browserAction({ op: "evaluate", expression }, ctx);
  }

  async browserScreenshot(ctx?: MachineCallerContext): Promise<MachineToolResult> {
    return this.browserAction({ op: "screenshot" }, ctx);
  }
}

export type { MachineRiskLevel };
