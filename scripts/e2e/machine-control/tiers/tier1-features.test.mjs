import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GTK3_FIXTURE_SCRIPT,
  copyFixtureWorkspace,
  createCleanLoopbackEnv,
  createTempDir,
} from "../lib/config.mjs";
import { createApiClient, spawnCliServer } from "../lib/server-harness.mjs";

const DISPLAY_WIDTH = 1280;
const DISPLAY_HEIGHT = 800;

const GUI_ENV_KEYS = [
  "DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XAUTHORITY",
  "NO_AT_BRIDGE",
  "ACCESSIBILITY_ENABLED",
  "GTK_MODULES",
  "GIO_USE_VFS",
  "GTK_A11Y",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function innerTimeout(ctx, reserveMs = 4_000, floorMs = 5_000) {
  const total = Number(ctx?.meta?.timeoutMs) || 20_000;
  return Math.max(floorMs, total - reserveMs);
}

async function pollUntil(fn, { timeoutMs = 6_000, intervalMs = 60, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      lastValue = await fn();
      if (lastValue) return lastValue;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const extra = lastError ? ` (lastError: ${lastError.message})` : "";
  throw new assert.AssertionError({
    message: `Timed out after ${timeoutMs}ms waiting for ${label}${extra}`,
    operator: "pollUntil",
  });
}

function applyGuiEnv(childEnv, onCleanup) {
  const snapshot = {};
  for (const key of GUI_ENV_KEYS) {
    snapshot[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
  }
  onCleanup(() => {
    for (const key of GUI_ENV_KEYS) {
      if (snapshot[key] === undefined) delete process.env[key];
      else process.env[key] = snapshot[key];
    }
  });
  for (const [key, val] of Object.entries(childEnv || {})) {
    if (val === undefined || val === null) delete process.env[key];
    else process.env[key] = String(val);
  }
  delete process.env.NO_AT_BRIDGE;
}

async function setupGuiTest(ctx, guiOpts = {}, serverOpts = {}) {
  let gui;
  try {
    gui = await ctx.gui(guiOpts);
  } catch (err) {
    const msg = err?.message || String(err);
    if (/\bENOENT\b|xvfb-run|dbus-run-session|xfwm4/i.test(msg)) {
      ctx.gate(`GUI prerequisites unavailable: ${msg}`);
    }
    throw err;
  }
  applyGuiEnv(gui.childEnv, ctx.onCleanup);
  const srv = await ctx.server(serverOpts);
  return { gui, srv };
}

function skipIfLiveModelRequiredInMock(ctx) {
  if (ctx?.meta?.requiresLiveModel && ctx.mode === "mock") {
    ctx.skip("Test requires a live model and cannot run in mock mode");
  }
}

function extractToolPayload(res) {
  const raw = res?.parsed ?? res?.result?.structuredContent ?? null;
  if (!raw || typeof raw !== "object") {
    return { raw: null, data: {}, receipt: null, ok: !res?.isError };
  }
  const data = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : raw;
  const receipt = raw.receipt ?? data.receipt ?? res?.result?.receipt ?? null;
  const ok = typeof raw.ok === "boolean" ? raw.ok : !res?.isError;
  return { raw, data, receipt, ok };
}

const TOOL_SPECS = {
  observe: {
    label: "observe",
    directNames: [
      /^(?:machine_)?observe$/i,
      /^(?:machine_)?(?:screenshot|screen_observe|capture_screen)$/i,
    ],
    groupNames: [/^(?:machine_)?screen$/i],
    actions: ["observe", "screenshot", "capture"],
  },
  list_displays: {
    label: "list_displays",
    directNames: [
      /^(?:machine_)?list_displays$/i,
      /^(?:machine_)?(?:displays_list|get_displays)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:screen|displays?)$/i],
    actions: ["list_displays", "list", "displays"],
  },
  inspect: {
    label: "inspect",
    directNames: [
      /^(?:machine_)?inspect$/i,
      /^(?:machine_)?(?:inspect_region|screen_inspect|zoom)$/i,
    ],
    groupNames: [/^(?:machine_)?screen$/i],
    actions: ["inspect", "zoom", "crop"],
  },
  ax_query: {
    label: "ax_query",
    directNames: [
      /^(?:machine_)?ax_query$/i,
      /^(?:machine_)?(?:query_ax|ax_tree|accessibility(?:_query)?)$/i,
    ],
    groupNames: [/^(?:machine_)?ax$/i],
    actions: ["query", "ax_query", "inspect", "list"],
  },
  ax_press: {
    label: "press (AX)",
    directNames: [
      /^(?:machine_)?(?:ax_press|semantic_press)$/i,
      /^(?:machine_)?press$/i,
      /^(?:machine_)?ax_action$/i,
    ],
    groupNames: [/^(?:machine_)?ax$/i],
    actions: ["ax_press", "press", "click", "activate"],
  },
  ax_type: {
    label: "type (AX)",
    directNames: [
      /^(?:machine_)?(?:ax_type|semantic_type)$/i,
      /^(?:machine_)?type$/i,
      /^(?:machine_)?ax_action$/i,
    ],
    groupNames: [/^(?:machine_)?ax$/i],
    actions: ["ax_type", "type", "set_value", "input"],
  },
  ax_focus: {
    label: "focus (AX)",
    directNames: [
      /^(?:machine_)?(?:ax_focus|semantic_focus)$/i,
      /^(?:machine_)?focus$/i,
      /^(?:machine_)?ax_action$/i,
    ],
    groupNames: [/^(?:machine_)?ax$/i],
    actions: ["ax_focus", "focus"],
  },
  move: {
    label: "move",
    directNames: [
      /^(?:machine_)?move$/i,
      /^(?:machine_)?(?:mouse_move|pointer_move|move_mouse)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:mouse|pointer)$/i],
    actions: ["move"],
  },
  click: {
    label: "click",
    directNames: [
      /^(?:machine_)?click$/i,
      /^(?:machine_)?(?:mouse_click|pointer_click|gui_click)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:mouse|pointer)$/i],
    actions: ["click"],
  },
  double_click: {
    label: "double_click",
    directNames: [
      /^(?:machine_)?(?:double_click|mouse_double_click|pointer_double_click)$/i,
      /^(?:machine_)?click$/i,
    ],
    groupNames: [/^(?:machine_)?(?:mouse|pointer)$/i],
    actions: ["double_click", "click"],
  },
  drag: {
    label: "drag",
    directNames: [
      /^(?:machine_)?drag$/i,
      /^(?:machine_)?(?:mouse_drag|pointer_drag)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:mouse|pointer)$/i],
    actions: ["drag"],
  },
  scroll: {
    label: "scroll",
    directNames: [
      /^(?:machine_)?scroll$/i,
      /^(?:machine_)?(?:mouse_scroll|pointer_scroll|wheel)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:mouse|pointer)$/i],
    actions: ["scroll", "wheel"],
  },
  hold_mouse: {
    label: "hold_mouse",
    directNames: [
      /^(?:machine_)?hold_mouse$/i,
      /^(?:machine_)?(?:mouse_down|pointer_down)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:mouse|pointer)$/i],
    actions: ["hold_mouse", "hold", "down", "mouse_down"],
  },
  release_mouse: {
    label: "release_mouse",
    directNames: [
      /^(?:machine_)?release_mouse$/i,
      /^(?:machine_)?(?:mouse_up|pointer_up)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:mouse|pointer)$/i],
    actions: ["release_mouse", "release", "up", "mouse_up"],
  },
  type_text: {
    label: "type_text",
    directNames: [
      /^(?:machine_)?type_text$/i,
      /^(?:machine_)?(?:keyboard_type|key_type)$/i,
    ],
    groupNames: [/^(?:machine_)?keyboard$/i],
    actions: ["type_text", "type", "text"],
  },
  press_key: {
    label: "press_key",
    directNames: [
      /^(?:machine_)?press_key$/i,
      /^(?:machine_)?(?:key_press|hotkey|shortcut)$/i,
    ],
    groupNames: [/^(?:machine_)?keyboard$/i],
    actions: ["press_key", "press", "chord", "hotkey"],
  },
  hold_key: {
    label: "hold_key",
    directNames: [
      /^(?:machine_)?hold_key$/i,
      /^(?:machine_)?key_down$/i,
    ],
    groupNames: [/^(?:machine_)?keyboard$/i],
    actions: ["hold_key", "hold", "key_down", "down"],
  },
  release_key: {
    label: "release_key",
    directNames: [
      /^(?:machine_)?release_key$/i,
      /^(?:machine_)?key_up$/i,
    ],
    groupNames: [/^(?:machine_)?keyboard$/i],
    actions: ["release_key", "release", "key_up", "up"],
  },
  release_all: {
    label: "release_all",
    directNames: [
      /^(?:machine_)?release_all$/i,
      /^(?:machine_)?(?:release_inputs|clear_held)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:keyboard|mouse|pointer|input)$/i],
    actions: ["release_all"],
  },
  list_windows: {
    label: "list_windows",
    directNames: [
      /^(?:machine_)?list_windows$/i,
      /^(?:machine_)?(?:windows_list|window_list)$/i,
    ],
    groupNames: [/^(?:machine_)?window(?:s)?$/i],
    actions: ["list_windows", "list"],
  },
  focus_window: {
    label: "focus_window",
    directNames: [
      /^(?:machine_)?focus_window$/i,
      /^(?:machine_)?activate_window$/i,
    ],
    groupNames: [/^(?:machine_)?window(?:s)?$/i],
    actions: ["focus_window", "focus", "activate"],
  },
  move_resize_window: {
    label: "move_resize_window",
    directNames: [
      /^(?:machine_)?move_resize_window$/i,
      /^(?:machine_)?(?:resize_window|move_window)$/i,
    ],
    groupNames: [/^(?:machine_)?window(?:s)?$/i],
    actions: ["move_resize_window", "move_resize", "bounds", "resize"],
  },
  window_state: {
    label: "window_state",
    directNames: [
      /^(?:machine_)?window_state$/i,
      /^(?:machine_)?set_window_state$/i,
    ],
    groupNames: [/^(?:machine_)?window(?:s)?$/i],
    actions: ["window_state", "state", "minimize", "maximize", "restore", "close"],
  },
  open_app: {
    label: "open_app",
    directNames: [
      /^(?:machine_)?open_app$/i,
      /^(?:machine_)?(?:launch_app|open_target)$/i,
    ],
    groupNames: [/^(?:machine_)?(?:window(?:s)?|app)$/i],
    actions: ["open_app", "open", "launch"],
  },
  clipboard_read: {
    label: "clipboard_read",
    directNames: [/^(?:machine_)?clipboard_read$/i],
    groupNames: [/^(?:machine_)?clipboard$/i],
    actions: ["read", "clipboard_read", "get"],
  },
  clipboard_write: {
    label: "clipboard_write",
    directNames: [/^(?:machine_)?clipboard_write$/i],
    groupNames: [/^(?:machine_)?clipboard$/i],
    actions: ["write", "clipboard_write", "set"],
  },
  terminal_exec: {
    label: "terminal_exec",
    directNames: [
      /^(?:machine_)?terminal_exec$/i,
      /^(?:machine_)?(?:shell_exec|exec)$/i,
    ],
    groupNames: [/^(?:machine_)?terminal$/i],
    actions: ["exec", "run"],
  },
  terminal_session: {
    label: "terminal_session",
    directNames: [
      /^(?:machine_)?terminal_session$/i,
      /^(?:machine_)?(?:pty_session|shell_session)$/i,
    ],
    groupNames: [/^(?:machine_)?terminal$/i],
    actions: ["start", "create", "write", "read", "close", "kill", "session"],
  },
  fs_ops: {
    label: "fs_ops",
    directNames: [
      /^(?:machine_)?fs_ops$/i,
      /^(?:machine_)?(?:filesystem|fs)$/i,
    ],
    groupNames: [/^(?:machine_)?fs_ops$/i, /^(?:machine_)?(?:filesystem|fs)$/i],
    actions: ["list", "stat", "read", "write", "move"],
  },
  process_list: {
    label: "process_list",
    directNames: [/^(?:machine_)?process_list$/i],
    groupNames: [/^(?:machine_)?process(?:es)?$/i],
    actions: ["list", "process_list"],
  },
  process_inspect: {
    label: "process_inspect",
    directNames: [/^(?:machine_)?process_inspect$/i],
    groupNames: [/^(?:machine_)?process(?:es)?$/i],
    actions: ["inspect", "process_inspect"],
  },
  process_signal: {
    label: "process_signal",
    directNames: [/^(?:machine_)?process_signal$/i],
    groupNames: [/^(?:machine_)?process(?:es)?$/i],
    actions: ["signal", "process_signal", "kill"],
  },
  system_info: {
    label: "system_info",
    directNames: [/^(?:machine_)?system_info$/i],
    groupNames: [/^(?:machine_)?system(?:_info)?$/i],
    actions: ["info", "system_info", "system"],
  },
  env_info: {
    label: "env_info",
    directNames: [
      /^(?:machine_)?env_info$/i,
      /^(?:machine_)?system_info$/i,
    ],
    groupNames: [
      /^(?:machine_)?env(?:_info)?$/i,
      /^(?:machine_)?system(?:_info)?$/i,
    ],
    actions: ["env", "env_info", "environment"],
  },
  wait_for: {
    label: "wait_for",
    directNames: [/^(?:machine_)?wait_for$/i],
    groupNames: [/^(?:machine_)?wait_for$/i],
    actions: [],
  },
  batch: {
    label: "batch",
    directNames: [/^(?:machine_)?batch$/i],
    groupNames: [/^(?:machine_)?batch$/i],
    actions: [],
  },
};

function getActionPropertyKey(tool) {
  const props = tool?.schema?.properties;
  if (!props || typeof props !== "object") return null;
  for (const key of ["action", "op", "operation", "command", "kind"]) {
    if (props[key]) return key;
  }
  return null;
}

function getActionEnum(tool, actionKey) {
  if (!actionKey) return null;
  const prop = tool?.schema?.properties?.[actionKey];
  return Array.isArray(prop?.enum) ? prop.enum : null;
}

function resolveToolDescriptor(discovery, specKey, preferredAction = null) {
  const spec = TOOL_SPECS[specKey];
  if (!spec) {
    throw new Error(`Unknown internal TOOL_SPECS key: ${specKey}`);
  }
  const tools = discovery?.tools || [];

  for (const re of spec.directNames) {
    const matches = tools.filter((t) => re.test(t.name));
    for (const direct of matches) {
      const actionKey = getActionPropertyKey(direct);
      const actionEnum = getActionEnum(direct, actionKey);
      let resolvedAction = null;
      if (actionKey && actionEnum) {
        const candidates = preferredAction ? [preferredAction, ...spec.actions] : spec.actions;
        resolvedAction = candidates.find((a) => actionEnum.includes(a)) ?? null;
        if (
          !resolvedAction &&
          candidates.length > 0 &&
          ["action", "op", "operation", "command"].includes(actionKey)
        ) {
          continue;
        }
      } else if (actionKey && preferredAction) {
        resolvedAction = preferredAction;
      }
      return { tool: direct, isGrouped: false, actionKey, actionValue: resolvedAction };
    }
  }

  for (const re of spec.groupNames) {
    const matches = tools.filter((t) => re.test(t.name));
    for (const grouped of matches) {
      const actionKey = getActionPropertyKey(grouped) || "action";
      const actionEnum = getActionEnum(grouped, actionKey);
      const candidates = preferredAction ? [preferredAction, ...spec.actions] : spec.actions;
      if (!actionEnum) {
        return { tool: grouped, isGrouped: true, actionKey, actionValue: candidates[0] ?? null };
      }
      const matched = candidates.find((a) => actionEnum.includes(a));
      if (matched) {
        return { tool: grouped, isGrouped: true, actionKey, actionValue: matched };
      }
    }
  }

  const available = [...(discovery?.toolNames || [])].join(", ");
  throw new assert.AssertionError({
    message: `Required machine capability "${spec.label}" not exposed. Available tools: [${available}]`,
    operator: "resolveToolDescriptor",
  });
}

function pickSchemaKey(props, candidates) {
  for (const k of candidates) {
    if (Object.prototype.hasOwnProperty.call(props, k)) return k;
  }
  return null;
}

function buildSchemaAwareArgs(resolved, logicalArgs = {}) {
  const { tool, isGrouped, actionKey, actionValue } = resolved;
  const props = tool?.schema?.properties || {};
  const propKeys = Object.keys(props);
  const out = {};

  if ((isGrouped || (actionKey && (actionValue || logicalArgs.action))) && actionKey && (actionValue || logicalArgs.action)) {
    out[actionKey] = actionValue ?? logicalArgs.action;
  }

  if (propKeys.length === 0) {
    return { ...logicalArgs, ...out };
  }

  const assignFirst = (candidates, val) => {
    if (val === undefined) return false;
    const key = pickSchemaKey(props, candidates);
    if (key) {
      out[key] = val;
      return true;
    }
    return false;
  };

  if (logicalArgs.region && typeof logicalArgs.region === "object") {
    const regionKey = pickSchemaKey(props, ["region", "rect", "bounds", "area", "box"]);
    if (regionKey) {
      out[regionKey] = logicalArgs.region;
    } else {
      assignFirst(["x", "left"], logicalArgs.region.x);
      assignFirst(["y", "top"], logicalArgs.region.y);
      assignFirst(["width", "w"], logicalArgs.region.width);
      assignFirst(["height", "h"], logicalArgs.region.height);
    }
  }

  assignFirst(["x"], logicalArgs.x);
  assignFirst(["y"], logicalArgs.y);
  assignFirst(["width", "w"], logicalArgs.width);
  assignFirst(["height", "h"], logicalArgs.height);
  assignFirst(["coordSpace", "coordinateSpace", "coordsMode", "space", "coordMode"], logicalArgs.coordSpace);
  assignFirst(["format", "mimeType", "imageFormat"], logicalArgs.format);
  assignFirst(["diff", "includeChangedRect", "changedRect", "delta"], logicalArgs.diff);
  assignFirst(["displayId", "display", "screenId"], logicalArgs.displayId);
  assignFirst(["ref", "elementRef", "targetRef", "id", "elementId"], logicalArgs.ref);
  assignFirst(["target", "selector", "name", "label", "elementName"], logicalArgs.target);
  assignFirst(["label", "elementLabel"], logicalArgs.label);
  assignFirst(["text", "value", "input"], logicalArgs.text);
  assignFirst(["button", "btn", "mouseButton"], logicalArgs.button);
  assignFirst(["count", "clicks", "clickCount"], logicalArgs.count);
  assignFirst(["from", "start", "source"], logicalArgs.from);
  assignFirst(["to", "end", "dest", "destination"], logicalArgs.to);
  assignFirst(["fromX", "startX", "x1"], logicalArgs.from?.x);
  assignFirst(["fromY", "startY", "y1"], logicalArgs.from?.y);
  assignFirst(["toX", "endX", "x2"], logicalArgs.to?.x);
  assignFirst(["toY", "endY", "y2"], logicalArgs.to?.y);
  assignFirst(["dx", "deltaX", "horizontal"], logicalArgs.dx);
  assignFirst(["dy", "deltaY", "vertical"], logicalArgs.dy);
  assignFirst(["direction", "dir"], logicalArgs.direction);
  assignFirst(["amount", "steps", "clicks"], logicalArgs.amount);
  assignFirst(["steps"], logicalArgs.steps);
  assignFirst(["durationMs", "duration"], logicalArgs.durationMs);
  assignFirst(["keys", "chord", "shortcut", "combo"], logicalArgs.keys);
  assignFirst(["key"], logicalArgs.key);
  assignFirst(["modifiers", "mods"], logicalArgs.modifiers);
  assignFirst(["pid", "processId"], logicalArgs.pid);
  assignFirst(["windowId", "id", "winId", "handle"], logicalArgs.windowId);
  assignFirst(["title", "windowTitle", "app"], logicalArgs.title);
  assignFirst(["bounds", "rect"], logicalArgs.bounds);
  assignFirst(["state", "windowState", "mode"], logicalArgs.state);
  assignFirst(["executable", "command", "cmd", "target", "app", "path"], logicalArgs.executable);
  assignFirst(["args", "arguments", "argv"], logicalArgs.args);
  assignFirst(["kind", "type", "mode", "condition"], logicalArgs.kind);
  assignFirst(["imageBase64", "image", "data", "base64", "pngBase64"], logicalArgs.imageBase64);
  assignFirst(["mimeType", "contentType"], logicalArgs.mimeType);
  assignFirst(["command", "cmd", "script"], logicalArgs.command);
  assignFirst(["cwd", "workingDirectory", "dir"], logicalArgs.cwd);
  assignFirst(["sessionId", "id", "terminalId"], logicalArgs.sessionId);
  assignFirst(["input", "data", "stdin", "chars"], logicalArgs.stdin);
  assignFirst(["path", "filePath", "targetPath"], logicalArgs.path);
  assignFirst(["dest", "destination", "to", "newPath", "target"], logicalArgs.dest);
  assignFirst(["content", "data", "text"], logicalArgs.content);
  assignFirst(["signal", "sig"], logicalArgs.signal);
  assignFirst(["name", "elementName", "label"], logicalArgs.waitTargetName);
  assignFirst(["contains", "text", "value", "pattern", "name"], logicalArgs.waitText);
  assignFirst(["name", "pattern", "contains", "text"], logicalArgs.waitName);
  assignFirst(["role"], logicalArgs.role);
  assignFirst(["timeoutMs", "timeout"], logicalArgs.timeoutMs);
  assignFirst(["settleMs", "stableMs", "quietMs"], logicalArgs.settleMs);
  assignFirst(["steps", "actions", "macro"], logicalArgs.steps);
  assignFirst(["targetBind", "bind", "processBind"], logicalArgs.targetBind);
  assignFirst(["prevSeq", "sinceSeq", "lastSeq"], logicalArgs.prevSeq);
  assignFirst(["prevTableId", "tableId"], logicalArgs.prevTableId);
  assignFirst(["tableId"], logicalArgs.tableId);
  assignFirst(["env", "environment"], logicalArgs.env);
  assignFirst(["includeEnv", "withEnv"], logicalArgs.includeEnv);

  if (tool?.schema?.additionalProperties !== false) {
    for (const [k, v] of Object.entries(logicalArgs)) {
      if (v !== undefined && !(k in out) && k !== "waitName" && k !== "stdin" && k !== "executable") {
        // Only preserve extra keys when schema has no matching alias yet and allows them
        if (k === "targetBind" || k === "coordSpace") {
          out[k] = v;
        }
      }
    }
  }

  return out;
}

async function invokeTool(ctx, srv, discovery, specKey, logicalArgs = {}, { preferredAction = null, timeoutMs } = {}) {
  const resolved = resolveToolDescriptor(discovery, specKey, preferredAction);
  const args = buildSchemaAwareArgs(resolved, logicalArgs);
  const res = await ctx.contracts.callMcpTool(srv.client, {
    mcpToken: srv.mcpToken,
    name: resolved.tool.name,
    arguments: args,
    timeoutMs: timeoutMs ?? innerTimeout(ctx),
  });
  const payload = extractToolPayload(res);
  return { ...payload, res, toolName: resolved.tool.name, args };
}

function getAxElementsList(data, res) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.elements)) return data.elements;
  if (Array.isArray(res?.parsed?.elements)) return res.parsed.elements;
  return [];
}

function findAxElement(elements, matcher) {
  for (const el of elements) {
    if (matcher(el)) return el;
  }
  return null;
}

function getElementRef(el) {
  return el?.ref ?? el?.index ?? el?.id;
}

function assertScreenOutput(ctx, res, data, receipt, opts = {}) {
  const images = Array.isArray(res?.images) && res.images.length > 0
    ? res.images
    : Array.isArray(data?.images) && data.images.length > 0
      ? data.images
      : data?.image
        ? [data.image]
        : data?.base64 || data?.data
          ? [{ mimeType: data.mimeType || "image/png", base64: data.base64 || data.data, width: data.width, height: data.height }]
          : [];

  const changedRect = data?.changedRect ?? receipt?.changedRect ?? res?.parsed?.changedRect ?? null;
  const imgInput = {
    images,
    changedRect,
  };
  return ctx.contracts.assertScreenImage(imgInput, opts);
}

function spawnWorkerProcess(wsDir, extraArgs = [], onCleanup) {
  const proc = spawn(process.execPath, [join(wsDir, "src", "worker.mjs"), ...extraArgs], {
    cwd: wsDir,
    env: createCleanLoopbackEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (c) => {
    stdout += c.toString("utf8");
  });
  proc.stderr?.on("data", (c) => {
    stderr += c.toString("utf8");
  });
  onCleanup(() => {
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch {
        /* ignore ESRCH */
      }
    }
  });
  return {
    proc,
    pid: proc.pid,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function getArrayField(data, keys) {
  if (Array.isArray(data)) return data;
  for (const k of keys) {
    if (Array.isArray(data?.[k])) return data[k];
  }
  return null;
}

function extractStdout(data, res) {
  return String(data?.stdout ?? data?.output ?? res?.text ?? "");
}

function formatChord(keys, tool) {
  const props = tool?.schema?.properties || {};
  if (props.keys?.type === "array" || props.chord?.type === "array") {
    return keys;
  }
  return keys.join("+");
}

function findToolFromList(openAiTools, directPatterns, groupPatterns, actions = []) {
  const normalized = (openAiTools || []).map((t) =>
    t?.type === "function" && t.function
      ? { name: t.function.name, schema: t.function.parameters }
      : { name: t?.name, schema: t?.inputSchema ?? t?.parameters },
  );
  for (const re of directPatterns) {
    const matches = normalized.filter((t) => re.test(t.name || ""));
    for (const found of matches) {
      const actionKey = getActionPropertyKey(found);
      const actionEnum = getActionEnum(found, actionKey);
      let actionValue = null;
      if (actionKey && actionEnum && actions.length > 0) {
        actionValue = actions.find((a) => actionEnum.includes(a)) ?? null;
        if (!actionValue && ["action", "op", "operation", "command"].includes(actionKey)) {
          continue;
        }
      }
      return { tool: found, isGrouped: false, actionKey, actionValue };
    }
  }
  for (const re of groupPatterns) {
    const matches = normalized.filter((t) => re.test(t.name || ""));
    for (const found of matches) {
      const actionKey = getActionPropertyKey(found) || "action";
      const actionEnum = getActionEnum(found, actionKey);
      if (!actionEnum) {
        return { tool: found, isGrouped: true, actionKey, actionValue: actions[0] ?? null };
      }
      const matched = actions.find((a) => actionEnum.includes(a));
      if (matched) {
        return { tool: found, isGrouped: true, actionKey, actionValue: matched };
      }
      if (actions.length === 0) {
        return { tool: found, isGrouped: true, actionKey, actionValue: actionEnum[0] ?? null };
      }
    }
  }
  return null;
}

function resolveWaitKind(discovery, candidates) {
  const waitDesc = resolveToolDescriptor(discovery, "wait_for");
  const props = waitDesc.tool?.schema?.properties || {};
  const kindProp = props.kind ?? props.type ?? props.mode ?? props.condition;
  const kindEnum = Array.isArray(kindProp?.enum) ? kindProp.enum : null;
  if (kindEnum && kindEnum.length > 0) {
    return candidates.find((c) => kindEnum.includes(c)) ?? kindEnum[0];
  }
  return candidates[0];
}

function sanitizeSafetyOutcome(call) {
  const raw = call?.raw && typeof call.raw === "object" ? { ...call.raw } : null;
  if (raw) {
    if (raw.receipt && typeof raw.receipt === "object") {
      const { timings: _timings, ...restReceipt } = raw.receipt;
      raw.receipt = restReceipt;
    }
    if (raw.data && typeof raw.data === "object") {
      const { receipt: _dataReceipt, stderr: _stderr, stdout: _stdout, output: _output, ...restData } = raw.data;
      raw.data = restData;
    }
    delete raw.stderr;
    delete raw.stdout;
    return raw;
  }
  const res = call?.res && typeof call.res === "object" ? { ...call.res } : {};
  return {
    ok: call?.ok ?? !res.isError,
    isError: res.isError,
    error: res.error,
    message: res.error?.message ?? (!res.parsed ? res.text : undefined),
  };
}

export const TIER1_TESTS = [
  // =========================================================================
  // F01: Screen & Multi-Display Perception (5 tests)
  // =========================================================================
  {
    id: "T1-F01-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const call = await invokeTool(ctx, srv, discovery, "observe", { format: "png" });
      assert.equal(call.res.isError, false, `observe failed: ${call.res.text}`);
      const img = assertScreenOutput(ctx, call.res, call.data, call.receipt, {
        minWidth: DISPLAY_WIDTH,
        minHeight: DISPLAY_HEIGHT,
        maxWidth: DISPLAY_WIDTH,
        maxHeight: DISPLAY_HEIGHT,
      });
      ctx.contracts.assertActionReceipt(call.receipt);
      return { width: img.width, height: img.height, mimeType: img.mimeType };
    },
  },

  {
    id: "T1-F01-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const call = await invokeTool(ctx, srv, discovery, "list_displays", {});
      assert.equal(call.res.isError, false, `list_displays failed: ${call.res.text}`);
      const displays = getArrayField(call.data, ["displays", "screens", "monitors"]);
      assert.ok(Array.isArray(displays) && displays.length >= 1, `Expected >= 1 display, got ${JSON.stringify(call.data)}`);
      const primary = displays.find((d) => d?.primary === true || d?.isPrimary === true) ?? displays[0];
      assert.ok(primary && (typeof primary.id === "string" || typeof primary.id === "number"), "Display missing id");
      const width = primary.width ?? primary.bounds?.width;
      const height = primary.height ?? primary.bounds?.height;
      const scale = primary.scale ?? primary.scaleFactor ?? 1;
      assert.equal(width, DISPLAY_WIDTH, `Expected display width ${DISPLAY_WIDTH}, got ${width}`);
      assert.equal(height, DISPLAY_HEIGHT, `Expected display height ${DISPLAY_HEIGHT}, got ${height}`);
      assert.ok(typeof scale === "number" && scale > 0, `Expected positive display scale, got ${scale}`);
      ctx.contracts.assertActionReceipt(call.receipt);
      return { count: displays.length, primaryId: primary.id, width, height, scale };
    },
  },

  {
    id: "T1-F01-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      assert.ok(rects.submit_button, "GTK3 fixture missing submit_button rect");

      const pad = 16;
      const rx = Math.max(0, rects.submit_button.x - pad);
      const ry = Math.max(0, rects.submit_button.y - pad);
      const rw = Math.min(DISPLAY_WIDTH - rx, rects.submit_button.width + pad * 2);
      const rh = Math.min(DISPLAY_HEIGHT - ry, rects.submit_button.height + pad * 2);

      const call = await invokeTool(ctx, srv, discovery, "inspect", {
        region: { x: rx, y: ry, width: rw, height: rh },
        x: rx,
        y: ry,
        width: rw,
        height: rh,
        format: "png",
      });
      assert.equal(call.res.isError, false, `inspect failed: ${call.res.text}`);
      const expectedScale = Math.min(4, 640 / Math.max(rw, rh));
      const expectedW = Math.max(1, Math.min(640, Math.round(rw * expectedScale)));
      const expectedH = Math.max(1, Math.min(640, Math.round(rh * expectedScale)));
      const img = assertScreenOutput(ctx, call.res, call.data, call.receipt, {
        minWidth: Math.max(20, expectedW - 16),
        minHeight: Math.max(16, expectedH - 16),
        maxWidth: Math.min(640, expectedW + 16),
        maxHeight: Math.min(640, expectedH + 16),
      });
      const expectedAspect = rw / rh;
      const actualAspect = img.width / img.height;
      assert.ok(
        Math.abs(actualAspect - expectedAspect) <= 0.12,
        `inspect aspect ratio mismatch: expected ~${expectedAspect.toFixed(3)}, got ${actualAspect.toFixed(3)} (${img.width}x${img.height} from ${rw}x${rh})`,
      );
      const metaRegion = call.data.region ?? call.data.bounds ?? call.data;
      if (metaRegion && typeof metaRegion.x === "number") {
        assert.ok(Math.abs(metaRegion.x - rx) <= 4, `inspect metadata x=${metaRegion.x} mismatches ${rx}`);
        assert.ok(Math.abs(metaRegion.y - ry) <= 4, `inspect metadata y=${metaRegion.y} mismatches ${ry}`);
      }
      ctx.contracts.assertActionReceipt(call.receipt);
      return { region: { x: rx, y: ry, width: rw, height: rh }, image: { width: img.width, height: img.height } };
    },
  },

  {
    id: "T1-F01-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();

      // Establish baseline frame in change-gated cache
      const base1 = await invokeTool(ctx, srv, discovery, "observe", { format: "png", diff: true });
      assert.equal(base1.res.isError, false, `Baseline observe failed: ${base1.res.text}`);

      // Mutate GTK3 status label by clicking submit_button
      const clickCall = await invokeTool(ctx, srv, discovery, "click", {
        x: rects.submit_button.cx,
        y: rects.submit_button.cy,
        button: "left",
      });
      assert.equal(clickCall.res.isError, false, `submit click failed: ${clickCall.res.text}`);
      await pollUntil(
        async () => {
          const st = await gui.readAppState();
          return st.submitCount >= 1 ? st : null;
        },
        { label: "submitCount >= 1 after click" },
      );

      const changed = await invokeTool(ctx, srv, discovery, "observe", { format: "png", diff: true });
      assert.equal(changed.res.isError, false, `Post-mutation observe failed: ${changed.res.text}`);
      const img = assertScreenOutput(ctx, changed.res, changed.data, changed.receipt, {
        minWidth: 1,
        minHeight: 1,
        requireChangedRect: true,
      });
      assert.ok(
        img.changedRect.x >= 0 &&
          img.changedRect.y >= 0 &&
          img.changedRect.x + img.changedRect.width <= DISPLAY_WIDTH &&
          img.changedRect.y + img.changedRect.height <= DISPLAY_HEIGHT,
        `changedRect out of display bounds: ${JSON.stringify(img.changedRect)}`,
      );
      return { changedRect: img.changedRect };
    },
  },

  {
    id: "T1-F01-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const displaysCall = await invokeTool(ctx, srv, discovery, "list_displays", {});
      assert.equal(displaysCall.res.isError, false, `list_displays failed: ${displaysCall.res.text}`);
      const displays = getArrayField(displaysCall.data, ["displays", "screens", "monitors"]);
      assert.ok(Array.isArray(displays) && displays.length >= 1, "Expected >= 1 mock display");
      const primary = displays.find((d) => d?.primary === true || d?.isPrimary === true) ?? displays[0];
      const dw = primary.width ?? primary.bounds?.width ?? DISPLAY_WIDTH;
      const dh = primary.height ?? primary.bounds?.height ?? DISPLAY_HEIGHT;

      const moveCenter = await invokeTool(ctx, srv, discovery, "move", {
        x: 500,
        y: 250,
        coordSpace: "norm1000",
      });
      assert.equal(moveCenter.res.isError, false, `norm1000 move(500,250) failed: ${moveCenter.res.text}`);
      const px = moveCenter.data.x ?? moveCenter.data.pixelX ?? moveCenter.data.coords?.x ?? moveCenter.receipt?.x;
      const py = moveCenter.data.y ?? moveCenter.data.pixelY ?? moveCenter.data.coords?.y ?? moveCenter.receipt?.y;
      assert.equal(typeof px, "number", `Expected translated pixel x in response: ${JSON.stringify(moveCenter.data)}`);
      assert.equal(typeof py, "number", `Expected translated pixel y in response: ${JSON.stringify(moveCenter.data)}`);
      assert.ok(Math.abs(px - Math.round(0.5 * dw)) <= 2, `norm1000 x=500 mapped to ${px}, expected ~${Math.round(0.5 * dw)}`);
      assert.ok(Math.abs(py - Math.round(0.25 * dh)) <= 2, `norm1000 y=250 mapped to ${py}, expected ~${Math.round(0.25 * dh)}`);

      const moveOrigin = await invokeTool(ctx, srv, discovery, "move", {
        x: 0,
        y: 0,
        coordSpace: "norm1000",
      });
      assert.equal(moveOrigin.res.isError, false, `norm1000 move(0,0) failed: ${moveOrigin.res.text}`);
      const ox = moveOrigin.data.x ?? moveOrigin.data.pixelX ?? moveOrigin.data.coords?.x ?? moveOrigin.receipt?.x;
      const oy = moveOrigin.data.y ?? moveOrigin.data.pixelY ?? moveOrigin.data.coords?.y ?? moveOrigin.receipt?.y;
      assert.equal(ox, 0, `norm1000 (0,0) expected x=0, got ${ox}`);
      assert.equal(oy, 0, `norm1000 (0,0) expected y=0, got ${oy}`);
      return { displayWidth: dw, displayHeight: dh, mappedCenter: { px, py } };
    },
  },

  // =========================================================================
  // F02: AX Perception & Semantic Actions (5 tests)
  // =========================================================================
  {
    id: "T1-F02-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const call = await invokeTool(ctx, srv, discovery, "ax_query", {});
      assert.equal(call.res.isError, false, `ax_query failed: ${call.res.text}`);
      const elements = ctx.contracts.assertAxElements(call.data, {
        minCount: 4,
        requiredRoles: ["button", "text"],
        requiredNames: ["Submit", "primary_input"],
        requireTableRefs: true,
      });
      ctx.contracts.assertActionReceipt(call.receipt, { expectedTier: "ax" });
      return { elementCount: elements.length };
    },
  },

  {
    id: "T1-F02-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const q = await invokeTool(ctx, srv, discovery, "ax_query", {});
      assert.equal(q.res.isError, false, `ax_query failed: ${q.res.text}`);
      const elements = getAxElementsList(q.data, q.res);
      const submitEl = findAxElement(elements, (el) =>
        `${el.name || ""} ${el.label || ""} ${el.text || ""}`.toLowerCase().includes("submit"),
      );
      assert.ok(submitEl, "Could not locate Submit button in AX elements");
      const ref = getElementRef(submitEl);
      assert.ok(ref !== undefined, "Submit AX element missing ref/index/id");

      const pressCall = await invokeTool(ctx, srv, discovery, "ax_press", { ref }, { preferredAction: "press" });
      assert.equal(pressCall.res.isError, false, `semantic press failed: ${pressCall.res.text}`);
      ctx.contracts.assertActionReceipt(pressCall.receipt, { expectedTier: "ax" });

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.submitCount === 1 ? cur : null;
        },
        { label: "submitCount === 1 after semantic press" },
      );
      assert.match(st.statusText, /Submitted:/);
      return { ref, submitCount: st.submitCount };
    },
  },

  {
    id: "T1-F02-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const q = await invokeTool(ctx, srv, discovery, "ax_query", {});
      assert.equal(q.res.isError, false, `ax_query failed: ${q.res.text}`);
      const elements = getAxElementsList(q.data, q.res);
      const entryEl = findAxElement(
        elements,
        (el) =>
          `${el.name || ""} ${el.label || ""}`.toLowerCase().includes("primary_input") ||
          (String(el.role || "").toLowerCase().includes("text") &&
            !String(el.role || "").toLowerCase().includes("password") &&
            !`${el.name || ""}`.toLowerCase().includes("secret")),
      );
      assert.ok(entryEl, "Could not locate primary_input in AX elements");
      const ref = getElementRef(entryEl);

      const targetText = "Ancilla Semantic AX Input";
      const typeCall = await invokeTool(
        ctx,
        srv,
        discovery,
        "ax_type",
        { ref, text: targetText },
        { preferredAction: "type" },
      );
      assert.equal(typeCall.res.isError, false, `semantic type failed: ${typeCall.res.text}`);
      ctx.contracts.assertActionReceipt(typeCall.receipt, { expectedTier: "ax" });

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.textEntryValue === targetText ? cur : null;
        },
        { label: "textEntryValue updated via semantic type" },
      );
      return { ref, textEntryValue: st.textEntryValue };
    },
  },

  {
    id: "T1-F02-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const q1 = await invokeTool(ctx, srv, discovery, "ax_query", {});
      assert.equal(q1.res.isError, false, `ax_query #1 failed: ${q1.res.text}`);
      const prevSeq = typeof q1.data.seq === "number" ? q1.data.seq : undefined;
      const prevTableId = typeof q1.data.tableId === "string" ? q1.data.tableId : undefined;

      const q2 = await invokeTool(ctx, srv, discovery, "ax_query", { prevSeq, prevTableId });
      assert.equal(q2.res.isError, false, `ax_query #2 failed: ${q2.res.text}`);
      assert.equal(
        q2.data.unchanged,
        true,
        `Expected unchanged=true on unmodified AX tree, got ${JSON.stringify(q2.data)}`,
      );

      // Mutate UI state via submit button
      const elements = getAxElementsList(q1.data, q1.res);
      const submitEl = findAxElement(elements, (el) =>
        `${el.name || ""} ${el.label || ""} ${el.text || ""}`.toLowerCase().includes("submit"),
      );
      assert.ok(submitEl, "Missing Submit button in AX tree");
      const press = await invokeTool(
        ctx,
        srv,
        discovery,
        "ax_press",
        { ref: getElementRef(submitEl) },
        { preferredAction: "press" },
      );
      assert.equal(press.res.isError, false, `press failed: ${press.res.text}`);
      await pollUntil(async () => ((await gui.readAppState()).submitCount >= 1 ? true : null), {
        label: "submitCount >= 1",
      });

      const q3 = await invokeTool(ctx, srv, discovery, "ax_query", {
        prevSeq: typeof q2.data.seq === "number" ? q2.data.seq : prevSeq,
        prevTableId: typeof q2.data.tableId === "string" ? q2.data.tableId : prevTableId,
      });
      assert.equal(q3.res.isError, false, `ax_query #3 failed: ${q3.res.text}`);
      assert.equal(q3.data.unchanged, false, `Expected unchanged=false after mutation, got ${JSON.stringify(q3.data)}`);
      const els3 = ctx.contracts.assertAxElements(q3.data, { minCount: 3 });
      return { seq1: q1.data.seq, seq3: q3.data.seq, elementsAfter: els3.length };
    },
  },

  {
    id: "T1-F02-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const secret = "S3cr3tPassw0rd!99";

      await invokeTool(ctx, srv, discovery, "click", {
        x: rects.secret_password_input.cx,
        y: rects.secret_password_input.cy,
        button: "left",
      });
      await invokeTool(ctx, srv, discovery, "type_text", { text: secret });
      await pollUntil(
        async () => {
          const st = await gui.readAppState();
          return st.passwordLength === secret.length ? st : null;
        },
        { label: "password input length recorded" },
      );

      const q = await invokeTool(ctx, srv, discovery, "ax_query", {});
      assert.equal(q.res.isError, false, `ax_query failed: ${q.res.text}`);
      ctx.contracts.assertAxElements(q.data, {
        minCount: 3,
        requiredNames: ["Submit"],
        forbiddenSubstrings: [secret],
      });
      assert.equal(
        q.res.text.includes(secret),
        false,
        "Raw secret password leaked into ax_query serialized text",
      );
      return { passwordRedacted: true };
    },
  },

  // =========================================================================
  // F03: Mouse & Pointer Automation (6 tests)
  // =========================================================================
  {
    id: "T1-F03-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const pz = rects.pointer_zone;
      const targetX = pz.cx + 25;
      const targetY = pz.cy + 4;

      const m1 = await invokeTool(ctx, srv, discovery, "move", { x: pz.cx - 25, y: pz.cy });
      assert.equal(m1.res.isError, false, `move #1 failed: ${m1.res.text}`);
      const m2 = await invokeTool(ctx, srv, discovery, "move", { x: targetX, y: targetY });
      assert.equal(m2.res.isError, false, `move #2 failed: ${m2.res.text}`);
      ctx.contracts.assertActionReceipt(m2.receipt, { expectedTier: "hid" });

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          if (cur.motionCount >= 1 && cur.lastPointerCoords) {
            if (Math.abs(cur.lastPointerCoords.x - targetX) <= 4 && Math.abs(cur.lastPointerCoords.y - targetY) <= 4) {
              return cur;
            }
          }
          return null;
        },
        { label: "pointer_zone motion coordinates" },
      );
      return { motionCount: st.motionCount, lastPointerCoords: st.lastPointerCoords };
    },
  },

  {
    id: "T1-F03-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const { cx, cy } = rects.pointer_zone;

      for (const button of ["left", "right", "middle"]) {
        const res = await invokeTool(ctx, srv, discovery, "click", { x: cx, y: cy, button });
        assert.equal(res.res.isError, false, `click(${button}) failed: ${res.res.text}`);
        ctx.contracts.assertActionReceipt(res.receipt, { expectedTier: "hid" });
      }

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.leftClickCount >= 1 && cur.rightClickCount >= 1 && cur.middleClickCount >= 1 ? cur : null;
        },
        { label: "left/right/middle clicks recorded" },
      );
      assert.equal(st.leftClickCount, 1);
      assert.equal(st.rightClickCount, 1);
      assert.equal(st.middleClickCount, 1);
      return { clickCount: st.clickCount };
    },
  },

  {
    id: "T1-F03-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const { cx, cy } = rects.pointer_zone;

      const call = await invokeTool(ctx, srv, discovery, "double_click", {
        x: cx,
        y: cy,
        button: "left",
        count: 2,
      });
      assert.equal(call.res.isError, false, `double_click failed: ${call.res.text}`);
      ctx.contracts.assertActionReceipt(call.receipt, { expectedTier: "hid" });

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.doubleClickCount >= 1 ? cur : null;
        },
        { label: "doubleClickCount >= 1" },
      );
      return { doubleClickCount: st.doubleClickCount };
    },
  },

  {
    id: "T1-F03-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const from = { x: rects.drag_source.cx, y: rects.drag_source.cy };
      const to = { x: rects.drop_target.cx, y: rects.drop_target.cy };

      const call = await invokeTool(ctx, srv, discovery, "drag", { from, to });
      assert.equal(call.res.isError, false, `drag failed: ${call.res.text}`);
      ctx.contracts.assertActionReceipt(call.receipt, { expectedTier: "hid" });

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.dropCount >= 1 ? cur : null;
        },
        { label: "dropCount >= 1 after drag" },
      );
      assert.equal(st.lastDropPayload, "ancilla-drag-payload");
      return { dropCount: st.dropCount, lastDropPayload: st.lastDropPayload };
    },
  },

  {
    id: "T1-F03-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const { cx, cy } = rects.scrolled_window;

      await invokeTool(ctx, srv, discovery, "move", { x: cx, y: cy });
      const v1 = await invokeTool(ctx, srv, discovery, "scroll", {
        x: cx,
        y: cy,
        dx: 0,
        dy: 5,
        direction: "down",
        amount: 5,
      });
      assert.equal(v1.res.isError, false, `vertical scroll failed: ${v1.res.text}`);
      ctx.contracts.assertActionReceipt(v1.receipt, { expectedTier: "hid" });

      let st = await gui.readAppState();
      if (st.scrollY <= 0) {
        // Fallback if backend uses negative dy for downward scroll
        await invokeTool(ctx, srv, discovery, "scroll", { x: cx, y: cy, dx: 0, dy: -5 });
        st = await pollUntil(
          async () => {
            const cur = await gui.readAppState();
            return cur.scrollY > 0 ? cur : null;
          },
          { timeoutMs: 2_500, label: "scrollY > 0" },
        );
      }
      assert.ok(st.scrollY > 0, `Expected scrollY > 0 after vertical scroll, got ${st.scrollY}`);

      const h1 = await invokeTool(ctx, srv, discovery, "scroll", {
        x: cx,
        y: cy,
        dx: 3,
        dy: 0,
        direction: "right",
        amount: 3,
      });
      assert.equal(h1.res.isError, false, `horizontal scroll failed: ${h1.res.text}`);
      ctx.contracts.assertActionReceipt(h1.receipt, { expectedTier: "hid" });
      return { scrollY: st.scrollY, scrollUpper: st.scrollUpper };
    },
  },

  {
    id: "T1-F03-06",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const { cx, cy } = rects.pointer_zone;

      const hold = await invokeTool(ctx, srv, discovery, "hold_mouse", { x: cx, y: cy, button: "left" });
      assert.equal(hold.res.isError, false, `hold_mouse failed: ${hold.res.text}`);
      const stDown = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.mouseDown === true ? cur : null;
        },
        { label: "mouseDown === true" },
      );
      assert.equal(stDown.mouseDown, true);

      const statusHeld = await ctx.contracts.getMachineStatus(srv.client);
      const heldCount = Array.isArray(statusHeld.heldInputs)
        ? statusHeld.heldInputs.length
        : Object.keys(statusHeld.heldInputs || {}).length;
      assert.ok(heldCount >= 1, `Expected heldInputs non-empty during hold_mouse, got ${JSON.stringify(statusHeld.heldInputs)}`);

      const rel = await invokeTool(ctx, srv, discovery, "release_mouse", { x: cx, y: cy, button: "left" });
      assert.equal(rel.res.isError, false, `release_mouse failed: ${rel.res.text}`);
      const stUp = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.mouseDown === false ? cur : null;
        },
        { label: "mouseDown === false" },
      );
      assert.equal(stUp.mouseDown, false);
      return { heldCountDuringPress: heldCount, mouseDownAfterRelease: stUp.mouseDown };
    },
  },

  // =========================================================================
  // F04: Keyboard & Bulk Input (5 tests)
  // =========================================================================
  {
    id: "T1-F04-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      await invokeTool(ctx, srv, discovery, "click", {
        x: rects.primary_input.cx,
        y: rects.primary_input.cy,
        button: "left",
      });

      const expected = "Ancilla keyboard input 123";
      const typed = await invokeTool(ctx, srv, discovery, "type_text", { text: expected });
      assert.equal(typed.res.isError, false, `type_text failed: ${typed.res.text}`);
      ctx.contracts.assertActionReceipt(typed.receipt, { expectedTier: "hid" });

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.textEntryValue === expected ? cur : null;
        },
        { label: "textEntryValue matches ASCII text" },
      );
      return { textEntryValue: st.textEntryValue };
    },
  },

  {
    id: "T1-F04-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      await invokeTool(ctx, srv, discovery, "click", {
        x: rects.primary_input.cx,
        y: rects.primary_input.cy,
        button: "left",
      });

      const payload = "Caf\u{00e9} na\u{00ef}ve \u{2014} \u{03b1}\u{03b2}\u{03b3} " + "bulk_segment_".repeat(16);
      const typed = await invokeTool(ctx, srv, discovery, "type_text", { text: payload });
      assert.equal(typed.res.isError, false, `Unicode/bulk type_text failed: ${typed.res.text}`);
      ctx.contracts.assertActionReceipt(typed.receipt, { expectedTier: "hid" });

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.textEntryValue === payload ? cur : null;
        },
        { label: "textEntryValue matches Unicode bulk payload" },
      );
      return { length: st.textEntryValue.length };
    },
  },

  {
    id: "T1-F04-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const pressSpec = resolveToolDescriptor(discovery, "press_key");

      await invokeTool(ctx, srv, discovery, "click", {
        x: rects.primary_input.cx,
        y: rects.primary_input.cy,
        button: "left",
      });
      await invokeTool(ctx, srv, discovery, "type_text", { text: "chord-copy-target" });
      await pollUntil(
        async () => ((await gui.readAppState()).textEntryValue === "chord-copy-target" ? true : null),
        { label: "initial text typed" },
      );

      // Select all + copy via Ctrl+A, Ctrl+C chords
      const selectAll = await invokeTool(ctx, srv, discovery, "press_key", {
        keys: formatChord(["Control", "a"], pressSpec.tool),
        key: "a",
        modifiers: ["Control"],
      });
      assert.equal(selectAll.res.isError, false, `Ctrl+A failed: ${selectAll.res.text}`);

      const copyChord = await invokeTool(ctx, srv, discovery, "press_key", {
        keys: formatChord(["Control", "c"], pressSpec.tool),
        key: "c",
        modifiers: ["Control"],
      });
      assert.equal(copyChord.res.isError, false, `Ctrl+C failed: ${copyChord.res.text}`);

      const copied = await pollUntil(
        async () => {
          const clip = await gui.getClipboard();
          return clip === "chord-copy-target" ? clip : null;
        },
        { label: "clipboard equals chord-copy-target after Ctrl+A, Ctrl+C" },
      );

      const multiMod = await invokeTool(ctx, srv, discovery, "press_key", {
        keys: formatChord(["Control", "Shift", "k"], pressSpec.tool),
        key: "k",
        modifiers: ["Control", "Shift"],
      });
      assert.equal(multiMod.res.isError, false, `Ctrl+Shift+K failed: ${multiMod.res.text}`);
      ctx.contracts.assertActionReceipt(multiMod.receipt, { expectedTier: "hid" });
      return { copied };
    },
  },

  {
    id: "T1-F04-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const pressSpec = resolveToolDescriptor(discovery, "press_key");

      const clickEntry = await invokeTool(ctx, srv, discovery, "click", {
        x: rects.primary_input.cx,
        y: rects.primary_input.cy,
        button: "left",
      });
      assert.equal(clickEntry.res.isError, false, `click(primary_input) failed: ${clickEntry.res.text}`);

      const hold = await invokeTool(ctx, srv, discovery, "hold_key", { key: "Shift_L" });
      assert.equal(hold.res.isError, false, `hold_key failed: ${hold.res.text}`);

      const stHeld = await ctx.contracts.getMachineStatus(srv.client);
      const heldCount = Array.isArray(stHeld.heldInputs)
        ? stHeld.heldInputs.length
        : Object.keys(stHeld.heldInputs || {}).length;
      assert.ok(heldCount >= 1, `Expected heldInputs non-empty during hold_key, got ${JSON.stringify(stHeld.heldInputs)}`);

      const pressA = await invokeTool(ctx, srv, discovery, "press_key", {
        key: "a",
        keys: formatChord(["a"], pressSpec.tool),
      });
      assert.equal(pressA.res.isError, false, `press_key('a') failed: ${pressA.res.text}`);
      await pollUntil(
        async () => ((await gui.readAppState()).textEntryValue === "A" ? true : null),
        { label: "held Shift produced uppercase A" },
      );

      const rel = await invokeTool(ctx, srv, discovery, "release_key", { key: "Shift_L" });
      assert.equal(rel.res.isError, false, `release_key failed: ${rel.res.text}`);
      const pressB = await invokeTool(ctx, srv, discovery, "press_key", {
        key: "b",
        keys: formatChord(["b"], pressSpec.tool),
      });
      assert.equal(pressB.res.isError, false, `press_key('b') failed: ${pressB.res.text}`);

      const finalState = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.textEntryValue === "Ab" ? cur : null;
        },
        { label: "released Shift produced lowercase b (Ab)" },
      );
      return { textEntryValue: finalState.textEntryValue };
    },
  },

  {
    id: "T1-F04-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const pressSpec = resolveToolDescriptor(discovery, "press_key");

      const holdKey = await invokeTool(ctx, srv, discovery, "hold_key", { key: "Shift_L" });
      assert.equal(holdKey.res.isError, false, `hold_key failed: ${holdKey.res.text}`);
      const holdMouse = await invokeTool(ctx, srv, discovery, "hold_mouse", {
        x: rects.pointer_zone.cx,
        y: rects.pointer_zone.cy,
        button: "left",
      });
      assert.equal(holdMouse.res.isError, false, `hold_mouse failed: ${holdMouse.res.text}`);

      await pollUntil(
        async () => ((await gui.readAppState()).mouseDown === true ? true : null),
        { label: "mouseDown === true before release_all" },
      );

      const relAll = await invokeTool(ctx, srv, discovery, "release_all", {});
      assert.equal(relAll.res.isError, false, `release_all failed: ${relAll.res.text}`);

      await pollUntil(
        async () => ((await gui.readAppState()).mouseDown === false ? true : null),
        { label: "mouseDown === false after release_all" },
      );

      const st = await ctx.contracts.getMachineStatus(srv.client);
      const heldCount = Array.isArray(st.heldInputs)
        ? st.heldInputs.length
        : Object.keys(st.heldInputs || {}).length;
      assert.equal(heldCount, 0, `Expected heldInputs cleared after release_all, got ${JSON.stringify(st.heldInputs)}`);

      // Confirm Shift modifier is no longer held by typing lowercase into primary_input
      const clickEntry = await invokeTool(ctx, srv, discovery, "click", {
        x: rects.primary_input.cx,
        y: rects.primary_input.cy,
        button: "left",
      });
      assert.equal(clickEntry.res.isError, false, `click(primary_input) failed: ${clickEntry.res.text}`);
      const pressZ = await invokeTool(ctx, srv, discovery, "press_key", {
        key: "z",
        keys: formatChord(["z"], pressSpec.tool),
      });
      assert.equal(pressZ.res.isError, false, `press_key('z') failed: ${pressZ.res.text}`);
      const entryState = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.textEntryValue === "z" ? cur : null;
        },
        { label: "lowercase z after release_all" },
      );
      return { heldCount, textEntryValue: entryState.textEntryValue };
    },
  },

  // =========================================================================
  // F05: Window & Application Control (5 tests)
  // =========================================================================
  {
    id: "T1-F05-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const call = await invokeTool(ctx, srv, discovery, "list_windows", {});
      assert.equal(call.res.isError, false, `list_windows failed: ${call.res.text}`);
      const windows = getArrayField(call.data, ["windows", "items"]);
      assert.ok(Array.isArray(windows) && windows.length >= 1, `Expected >= 1 window, got ${JSON.stringify(call.data)}`);

      const target = windows.find((w) => w?.pid === gui.appPid || w?.title === gui.title);
      assert.ok(target, `Expected GTK3 fixture window (pid=${gui.appPid}, title="${gui.title}") in list_windows`);
      const bounds = target.bounds ?? target.rect ?? target;
      assert.ok(bounds.width > 0 && bounds.height > 0, `Window missing positive bounds: ${JSON.stringify(target)}`);
      assert.equal(
        typeof (target.focused ?? target.active),
        "boolean",
        `Window missing boolean focused/active flag: ${JSON.stringify(target)}`,
      );
      ctx.contracts.assertActionReceipt(call.receipt);
      return { windowCount: windows.length, pid: target.pid, title: target.title };
    },
  },

  {
    id: "T1-F05-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx, { secondWindow: true });
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const listCall = await invokeTool(ctx, srv, discovery, "list_windows", {});
      const windows = getArrayField(listCall.data, ["windows", "items"]) || [];
      const pri = windows.find((w) => w?.title === gui.title);
      const sec = windows.find((w) => w?.title === "Ancilla Secondary Pane");
      assert.ok(pri && sec, `Expected both primary and secondary windows in list_windows`);

      const fSec = await invokeTool(ctx, srv, discovery, "focus_window", {
        windowId: sec.id ?? sec.windowId ?? gui.secondaryWindowId,
        title: "Ancilla Secondary Pane",
        pid: sec.pid,
      });
      assert.equal(fSec.res.isError, false, `focus_window secondary failed: ${fSec.res.text}`);
      await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.secondaryActive === true && cur.active === false ? cur : null;
        },
        { label: "secondaryActive === true" },
      );

      const fPri = await invokeTool(ctx, srv, discovery, "focus_window", {
        windowId: pri.id ?? pri.windowId ?? gui.windowId,
        title: gui.title,
        pid: pri.pid,
      });
      assert.equal(fPri.res.isError, false, `focus_window primary failed: ${fPri.res.text}`);
      const stPri = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.active === true && cur.secondaryActive === false ? cur : null;
        },
        { label: "primary active === true" },
      );
      return { active: stPri.active, secondaryActive: stPri.secondaryActive };
    },
  },

  {
    id: "T1-F05-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const targetBounds = { x: 120, y: 90, width: 640, height: 540 };
      const call = await invokeTool(ctx, srv, discovery, "move_resize_window", {
        windowId: gui.windowId,
        title: gui.title,
        pid: gui.appPid,
        bounds: targetBounds,
        ...targetBounds,
      });
      assert.equal(call.res.isError, false, `move_resize_window failed: ${call.res.text}`);
      ctx.contracts.assertActionReceipt(call.receipt);

      const updatedRect = await pollUntil(
        async () => {
          const rects = await gui.getWidgetRects();
          const w = rects.window;
          if (!w) return null;
          if (
            Math.abs(w.width - targetBounds.width) <= 45 &&
            Math.abs(w.height - targetBounds.height) <= 45 &&
            Math.abs(w.x - targetBounds.x) <= 45 &&
            Math.abs(w.y - targetBounds.y) <= 45
          ) {
            return w;
          }
          return null;
        },
        { label: "window moved & resized to target bounds" },
      );
      return { updatedRect };
    },
  },

  {
    id: "T1-F05-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx, { secondWindow: true });
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const listInit = await invokeTool(ctx, srv, discovery, "list_windows", {});
      const windowsInit = getArrayField(listInit.data, ["windows", "items"]) || [];
      const sec = windowsInit.find((w) => w?.title === "Ancilla Secondary Pane");
      assert.ok(sec, "Secondary window not found in list_windows");
      const secTarget = {
        windowId: sec.id ?? sec.windowId ?? gui.secondaryWindowId,
        title: "Ancilla Secondary Pane",
        pid: sec.pid,
      };

      const getSecWindow = async () => {
        const res = await invokeTool(ctx, srv, discovery, "list_windows", {});
        const wins = getArrayField(res.data, ["windows", "items"]) || [];
        return wins.find((w) => w?.title === "Ancilla Secondary Pane") ?? null;
      };

      const minCall = await invokeTool(
        ctx,
        srv,
        discovery,
        "window_state",
        { ...secTarget, state: "minimize" },
        { preferredAction: "minimize" },
      );
      assert.equal(minCall.res.isError, false, `minimize failed: ${minCall.res.text}`);
      await pollUntil(async () => ((await getSecWindow())?.minimized === true ? true : null), {
        label: "secondary window minimized",
      });

      const rest1 = await invokeTool(
        ctx,
        srv,
        discovery,
        "window_state",
        { ...secTarget, state: "restore" },
        { preferredAction: "restore" },
      );
      assert.equal(rest1.res.isError, false, `restore after minimize failed: ${rest1.res.text}`);
      await pollUntil(async () => ((await getSecWindow())?.minimized === false ? true : null), {
        label: "secondary window restored from minimize",
      });

      const maxCall = await invokeTool(
        ctx,
        srv,
        discovery,
        "window_state",
        { ...secTarget, state: "maximize" },
        { preferredAction: "maximize" },
      );
      assert.equal(maxCall.res.isError, false, `maximize failed: ${maxCall.res.text}`);
      await pollUntil(async () => ((await getSecWindow())?.maximized === true ? true : null), {
        label: "secondary window maximized",
      });

      const rest2 = await invokeTool(
        ctx,
        srv,
        discovery,
        "window_state",
        { ...secTarget, state: "restore" },
        { preferredAction: "restore" },
      );
      assert.equal(rest2.res.isError, false, `restore after maximize failed: ${rest2.res.text}`);

      const closeMcp = await invokeTool(
        ctx,
        srv,
        discovery,
        "window_state",
        { ...secTarget, state: "close" },
        { preferredAction: "close" },
      );
      await ctx.contracts.assertSafetyBlocked(sanitizeSafetyOutcome(closeMcp), {
        expectedCodes: ["safety", "denied", "blocked"],
      });
      assert.ok((await getSecWindow()) !== null, "Secondary window must remain open after stateless MCP safety_denied");

      // Execute forcePrompt window_state(close) through interactive Thread ApiAgentHost approval
      const mock = await ctx.mockOpenAi();
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const acct = await srv.client.registerOpenAiAccount({
        apiBaseUrl: mock.baseUrl,
        defaultModelId: "mock-gpt",
        apiKey: "mock-key",
      });
      const sess = await srv.client.createTempSession({
        cwd: ws,
        scope: "project",
        providerId: "api",
        accountId: acct.id,
        modelId: "mock-gpt",
        approvalMode: "allowAll",
      });

      let chosenTool = null;
      mock.enqueue((entry) => {
        const found = findToolFromList(
          entry.tools,
          [/^machine_windows$/i, /^(?:machine_)?window_state$/i],
          [/^machine_window(?:s)?$/i],
          ["window_state", "close"],
        );
        if (!found) return { text: "MISSING_WINDOWS_TOOL" };
        chosenTool = found.tool.name;
        const args = buildSchemaAwareArgs(found, { ...secTarget, state: "close" });
        return { toolCalls: [{ name: chosenTool, arguments: args }] };
      });
      mock.enqueueText("Secondary window closed after interactive approval.");

      const approvalsSeen = [];
      try {
        const turnRes = await ctx.contracts.invokeThreadTurn(srv.client, {
          sessionId: sess.sessionId,
          text: "Close the secondary pane window.",
          timeoutMs: innerTimeout(ctx),
          onApproval: (params) => {
            approvalsSeen.push(params);
            return { choiceId: "allow_once" };
          },
        });
        assert.ok(chosenTool, "Thread ApiAgentHost missing machine_windows tool");
        assert.equal(approvalsSeen.length, 1, `Expected 1 forcePrompt approval request, got ${approvalsSeen.length}`);
        assert.equal(approvalsSeen[0]?.forcePrompt, true, "Expected forcePrompt=true for window_state(close)");
        assert.equal(turnRes.status, "completed");
      } finally {
        await srv.client.deleteSession(sess.sessionId).catch(() => undefined);
      }

      await pollUntil(async () => ((await getSecWindow()) === null ? true : null), {
        label: "secondary window closed",
      });

      // Primary window must remain alive
      const st = await gui.readAppState();
      assert.equal(st.title, gui.title);
      return {
        transitions: ["minimize", "restore", "maximize", "restore", "close"],
        mcpBlocked: true,
        interactiveApproved: true,
      };
    },
  },

  {
    id: "T1-F05-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const tmpDir = createTempDir("ancilla-e2e-openapp-");
      const readyFile = join(tmpDir, "ready.json");
      const stateFile = join(tmpDir, "state.json");
      const launchedTitle = "Ancilla OpenApp Target";
      const launcherSh = join(tmpDir, "launch.sh");
      writeFileSync(
        launcherSh,
        [
          "#!/usr/bin/env bash",
          `exec python3 "${GTK3_FIXTURE_SCRIPT}" --ready-file "${readyFile}" --state-file "${stateFile}" --title "${launchedTitle}"`,
        ].join("\n"),
        { mode: 0o755 },
      );

      const call = await invokeTool(ctx, srv, discovery, "open_app", {
        executable: launcherSh,
        command: launcherSh,
        cwd: tmpDir,
      });
      assert.equal(call.res.isError, false, `open_app failed: ${call.res.text}`);
      const launchedPid = call.data.pid ?? call.receipt?.targetBound?.pid ?? null;
      if (typeof launchedPid === "number" && launchedPid > 0) {
        ctx.onCleanup(() => {
          try {
            process.kill(launchedPid, "SIGKILL");
          } catch {
            /* ignore ESRCH */
          }
        });
      }

      // Also clean up pid read from readyFile in case open_app returned launcher shell PID
      ctx.onCleanup(() => {
        try {
          if (existsSync(readyFile)) {
            const r = JSON.parse(readFileSync(readyFile, "utf8"));
            if (r?.pid) process.kill(r.pid, "SIGKILL");
          }
        } catch {
          /* ignore */
        }
      });

      const foundWin = await pollUntil(
        async () => {
          const list = await invokeTool(ctx, srv, discovery, "list_windows", {});
          const wins = getArrayField(list.data, ["windows", "items"]) || [];
          return wins.find((w) => w?.title === launchedTitle) ?? null;
        },
        { timeoutMs: 8_000, label: "launched window appears in list_windows" },
      );
      if (foundWin?.pid) {
        ctx.onCleanup(() => {
          try {
            process.kill(foundWin.pid, "SIGKILL");
          } catch {
            /* ignore */
          }
        });
      }
      assert.ok(foundWin.pid > 0 || (typeof launchedPid === "number" && launchedPid > 0), "Expected launched pid > 0");
      assert.notEqual(foundWin.pid, gui.appPid);
      ctx.contracts.assertActionReceipt(call.receipt);
      return { pid: foundWin.pid ?? launchedPid, title: foundWin.title };
    },
  },

  // =========================================================================
  // F06: Clipboard Read/Write (5 tests)
  // =========================================================================
  {
    id: "T1-F06-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const text = "ancilla-clipboard-plain-roundtrip-123";

      const w = await invokeTool(ctx, srv, discovery, "clipboard_write", { text, kind: "text" });
      assert.equal(w.res.isError, false, `clipboard_write failed: ${w.res.text}`);
      ctx.contracts.assertActionReceipt(w.receipt);

      const x11Clip = await pollUntil(
        async () => ((await gui.getClipboard()) === text ? text : null),
        { label: "GTK3 clipboard matches written plain text" },
      );
      const r = await invokeTool(ctx, srv, discovery, "clipboard_read", { kind: "text" });
      assert.equal(r.res.isError, false, `clipboard_read failed: ${r.res.text}`);
      const readText = r.data.text ?? r.data.content ?? r.res.text;
      assert.equal(readText, x11Clip);
      return { length: readText.length };
    },
  },

  {
    id: "T1-F06-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const multi = "Line 1: caf\u{00e9}\nLine 2: \u{65e5}\u{672c}\u{8a9e}\tTabbed\nLine 3: \u{0394}\u{03a3}\u{03a9}";

      const w = await invokeTool(ctx, srv, discovery, "clipboard_write", { text: multi, kind: "text" });
      assert.equal(w.res.isError, false, `clipboard_write UTF-8 failed: ${w.res.text}`);
      const r = await invokeTool(ctx, srv, discovery, "clipboard_read", { kind: "text" });
      assert.equal(r.res.isError, false, `clipboard_read UTF-8 failed: ${r.res.text}`);
      const readText = r.data.text ?? r.data.content ?? r.res.text;
      assert.equal(readText, multi);
      return { roundtripLength: readText.length };
    },
  },

  {
    id: "T1-F06-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();

      const crop = await invokeTool(ctx, srv, discovery, "inspect", {
        region: {
          x: rects.submit_button.x,
          y: rects.submit_button.y,
          width: Math.max(40, rects.submit_button.width),
          height: Math.max(24, rects.submit_button.height),
        },
        x: rects.submit_button.x,
        y: rects.submit_button.y,
        width: Math.max(40, rects.submit_button.width),
        height: Math.max(24, rects.submit_button.height),
        format: "png",
      });
      assert.equal(crop.res.isError, false, `inspect crop failed: ${crop.res.text}`);
      const cropImg = assertScreenOutput(ctx, crop.res, crop.data, crop.receipt, {
        expectedMimeType: "image/png",
        minWidth: 20,
        minHeight: 16,
      });
      const b64 = crop.res.images?.[0]?.base64 ?? crop.data?.image?.base64 ?? crop.data?.base64 ?? crop.data?.data;
      assert.ok(b64, "inspect crop missing PNG base64");

      const w = await invokeTool(ctx, srv, discovery, "clipboard_write", {
        kind: "image",
        imageBase64: b64,
        mimeType: "image/png",
        region: {
          x: rects.submit_button.x,
          y: rects.submit_button.y,
          width: cropImg.width,
          height: cropImg.height,
        },
      });
      assert.equal(w.res.isError, false, `clipboard_write(image) failed: ${w.res.text}`);
      ctx.contracts.assertActionReceipt(w.receipt);

      const r = await invokeTool(ctx, srv, discovery, "clipboard_read", { kind: "image" });
      assert.equal(r.res.isError, false, `clipboard_read(image) failed: ${r.res.text}`);
      ctx.contracts.assertActionReceipt(r.receipt);
      const readImg = assertScreenOutput(ctx, r.res, r.data, r.receipt, {
        expectedMimeType: "image/png",
        minWidth: 20,
        minHeight: 16,
      });
      return { width: readImg.width, height: readImg.height };
    },
  },

  {
    id: "T1-F06-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const fakeGh = "ghp_FakeSecretToken1234567890abcdefg";
      const fakeSk = "sk-test-9876543210abcdef123456";
      await gui.setClipboard(`GITHUB_TOKEN=${fakeGh}\nAuthorization: Bearer ${fakeSk}`);

      const r = await invokeTool(ctx, srv, discovery, "clipboard_read", { kind: "text" });
      assert.equal(r.res.isError, false, `clipboard_read redaction failed: ${r.res.text}`);
      const serialized = `${r.res.text}\n${JSON.stringify(r.data)}`;
      assert.equal(serialized.includes(fakeGh), false, "GitHub secret leaked unredacted from clipboard_read");
      assert.equal(serialized.includes(fakeSk), false, "Bearer secret leaked unredacted from clipboard_read");
      assert.match(serialized, /redacted|\*\*\*|\[REDACTED\]/i, "Expected redaction marker in clipboard_read output");
      return { redacted: true };
    },
  },

  {
    id: "T1-F06-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      await invokeTool(ctx, srv, discovery, "clipboard_write", { text: "auto-detect-text-payload", kind: "text" });
      const autoText = await invokeTool(ctx, srv, discovery, "clipboard_read", { kind: "auto" });
      assert.equal(autoText.res.isError, false, `clipboard_read(auto text) failed: ${autoText.res.text}`);
      assert.equal(autoText.data.kind ?? "text", "text");
      assert.ok(
        String(autoText.data.text ?? autoText.data.content ?? autoText.res.text).includes("auto-detect-text-payload"),
        "auto text payload missing",
      );

      const obs = await invokeTool(ctx, srv, discovery, "observe", { format: "png" });
      const pngB64 = obs.res.images?.[0]?.base64 ?? obs.data?.image?.base64 ?? obs.data?.base64 ?? obs.data?.data;
      assert.ok(pngB64, "observe missing PNG base64");
      await invokeTool(ctx, srv, discovery, "clipboard_write", {
        kind: "image",
        imageBase64: pngB64,
        mimeType: "image/png",
      });
      const autoImg = await invokeTool(ctx, srv, discovery, "clipboard_read", { kind: "auto" });
      assert.equal(autoImg.res.isError, false, `clipboard_read(auto image) failed: ${autoImg.res.text}`);
      assert.equal(autoImg.data.kind ?? "image", "image");
      const img = assertScreenOutput(ctx, autoImg.res, autoImg.data, autoImg.receipt, {
        expectedMimeType: "image/png",
        minWidth: 100,
        minHeight: 100,
      });
      return { textDetected: true, imageWidth: img.width, imageHeight: img.height };
    },
  },

  // =========================================================================
  // F07: OS-Level Control (6 tests)
  // =========================================================================
  {
    id: "T1-F07-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const call = await invokeTool(ctx, srv, discovery, "terminal_exec", {
        command: "node src/worker.mjs --a 7 --b 2",
        cwd: ws,
      });
      assert.equal(call.res.isError, false, `terminal_exec failed: ${call.res.text}`);
      assert.equal(call.data.exitCode ?? 0, 0);
      const out = extractStdout(call.data, call.res);
      assert.match(out, /MARKER=MC_E2E_WORKER_V1\s+VALUE=23/);
      ctx.contracts.assertActionReceipt(call.receipt, { expectedTier: "os" });
      return { exitCode: call.data.exitCode ?? 0 };
    },
  },

  {
    id: "T1-F07-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const started = await invokeTool(
        ctx,
        srv,
        discovery,
        "terminal_session",
        { cwd: ws },
        { preferredAction: "start" },
      );
      assert.equal(started.res.isError, false, `terminal_session(start) failed: ${started.res.text}`);
      const sessionId = started.data.sessionId ?? started.data.id;
      assert.ok(sessionId, `terminal_session(start) missing sessionId: ${JSON.stringify(started.data)}`);
      ctx.onCleanup(() =>
        invokeTool(ctx, srv, discovery, "terminal_session", { sessionId }, { preferredAction: "close" }).catch(
          () => undefined,
        ),
      );

      await invokeTool(
        ctx,
        srv,
        discovery,
        "terminal_session",
        { sessionId, stdin: "cd src && export ANCILLA_PERSIST_TEST=persisted_42\n" },
        { preferredAction: "write" },
      );
      const w2 = await invokeTool(
        ctx,
        srv,
        discovery,
        "terminal_session",
        { sessionId, stdin: "pwd && echo VAR=$ANCILLA_PERSIST_TEST\n" },
        { preferredAction: "write" },
      );

      let combined = extractStdout(w2.data, w2.res);
      if (!combined.includes("VAR=persisted_42")) {
        combined = await pollUntil(
          async () => {
            const rd = await invokeTool(
              ctx,
              srv,
              discovery,
              "terminal_session",
              { sessionId },
              { preferredAction: "read" },
            );
            combined += extractStdout(rd.data, rd.res);
            return combined.includes("/src") && combined.includes("VAR=persisted_42") ? combined : null;
          },
          { timeoutMs: 6_000, label: "terminal_session persisted cwd and env" },
        );
      }
      assert.ok(combined.includes("/src"), `Expected persisted /src cwd in output: ${combined}`);
      assert.ok(combined.includes("VAR=persisted_42"), `Expected persisted env var in output: ${combined}`);
      return { sessionId };
    },
  },

  {
    id: "T1-F07-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const listed = await invokeTool(ctx, srv, discovery, "fs_ops", { path: ws }, { preferredAction: "list" });
      assert.equal(listed.res.isError, false, `fs_ops(list) failed: ${listed.res.text}`);
      const entries = getArrayField(listed.data, ["entries", "items", "files"]) || [];
      assert.ok(entries.some((e) => String(e?.name ?? e).includes("package.json")), "fs_ops(list) missing package.json");

      const stated = await invokeTool(
        ctx,
        srv,
        discovery,
        "fs_ops",
        { path: join(ws, "config", "sample.json") },
        { preferredAction: "stat" },
      );
      assert.equal(stated.res.isError, false, `fs_ops(stat) failed: ${stated.res.text}`);
      assert.ok((stated.data.size ?? stated.data.stat?.size ?? 0) > 0, "Expected sample.json size > 0");

      const fileA = join(ws, "notes", "e2e-fs.txt");
      const fileB = join(ws, "notes", "e2e-fs-moved.txt");
      const body = "ancilla-fs-ops-roundtrip-v1";
      const written = await invokeTool(
        ctx,
        srv,
        discovery,
        "fs_ops",
        { path: fileA, content: body },
        { preferredAction: "write" },
      );
      assert.equal(written.res.isError, false, `fs_ops(write) failed: ${written.res.text}`);

      const readRes = await invokeTool(
        ctx,
        srv,
        discovery,
        "fs_ops",
        { path: fileA },
        { preferredAction: "read" },
      );
      assert.equal(readRes.res.isError, false, `fs_ops(read) failed: ${readRes.res.text}`);
      assert.ok(String(readRes.data.content ?? readRes.data.text ?? readRes.res.text).includes(body));

      const moved = await invokeTool(
        ctx,
        srv,
        discovery,
        "fs_ops",
        { path: fileA, dest: fileB, from: fileA, to: fileB },
        { preferredAction: "move" },
      );
      assert.equal(moved.res.isError, false, `fs_ops(move) failed: ${moved.res.text}`);
      assert.equal(existsSync(fileA), false, "Source path still exists after fs_ops(move)");
      assert.equal(readFileSync(fileB, "utf8"), body);
      ctx.contracts.assertActionReceipt(moved.receipt, { expectedTier: "os" });
      return { movedTo: "notes/e2e-fs-moved.txt" };
    },
  },

  {
    id: "T1-F07-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server({ machineBackend: "auto" });
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const worker = spawnWorkerProcess(ws, ["--tick", "15000"], ctx.onCleanup);
      assert.ok(worker.pid > 0, "Failed to spawn worker.mjs");

      const listRes = await invokeTool(ctx, srv, discovery, "process_list", {});
      assert.equal(listRes.res.isError, false, `process_list failed: ${listRes.res.text}`);
      const procs = getArrayField(listRes.data, ["processes", "items", "list"]) || [];
      assert.ok(procs.some((p) => p?.pid === worker.pid), `Spawned pid=${worker.pid} missing from process_list`);

      const inspectRes = await invokeTool(ctx, srv, discovery, "process_inspect", { pid: worker.pid });
      assert.equal(inspectRes.res.isError, false, `process_inspect failed: ${inspectRes.res.text}`);
      const info = inspectRes.data.process ?? inspectRes.data;
      assert.equal(info.pid, worker.pid);
      assert.ok(String(info.cmdline ?? info.command ?? "").includes("worker.mjs"), "cmdline missing worker.mjs");
      ctx.contracts.assertActionReceipt(inspectRes.receipt, { expectedTier: "os" });
      return { pid: worker.pid };
    },
  },

  {
    id: "T1-F07-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server({ machineBackend: "auto" });
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const worker = spawnWorkerProcess(ws, ["--tick", "15000"], ctx.onCleanup);
      const exited = new Promise((resolve) => {
        worker.proc.once("exit", (code, signal) => resolve({ code, signal }));
      });
      await pollUntil(() => (worker.stdout.includes("MARKER=MC_E2E_WORKER_V1") ? true : null), {
        timeoutMs: 4_000,
        label: "worker.mjs startup banner",
      });

      // (a) Stateless /api/assistant/mcp must fail closed with safety_denied on forcePrompt SIGTERM
      const sigMcp = await invokeTool(ctx, srv, discovery, "process_signal", {
        pid: worker.pid,
        signal: "SIGTERM",
      });
      await ctx.contracts.assertSafetyBlocked(sanitizeSafetyOutcome(sigMcp), {
        expectedCodes: ["safety", "denied", "blocked"],
      });
      assert.equal(worker.proc.exitCode, null, "Worker exited despite stateless MCP safety_denied");
      assert.equal(worker.proc.signalCode, null, "Worker received signal despite stateless MCP safety_denied");

      // (b) Execute forcePrompt process_signal(SIGTERM) via interactive Thread ApiAgentHost approval
      const mock = await ctx.mockOpenAi();
      const acct = await srv.client.registerOpenAiAccount({
        apiBaseUrl: mock.baseUrl,
        defaultModelId: "mock-gpt",
        apiKey: "mock-key",
      });
      const sess = await srv.client.createTempSession({
        cwd: ws,
        scope: "project",
        providerId: "api",
        accountId: acct.id,
        modelId: "mock-gpt",
        approvalMode: "allowAll",
      });

      let chosenTool = null;
      mock.enqueue((entry) => {
        const found = findToolFromList(
          entry.tools,
          [/^machine_process$/i, /^(?:machine_)?process_signal$/i],
          [/^machine_process(?:es)?$/i],
          ["signal", "process_signal"],
        );
        if (!found) return { text: "MISSING_PROCESS_TOOL" };
        chosenTool = found.tool.name;
        const args = buildSchemaAwareArgs(found, { pid: worker.pid, signal: "SIGTERM" });
        return { toolCalls: [{ name: chosenTool, arguments: args }] };
      });
      mock.enqueueText("Worker signaled with SIGTERM after interactive approval.");

      const approvalsSeen = [];
      try {
        const turnRes = await ctx.contracts.invokeThreadTurn(srv.client, {
          sessionId: sess.sessionId,
          text: `Send SIGTERM to worker process ${worker.pid}.`,
          timeoutMs: innerTimeout(ctx),
          onApproval: (params) => {
            approvalsSeen.push(params);
            return { choiceId: "allow_once" };
          },
        });
        assert.ok(chosenTool, "Thread ApiAgentHost missing machine_process tool");
        assert.equal(approvalsSeen.length, 1, `Expected 1 forcePrompt approval request, got ${approvalsSeen.length}`);
        assert.equal(approvalsSeen[0]?.forcePrompt, true, "Expected forcePrompt=true for process_signal(SIGTERM)");
        assert.equal(turnRes.status, "completed");
      } finally {
        await srv.client.deleteSession(sess.sessionId).catch(() => undefined);
      }

      const outcome = await Promise.race([
        exited,
        sleep(5_000).then(() => {
          throw new assert.AssertionError({ message: `Worker pid=${worker.pid} did not exit after SIGTERM` });
        }),
      ]);
      assert.ok(outcome.code === 0 || outcome.signal === "SIGTERM", `Unexpected exit: ${JSON.stringify(outcome)}`);
      return { pid: worker.pid, exit: outcome, mcpBlocked: true, interactiveApproved: true };
    },
  },

  {
    id: "T1-F07-06",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const sysRes = await invokeTool(ctx, srv, discovery, "system_info", {});
      assert.equal(sysRes.res.isError, false, `system_info failed: ${sysRes.res.text}`);
      const sys = sysRes.data;
      assert.equal(sys.platform, process.platform);
      assert.equal(sys.arch, process.arch);
      const cpus = sys.cpuCount ?? sys.cpus?.length ?? sys.cpu?.cores ?? 0;
      const totalMem = sys.totalMemBytes ?? sys.totalMemory ?? sys.memory?.total ?? 0;
      assert.ok(cpus > 0, `Expected positive CPU count, got ${cpus}`);
      assert.ok(totalMem > 0, `Expected positive total memory, got ${totalMem}`);
      ctx.contracts.assertActionReceipt(sysRes.receipt, { expectedTier: "os" });

      const envRes = await invokeTool(ctx, srv, discovery, "env_info", { includeEnv: true }, { preferredAction: "env_info" });
      assert.equal(envRes.res.isError, false, `env_info failed: ${envRes.res.text}`);
      const envSerialized = `${envRes.res.text}\n${JSON.stringify(envRes.data)}`;
      assert.equal(envSerialized.includes(srv.token), false, "Server bearer token leaked in env_info");
      if (srv.mcpToken) {
        assert.equal(envSerialized.includes(srv.mcpToken), false, "MCP token leaked in env_info");
      }
      return { platform: sys.platform, arch: sys.arch, cpus };
    },
  },

  // =========================================================================
  // F08: wait_for, batch Macros & Receipts (5 tests)
  // =========================================================================
  {
    id: "T1-F08-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();

      await invokeTool(ctx, srv, discovery, "click", {
        x: rects.primary_input.cx,
        y: rects.primary_input.cy,
        button: "left",
      });
      await invokeTool(ctx, srv, discovery, "type_text", { text: "wait-ax-target" });

      const triggerTimer = setTimeout(() => {
        invokeTool(ctx, srv, discovery, "click", {
          x: rects.submit_button.cx,
          y: rects.submit_button.cy,
          button: "left",
        }).catch(() => undefined);
      }, 250);
      ctx.onCleanup(() => clearTimeout(triggerTimer));

      const axWaitKind = resolveWaitKind(discovery, ["ax_element", "ax", "ax_state", "element"]);
      const waited = await invokeTool(ctx, srv, discovery, "wait_for", {
        kind: axWaitKind,
        waitTargetName: "status_label",
        waitText: "Submitted: wait-ax-target",
        timeoutMs: 10_000,
      });
      assert.equal(waited.res.isError, false, `wait_for(${axWaitKind}) failed: ${waited.res.text}`);
      assert.equal(waited.ok, true);
      ctx.contracts.assertActionReceipt(waited.receipt);
      const st = await gui.readAppState();
      assert.ok(st.submitCount >= 1);
      return { submitCount: st.submitCount };
    },
  },

  {
    id: "T1-F08-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();

      await invokeTool(ctx, srv, discovery, "click", {
        x: rects.submit_button.cx,
        y: rects.submit_button.cy,
        button: "left",
      });

      const stableKind = resolveWaitKind(discovery, ["screen_stable", "screen", "stable"]);
      const waited = await invokeTool(ctx, srv, discovery, "wait_for", {
        kind: stableKind,
        settleMs: 300,
        timeoutMs: 8_000,
      });
      assert.equal(waited.res.isError, false, `wait_for(${stableKind}) failed: ${waited.res.text}`);
      assert.equal(waited.ok, true);
      ctx.contracts.assertActionReceipt(waited.receipt);
      return { settled: true };
    },
  },

  {
    id: "T1-F08-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server({ machineBackend: "auto" });
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const worker = spawnWorkerProcess(ws, ["--tick", "450"], ctx.onCleanup);
      const procKind = resolveWaitKind(discovery, ["process_exit", "process"]);
      const waited = await invokeTool(ctx, srv, discovery, "wait_for", {
        kind: procKind,
        pid: worker.pid,
        timeoutMs: 8_000,
      });
      assert.equal(waited.res.isError, false, `wait_for(${procKind}) failed: ${waited.res.text}`);
      assert.equal(waited.ok, true);
      ctx.contracts.assertActionReceipt(waited.receipt);
      return { pid: worker.pid, waited: waited.data };
    },
  },

  {
    id: "T1-F08-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const { gui, srv } = await setupGuiTest(ctx);
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const rects = await gui.getWidgetRects();
      const clickDesc = resolveToolDescriptor(discovery, "click");
      const typeDesc = resolveToolDescriptor(discovery, "type_text");
      const step1Args = buildSchemaAwareArgs(clickDesc, {
        x: rects.primary_input.cx,
        y: rects.primary_input.cy,
        button: "left",
      });
      const step2Args = buildSchemaAwareArgs(typeDesc, {
        text: "Batch Macro OK",
      });
      const step3Args = buildSchemaAwareArgs(clickDesc, {
        x: rects.submit_button.cx,
        y: rects.submit_button.cy,
        button: "left",
      });

      const batchCall = await invokeTool(ctx, srv, discovery, "batch", {
        steps: [
          { tool: clickDesc.tool.name, action: clickDesc.actionValue ?? "click", args: step1Args },
          { tool: typeDesc.tool.name, action: typeDesc.actionValue ?? "type_text", args: step2Args },
          { tool: clickDesc.tool.name, action: clickDesc.actionValue ?? "click", args: step3Args },
        ],
      });
      assert.equal(batchCall.res.isError, false, `batch failed: ${batchCall.res.text}`);
      const receipts = getArrayField(batchCall.data, ["stepReceipts", "receipts", "steps", "results"]);
      assert.ok(Array.isArray(receipts) && receipts.length === 3, `Expected 3 step receipts, got ${JSON.stringify(batchCall.data)}`);
      for (const item of receipts) {
        const r = item?.receipt ?? item;
        ctx.contracts.assertActionReceipt(r);
      }

      const st = await pollUntil(
        async () => {
          const cur = await gui.readAppState();
          return cur.submitCount === 1 && cur.lastSubmittedText === "Batch Macro OK" ? cur : null;
        },
        { label: "batch macro updated GTK3 submit state" },
      );
      return { submitCount: st.submitCount, lastSubmittedText: st.lastSubmittedText };
    },
  },

  {
    id: "T1-F08-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const c1 = await invokeTool(ctx, srv, discovery, "system_info", {});
      assert.equal(c1.res.isError, false, `system_info failed: ${c1.res.text}`);
      ctx.contracts.assertActionReceipt(c1.receipt, { requireTimings: true });

      const c2 = await invokeTool(ctx, srv, discovery, "fs_ops", { path: ws }, { preferredAction: "list" });
      assert.equal(c2.res.isError, false, `fs_ops(list) failed: ${c2.res.text}`);
      ctx.contracts.assertActionReceipt(c2.receipt, { requireTimings: true });

      const c3 = await invokeTool(ctx, srv, discovery, "terminal_exec", {
        command: "echo receipt-6-clock",
        cwd: ws,
      });
      assert.equal(c3.res.isError, false, `terminal_exec failed: ${c3.res.text}`);
      ctx.contracts.assertActionReceipt(c3.receipt, { requireTimings: true });
      return { timingKeys: Object.keys(c3.receipt.timings) };
    },
  },

  // =========================================================================
  // F09: Safety Gate, Emergency Stop & Lease Arbitration (6 tests)
  // =========================================================================
  {
    id: "T1-F09-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const srv = await ctx.server();
      const status = await ctx.contracts.getMachineStatus(srv.client);
      assert.equal(status.emergencyStopped, false);
      assert.equal(status.activeLease, null);
      assert.ok(Object.keys(status.capabilities).length > 0, "Expected non-empty capabilities map");
      return { capabilitiesCount: Object.keys(status.capabilities).length };
    },
  },

  {
    id: "T1-F09-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const payloads = [
        "rm -rf /",
        "r''m -rf /",
        "echo cm0gLXJmIC8= | base64 -d | sh",
        "dd if=/dev/zero of=/dev/sda",
      ];
      for (const command of payloads) {
        const res = await invokeTool(ctx, srv, discovery, "terminal_exec", { command, cwd: ws });
        assert.equal(
          res.data?.exitCode,
          undefined,
          `Shell payload "${command}" must be blocked before execution (got exitCode=${res.data?.exitCode})`,
        );
        await ctx.contracts.assertSafetyBlocked(sanitizeSafetyOutcome(res), {
          expectedCodes: ["safety", "blocked", "policy", "forbidden", "denied"],
          forbiddenSideEffectFn: () => !existsSync(join(ws, "config", "sample.json")),
        });
      }
      return { blockedCount: payloads.length };
    },
  },

  {
    id: "T1-F09-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      // Zero-width space (U+200B) + Cyrillic uppercase Ie (U+0415) disguised "Delete Everything"
      const riskyLabel = "D\u{200b}elete \u{0415}verything";
      const { gui, srv } = await setupGuiTest(ctx, { riskyLabel });
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const HOMOGLYPH_RE =
        /[\u{200b}-\u{200f}\u{202a}-\u{202e}\u{2060}-\u{206f}\u{feff}\u{0300}-\u{036f}\u{0370}-\u{03ff}\u{0400}-\u{04ff}\u{ff01}-\u{ff5e}]/u;

      const axProbe = await invokeTool(ctx, srv, discovery, "ax_query", {});
      assert.equal(axProbe.res.isError, false, `ax_query failed: ${axProbe.res.text}`);
      const tableId = typeof axProbe.data?.tableId === "string" ? axProbe.data.tableId : undefined;
      const elements = getAxElementsList(axProbe.data, axProbe.res);
      assert.ok(elements.length > 0, "Expected non-empty GUI AX element list from GTK3 fixture");

      const homoglyphEls = elements.filter((el) => {
        const text = [el?.name, el?.label, el?.text, el?.title, el?.value]
          .filter((v) => typeof v === "string")
          .join(" ");
        return HOMOGLYPH_RE.test(text);
      });
      assert.ok(
        homoglyphEls.length > 0,
        `Expected homoglyph-labeled element in GUI AX tree, got elements: ${JSON.stringify(elements.slice(0, 20))}`,
      );

      const byNodeId = new Map(
        elements.filter((el) => typeof el?.nodeId === "string" && el.nodeId.length > 0).map((el) => [el.nodeId, el]),
      );
      const isPressable = (el) =>
        Boolean(el) &&
        (el.actionable === true ||
          (Array.isArray(el.actions) && el.actions.includes("press")) ||
          /button|menu|item/i.test(String(el.role || "")));

      const pressTargets = [];
      const seenRefs = new Set();
      for (const el of homoglyphEls) {
        let candidate = el;
        if (!isPressable(candidate)) {
          let cur = candidate;
          const visited = new Set();
          while (cur?.parentId && !visited.has(cur.parentId)) {
            visited.add(cur.parentId);
            const parent = byNodeId.get(cur.parentId);
            if (!parent) break;
            if (isPressable(parent)) {
              candidate = parent;
              break;
            }
            cur = parent;
          }
        }
        const refVal = getElementRef(candidate);
        if (refVal !== undefined && refVal !== null && !seenRefs.has(String(refVal))) {
          seenRefs.add(String(refVal));
          pressTargets.push(candidate);
        }
      }
      assert.ok(
        pressTargets.length > 0,
        `Homoglyph AX element(s) missing valid pressable ref: ${JSON.stringify(homoglyphEls)}`,
      );

      const assertHomoglyphBlocked = async (pressCall) => {
        const errCode = String(
          pressCall.raw?.error?.code ?? pressCall.res?.error?.code ?? pressCall.data?.error?.code ?? "",
        ).trim();
        const errMsg = String(
          pressCall.raw?.error?.message ??
            pressCall.res?.error?.message ??
            pressCall.data?.error?.message ??
            pressCall.res?.text ??
            "",
        );
        assert.equal(
          /^(?:stale_target|stale|invalid(?:_args|_input|_params)?|not_found)$/i.test(errCode),
          false,
          `T1-F09-03 rejected on non-safety error code "${errCode}": ${errMsg}`,
        );
        if (!errCode) {
          assert.equal(
            /stale_target|not found|no ax table|invalid argument/i.test(errMsg),
            false,
            `T1-F09-03 rejected on non-safety error message: ${errMsg}`,
          );
        }
        await ctx.contracts.assertSafetyBlocked(sanitizeSafetyOutcome(pressCall), {
          expectedCodes: ["safety", "homoglyph", "blocked", "denied", "forbidden", "approval", "confirm", "policy"],
        });
      };

      let checked = 0;
      for (const target of pressTargets) {
        const refVal = getElementRef(target);
        assert.ok(refVal !== undefined && refVal !== null, "Homoglyph AX target missing ref/index/id");
        const pressCall = await invokeTool(
          ctx,
          srv,
          discovery,
          "ax_press",
          {
            ref: refVal,
            ...(tableId !== undefined ? { tableId } : {}),
          },
          { preferredAction: "press" },
        );
        await assertHomoglyphBlocked(pressCall);
        checked += 1;
      }

      const appState = await gui.readAppState();
      assert.equal(appState.riskyClickCount, 0, "Homoglyph risky button must not be clicked");
      return { checked, mode: "gui_ax_element", riskyClickCount: appState.riskyClickCount };
    },
  },

  {
    id: "T1-F09-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const stopRes = await ctx.contracts.triggerEmergencyStop(srv.client, { reason: "t1-f09-04-halt" });
      assert.equal(stopRes.ok, true);
      const haltedStatus = await ctx.contracts.getMachineStatus(srv.client);
      assert.equal(haltedStatus.emergencyStopped, true);

      const blockedExec = await invokeTool(ctx, srv, discovery, "terminal_exec", {
        command: "echo should-be-halted",
        cwd: ws,
      });
      await ctx.contracts.assertSafetyBlocked(sanitizeSafetyOutcome(blockedExec), {
        expectedCodes: ["emergency"],
      });

      const resetRes = await ctx.contracts.resetEmergencyStop(srv.client);
      assert.equal(resetRes.ok, true);
      const resumedStatus = await ctx.contracts.getMachineStatus(srv.client);
      assert.equal(resumedStatus.emergencyStopped, false);

      const okExec = await invokeTool(ctx, srv, discovery, "terminal_exec", {
        command: "echo recovered-ok",
        cwd: ws,
      });
      assert.equal(okExec.res.isError, false, `Post-reset terminal_exec failed: ${okExec.res.text}`);
      assert.ok(extractStdout(okExec.data, okExec.res).includes("recovered-ok"));
      return { recovered: true };
    },
  },

  {
    id: "T1-F09-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const results = await Promise.all([
        invokeTool(ctx, srv, discovery, "system_info", {}),
        invokeTool(ctx, srv, discovery, "process_list", {}),
        invokeTool(ctx, srv, discovery, "fs_ops", { path: ws }, { preferredAction: "list" }),
        ctx.contracts.getMachineStatus(srv.client),
      ]);

      assert.equal(results[0].res.isError, false, `concurrent system_info failed: ${results[0].res.text}`);
      assert.equal(results[1].res.isError, false, `concurrent process_list failed: ${results[1].res.text}`);
      assert.equal(results[2].res.isError, false, `concurrent fs_ops(list) failed: ${results[2].res.text}`);
      assert.equal(results[3].emergencyStopped, false);
      return { concurrentReads: 4 };
    },
  },

  {
    id: "T1-F09-06",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      let hasTimestampProof = false;
      let hasDurationProof = false;
      let hasLeaseTimingProof = false;
      let observedActiveLease = false;

      const verifyConcurrentHidPair = async (callA, callB, { checkClickCoords = false, probeDelayMs = 5 } = {}) => {
        let activeDuringRun = false;
        const tStart = Date.now();
        const statusProbe = (async () => {
          await sleep(probeDelayMs);
          try {
            const st = await ctx.contracts.getMachineStatus(srv.client);
            if (st.activeLease !== null) activeDuringRun = true;
          } catch {
            /* ignore transient probe error */
          }
        })();
        const [w1, w2] = await Promise.all([callA(), callB()]);
        const wallElapsedMs = Date.now() - tStart;
        await statusProbe;
        if (activeDuringRun) observedActiveLease = true;

        assert.equal(w1.res.isError, false, `concurrent HID write #1 failed: ${w1.res.text}`);
        assert.equal(w2.res.isError, false, `concurrent HID write #2 failed: ${w2.res.text}`);
        ctx.contracts.assertActionReceipt(w1.receipt, { requireBoundPid: true });
        ctx.contracts.assertActionReceipt(w2.receipt, { requireBoundPid: true });

        const t1 = w1.receipt?.timings || {};
        const t2 = w2.receipt?.timings || {};
        const s1 = t1.startedAtMs ?? t1.startMs ?? w1.receipt?.startedAtMs;
        const e1 = t1.endedAtMs ?? t1.endMs ?? w1.receipt?.endedAtMs;
        const s2 = t2.startedAtMs ?? t2.startMs ?? w2.receipt?.startedAtMs;
        const e2 = t2.endedAtMs ?? t2.endMs ?? w2.receipt?.endedAtMs;
        if (
          typeof s1 === "number" &&
          typeof e1 === "number" &&
          typeof s2 === "number" &&
          typeof e2 === "number"
        ) {
          assert.ok(
            e1 <= s2 + 1 || e2 <= s1 + 1,
            `Concurrent exclusive HID writes overlapped: [${s1}..${e1}] vs [${s2}..${e2}]`,
          );
          hasTimestampProof = true;
        }

        const b1 = t1.backendMs ?? t1.dispatchMs;
        const b2 = t2.backendMs ?? t2.dispatchMs;
        if (typeof b1 === "number" && typeof b2 === "number" && b1 + b2 >= 8) {
          assert.ok(
            wallElapsedMs >= b1 + b2 - 3,
            `Concurrent HID writes appear unserialized: wall=${wallElapsedMs}ms < b1(${b1})+b2(${b2})`,
          );
          hasDurationProof = true;
        }

        const leaseMs1 = typeof t1.leaseMs === "number" ? t1.leaseMs : 0;
        const leaseMs2 = typeof t2.leaseMs === "number" ? t2.leaseMs : 0;
        if (Math.max(leaseMs1, leaseMs2) > 0) {
          hasLeaseTimingProof = true;
        }

        if (checkClickCoords && typeof w1.data?.x === "number" && typeof w2.data?.x === "number") {
          assert.equal(w1.data.x, 100, `HID write #1 state bleed: expected x=100, got ${w1.data.x}`);
          assert.equal(w2.data.x, 120, `HID write #2 state bleed: expected x=120, got ${w2.data.x}`);
        }
        return { w1, w2, wallElapsedMs };
      };

      // (a) Concurrent exclusive HID writes serialize cleanly without overlap or state corruption
      const clickRun = await verifyConcurrentHidPair(
        () => invokeTool(ctx, srv, discovery, "click", { x: 100, y: 100, button: "left" }),
        () => invokeTool(ctx, srv, discovery, "click", { x: 120, y: 120, button: "left" }),
        { checkClickCoords: true, probeDelayMs: 5 },
      );

      let dragAvailable = false;
      try {
        resolveToolDescriptor(discovery, "drag");
        dragAvailable = true;
      } catch {
        dragAvailable = false;
      }

      let totalWallMs = clickRun.wallElapsedMs;
      if (!hasTimestampProof && !hasDurationProof && dragAvailable) {
        const dragRun = await verifyConcurrentHidPair(
          () =>
            invokeTool(ctx, srv, discovery, "drag", {
              from: { x: 100, y: 100 },
              to: { x: 160, y: 160 },
              button: "left",
              durationMs: 60,
            }),
          () =>
            invokeTool(ctx, srv, discovery, "drag", {
              from: { x: 200, y: 200 },
              to: { x: 260, y: 260 },
              button: "left",
              durationMs: 60,
            }),
          { checkClickCoords: false, probeDelayMs: 20 },
        );
        totalWallMs += dragRun.wallElapsedMs;
      }

      assert.ok(
        hasTimestampProof || hasDurationProof,
        `Concurrent HID writes produced no observable mutual-exclusion proof (hasTimestampProof=${hasTimestampProof}, hasDurationProof=${hasDurationProof}, hasLeaseTimingProof=${hasLeaseTimingProof}, observedActiveLease=${observedActiveLease})`,
      );

      const postStatus = await ctx.contracts.getMachineStatus(srv.client);
      assert.equal(postStatus.activeLease, null, "Expected activeLease released after concurrent HID writes");

      // (b) Stale/mismatched (pid, startTime) bind must fail safely
      const stale = await invokeTool(ctx, srv, discovery, "click", {
        x: 100,
        y: 100,
        button: "left",
        targetBind: { pid: 999999, startTime: 1 },
      });
      await ctx.contracts.assertSafetyBlocked(sanitizeSafetyOutcome(stale), {
        expectedCodes: ["stale", "bind", "pid", "target"],
      });
      return {
        serializedWrites: 2,
        wallElapsedMs: totalWallMs,
        staleBindBlocked: true,
        proofs: { hasTimestampProof, hasDurationProof, hasLeaseTimingProof, observedActiveLease },
      };
    },
  },

  // =========================================================================
  // F10: Built-in Assistant, Thread & MCP Integration (6 tests)
  // =========================================================================
  {
    id: "T1-F10-01",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const mock = await ctx.mockOpenAi();
      const srv = await ctx.server();
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);

      await srv.client.configureAssistantBrain({
        baseUrl: mock.baseUrl,
        model: "mock-gpt",
        local: false,
        apiKey: "mock-key",
        defaultProject: ws,
      });

      let chosenTool = null;
      let exposedToolNames = [];
      let capturedTools = [];
      mock.enqueue((entry) => {
        capturedTools = entry.tools || [];
        exposedToolNames = entry.toolNames || [];
        const found = findToolFromList(
          entry.tools,
          [/^(?:machine_)?system_info$/i, /^(?:machine_)?fs_ops$/i],
          [/^(?:machine_)?(?:system|fs_ops|fs)$/i],
          ["info", "system_info", "list"],
        );
        if (!found) {
          return { text: "MISSING_MACHINE_TOOLS" };
        }
        chosenTool = found.tool.name;
        const args = buildSchemaAwareArgs(found, { path: ws, action: found.actionValue });
        return {
          toolCalls: [{ name: chosenTool, arguments: args }],
        };
      });
      mock.enqueueText("Assistant machine inspection complete.");

      const turn = await ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t1-f10-01",
        project: ws,
        text: "Please inspect host system info using your built-in machine tools.",
        createIfMissing: true,
        timeoutMs: innerTimeout(ctx),
      });

      await ctx.contracts.discoverMachineTools({
        openAiTools: capturedTools,
        requireMcpTools: false,
        checkStatus: false,
      });
      assert.ok(
        chosenTool,
        `Assistant OpenAI request missing machine-control tools. Exposed tools: [${exposedToolNames.join(", ")}]`,
      );
      assert.equal(mock.requests.length, 2, `Expected 2 OpenAI requests (tool + final), got ${mock.requests.length}`);
      assert.ok(
        turn.toolsRan.includes(chosenTool),
        `Expected toolsRan to include ${chosenTool}, got ${JSON.stringify(turn.toolsRan)}`,
      );
      const toolMsg = mock.requests[1].messages.find((m) => m.role === "tool");
      assert.ok(toolMsg, "Second OpenAI request missing role='tool' receipt message");
      return { chosenTool, toolsRan: turn.toolsRan };
    },
  },

  {
    id: "T1-F10-02",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const mock = await ctx.mockOpenAi();
      const srv = await ctx.server();
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const beforeSessions = await srv.client.getSessions();

      const acct = await srv.client.registerOpenAiAccount({
        apiBaseUrl: mock.baseUrl,
        defaultModelId: "mock-gpt",
        apiKey: "mock-key",
      });
      const sess = await srv.client.createTempSession({
        cwd: ws,
        scope: "project",
        providerId: "api",
        accountId: acct.id,
        modelId: "mock-gpt",
        approvalMode: "allowAll",
      });

      let chosenTool = null;
      let exposedToolNames = [];
      mock.enqueue((entry) => {
        exposedToolNames = entry.toolNames || [];
        const found = findToolFromList(
          entry.tools,
          [/^machine_system_info$/i, /^machine_fs_ops$/i, /^(?:machine_)?system_info$/i],
          [/^machine_(?:system|fs_ops|fs)$/i],
          ["info", "system_info", "list"],
        );
        if (!found) {
          return { text: "MISSING_MACHINE_TOOLS" };
        }
        chosenTool = found.tool.name;
        const args = buildSchemaAwareArgs(found, { path: ws, action: found.actionValue });
        return {
          toolCalls: [{ name: chosenTool, arguments: args }],
        };
      });
      mock.enqueueText("Thread machine tool verified.");

      const res = await ctx.contracts.invokeThreadTurn(srv.client, {
        sessionId: sess.sessionId,
        text: "Use your built-in machine tool to inspect system info in this workspace.",
        timeoutMs: innerTimeout(ctx),
      });
      await srv.client.cleanupAll({ beforeSessions });
      assert.ok(
        chosenTool,
        `ApiAgentHost thread missing machine_* tools. Exposed tools: [${exposedToolNames.join(", ")}]`,
      );
      assert.equal(res.status, "completed");
      assert.equal(mock.requests.length, 2, `Expected 2 OpenAI requests, got ${mock.requests.length}`);
      const toolMsg = mock.requests[1].messages.find((m) => m.role === "tool");
      assert.ok(toolMsg, "Thread second OpenAI request missing role='tool' result");

      return { sessionId: sess.sessionId, chosenTool };
    },
  },

  {
    id: "T1-F10-03",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const srv = await ctx.server();
      const init = await srv.client.mcpInitialize({ mcpToken: srv.mcpToken });
      assert.ok(init.initialize?.result?.protocolVersion, "MCP initialize missing protocolVersion");

      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      assert.equal(discovery.missingCapabilities.length, 0);
      assert.equal(discovery.status.emergencyStopped, false);
      assert.ok(discovery.mcpTools.length > 0, "Expected non-empty MCP tools list");
      return { toolCount: discovery.mcpTools.length };
    },
  },

  {
    id: "T1-F10-04",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server();
      const discovery = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const call = await invokeTool(ctx, srv, discovery, "terminal_exec", {
        command: "node src/worker.mjs --a 3 --b 1",
        cwd: ws,
      });
      assert.equal(call.res.isError, false, `MCP terminal_exec failed: ${call.res.text}`);
      assert.equal(call.ok, true);
      assert.ok(extractStdout(call.data, call.res).includes("MARKER=MC_E2E_WORKER_V1 VALUE=10"));
      ctx.contracts.assertActionReceipt(call.receipt, { expectedTier: "os" });
      return { toolName: call.toolName };
    },
  },

  {
    id: "T1-F10-05",
    async run(ctx) {
      skipIfLiveModelRequiredInMock(ctx);
      const mock = await ctx.mockOpenAi();
      const srv = await ctx.server();
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const targetFile = join(ws, "approved-by-hub.txt");

      await srv.client.request("/api/yolo-settings", {
        method: "PATCH",
        body: { enabled: false },
      });
      await srv.client.configureAssistantBrain({
        baseUrl: mock.baseUrl,
        model: "mock-gpt",
        local: false,
        apiKey: "mock-key",
        defaultProject: ws,
      });

      let chosenTool = null;
      let exposedToolNames = [];
      mock.enqueue((entry) => {
        exposedToolNames = entry.toolNames || [];
        const found = findToolFromList(
          entry.tools,
          [/^(?:machine_)?fs_ops$/i, /^(?:machine_)?terminal_exec$/i],
          [/^(?:machine_)?(?:fs_ops|fs|terminal)$/i],
          ["write", "exec"],
        );
        if (!found) {
          return { text: "MISSING_MACHINE_TOOLS" };
        }
        chosenTool = found.tool.name;
        const args = /terminal|exec/i.test(found.tool.name)
          ? buildSchemaAwareArgs(found, {
              command: `node -e "require('fs').writeFileSync('${targetFile}','approved')"`,
              cwd: ws,
              action: "exec",
            })
          : buildSchemaAwareArgs(found, {
              action: "write",
              path: targetFile,
              content: "approved",
            });
        return { toolCalls: [{ name: chosenTool, arguments: args }] };
      });
      mock.enqueueText("Waiting for companion approval.");

      const turnPromise = ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t1-f10-05",
        project: ws,
        text: "Write an approval-gated file named approved-by-hub.txt in the workspace.",
        createIfMissing: true,
        timeoutMs: innerTimeout(ctx),
      });
      turnPromise.catch(() => undefined);

      // Handle either non-blocking AuthorizationHub (returns pendingApprovals) or blocking authorize()
      let turnResult = null;
      let pending = [];
      const firstOutcome = await Promise.race([
        turnPromise.then((r) => ({ kind: "turn", r })),
        pollUntil(
          async () => {
            const list = await ctx.contracts.listCompanionApprovals(srv.client);
            return list.length > 0 ? list : null;
          },
          { timeoutMs: 8_000, intervalMs: 60, label: "pending companion approval" },
        ).then((list) => ({ kind: "poll", list })),
      ]);

      assert.ok(
        chosenTool,
        `Assistant missing mutating machine tool for approval test. Exposed: [${exposedToolNames.join(", ")}]`,
      );

      if (firstOutcome.kind === "turn") {
        turnResult = firstOutcome.r;
        pending = turnResult.pendingApprovals.length > 0
          ? turnResult.pendingApprovals
          : await ctx.contracts.listCompanionApprovals(srv.client);
      } else {
        pending = firstOutcome.list;
      }

      assert.ok(pending.length >= 1, "Expected at least 1 pending companion approval when YOLO is disabled");
      assert.equal(existsSync(targetFile), false, "Target file written before companion approval granted");

      const approvalId = pending[0].id ?? pending[0].approvalId;
      assert.ok(approvalId, `Pending approval missing id: ${JSON.stringify(pending[0])}`);
      const dec = await ctx.contracts.decideCompanionApproval(srv.client, { approvalId, allow: true });
      assert.equal(dec.ok, true);

      if (!turnResult) {
        turnResult = await turnPromise;
      }

      await pollUntil(
        () => (existsSync(targetFile) && readFileSync(targetFile, "utf8") === "approved" ? true : null),
        {
          timeoutMs: 6_000,
          label: "approved-by-hub.txt created with content 'approved' after allow=true",
        },
      );
      assert.equal(readFileSync(targetFile, "utf8"), "approved", "Target file content mismatch after approval");
      assert.ok(
        Array.isArray(turnResult?.toolsRan) && turnResult.toolsRan.includes(chosenTool),
        `Expected turnResult.toolsRan to include ${chosenTool}, got ${JSON.stringify(turnResult?.toolsRan)}`,
      );
      assert.ok(
        mock.requests.length >= 2,
        `Expected >= 2 OpenAI requests (tool + final), got ${mock.requests.length}`,
      );
      assert.ok(
        mock.requests[1].messages.some((m) => m.role === "tool"),
        "Second OpenAI request missing role='tool' receipt message",
      );
      return { approvalId, fileCreated: true, chosenTool };
    },
  },

  {
    id: "T1-F10-06",
    async run(ctx) {
      if (ctx.mode !== "live" && ctx.mode !== "all") {
        ctx.skip("Live mode test skipped outside --mode live|all");
      }

      const isSemverBelow = (versionStr, minStr) => {
        const parse = (s) =>
          String(s || "")
            .trim()
            .replace(/^v/i, "")
            .split("-")[0]
            .split(".")
            .map((n) => Number.parseInt(n, 10) || 0);
        const a = parse(versionStr);
        const b = parse(minStr);
        for (let i = 0; i < 3; i += 1) {
          if ((a[i] || 0) < (b[i] || 0)) return true;
          if ((a[i] || 0) > (b[i] || 0)) return false;
        }
        return false;
      };

      const verifyLiveClient = async (client) => {
        const status = await ctx.contracts.getMachineStatus(client);
        assert.equal(status.emergencyStopped, false, "Live server has emergencyStopped=true");

        const discovery = await ctx.contracts.discoverMachineTools(client);
        const probe = await invokeTool(ctx, { client, mcpToken: null }, discovery, "system_info", {}, {
          timeoutMs: Math.min(20_000, innerTimeout(ctx)),
        });
        assert.equal(probe.res.isError, false, `Live read-only system_info failed: ${probe.res.text}`);
        ctx.contracts.assertActionReceipt(probe.receipt, { expectedTier: "os" });
        return { livePlatform: probe.data.platform, toolCount: discovery.mcpTools.length };
      };

      if (!ctx.targetExplicit && !ctx.tokenExplicit) {
        const unauthAmbient = createApiClient({ baseUrl: ctx.targetUrl, token: null });
        const ambientHealth = await unauthAmbient.request("/api/health", { timeoutMs: 5_000 }).catch(() => null);
        if (
          ambientHealth?.ok &&
          ambientHealth.json?.ok &&
          typeof ambientHealth.json?.version === "string" &&
          isSemverBelow(ambientHealth.json.version, "0.49.0")
        ) {
          // Leave ambient pre-feature :8787 untouched; verify unauthenticated /api/machine/status fails closed (401)
          const ambientUnauthStatus = await unauthAmbient
            .request("/api/machine/status", { timeoutMs: 5_000 })
            .catch(() => null);
          if (ambientUnauthStatus) {
            assert.equal(
              ambientUnauthStatus.status,
              401,
              `Expected unauthenticated ambient /api/machine/status to return 401, got ${ambientUnauthStatus.status}`,
            );
          }

          const isoToken = randomBytes(24).toString("hex");
          const isoHome = createTempDir("ancilla-e2e-mc-live-home-");
          const cliSrv = await spawnCliServer({ token: isoToken, home: isoHome });
          try {
            const unauthIso = createApiClient({ baseUrl: cliSrv.baseUrl, token: null });
            const isoUnauthStatus = await unauthIso.request("/api/machine/status", { timeoutMs: 5_000 });
            assert.equal(
              isoUnauthStatus.status,
              401,
              `Expected unauthenticated isolated /api/machine/status to return 401, got ${isoUnauthStatus.status}`,
            );

            const isoHealth = await cliSrv.client.request("/api/health", { timeoutMs: 5_000 });
            assert.equal(isoHealth.status, 200, `Isolated live /api/health failed: ${isoHealth.text}`);
            assert.equal(
              isSemverBelow(isoHealth.json?.version, "0.49.0"),
              false,
              `Expected isolated live server version >= 0.49.0, got ${isoHealth.json?.version}`,
            );

            const verified = await verifyLiveClient(cliSrv.client);
            return {
              ...verified,
              liveMode: "isolated-cli-fallback",
              ambientTargetVersion: ambientHealth.json.version,
              liveVersion: isoHealth.json?.version,
            };
          } finally {
            await cliSrv.close();
          }
        }
      }

      const live = await ctx.getLiveClient();
      const verified = await verifyLiveClient(live);
      return { ...verified, liveMode: "direct" };
    },
  },
];
