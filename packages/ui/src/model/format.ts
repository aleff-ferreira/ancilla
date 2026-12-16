// Formatting and presentation utilities: timestamps, durations, tokens, diffs
import type {
  ApprovalRequest,
  MachineActionReceipt,
  MachineAxElementSummary,
  MachineControlTier,
  MachineProcessBind,
  MachineRect,
  MachineTurnImage,
  MachineWindowSummary,
  MspItem,
} from "../types.js";
import { GOAL_TOOLS } from "./goal.js";
// Compact relative time formatting: "now", "4m", "3h", "2d", "3w", or short calendar date
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (iso == null || iso === "") {
    return "";
  }
  const parsedTime = Date.parse(iso);
  if (Number.isNaN(parsedTime)) {
    return "";
  }
  const elapsedSeconds = Math.max(0, (now - parsedTime) / 1000);
  if (elapsedSeconds < 45) {
    return "now";
  }
  const elapsedMinutes = Math.round(elapsedSeconds / 60);
  if (elapsedMinutes < 60) {
    return `${elapsedMinutes}m`;
  }
  const elapsedHours = Math.round(elapsedMinutes / 60);
  if (elapsedHours < 24) {
    return `${elapsedHours}h`;
  }
  const elapsedDays = Math.round(elapsedHours / 24);
  if (elapsedDays < 7) {
    return `${elapsedDays}d`;
  }
  const elapsedWeeks = Math.round(elapsedDays / 7);
  if (elapsedWeeks < 5) {
    return `${elapsedWeeks}w`;
  }
  return new Date(parsedTime).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
// Formats milliseconds into human-readable duration strings ("450ms", "12s", "3m 45s", "2h 15m")
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return "";
  }
  const positiveMs = Math.max(0, Math.round(ms));
  if (positiveMs < 1000) {
    return `${positiveMs}ms`;
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds % 60;
  if (minutes < 60) {
    return remainingSeconds === 0 ? `${minutes}m` : `${minutes}m ${remainingSeconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0 ? `${hours}h` : `${hours}h ${remainingMinutes}m`;
}
// Wall-clock time formatter: "3:42 PM" today, or "Sep 10, 3:42 PM", with year when different
export function formatClock(ms: number, now: number = Date.now()): string {
  const targetDate = new Date(ms);
  const referenceDate = new Date(now);
  const timeStr = targetDate.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (targetDate.toDateString() === referenceDate.toDateString()) {
    return timeStr;
  }
  const isSameYear = targetDate.getFullYear() === referenceDate.getFullYear();
  const dateOptions: Intl.DateTimeFormatOptions = isSameYear
    ? { month: "short", day: "numeric" }
    : { month: "short", day: "numeric", year: "numeric" };
  const dayStr = targetDate.toLocaleDateString(undefined, dateOptions);
  return `${dayStr}, ${timeStr}`;
}
// Full date and time representation for tooltips and detail views
export function formatFullDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}
// Formats token throughput rate: "42 tok/s", with one decimal below 10
export function formatSpeed(tokensPerSecond: number): string {
  const formattedRate = tokensPerSecond < 10 ? tokensPerSecond.toFixed(1) : Math.round(tokensPerSecond);
  return `${formattedRate} tok/s`;
}
// Session average token throughput: one decimal below 100, whole integer above
export function formatTokensPerSecond(tokensPerSecond: number): string {
  const numericText = tokensPerSecond < 100
    ? tokensPerSecond.toFixed(1).replace(/\.0$/, "")
    : String(Math.round(tokensPerSecond));
  return `${numericText} tok/s`;
}
// Running timer string: "42s", "7m", or "1h 7m"
export function formatElapsed(ms: number): string {
  const elapsedSec = Math.max(0, Math.floor(ms / 1000));
  if (elapsedSec < 60) {
    return `${elapsedSec}s`;
  }
  const elapsedMin = Math.floor(elapsedSec / 60);
  if (elapsedMin < 60) {
    return `${elapsedMin}m`;
  }
  const elapsedHours = Math.floor(elapsedMin / 60);
  const remainingMin = elapsedMin % 60;
  return `${elapsedHours}h ${remainingMin}m`;
}
// Compact token count formatting: "450", "12k", "1.5M", "100M"
export function formatTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "0";
  }
  if (value < 1000) {
    return String(Math.round(value));
  }
  if (value < 1_000_000) {
    const k = value / 1000;
    if (k >= 999.5) {
      // 999,500 and up round to a thousand thousands, which reads better as a million.
      return "1M";
    }
    return `${k < 10 ? k.toFixed(1).replace(/\.0$/, "") : Math.round(k)}k`;
  }
  const m = value / 1_000_000;
  return `${m < 10 ? m.toFixed(1).replace(/\.0$/, "") : Math.round(m)}M`;
}
// Exact token count with commas for thousand separators
export function formatExactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "0";
  }
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
// Compact tokens for telemetry: 1 decimal place up to 100k
export function formatCompactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "0";
  }
  if (value >= 1000 && value < 100_000) {
    return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return formatTokens(value);
}
// Returns filename from path string
export function basename(path: string): string {
  const strippedPath = path.replace(/[\\/]+$/, "");
  const segments = strippedPath.split(/[\\/]/);
  return segments[segments.length - 1] || strippedPath;
}
// Shortens path with middle ellipsis to fit within max characters
export function shortenPath(path: string, max: number = 48): string {
  if (path.length <= max) {
    return path;
  }
  const delimiter = path.includes("\\") ? "\\" : "/";
  const pathParts = path.split(/[\\/]/);
  let tailSegment = pathParts.pop() ?? "";
  while (pathParts.length > 1) {
    const prevSegment = pathParts[pathParts.length - 1] as string;
    if ((prevSegment + delimiter + tailSegment).length + 4 > max) {
      break;
    }
    tailSegment = prevSegment + delimiter + tailSegment;
    pathParts.pop();
  }
  const headSegment = pathParts[0] ?? "";
  return `${headSegment}${delimiter}...${delimiter}${tailSegment}`;
}
const ANSI_PATTERN = `${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`;
// Scans from end of text to extract last non-empty line with ANSI stripped
export function lastLine(text: string | undefined): string | null {
  if (!text) {
    return null;
  }
  const ansiRegex = new RegExp(ANSI_PATTERN, "g");
  let cursor = text.length;
  while (cursor > 0) {
    let lineEndPos = cursor;
    if (text[lineEndPos - 1] === "\n") {
      lineEndPos -= 1;
    }
    if (lineEndPos === 0) {
      return null;
    }
    const lineStartPos = text.lastIndexOf("\n", lineEndPos - 1) + 1;
    const candidateLine = text.slice(lineStartPos, lineEndPos).replace(ansiRegex, "").trim();
    if (candidateLine) {
      return candidateLine;
    }
    if (lineStartPos === 0) {
      return null;
    }
    cursor = lineStartPos;
  }
  return null;
}
// Converts identifier into human-readable words with capitalized first letter
export function humanize(identifier: string): string {
  const wordsText = identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-./]+/g, " ")
    .trim()
    .toLowerCase();
  return wordsText.charAt(0).toUpperCase() + wordsText.slice(1);
}
// Parses JSON argument string safely
export function parseArgs(args: string | undefined): Record<string, unknown> | null {
  if (!args) {
    return null;
  }
  try {
    const decoded = JSON.parse(args) as unknown;
    return typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
function pickString(args: Record<string, unknown> | null, keys: string[]): string | null {
  if (!args) {
    return null;
  }
  for (const candidateKey of keys) {
    const val = args[candidateKey];
    if (typeof val === "string" && val.trim()) {
      return val;
    }
  }
  return null;
}
function pickPathSubject(args: Record<string, unknown> | null): string | null {
  const single = pickString(args, PATH_KEYS) ?? pickString(args, ["directory", "dir", "folder"]);
  if (single) {
    return single;
  }
  const rawPaths = args?.["paths"];
  if (Array.isArray(rawPaths)) {
    const valid = rawPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim());
    if (valid.length === 1) return valid[0]!;
    if (valid.length > 1) return `${valid[0]} (+${valid.length - 1} more)`;
  }
  return null;
}
export type ToolKind =
  | "shell"
  | "read"
  | "edit"
  | "write"
  | "search"
  | "list"
  | "web"
  | "question"
  | "plan"
  | "agent"
  | "goal"
  | "machine"
  | "generic";
const PATH_KEYS = ["path", "file_path", "filePath", "filename", "file", "target_file", "targetFile"];
const PATTERN_KEYS = ["pattern", "query", "regex", "search", "q"];
// Classifies tool execution into ToolKind category
export function toolKind(tool: string | undefined, args: Record<string, unknown> | null): ToolKind {
  // Muse's goal tools, checked first so `create_goal` never reads as writing a file.
  if (tool && GOAL_TOOLS.has(tool)) {
    return "goal";
  }
  if (tool && tool.startsWith("machine_")) {
    return "machine";
  }
  const extractedTokens = new Set(
    (tool ?? "")
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  );
  const matchAny = (...candidates: string[]) => candidates.some((c) => extractedTokens.has(c));
  if (matchAny("ask", "question", "questions") || (matchAny("user") && matchAny("input"))) {
    return "question";
  }
  if (matchAny("todo", "todos", "plan", "todowrite")) {
    return "plan";
  }
  if (matchAny("web", "websearch", "webfetch", "fetch", "http", "browse", "browser", "url")) {
    return "web";
  }
  if (pickString(args, ["command", "cmd"]) || matchAny("bash", "shell", "exec", "execute", "run", "terminal", "powershell", "sh", "cmd")) {
    return "shell";
  }
  if (matchAny("grep", "search", "find", "glob", "rg", "ripgrep")) {
    return "search";
  }
  if (matchAny("edit", "multiedit", "patch", "replace", "apply", "modify")) {
    return "edit";
  }
  if (matchAny("write", "create", "save")) {
    return "write";
  }
  if (matchAny("read", "view", "cat", "open")) {
    return "read";
  }
  if (matchAny("list", "ls", "dir", "tree")) {
    return "list";
  }
  if (matchAny("agent", "task", "subagent", "delegate", "spawn")) {
    return "agent";
  }
  return "generic";
}
export interface ToolDescription {
  kind: ToolKind;
  verb: string;
  subject: string | null;
  mono: boolean;
  note: string | null;
}
const VERBS: Record<ToolKind, [string, string]> = {
  shell: ["Ran", "Running"],
  read: ["Read", "Reading"],
  edit: ["Edited", "Editing"],
  write: ["Wrote", "Writing"],
  search: ["Searched for", "Searching for"],
  list: ["Listed", "Listing"],
  web: ["Fetched", "Fetching"],
  question: ["Asked you", "Asking you"],
  plan: ["Updated the plan", "Updating the plan"],
  agent: ["Delegated", "Delegating"],
  goal: ["Updated the goal", "Updating the goal"],
  machine: ["Controlled machine", "Controlling machine"],
  generic: ["Used", "Using"],
};

function fmtCoords(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  if (typeof args["x"] === "number" && typeof args["y"] === "number") {
    return `(${Math.round(args["x"])}, ${Math.round(args["y"])})`;
  }
  return null;
}

function fmtRect(obj: unknown): string | null {
  if (!obj || typeof obj !== "object") return null;
  const r = obj as Record<string, unknown>;
  if (typeof r["width"] === "number" && typeof r["height"] === "number") {
    const pos = typeof r["x"] === "number" && typeof r["y"] === "number" ? ` @ ${Math.round(r["x"])},${Math.round(r["y"])}` : "";
    return `${Math.round(r["width"])}×${Math.round(r["height"])}${pos}`;
  }
  return null;
}

function fmtRef(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  const ref = args["ref"];
  if (typeof ref === "number" && Number.isFinite(ref)) return `#${ref}`;
  if (typeof ref === "string" && ref.trim()) return ref.trim().startsWith("#") ? ref.trim() : `#${ref.trim()}`;
  return pickString(args, ["label", "target", "name"]);
}

function describeMachineTool(
  tool: string,
  args: Record<string, unknown> | null,
  isInProgress: boolean,
  explanatoryNote: string | null,
): ToolDescription {
  const action = pickString(args, ["action"]) ?? "";
  switch (tool) {
    case "machine_observe": {
      const displayId = pickString(args, ["displayId"]);
      const regionStr = fmtRect(args?.["region"]);
      const flags = [
        args?.["axFirst"] === true ? "axFirst" : null,
        args?.["som"] === true ? "SoM" : null,
        args?.["diff"] === true || args?.["diffAgainstPrev"] === true ? "diff" : null,
      ].filter(Boolean);
      return {
        kind: "machine",
        verb: isInProgress ? "Observing screen" : "Observed screen",
        subject: regionStr ?? displayId ?? "active display",
        mono: Boolean(regionStr || displayId),
        note: flags.length > 0 ? flags.join(" · ") : explanatoryNote,
      };
    }
    case "machine_inspect": {
      const regionStr = fmtRect(args?.["region"] ?? args) ?? pickString(args, ["displayId"]);
      return {
        kind: "machine",
        verb: isInProgress ? "Inspecting region" : "Inspected region",
        subject: regionStr,
        mono: true,
        note: explanatoryNote,
      };
    }
    case "machine_list_displays":
      return {
        kind: "machine",
        verb: isInProgress ? "Listing displays" : "Listed displays",
        subject: null,
        mono: false,
        note: explanatoryNote,
      };
    case "machine_ax": {
      const refLabel = fmtRef(args);
      if (action === "ax_press" || action === "press") {
        return { kind: "machine", verb: isInProgress ? "Pressing" : "Pressed", subject: refLabel, mono: true, note: explanatoryNote };
      }
      if (action === "ax_type" || action === "type") {
        const textVal = pickString(args, ["text"]);
        const preview = textVal ? (textVal.length > 48 ? `${textVal.slice(0, 45)}...` : textVal) : null;
        return { kind: "machine", verb: isInProgress ? "Typing into" : "Typed into", subject: refLabel, mono: true, note: preview ?? explanatoryNote };
      }
      if (action === "ax_focus" || action === "focus") {
        return { kind: "machine", verb: isInProgress ? "Focusing" : "Focused", subject: refLabel, mono: true, note: explanatoryNote };
      }
      return {
        kind: "machine",
        verb: isInProgress ? "Querying UI" : "Queried UI",
        subject: pickString(args, ["name", "query", "role", "label", "windowId"]),
        mono: false,
        note: explanatoryNote,
      };
    }
    case "machine_mouse": {
      const coords = fmtCoords(args);
      const button = pickString(args, ["button"]);
      switch (action) {
        case "double_click":
          return { kind: "machine", verb: isInProgress ? "Double-clicking" : "Double-clicked", subject: coords, mono: true, note: button };
        case "move":
          return { kind: "machine", verb: isInProgress ? "Moving pointer" : "Moved pointer", subject: coords, mono: true, note: explanatoryNote };
        case "drag": {
          const fromObj = args?.["from"] as Record<string, unknown> | undefined;
          const toObj = args?.["to"] as Record<string, unknown> | undefined;
          const fx = typeof args?.["fromX"] === "number" ? args["fromX"] : typeof fromObj?.["x"] === "number" ? fromObj["x"] : null;
          const fy = typeof args?.["fromY"] === "number" ? args["fromY"] : typeof fromObj?.["y"] === "number" ? fromObj["y"] : null;
          const tx = typeof args?.["toX"] === "number" ? args["toX"] : typeof toObj?.["x"] === "number" ? toObj["x"] : null;
          const ty = typeof args?.["toY"] === "number" ? args["toY"] : typeof toObj?.["y"] === "number" ? toObj["y"] : null;
          const dragSubject = fx !== null && fy !== null && tx !== null && ty !== null
            ? `(${Math.round(fx)}, ${Math.round(fy)}) → (${Math.round(tx)}, ${Math.round(ty)})`
            : coords;
          return { kind: "machine", verb: isInProgress ? "Dragging" : "Dragged", subject: dragSubject, mono: true, note: button };
        }
        case "scroll": {
          const dir = pickString(args, ["direction"]);
          const dy = typeof args?.["dy"] === "number" ? `dy=${args["dy"]}` : null;
          const dx = typeof args?.["dx"] === "number" ? `dx=${args["dx"]}` : null;
          return { kind: "machine", verb: isInProgress ? "Scrolling" : "Scrolled", subject: dir ?? ([dx, dy].filter(Boolean).join(" ") || coords), mono: true, note: coords };
        }
        case "hold_mouse":
          return { kind: "machine", verb: isInProgress ? "Holding mouse" : "Held mouse", subject: button ?? "left", mono: true, note: coords };
        case "release_mouse":
          return { kind: "machine", verb: isInProgress ? "Releasing mouse" : "Released mouse", subject: button ?? "left", mono: true, note: coords };
        case "release_all":
          return { kind: "machine", verb: isInProgress ? "Releasing inputs" : "Released inputs", subject: null, mono: false, note: null };
        default:
          return {
            kind: "machine",
            verb: isInProgress ? "Clicking" : "Clicked",
            subject: coords ?? button ?? null,
            mono: true,
            note: button && button !== "left" && coords ? button : explanatoryNote,
          };
      }
    }
    case "machine_keyboard": {
      if (action === "type_text") {
        const textVal = pickString(args, ["text"]);
        const preview = textVal ? (textVal.length > 48 ? `${textVal.slice(0, 45)}...` : textVal) : null;
        return { kind: "machine", verb: isInProgress ? "Typing text" : "Typed text", subject: preview, mono: true, note: explanatoryNote };
      }
      if (action === "press_key" || action === "hold_key" || action === "release_key") {
        const mods = Array.isArray(args?.["modifiers"]) ? (args["modifiers"] as unknown[]).filter((m): m is string => typeof m === "string") : [];
        const key = pickString(args, ["key"]) ?? (Array.isArray(args?.["keys"]) ? (args["keys"] as unknown[]).filter((k): k is string => typeof k === "string").join("+") : pickString(args, ["keys"]));
        const combo = key ? [...mods, key].join("+") : null;
        const verb = action === "hold_key"
          ? (isInProgress ? "Holding key" : "Held key")
          : action === "release_key"
            ? (isInProgress ? "Releasing key" : "Released key")
            : (isInProgress ? "Pressing key" : "Pressed key");
        return { kind: "machine", verb, subject: combo, mono: true, note: explanatoryNote };
      }
      if (action === "release_all") {
        return { kind: "machine", verb: isInProgress ? "Releasing keys" : "Released keys", subject: null, mono: false, note: null };
      }
      return { kind: "machine", verb: isInProgress ? "Using keyboard" : "Used keyboard", subject: action || null, mono: true, note: explanatoryNote };
    }
    case "machine_windows": {
      const targetWin = pickString(args, ["title", "appName", "windowId", "target", "executable", "command"]);
      switch (action) {
        case "list_windows":
          return { kind: "machine", verb: isInProgress ? "Listing windows" : "Listed windows", subject: null, mono: false, note: explanatoryNote };
        case "focus_window":
          return { kind: "machine", verb: isInProgress ? "Focusing window" : "Focused window", subject: targetWin, mono: false, note: explanatoryNote };
        case "move_resize_window":
          return { kind: "machine", verb: isInProgress ? "Resizing window" : "Resized window", subject: targetWin ?? fmtRect(args?.["bounds"] ?? args), mono: true, note: explanatoryNote };
        case "window_state":
          return { kind: "machine", verb: isInProgress ? "Updating window" : "Updated window", subject: pickString(args, ["state"]) ?? targetWin, mono: false, note: targetWin };
        case "open_app":
          return { kind: "machine", verb: isInProgress ? "Opening app" : "Opened app", subject: targetWin, mono: true, note: explanatoryNote };
        default:
          return { kind: "machine", verb: isInProgress ? "Managing window" : "Managed window", subject: targetWin, mono: false, note: explanatoryNote };
      }
    }
    case "machine_clipboard":
      return {
        kind: "machine",
        verb: action === "write" ? (isInProgress ? "Writing clipboard" : "Wrote clipboard") : (isInProgress ? "Reading clipboard" : "Read clipboard"),
        subject: pickString(args, ["kind"]) ?? (action === "write" ? "text" : "auto"),
        mono: true,
        note: explanatoryNote,
      };
    case "machine_process": {
      const pidVal = typeof args?.["pid"] === "number" ? `pid ${args["pid"]}` : null;
      const targetProc = pidVal ?? pickString(args, ["query", "user"]);
      const verb = action === "signal"
        ? (isInProgress ? "Signaling process" : "Signaled process")
        : action === "inspect"
          ? (isInProgress ? "Inspecting process" : "Inspected process")
          : (isInProgress ? "Listing processes" : "Listed processes");
      return { kind: "machine", verb, subject: targetProc, mono: true, note: pickString(args, ["signal"]) ?? explanatoryNote };
    }
    case "machine_system_info":
      return {
        kind: "machine",
        verb: action === "env_info"
          ? (isInProgress ? "Reading environment" : "Read environment")
          : (isInProgress ? "Reading system info" : "Read system info"),
        subject: pickString(args, ["filter"]),
        mono: true,
        note: explanatoryNote,
      };
    case "machine_wait_for": {
      const waitKind = pickString(args, ["kind"]);
      const waitTarget = pickString(args, ["text", "contains", "name", "title", "appName"]) ?? (typeof args?.["pid"] === "number" ? `pid ${args["pid"]}` : null);
      return {
        kind: "machine",
        verb: isInProgress ? "Waiting for" : "Waited for",
        subject: [waitKind, waitTarget].filter(Boolean).join(": ") || null,
        mono: Boolean(waitTarget),
        note: explanatoryNote,
      };
    }
    case "machine_batch": {
      const steps = Array.isArray(args?.["steps"]) ? args["steps"].length : null;
      return {
        kind: "machine",
        verb: isInProgress ? "Running machine batch" : "Ran machine batch",
        subject: steps !== null ? `${steps} ${steps === 1 ? "step" : "steps"}` : null,
        mono: false,
        note: explanatoryNote,
      };
    }
    case "machine_emergency_stop": {
      const verb = action === "reset"
        ? (isInProgress ? "Resetting emergency stop" : "Reset emergency stop")
        : action === "status"
          ? (isInProgress ? "Checking emergency stop" : "Checked emergency stop")
          : (isInProgress ? "Triggering emergency stop" : "Triggered emergency stop");
      return {
        kind: "machine",
        verb,
        subject: pickString(args, ["reason"]),
        mono: false,
        note: explanatoryNote,
      };
    }
    case "machine_terminal_exec":
      return {
        kind: "machine",
        verb: isInProgress ? "Running" : "Ran",
        subject: pickString(args, ["command", "cmd"]),
        mono: true,
        note: pickString(args, ["cwd"]) ?? explanatoryNote,
      };
    case "machine_terminal_session": {
      const sessTarget = pickString(args, ["command", "sessionId", "signal"]);
      return {
        kind: "machine",
        verb: action ? `${humanize(action)} terminal` : (isInProgress ? "Terminal session" : "Terminal session"),
        subject: sessTarget,
        mono: true,
        note: explanatoryNote,
      };
    }
    case "machine_fs_ops": {
      const fsVerbMap: Record<string, [string, string]> = {
        list: ["Listed", "Listing"],
        stat: ["Inspected", "Inspecting"],
        read: ["Read", "Reading"],
        grep: ["Searched", "Searching"],
        find: ["Found", "Finding"],
        write: ["Wrote", "Writing"],
        edit: ["Edited", "Editing"],
        mkdir: ["Created folder", "Creating folder"],
        move: ["Moved", "Moving"],
        copy: ["Copied", "Copying"],
        delete: ["Deleted", "Deleting"],
      };
      const pair = fsVerbMap[action] ?? ["Accessed", "Accessing"];
      return {
        kind: "machine",
        verb: pair[isInProgress ? 1 : 0],
        subject: pickPathSubject(args) ?? pickString(args, ["query", "destination", "dest"]),
        mono: true,
        note: pickString(args, ["query"]) ?? explanatoryNote,
      };
    }
    default:
      return {
        kind: "machine",
        verb: isInProgress ? "Controlling machine" : "Controlled machine",
        subject: humanize(tool),
        mono: false,
        note: explanatoryNote,
      };
  }
}
export function describeTool(item: MspItem): ToolDescription {
  const parsedArguments = parseArgs(item.args);
  const detectedKind = toolKind(item.tool, parsedArguments);
  const isInProgress = item.status === "inProgress";
  const selectedVerb = VERBS[detectedKind][isInProgress ? 1 : 0];
  const explanatoryNote = pickString(parsedArguments, ["description", "reason", "explanation"]);
  switch (detectedKind) {
    case "shell":
      return { kind: detectedKind, verb: selectedVerb, subject: pickString(parsedArguments, ["command", "cmd"]) ?? item.args ?? null, mono: true, note: explanatoryNote };
    case "read":
    case "edit":
    case "write":
    case "list":
      return { kind: detectedKind, verb: selectedVerb, subject: pickPathSubject(parsedArguments), mono: true, note: explanatoryNote };
    case "search": {
      const searchPattern = pickString(parsedArguments, PATTERN_KEYS);
      return { kind: detectedKind, verb: selectedVerb, subject: searchPattern, mono: true, note: pickString(parsedArguments, PATH_KEYS) ?? explanatoryNote };
    }
    case "web": {
      const targetUrl = pickString(parsedArguments, ["url", "uri"]);
      if (targetUrl) {
        return { kind: detectedKind, verb: selectedVerb, subject: targetUrl, mono: true, note: explanatoryNote };
      }
      return {
        kind: detectedKind,
        verb: isInProgress ? "Searching the web for" : "Searched the web for",
        subject: pickString(parsedArguments, PATTERN_KEYS),
        mono: false,
        note: explanatoryNote,
      };
    }
    case "question": {
      const questionsList = parsedArguments && Array.isArray(parsedArguments["questions"]) ? (parsedArguments["questions"] as Record<string, unknown>[]) : [];
      const primaryQuestion = questionsList[0];
      return {
        kind: detectedKind,
        verb: selectedVerb,
        subject: primaryQuestion && typeof primaryQuestion["question"] === "string" ? primaryQuestion["question"] : null,
        mono: false,
        note: null,
      };
    }
    case "plan":
      return { kind: detectedKind, verb: selectedVerb, subject: null, mono: false, note: explanatoryNote };
    case "agent":
      return { kind: detectedKind, verb: selectedVerb, subject: pickString(parsedArguments, ["description", "prompt", "objective", "task"]), mono: false, note: null };
    case "goal": {
      if (item.tool === "create_goal") {
        return { kind: detectedKind, verb: isInProgress ? "Setting a goal" : "Set a goal", subject: pickString(parsedArguments, ["objective"]), mono: false, note: null };
      }
      if (item.tool === "report_progress") {
        const percentString = parsedArguments && typeof parsedArguments["percent_complete"] === "number" ? `${Math.round(parsedArguments["percent_complete"])}%` : null;
        return {
          kind: detectedKind,
          verb: isInProgress ? "Reporting progress" : "Reported progress",
          subject: percentString,
          mono: false,
          note: pickString(parsedArguments, ["current_work", "next_work"]),
        };
      }
      if (item.tool === "update_goal") {
        const goalStatus = pickString(parsedArguments, ["status"]);
        return {
          kind: detectedKind,
          verb: isInProgress ? "Updating the goal" : "Marked the goal",
          subject: goalStatus === "complete" ? "done" : goalStatus,
          mono: false,
          note: null,
        };
      }
      return { kind: detectedKind, verb: isInProgress ? "Checking the goal" : "Checked the goal", subject: null, mono: false, note: null };
    }
    case "machine":
      return describeMachineTool(item.tool ?? "machine", parsedArguments, isInProgress, explanatoryNote);
    default: {
      const fallbackString = parsedArguments ? Object.values(parsedArguments).find((v): v is string => typeof v === "string" && v.length < 160) : null;
      return {
        kind: detectedKind,
        verb: isInProgress ? "Using" : "Used",
        subject: item.tool ? humanize(item.tool) : "a tool",
        mono: false,
        note: fallbackString ?? null,
      };
    }
  }
}
export interface DiffRow {
  kind: "same" | "del" | "add";
  text: string;
}
export interface DiffHunk {
  rows: DiffRow[];
}
export type DiffView = { path: string | null; hunks: DiffHunk[] } | { path: string | null; patch: string };
function lines(value: unknown): string[] {
  return typeof value === "string" ? value.replace(/\r\n/g, "\n").split("\n") : [];
}
/** Old/new line pairs past this skip the alignment table and read as two plain blocks. */
export const ALIGN_CELL_LIMIT = 250_000;
export function alignLines(removed: string[], added: string[]): DiffRow[] {
  if (removed.length === 0) {
    return added.map((text) => ({ kind: "add" as const, text }));
  }
  if (added.length === 0) {
    return removed.map((text) => ({ kind: "del" as const, text }));
  }
  if (removed.length * added.length > ALIGN_CELL_LIMIT) {
    return [
      ...removed.map((text) => ({ kind: "del" as const, text })),
      ...added.map((text) => ({ kind: "add" as const, text })),
    ];
  }
  const gridWidth = added.length + 1;
  const lcsMatrix = new Uint32Array((removed.length + 1) * gridWidth);
  for (let rIdx = 1; rIdx <= removed.length; rIdx += 1) {
    for (let aIdx = 1; aIdx <= added.length; aIdx += 1) {
      lcsMatrix[rIdx * gridWidth + aIdx] =
        removed[rIdx - 1] === added[aIdx - 1]
          ? (lcsMatrix[(rIdx - 1) * gridWidth + (aIdx - 1)] as number) + 1
          : Math.max(lcsMatrix[(rIdx - 1) * gridWidth + aIdx] as number, lcsMatrix[rIdx * gridWidth + (aIdx - 1)] as number);
    }
  }
  const alignedResultRows: DiffRow[] = [];
  let rPointer = removed.length;
  let aPointer = added.length;
  while (rPointer > 0 || aPointer > 0) {
    if (rPointer > 0 && aPointer > 0 && removed[rPointer - 1] === added[aPointer - 1]) {
      alignedResultRows.push({ kind: "same", text: removed[rPointer - 1] as string });
      rPointer -= 1;
      aPointer -= 1;
    } else if (aPointer > 0 && (rPointer === 0 || (lcsMatrix[rPointer * gridWidth + (aPointer - 1)] as number) >= (lcsMatrix[(rPointer - 1) * gridWidth + aPointer] as number))) {
      alignedResultRows.push({ kind: "add", text: added[aPointer - 1] as string });
      aPointer -= 1;
    } else {
      alignedResultRows.push({ kind: "del", text: removed[rPointer - 1] as string });
      rPointer -= 1;
    }
  }
  return alignedResultRows.reverse();
}
interface EchoBlock {
  removed: string[];
  added: string[];
}
function splitDiffEcho(output: string): { blocks: EchoBlock[]; rest: string } | null {
  const rawOutputLines = output.replace(/\r\n/g, "\n").split("\n");
  let lineIdx = 0;
  const collectedBlocks: EchoBlock[] = [];
  for (;;) {
    const headerLines = rawOutputLines.slice(lineIdx, lineIdx + 5);
    if (
      headerLines.length < 5 ||
      !/^edited\b/.test(headerLines[0] as string) ||
      !(headerLines[1] as string).startsWith("changed lines:") ||
      headerLines[2] !== "--- original" ||
      headerLines[3] !== "+++ updated" ||
      !(headerLines[4] as string).startsWith("@@")
    ) {
      break;
    }
    lineIdx += 5;
    const currentBlock: EchoBlock = { removed: [], added: [] };
    while (lineIdx < rawOutputLines.length) {
      const curLine = rawOutputLines[lineIdx] as string;
      if (curLine.startsWith("+")) {
        currentBlock.added.push(curLine.slice(1));
      } else if (curLine.startsWith("-")) {
        currentBlock.removed.push(curLine.slice(1));
      } else if (curLine === "") {
        currentBlock.removed.push("");
        currentBlock.added.push("");
      } else if (!curLine.startsWith("\\ No newline")) {
        break;
      }
      lineIdx += 1;
    }
    collectedBlocks.push(currentBlock);
  }
  if (collectedBlocks.length === 0) {
    return null;
  }
  return { blocks: collectedBlocks, rest: rawOutputLines.slice(lineIdx).join("\n") };
}
export function withoutDiffEcho(output: string): string | null {
  return splitDiffEcho(output)?.rest ?? null;
}
function extractEmbeddedUnifiedDiff(output: string): { diff: string; rest: string } | null {
  const normalized = output.replace(/\r\n/g, "\n");
  const headerMatch = /(?:^|\n)(--- (?:a\/)?[^\n]+\n\+\+\+ (?:b\/)?[^\n]+\n@@[^\n]*@@[\s\S]*)$/m.exec(normalized);
  if (headerMatch && headerMatch[1]) {
    const startIdx = normalized.indexOf(headerMatch[1]);
    return {
      diff: headerMatch[1].trimEnd(),
      rest: normalized.slice(0, startIdx).trim(),
    };
  }
  const hunkMatch = /(?:^|\n)(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@[^\n]*\n[\s\S]*)$/m.exec(normalized);
  if (hunkMatch && hunkMatch[1]) {
    const startIdx = normalized.indexOf(hunkMatch[1]);
    return {
      diff: hunkMatch[1].trimEnd(),
      rest: normalized.slice(0, startIdx).trim(),
    };
  }
  return null;
}
export function withoutEmbeddedUnifiedDiff(output: string): string | null {
  return extractEmbeddedUnifiedDiff(output)?.rest ?? null;
}
export function diffFromEcho(output: string, path: string | null): DiffView | null {
  const parsedEcho = splitDiffEcho(output);
  if (!parsedEcho) {
    return null;
  }
  const reconstructedHunks = parsedEcho.blocks.map((b) => ({ rows: alignLines(b.removed, b.added) }));
  if (!reconstructedHunks.some((hunk) => hunk.rows.length > 0)) {
    return null;
  }
  return { path, hunks: reconstructedHunks };
}
export function extractDiff(item: MspItem): DiffView | null {
  const parsedArgs = parseArgs(item.args);
  if (!parsedArgs) {
    return null;
  }
  const targetPath = pickString(parsedArgs, PATH_KEYS);
  const oldTextKey = ["old_text", "oldText", "old_string", "oldString", "old_str", "find", "search", "old"].find((k) => typeof parsedArgs[k] === "string");
  const newTextKey = ["new_text", "newText", "new_string", "newString", "new_str", "replace", "new"].find((k) => typeof parsedArgs[k] === "string");
  if (oldTextKey && newTextKey) {
    return { path: targetPath, hunks: [{ rows: alignLines(lines(parsedArgs[oldTextKey]), lines(parsedArgs[newTextKey])) }] };
  }
  if (Array.isArray(parsedArgs["edits"])) {
    const editHunks: DiffHunk[] = [];
    for (const editEntry of parsedArgs["edits"] as unknown[]) {
      const editObj = editEntry && typeof editEntry === "object" ? (editEntry as Record<string, unknown>) : null;
      if (!editObj) {
        continue;
      }
      const oldStr = editObj["old_text"] ?? editObj["oldText"] ?? editObj["old_string"] ?? editObj["oldString"] ?? editObj["old_str"];
      const newStr = editObj["new_text"] ?? editObj["newText"] ?? editObj["new_string"] ?? editObj["newString"] ?? editObj["new_str"];
      if (typeof oldStr === "string" || typeof newStr === "string") {
        editHunks.push({ rows: alignLines(lines(oldStr), lines(newStr)) });
      }
    }
    if (editHunks.length > 0) {
      return { path: targetPath, hunks: editHunks };
    }
  }
  if (Array.isArray(parsedArgs["changes"])) {
    const patchParts: string[] = [];
    const changeHunks: DiffHunk[] = [];
    let firstChangePath: string | null = targetPath;
    for (const changeEntry of parsedArgs["changes"] as unknown[]) {
      const changeObj = changeEntry && typeof changeEntry === "object" ? (changeEntry as Record<string, unknown>) : null;
      if (!changeObj) {
        continue;
      }
      if (!firstChangePath && typeof changeObj["path"] === "string" && changeObj["path"].length > 0) {
        firstChangePath = changeObj["path"];
      }
      if (typeof changeObj["diff"] === "string" && changeObj["diff"].trim().length > 0) {
        patchParts.push(changeObj["diff"].trimEnd());
      } else {
        const oldStr = changeObj["old_text"] ?? changeObj["oldText"] ?? changeObj["old_string"] ?? changeObj["oldString"];
        const newStr = changeObj["new_text"] ?? changeObj["newText"] ?? changeObj["new_string"] ?? changeObj["newString"] ?? changeObj["content"];
        if (typeof oldStr === "string" || typeof newStr === "string") {
          changeHunks.push({ rows: alignLines(lines(oldStr), lines(newStr)) });
        }
      }
    }
    if (patchParts.length > 0) {
      return { path: firstChangePath, patch: patchParts.join("\n") };
    }
    if (changeHunks.length > 0) {
      return { path: firstChangePath, hunks: changeHunks };
    }
  }
  const rawPatchText = pickString(parsedArgs, ["patch", "diff", "input"]);
  if (rawPatchText && /^(\*\*\* |--- |\+\+\+ |@@|diff --git)/m.test(rawPatchText)) {
    return { path: targetPath, patch: rawPatchText };
  }
  const rawContentText = pickString(parsedArgs, ["content", "contents", "text", "file_text"]);
  if (rawContentText && toolKind(item.tool, parsedArgs) === "write") {
    return { path: targetPath, hunks: [{ rows: alignLines([], lines(rawContentText)) }] };
  }
  if (item.visibleOutput && !item.truncated) {
    const evaluatedKind = toolKind(item.tool, parsedArgs);
    if (evaluatedKind === "edit" || evaluatedKind === "write") {
      const fromEcho = diffFromEcho(item.visibleOutput, targetPath);
      if (fromEcho) {
        return fromEcho;
      }
      const embedded = extractEmbeddedUnifiedDiff(item.visibleOutput);
      if (embedded) {
        return { path: targetPath, patch: embedded.diff };
      }
    }
  }
  return null;
}
export function diffStats(diff: DiffView): { added: number; removed: number } {
  if ("patch" in diff) {
    let addedCount = 0;
    let removedCount = 0;
    for (const patchLine of diff.patch.split("\n")) {
      if (patchLine.startsWith("+") && !patchLine.startsWith("+++")) {
        addedCount += 1;
      } else if (patchLine.startsWith("-") && !patchLine.startsWith("---")) {
        removedCount += 1;
      }
    }
    return { added: addedCount, removed: removedCount };
  }
  let addedCount = 0;
  let removedCount = 0;
  for (const currentHunk of diff.hunks) {
    for (const rowItem of currentHunk.rows) {
      if (rowItem.kind === "add") {
        addedCount += 1;
      } else if (rowItem.kind === "del") {
        removedCount += 1;
      }
    }
  }
  return { added: addedCount, removed: removedCount };
}
export interface DiffLine {
  kind: "add" | "del" | "ctx" | "meta";
  text: string;
}
export function diffLines(diff: DiffView): DiffLine[] {
  const outputLines: DiffLine[] = [];
  if ("patch" in diff) {
    for (const patchLine of diff.patch.split("\n")) {
      if (/^(\+\+\+|---|\*\*\*|@@|diff )/.test(patchLine)) {
        outputLines.push({ kind: "meta", text: patchLine });
      } else if (patchLine.startsWith("+")) {
        outputLines.push({ kind: "add", text: patchLine.slice(1) });
      } else if (patchLine.startsWith("-")) {
        outputLines.push({ kind: "del", text: patchLine.slice(1) });
      } else {
        outputLines.push({ kind: "ctx", text: patchLine.startsWith(" ") ? patchLine.slice(1) : patchLine });
      }
    }
    return outputLines;
  }
  diff.hunks.forEach((hunkItem, hunkIdx) => {
    if (hunkIdx > 0) {
      outputLines.push({ kind: "meta", text: "..." });
    }
    for (const hunkRow of hunkItem.rows) {
      outputLines.push({ kind: hunkRow.kind === "same" ? "ctx" : hunkRow.kind, text: hunkRow.text });
    }
  });
  return outputLines;
}
export function mergeDiffLines(diffs: DiffView[]): DiffLine[] {
  const combinedDiffLines: DiffLine[] = [];
  diffs.forEach((diffItem, diffIdx) => {
    if (diffIdx > 0) {
      combinedDiffLines.push({ kind: "meta", text: "..." });
    }
    combinedDiffLines.push(...diffLines(diffItem));
  });
  return combinedDiffLines;
}
export interface ApprovalDescription {
  title: string;
  detail: string | null;
  mono: boolean;
}
export function describeApproval(request: ApprovalRequest): ApprovalDescription {
  const targetSubject = request.subject ?? { kind: "tool" };
  const assembledStagesCommand = targetSubject.stages?.map((s) => s.argv.join(" ")).join(" | ");
  switch (targetSubject.kind) {
    case "shell":
    case "command":
      return { title: "Run a shell command", detail: targetSubject.command ?? assembledStagesCommand ?? request.rawArgs ?? null, mono: true };
    case "fileWrite":
      return { title: "Write to a file", detail: targetSubject.path ?? targetSubject.target ?? null, mono: true };
    case "fileAccess": {
      const accessKind = targetSubject.access ? targetSubject.access.toLowerCase() : "access";
      const actionVerb = accessKind.includes("write") ? "Write to" : accessKind.includes("read") ? "Read" : "Access";
      return { title: `${actionVerb} a file`, detail: targetSubject.path ?? targetSubject.target ?? null, mono: true };
    }
    case "network": {
      const networkDestination = targetSubject.host
        ? `${targetSubject.protocol ? `${targetSubject.protocol}://` : ""}${targetSubject.host}${targetSubject.port ? `:${targetSubject.port}` : ""}`
        : (targetSubject.target ?? null);
      return { title: "Connect to the network", detail: networkDestination, mono: true };
    }
    case "process":
      return { title: "Start a process", detail: targetSubject.command ?? targetSubject.target ?? assembledStagesCommand ?? null, mono: true };
    case "tool": {
      const toolName = targetSubject.toolName ?? request.toolName ?? "tool";
      if (toolName.startsWith("machine_")) {
        const parsed = parseArgs(request.rawArgs);
        const action = pickString(parsed, ["action"]);
        const desc = describeMachineTool(toolName, parsed, false, null);
        const actionHint = action ? ` (${action})` : "";
        const formattedDetail = desc.subject
          ? `${desc.subject}${request.rawArgs ? `\n${request.rawArgs}` : ""}`
          : (request.rawArgs ?? null);
        return {
          title: `Run ${humanize(toolName).toLowerCase()}${actionHint}`,
          detail: formattedDetail,
          mono: true,
        };
      }
      return {
        title: `Use the ${humanize(toolName).toLowerCase()} tool`,
        detail: request.rawArgs ?? null,
        mono: true,
      };
    }
    default:
      return {
        title: `Allow ${humanize(targetSubject.kind).toLowerCase()}`,
        detail: targetSubject.command ?? targetSubject.path ?? targetSubject.target ?? request.rawArgs ?? null,
        mono: true,
      };
  }
}
export function modelDisplayName(modelId: string | null | undefined): string {
  if (!modelId) {
    return "Default model";
  }
  // The server files calls that carry no model id under this word.
  if (modelId === "unknown") {
    return "Unknown model";
  }
  return modelId.replace(/-contributor$/i, "");
}

const SAFE_MACHINE_IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp|gif)$/i;
const VALID_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
const SAFE_DATA_IMAGE_URI_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i;
const MACHINE_CONTROL_TIERS = new Set<MachineControlTier>(["os", "cdp", "ax", "hid"]);
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function isFiniteNumber(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val);
}

/**
 * Validates raster image MIME types allowed for machine-control image rendering.
 */
export function sanitizeMachineImageMimeType(mimeType: unknown): string | null {
  if (typeof mimeType !== "string") return null;
  const normalized = mimeType.trim().toLowerCase();
  return SAFE_MACHINE_IMAGE_MIME_RE.test(normalized) ? normalized : null;
}

/**
 * Allows only safe raster `data:image/(png|jpeg|jpg|webp|gif);base64,...` URIs
 * or same-origin `/api/...` paths. Rejects `javascript:`, `vbscript:`,
 * `data:image/svg+xml`, `data:text/html`, `//...`, and remote `http(s)://` URLs.
 */
export function sanitizeMachineImageSrc(src: unknown): string | null {
  if (typeof src !== "string") return null;
  const trimmed = src.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const dataMatch = SAFE_DATA_IMAGE_URI_RE.exec(trimmed);
  if (dataMatch) {
    const payload = dataMatch[2]!;
    if (!VALID_BASE64_RE.test(payload)) return null;
    return `data:${dataMatch[1]!.toLowerCase()};base64,${payload}`;
  }
  if (!trimmed.startsWith("/api/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null;
  }
  const pathEnd = trimmed.search(/[?#]/);
  const rawPath = pathEnd === -1 ? trimmed : trimmed.slice(0, pathEnd);
  if (!rawPath.startsWith("/api/") || rawPath.includes("//") || /%2e/i.test(rawPath)) {
    return null;
  }
  if (rawPath.split("/").some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (
    !decodedPath.startsWith("/api/") ||
    decodedPath.includes("\\") ||
    decodedPath.includes("//") ||
    /[\u0000-\u001f\u007f]/.test(decodedPath) ||
    decodedPath.split("/").some((seg) => seg === "." || seg === "..")
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, "http://ancilla.local");
    if (
      parsed.origin !== "http://ancilla.local" ||
      !parsed.pathname.startsWith("/api/") ||
      parsed.pathname.includes("//") ||
      parsed.pathname.split("/").some((seg) => seg === "." || seg === "..")
    ) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Resolves a validated `<img src>` from a `MachineTurnImage` object, or `null`
 * if neither `url` nor `base64` passes strict MIME/scheme/base64 checks.
 */
export function resolveMachineImageSrc(img: Pick<MachineTurnImage, "mimeType" | "base64" | "url">): string | null {
  if (typeof img.url === "string" && img.url.trim().length > 0) {
    return sanitizeMachineImageSrc(img.url);
  }
  if (typeof img.base64 === "string") {
    const trimmed = img.base64.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
    if (trimmed.toLowerCase().startsWith("data:")) {
      const hasExplicitMime = typeof img.mimeType === "string" && img.mimeType.trim().length > 0;
      if (hasExplicitMime && !sanitizeMachineImageMimeType(img.mimeType)) {
        return null;
      }
      return sanitizeMachineImageSrc(trimmed);
    }
    const safeMime = sanitizeMachineImageMimeType(img.mimeType || "image/png");
    if (!safeMime || !VALID_BASE64_RE.test(trimmed)) return null;
    return `data:${safeMime};base64,${trimmed}`;
  }
  return null;
}

function parseMachineRect(val: unknown): MachineRect | undefined {
  if (!isPlainObject(val)) return undefined;
  const x = val["x"];
  const y = val["y"];
  const width = val["width"];
  const height = val["height"];
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
    return undefined;
  }
  return { x, y, width, height };
}

function parseMachineWindowSummary(val: unknown): MachineWindowSummary | undefined {
  if (!isPlainObject(val)) return undefined;
  const title = val["title"];
  const appName = val["appName"];
  if (typeof title !== "string" || typeof appName !== "string") return undefined;
  const pid = isFiniteNumber(val["pid"]) ? val["pid"] : undefined;
  const startTime = isFiniteNumber(val["startTime"]) ? val["startTime"] : undefined;
  const bounds = parseMachineRect(val["bounds"]);
  return {
    id: typeof val["id"] === "string" ? val["id"] : "",
    title,
    appName,
    ...(pid !== undefined ? { pid } : {}),
    ...(startTime !== undefined ? { startTime } : {}),
    ...(bounds ? { bounds } : {}),
  };
}

function parseMachineAxElementSummary(val: unknown): MachineAxElementSummary | undefined {
  if (!isPlainObject(val)) return undefined;
  const ref = val["ref"];
  const role = val["role"];
  const name = val["name"];
  if (!isFiniteNumber(ref) || typeof role !== "string" || typeof name !== "string") {
    return undefined;
  }
  const bounds = parseMachineRect(val["bounds"]);
  return {
    ref,
    role,
    name,
    ...(bounds ? { bounds } : {}),
  };
}

function parseMachineProcessBind(val: unknown): MachineProcessBind | undefined {
  if (!isPlainObject(val)) return undefined;
  const pid = val["pid"];
  const startTime = val["startTime"];
  if (!isFiniteNumber(pid) || !isFiniteNumber(startTime)) return undefined;
  return {
    pid,
    startTime,
    ...(typeof val["windowId"] === "string" ? { windowId: val["windowId"] } : {}),
    ...(typeof val["appName"] === "string" ? { appName: val["appName"] } : {}),
  };
}

function parseMachineTimings(val: unknown): Record<string, number> | undefined {
  if (!isPlainObject(val)) return undefined;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_RECORD_KEYS.has(k)) continue;
    if (isFiniteNumber(v)) {
      out[k] = v;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function parseMachineReceipt(val: unknown): MachineActionReceipt | undefined {
  if (!isPlainObject(val)) return undefined;
  const action = val["action"];
  const tier = val["tier"];
  const elapsedMs = val["elapsedMs"];
  if (
    typeof action !== "string" ||
    action.length === 0 ||
    typeof tier !== "string" ||
    !MACHINE_CONTROL_TIERS.has(tier as MachineControlTier) ||
    !isFiniteNumber(elapsedMs) ||
    elapsedMs < 0
  ) {
    return undefined;
  }
  const activeWindow = parseMachineWindowSummary(val["activeWindow"]);
  const focusedElement = parseMachineAxElementSummary(val["focusedElement"]);
  const changedRect = parseMachineRect(val["changedRect"]);
  const targetBound = parseMachineProcessBind(val["targetBound"]);
  const timings = parseMachineTimings(val["timings"]);
  return {
    action,
    tier: tier as MachineControlTier,
    elapsedMs,
    ...(activeWindow ? { activeWindow } : {}),
    ...(focusedElement ? { focusedElement } : {}),
    ...(changedRect ? { changedRect } : {}),
    ...(targetBound ? { targetBound } : {}),
    ...(timings ? { timings } : {}),
  };
}

export interface ParsedMachineToolOutput {
  ok: boolean;
  data: Record<string, unknown>;
  text?: string;
  narration?: string;
  receipt?: MachineActionReceipt;
  error?: { code: string; message: string; retryable?: boolean };
  imagesCount?: number;
  images?: MachineTurnImage[];
}

/**
 * Safely parses `ApiAgentHost` / MCP serialized `machine_*` tool JSON output without throwing on partial or plain text.
 */
export function parseMachineToolOutput(visibleOutput?: string | null): ParsedMachineToolOutput | null {
  if (!visibleOutput || typeof visibleOutput !== "string") {
    return null;
  }
  const trimmed = visibleOutput.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) {
    return null;
  }
  const rec = parsed;
  const hasMachineShape =
    typeof rec["ok"] === "boolean" &&
    (typeof rec["receipt"] === "object" ||
      typeof rec["data"] === "object" ||
      typeof rec["error"] === "object" ||
      typeof rec["text"] === "string" ||
      Array.isArray(rec["images"]));
  if (!hasMachineShape) {
    return null;
  }

  const rawData = isPlainObject(rec["data"]) ? rec["data"] : {};
  const receipt = parseMachineReceipt(rec["receipt"]);
  const rawError = isPlainObject(rec["error"])
    ? (rec["error"] as { code?: unknown; message?: unknown; retryable?: unknown })
    : undefined;

  const rawImages = Array.isArray(rec["images"]) ? rec["images"] : undefined;
  const images: MachineTurnImage[] | undefined = rawImages
    ? rawImages
        .filter((img): img is Record<string, unknown> => isPlainObject(img))
        .map((img) => {
          const hasExplicitMime = typeof img["mimeType"] === "string";
          const safeMime = hasExplicitMime ? sanitizeMachineImageMimeType(img["mimeType"]) : "image/png";
          const safeUrl = sanitizeMachineImageSrc(img["url"]);
          const rawBase64 = typeof img["base64"] === "string"
            ? img["base64"]
            : typeof img["data"] === "string"
              ? img["data"]
              : undefined;
          let safeBase64: string | undefined;
          if (typeof rawBase64 === "string") {
            const trimmedB64 = rawBase64.trim();
            if (trimmedB64.toLowerCase().startsWith("data:")) {
              const checkedUri = sanitizeMachineImageSrc(trimmedB64);
              if (checkedUri && safeMime) {
                safeBase64 = checkedUri;
              }
            } else if (safeMime && VALID_BASE64_RE.test(trimmedB64)) {
              safeBase64 = trimmedB64;
            }
          }
          const width = isFiniteNumber(img["width"]) && img["width"] >= 0 ? img["width"] : undefined;
          const height = isFiniteNumber(img["height"]) && img["height"] >= 0 ? img["height"] : undefined;
          const base64Bytes = isFiniteNumber(img["base64Bytes"]) && img["base64Bytes"] >= 0 ? img["base64Bytes"] : undefined;
          return {
            mimeType: safeMime ?? "",
            ...(safeBase64 !== undefined ? { base64: safeBase64 } : {}),
            ...(safeUrl !== null ? { url: safeUrl } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(typeof img["displayId"] === "string" ? { displayId: img["displayId"] } : {}),
            ...(base64Bytes !== undefined ? { base64Bytes } : {}),
          };
        })
    : undefined;

  const imagesCount = isFiniteNumber(rec["imagesCount"]) && rec["imagesCount"] >= 0
    ? rec["imagesCount"]
    : undefined;

  return {
    ok: Boolean(rec["ok"]),
    data: rawData,
    ...(typeof rec["text"] === "string" ? { text: rec["text"] } : {}),
    ...(typeof rec["narration"] === "string" ? { narration: rec["narration"] } : {}),
    ...(receipt ? { receipt } : {}),
    ...(rawError && typeof rawError.message === "string"
      ? {
          error: {
            code: typeof rawError.code === "string" ? rawError.code : "error",
            message: rawError.message,
            ...(typeof rawError.retryable === "boolean" ? { retryable: rawError.retryable } : {}),
          },
        }
      : {}),
    ...(imagesCount !== undefined ? { imagesCount } : {}),
    ...(images ? { images } : {}),
  };
}
