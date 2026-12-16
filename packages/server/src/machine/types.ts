export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export type CoordSpace = "norm1000" | "frame" | "global" | "display";

export interface DisplayInfo {
  id: string;
  name?: string;
  primary: boolean;
  /** Global logical point bounds for this display. */
  bounds: Rect;
  /** Usable logical point work area excluding docks/taskbars. */
  workArea?: Rect;
  /** DPI or Retina scale factor (e.g. 1, 1.25, 1.5, 2). */
  scaleFactor: number;
  /** Physical pixel width of the display framebuffer. */
  width: number;
  /** Physical pixel height of the display framebuffer. */
  height: number;
  dpi?: number;
}

export interface WindowInfo {
  id: string;
  title: string;
  appName: string;
  pid: number;
  startTime?: number;
  bounds: Rect;
  displayId?: string;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  visible: boolean;
  monitorIndex?: number;
}

export interface WindowSummary {
  id: string;
  title: string;
  appName: string;
  pid: number;
  startTime?: number;
  bounds?: Rect;
}

export interface ProcessBind {
  pid: number;
  startTime: number;
  windowId?: string;
  appName?: string;
}

export type ImageMimeType = "image/png" | "image/jpeg";

export interface EncodedImage {
  mimeType: ImageMimeType;
  base64: string;
  width: number;
  height: number;
  displayId?: string;
}

export interface ObserveScreenOptions {
  displayId?: string;
  region?: Rect;
  coordSpace?: CoordSpace;
  format?: "png" | "jpeg" | "raw";
  maxWidth?: number;
  quality?: number;
  diffAgainstPrev?: boolean;
  som?: boolean;
  includeImage?: boolean;
  cursor?: boolean;
}

export interface ScreenObservation {
  buffer: Buffer;
  mimeType: ImageMimeType | "application/octet-stream";
  width: number;
  height: number;
  display: DisplayInfo;
  displays: DisplayInfo[];
  scale: number;
  capturedAt: number;
  seq: number;
  changedRect?: Rect;
  unchanged?: boolean;
  rawRgba?: Uint8Array;
  rawWidth?: number;
  rawHeight?: number;
  regionPt?: Rect;
  hash?: string;
}

export type AxActionKind =
  | "press"
  | "type"
  | "focus"
  | "select"
  | "toggle"
  | "expand"
  | "scroll"
  | "set_value";

export interface AxElement {
  ref: number;
  nodeId?: string;
  parentId?: string;
  role: string;
  roleCode?: number;
  name: string;
  value?: string;
  description?: string;
  bounds: Rect;
  center?: Point;
  enabled: boolean;
  focused: boolean;
  visible?: boolean;
  actionable: boolean;
  isPassword?: boolean;
  sensitive?: boolean;
  actions?: AxActionKind[];
  childrenCount?: number;
  states?: string[];
}

export interface AxElementSummary {
  ref: number;
  role: string;
  name: string;
  bounds?: Rect;
}

export interface AxQueryOptions {
  windowId?: string;
  pid?: number;
  role?: string;
  name?: string;
  actionableOnly?: boolean;
  maxElements?: number;
  prevTableId?: string;
  prevHash?: string;
  includeStatic?: boolean;
  clipToFrame?: Rect;
}

export interface AxSnapshot {
  app: string;
  pid: number;
  startTime: number;
  windowId?: string;
  windowTitle?: string;
  tableId: string;
  seq: number;
  hash: string;
  unchanged: boolean;
  elements: AxElement[];
  windows: WindowInfo[];
  suppressedSensitiveCount: number;
  sensitiveWindow?: boolean;
  truncated?: boolean;
  totalBeforeCap?: number;
  textTable?: string;
}

export type MouseButton = "left" | "right" | "middle";

export type GuiAction =
  | { kind: "move"; x: number; y: number; coordSpace?: CoordSpace; displayId?: string }
  | {
      kind: "click";
      x?: number;
      y?: number;
      coordSpace?: CoordSpace;
      displayId?: string;
      button?: MouseButton;
      count?: 1 | 2 | 3;
      modifiers?: string[];
    }
  | { kind: "double_click"; x?: number; y?: number; coordSpace?: CoordSpace; displayId?: string; button?: MouseButton }
  | {
      kind: "drag";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      coordSpace?: CoordSpace;
      displayId?: string;
      button?: MouseButton;
      durationMs?: number;
      steps?: number;
    }
  | {
      kind: "scroll";
      x?: number;
      y?: number;
      coordSpace?: CoordSpace;
      displayId?: string;
      dx?: number;
      dy?: number;
      clicks?: number;
    }
  | { kind: "hold_mouse"; x?: number; y?: number; coordSpace?: CoordSpace; displayId?: string; button?: MouseButton }
  | { kind: "release_mouse"; x?: number; y?: number; coordSpace?: CoordSpace; displayId?: string; button?: MouseButton }
  | { kind: "type_text"; text: string; pasteFastPath?: boolean; clearFirst?: boolean; submit?: boolean }
  | { kind: "press_key"; key: string; modifiers?: string[]; repeat?: number }
  | { kind: "hold_key"; key: string }
  | { kind: "release_key"; key: string }
  | { kind: "release_all" }
  | { kind: "ax_press"; ref: number; tableId?: string }
  | { kind: "ax_type"; ref: number; text: string; tableId?: string; clearFirst?: boolean; submit?: boolean }
  | { kind: "ax_focus"; ref: number; tableId?: string };

export interface BackendActionResult {
  ok: boolean;
  action: string;
  tier?: "ax" | "hid";
  activeWindow?: WindowSummary;
  focusedElement?: AxElementSummary;
  changedRect?: Rect;
  targetBound?: ProcessBind;
  warning?: string;
  error?: string;
  errorCode?: string;
  timings?: ActionTimings | Record<string, number>;
}

export type WindowCommand =
  | { op: "focus"; windowId?: string; title?: string; pid?: number; appName?: string }
  | { op: "move_resize"; windowId: string; x?: number; y?: number; width?: number; height?: number; coordSpace?: CoordSpace }
  | { op: "state"; windowId: string; state: "minimize" | "maximize" | "restore" | "close" };

export interface ClipboardContent {
  kind: "text" | "image" | "empty";
  text?: string;
  imageBase64?: string;
  mimeType?: ImageMimeType;
  width?: number;
  height?: number;
  redacted?: string[];
}

export type ClipboardWriteInput =
  | { kind: "text"; text: string }
  | { kind: "image"; imageBase64: string; mimeType?: ImageMimeType };

export interface ProcessFilter {
  query?: string;
  pid?: number;
  user?: string;
  limit?: number;
  sortBy?: "cpu" | "memory" | "pid";
}

export interface ProcessInfo {
  pid: number;
  ppid?: number;
  name: string;
  command: string;
  user?: string;
  cpuPct?: number;
  memoryBytes?: number;
  startTime?: number;
  status?: string;
}

export interface GpuInfo {
  index: number;
  name: string;
  memoryUsedMiB: number;
  memoryTotalMiB: number;
  utilizationPct: number;
  temperatureC?: number;
}

export interface SystemInfo {
  hostname: string;
  platform: NodeJS.Platform;
  release: string;
  arch: string;
  uptimeSec: number;
  cpuCount: number;
  cpuModel: string;
  loadAvg: [number, number, number];
  totalMemBytes: number;
  freeMemBytes: number;
  display?: string | null;
  waylandDisplay?: string | null;
  gpus?: GpuInfo[];
}

export interface EnvInfo {
  platform: NodeJS.Platform;
  shell: string;
  cwd: string;
  homeDir: string;
  tempDir: string;
  nodeVersion: string;
  display: string | null;
  waylandDisplay: string | null;
  sessionType: string | null;
  desktop: string | null;
  variables: Record<string, string>;
}

export type WaitForPredicate =
  | { kind: "ax_element"; role?: string; name?: string; windowId?: string; actionableOnly?: boolean }
  | { kind: "text"; text: string; windowId?: string; caseSensitive?: boolean }
  | { kind: "window"; title?: string; appName?: string; pid?: number; focused?: boolean }
  | { kind: "window_title"; title: string; windowId?: string; exact?: boolean }
  | { kind: "screen_stable"; settleMs?: number; maxDiffRatio?: number }
  | { kind: "process_exit"; pid: number };

export const BATCH_ACTION_KINDS: ReadonlySet<string> = new Set([
  "move",
  "click",
  "double_click",
  "drag",
  "scroll",
  "hold_mouse",
  "release_mouse",
  "type_text",
  "press_key",
  "hold_key",
  "release_key",
  "release_all",
  "ax_press",
  "ax_type",
  "ax_focus",
]);

export const OPEN_TARGET_KEYS = ["target", "executable", "command", "cmd", "app", "path", "url"] as const;

export type BatchStep =
  | { tool: string; args: Record<string, unknown>; waitAfterMs?: number }
  | { action: GuiAction; waitAfterMs?: number };

export interface BatchOptions {
  steps: BatchStep[];
  stopOnError?: boolean;
  observeAfter?: boolean;
}

export interface MachineBackendCapabilities {
  ax: boolean;
  hid: boolean;
  screenCapture: boolean;
  clipboard: boolean;
  windowManage: boolean;
  multiDisplay: boolean;
  displayServer?: "x11" | "wayland" | "quartz" | "win32" | "mock";
  degradedReasons?: string[];
}

export interface MachineBackend {
  readonly name: string;
  observeScreen(opts: ObserveScreenOptions): Promise<ScreenObservation>;
  queryAccessibility(opts: AxQueryOptions): Promise<AxSnapshot>;
  executeGuiAction(
    action: GuiAction,
    opts?: { targetBind?: ProcessBind; axOnly?: boolean; signal?: AbortSignal },
  ): Promise<BackendActionResult>;
  listDisplays(): Promise<DisplayInfo[]>;
  listWindows(): Promise<WindowInfo[]>;
  manageWindow(cmd: WindowCommand): Promise<WindowInfo | { ok: boolean }>;
  openTarget(
    target: string,
    opts?: { kind?: "app" | "url" | "auto"; args?: string[] },
  ): Promise<{ ok: boolean; pid?: number; title?: string; error?: string }>;
  clipboardRead(kind?: "text" | "image" | "auto"): Promise<ClipboardContent>;
  clipboardWrite(content: ClipboardWriteInput): Promise<{ ok: boolean }>;
  releaseAll(opts?: { dragOrigin?: Point }): Promise<void>;
  listProcesses(filter?: ProcessFilter): Promise<ProcessInfo[]>;
  inspectProcess(pid: number): Promise<ProcessInfo | null>;
  signalProcess(pid: number, signal: string): Promise<{ ok: boolean; error?: string }>;
  getSystemInfo(): Promise<SystemInfo>;
  getCapabilities?(): Promise<MachineBackendCapabilities>;
  getEnvInfo?(filter?: string): Promise<EnvInfo>;
  dispose?(): Promise<void>;
}

export type MachineControlTier = "os" | "cdp" | "ax" | "hid";

export interface ActionTimings {
  gateMs?: number;
  leaseMs?: number;
  dispatchMs?: number;
  settleMs?: number;
  captureMs?: number;
  totalMs?: number;
  startedAtMs?: number;
  endedAtMs?: number;
  [key: string]: number | undefined;
}

export interface ActionReceipt {
  action: string;
  tier: MachineControlTier;
  elapsedMs: number;
  activeWindow?: WindowSummary;
  focusedElement?: AxElementSummary;
  changedRect?: Rect;
  targetBound?: ProcessBind;
  timings?: ActionTimings | Record<string, number>;
}

export interface MachineToolError {
  code: string;
  message: string;
  retryable?: boolean;
}

export interface MachineToolResult {
  ok: boolean;
  data: Record<string, unknown>;
  text?: string;
  narration?: string;
  images?: EncodedImage[];
  receipt?: ActionReceipt;
  error?: MachineToolError;
}

export interface MachinePolicy {
  mode?: "pure-inference" | "read-only" | "workspace-write";
  readOnly?: boolean;
  allowShell?: boolean;
  allowGui?: boolean;
  allowProcessSignal?: boolean;
  allowCdp?: boolean;
  disableWeb?: boolean;
  disableNetwork?: boolean;
  workspaceRoot?: string;
  allowOutsideWorkspace?: boolean;
  maxBatchSteps?: number;
  maxOutputChars?: number;
}

export type MachineRiskLevel = "low" | "medium" | "high" | "critical";

export interface ApprovalRequest {
  id?: string;
  action: string;
  toolName: string;
  tier: MachineControlTier;
  title: string;
  detail: string;
  riskLevel?: MachineRiskLevel;
  reason?: string;
  args?: Record<string, unknown>;
  command?: string;
  targetPath?: string;
  targetElementName?: string;
  taintTags?: readonly string[];
  approvalHash?: string;
  forcePrompt?: boolean;
  turn?: number;
  onExecute?: () => Promise<{ ok: boolean; message: string }>;
}

export type ApprovalDecision =
  | { approved: true; queued?: false; scope?: "once" | "session"; approvedHash?: string; reason?: string }
  | { approved: false; queued: true; authorizationId: string; message: string; reason?: string }
  | { approved: false; queued?: false; blocked?: boolean; reason: string };

export interface MachineCallerContext {
  callerType: "assistant" | "thread" | "mcp";
  callerId: string;
  sessionId?: string;
  cwd?: string;
  workspaceRoot?: string;
  approvalMode?: string;
  policy?: MachinePolicy;
  turn?: number;
  preAuthorized?: boolean;
  tainted?: boolean;
  taintTags?: readonly string[];
  leaseTimeoutMs?: number;
  noWait?: boolean;
  authorize: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  signal?: AbortSignal;
}

export interface TerminalExecInput {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputChars?: number;
  signal?: AbortSignal;
}

export interface TerminalExecOutput {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  cwd: string;
  stdout: string;
  stderr: string;
  combined: string;
}

export interface TerminalSessionSummaryInfo {
  id: string;
  command: string;
  cwd: string;
  pty: boolean;
  pid: number | null;
  status: "running" | "exited";
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  bufferedChars: number;
  totalBytes: number;
}

export interface TerminalStartInput {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  pty?: boolean;
  waitMs?: number;
}

export interface TerminalOsDelegate {
  exec(opts: TerminalExecInput): Promise<TerminalExecOutput>;
  startSession(opts: TerminalStartInput): Promise<{ summary: TerminalSessionSummaryInfo; initialOutput: string }>;
  writeSession(
    id: string,
    input: string,
    opts?: { waitMs?: number; appendNewline?: boolean },
  ): Promise<{ summary: TerminalSessionSummaryInfo; output: string }>;
  readSession(id: string, opts?: { tailChars?: number; waitMs?: number }): Promise<{ summary: TerminalSessionSummaryInfo; output: string }>;
  signalSession(id: string, sig?: "SIGINT" | "SIGTERM" | "SIGKILL"): TerminalSessionSummaryInfo;
  killSession(id: string): TerminalSessionSummaryInfo;
  listSessions(): TerminalSessionSummaryInfo[];
}

export type FsOpAction =
  | "list"
  | "stat"
  | "read"
  | "grep"
  | "find"
  | "write"
  | "edit"
  | "mkdir"
  | "move"
  | "copy"
  | "delete";

export interface FsOpRequest {
  action: FsOpAction;
  path?: string;
  project?: string;
  cwd?: string;
  query?: string;
  content?: string;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
  destination?: string;
  startLine?: number;
  endLine?: number;
  limit?: number;
  recursive?: boolean;
  maxDepth?: number;
}

export interface FsOpResult {
  ok: boolean;
  text: string;
  data?: Record<string, unknown>;
}

export interface FsOsDelegate {
  execute(req: FsOpRequest, ctx?: MachineCallerContext): Promise<FsOpResult>;
}

export interface BrowserOsDelegate {
  available(): Promise<{ ok: boolean; reason?: string }>;
  open(url: string): Promise<{ url: string; title: string; snapshot: string }>;
  snapshot(): Promise<{ url: string; title: string; snapshot: string }>;
  click(selector: string): Promise<{ ok: boolean; detail: string }>;
  type(selector: string, text: string, submit?: boolean): Promise<{ ok: boolean; detail: string }>;
  evaluate(expression: string): Promise<{ ok: boolean; value: string }>;
  screenshot(): Promise<{ ok: boolean; path?: string; detail: string }>;
}

export interface MachineSafetyEvaluation {
  verdict: "allow" | "confirm" | "deny";
  reason: string;
  riskLevel?: MachineRiskLevel;
  approvalHash?: string;
  forcePrompt?: boolean;
  layer?: 0 | 1 | 2 | 3 | 4;
  homoglyphDetected?: boolean;
  fastPath?: boolean;
}

export interface MachineSafetyHooks {
  evaluateAction?(req: {
    tool: string;
    action: string;
    tier: MachineControlTier;
    args: Record<string, unknown>;
    ctx: MachineCallerContext;
    targetWindow?: WindowInfo | null;
    targetElement?: AxElement | null;
    targetSnapshot?: AxSnapshot | null;
    label?: string;
    dialogText?: string;
    heldKeys?: readonly string[];
  }): Promise<MachineSafetyEvaluation>;
  isEmergencyStopped?(): boolean;
  assertNotStopped?(): void;
  recordHeldInput?(kind: "mouse" | "key", keyOrButton: string, dragOrigin?: Point): void;
  clearHeldInput?(kind: "mouse" | "key", keyOrButton?: string): void;
  acquire?(
    ctx: MachineCallerContext,
    mode: "read" | "write",
    opts?: {
      targetBind?: ProcessBind;
      actionSignature?: string;
      leaseTimeoutMs?: number;
      noWait?: boolean;
      action?: string;
      tool?: string;
      signal?: AbortSignal;
      probeProgress?: (baselineOnly?: boolean) => Promise<boolean>;
    },
  ): Promise<() => void>;
  redactText?(text: string): { text: string; redacted: string[] };
  isBlockedWindow?(appName: string, windowTitle: string): boolean;
}

export const MAX_TYPE_TEXT_CHARS = 16_384;
export const MAX_CLIPBOARD_BYTES = 4 * 1024 * 1024;

export const ALLOWED_PROCESS_SIGNALS: ReadonlySet<string> = new Set([
  "SIGTERM",
  "SIGKILL",
  "SIGINT",
  "SIGHUP",
  "SIGUSR1",
  "SIGUSR2",
  "SIGSTOP",
  "SIGCONT",
]);

const PROCESS_SIGNAL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["TERM", "SIGTERM"],
  ["15", "SIGTERM"],
  ["KILL", "SIGKILL"],
  ["9", "SIGKILL"],
  ["INT", "SIGINT"],
  ["2", "SIGINT"],
  ["HUP", "SIGHUP"],
  ["1", "SIGHUP"],
  ["USR1", "SIGUSR1"],
  ["USR2", "SIGUSR2"],
  ["STOP", "SIGSTOP"],
  ["CONT", "SIGCONT"],
]);

export function normalizeProcessSignal(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (!upper) return null;
  const mapped = PROCESS_SIGNAL_ALIASES.get(upper) ?? upper;
  return ALLOWED_PROCESS_SIGNALS.has(mapped) ? mapped : null;
}

export const MODIFIER_CANONICAL_MAP: ReadonlyMap<string, string> = new Map([
  ["ctrl", "Control"],
  ["control", "Control"],
  ["control_l", "Control"],
  ["control_r", "Control"],
  ["lctrl", "Control"],
  ["rctrl", "Control"],
  ["alt", "Alt"],
  ["alt_l", "Alt"],
  ["alt_r", "Alt"],
  ["lalt", "Alt"],
  ["ralt", "Alt"],
  ["option", "Alt"],
  ["shift", "Shift"],
  ["shift_l", "Shift"],
  ["shift_r", "Shift"],
  ["lshift", "Shift"],
  ["rshift", "Shift"],
  ["meta", "Meta"],
  ["meta_l", "Meta"],
  ["meta_r", "Meta"],
  ["super", "Meta"],
  ["super_l", "Meta"],
  ["super_r", "Meta"],
  ["cmd", "Meta"],
  ["command", "Meta"],
  ["win", "Meta"],
  ["lwin", "Meta"],
  ["rwin", "Meta"],
]);

export function normalizeModifierToken(tok: string): string | null {
  if (typeof tok !== "string") return null;
  const low = tok.trim().toLowerCase();
  return MODIFIER_CANONICAL_MAP.get(low) ?? null;
}

const CANONICAL_KEY_NAMES: ReadonlySet<string> = new Set([
  "enter",
  "return",
  "kp_enter",
  "linefeed",
  "tab",
  "iso_left_tab",
  "escape",
  "esc",
  "backspace",
  "delete",
  "del",
  "forwarddelete",
  "insert",
  "ins",
  "space",
  "up",
  "down",
  "left",
  "right",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "page_up",
  "pgup",
  "prior",
  "pagedown",
  "page_down",
  "pgdn",
  "next",
  "capslock",
  "caps_lock",
  "numlock",
  "num_lock",
  "scrolllock",
  "scroll_lock",
  "printscreen",
  "print_screen",
  "print",
  "sys_req",
  "pause",
  "break",
  "menu",
  "help",
  "clear",
  "select",
  "execute",
  "cancel",
  "redo",
  "undo",
  "find",
  "shift",
  "shift_l",
  "shift_r",
  "lshift",
  "rshift",
  "ctrl",
  "control",
  "control_l",
  "control_r",
  "lctrl",
  "rctrl",
  "alt",
  "alt_l",
  "alt_r",
  "lalt",
  "ralt",
  "option",
  "iso_level3_shift",
  "mode_switch",
  "meta",
  "meta_l",
  "meta_r",
  "super",
  "super_l",
  "super_r",
  "win",
  "lwin",
  "rwin",
  "cmd",
  "command",
  "hyper_l",
  "hyper_r",
  "minus",
  "plus",
  "equal",
  "underscore",
  "comma",
  "period",
  "slash",
  "question",
  "backslash",
  "bar",
  "semicolon",
  "colon",
  "apostrophe",
  "quoteright",
  "quotedbl",
  "grave",
  "quoteleft",
  "asciitilde",
  "bracketleft",
  "bracketright",
  "braceleft",
  "braceright",
  "parenleft",
  "parenright",
  "less",
  "greater",
  "at",
  "numbersign",
  "dollar",
  "percent",
  "asciicircum",
  "ampersand",
  "asterisk",
  "exclam",
]);

export function isValidKeyToken(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (raw === " ") return true;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const codepoints = [...trimmed];
  if (codepoints.length === 1) {
    const cp = codepoints[0]!.codePointAt(0)!;
    return cp >= 0x20 && cp !== 0x7f;
  }
  const low = trimmed.toLowerCase();
  if (CANONICAL_KEY_NAMES.has(low)) return true;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(low)) return true;
  if (/^numpad[0-9]$/.test(low)) return true;
  if (/^numpad_(?:add|subtract|multiply|divide|decimal|enter|equal)$/.test(low)) return true;
  if (
    /^kp_(?:[0-9]|add|subtract|multiply|divide|decimal|enter|equal|separator|home|left|up|right|down|prior|page_up|next|page_down|end|begin|insert|delete|space|tab|f[1-4])$/.test(
      low,
    )
  ) {
    return true;
  }
  if (/^XF86[A-Za-z0-9_]+$/.test(trimmed)) return true;
  return false;
}
