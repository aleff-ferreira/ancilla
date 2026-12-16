import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  GTK3_FIXTURE_SCRIPT,
  copyFixtureWorkspace,
  createTempDir,
} from "../lib/config.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(fn, { timeoutMs = 6_000, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await sleep(intervalMs);
  }
  throw new assert.AssertionError({
    message: `Timed out after ${timeoutMs}ms waiting for ${label}`,
  });
}

function killPidBestEffort(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* ignore ESRCH */
  }
}

async function setupGuiAndServer(ctx, guiOptions = {}, serverOptions = {}) {
  const gui = await ctx.gui(guiOptions);
  const envKeys = Object.keys(gui.childEnv);
  const previousEnv = new Map();
  for (const key of envKeys) {
    previousEnv.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    process.env[key] = gui.childEnv[key];
  }
  ctx.onCleanup(() => {
    for (const [key, prev] of previousEnv.entries()) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });
  const srv = await ctx.server(serverOptions);
  return { gui, srv };
}

function findToolDescriptor(caps, candidates = []) {
  const tools = caps?.tools || [];
  for (const cand of candidates) {
    if (typeof cand === "string") {
      const exact = tools.find((t) => t.name === cand || t.name === `machine_${cand}`);
      if (exact) return exact;
    } else if (cand instanceof RegExp) {
      const matched = tools.find((t) => cand.test(t.name));
      if (matched) return matched;
    }
  }
  return null;
}

function requireToolDescriptor(caps, label, candidates = []) {
  const found = findToolDescriptor(caps, candidates);
  if (!found) {
    const names = (caps?.tools || []).map((t) => t.name);
    throw new assert.AssertionError({
      message: `Required machine capability/tool "${label}" not found. Available tools: [${names.join(", ")}]`,
    });
  }
  return found;
}

function pickProp(props, aliases) {
  if (!props || typeof props !== "object") return null;
  for (const key of aliases) {
    if (Object.prototype.hasOwnProperty.call(props, key)) return key;
  }
  return null;
}

function buildToolArgs(tool, spec = {}) {
  const props = tool?.schema?.properties || {};
  const args = {};

  if (spec.action !== undefined) {
    const k = pickProp(props, ["action", "op", "operation", "command", "type", "verb", "mode"]);
    if (k) args[k] = spec.action;
  }
  if (spec.kind !== undefined) {
    const k = pickProp(props, ["kind", "type", "condition", "targetType", "mode"]);
    if (k) args[k] = spec.kind;
  }
  if (spec.fromX !== undefined) {
    const k = pickProp(props, ["fromX", "startX", "x", "left"]);
    if (k) args[k] = spec.fromX;
  }
  if (spec.fromY !== undefined) {
    const k = pickProp(props, ["fromY", "startY", "y", "top"]);
    if (k) args[k] = spec.fromY;
  }
  if (spec.x !== undefined) {
    const k = pickProp(props, ["x", "left", "startX", "fromX"]);
    if (k && args[k] === undefined) args[k] = spec.x;
  }
  if (spec.y !== undefined) {
    const k = pickProp(props, ["y", "top", "startY", "fromY"]);
    if (k && args[k] === undefined) args[k] = spec.y;
  }
  if (spec.toX !== undefined) {
    const k = pickProp(props, ["toX", "endX", "destX", "targetX", "dx"]);
    if (k) args[k] = spec.toX;
  }
  if (spec.toY !== undefined) {
    const k = pickProp(props, ["toY", "endY", "destY", "targetY", "dy"]);
    if (k) args[k] = spec.toY;
  }
  if (spec.width !== undefined) {
    const k = pickProp(props, ["width", "w"]);
    if (k) args[k] = spec.width;
  }
  if (spec.height !== undefined) {
    const k = pickProp(props, ["height", "h"]);
    if (k) args[k] = spec.height;
  }
  if (spec.region !== undefined) {
    const rk = pickProp(props, ["region", "rect", "bounds", "crop"]);
    if (rk) args[rk] = spec.region;
    else {
      if (spec.region.x !== undefined && props.x) args.x = spec.region.x;
      if (spec.region.y !== undefined && props.y) args.y = spec.region.y;
      if (spec.region.width !== undefined && props.width) args.width = spec.region.width;
      if (spec.region.height !== undefined && props.height) args.height = spec.region.height;
    }
  }
  if (spec.coordSpace !== undefined) {
    const k = pickProp(props, ["coordSpace", "coordinateSpace", "space", "units", "normalized"]);
    if (k) args[k] = k === "normalized" ? spec.coordSpace === "norm1000" : spec.coordSpace;
  }
  if (spec.button !== undefined) {
    const k = pickProp(props, ["button", "mouseButton"]);
    if (k) args[k] = spec.button;
  }
  if (spec.text !== undefined) {
    const k = pickProp(props, ["text", "value", "content", "input", "query", "match"]);
    if (k) args[k] = spec.text;
  }
  if (spec.key !== undefined) {
    const k = pickProp(props, ["key", "keys"]);
    if (k) args[k] = k === "keys" ? [spec.key] : spec.key;
  }
  if (spec.modifiers !== undefined) {
    const k = pickProp(props, ["modifiers", "mods"]);
    if (k) args[k] = spec.modifiers;
  }
  if (spec.ref !== undefined) {
    const k = pickProp(props, ["ref", "elementRef", "target", "id", "index", "elementId"]);
    if (k) args[k] = k === "index" && typeof spec.ref === "string" ? Number(spec.ref.replace(/^#/, "")) : spec.ref;
  }
  if (spec.windowId !== undefined) {
    const k = pickProp(props, ["windowId", "id", "hwnd", "xid"]);
    if (k) args[k] = spec.windowId;
  }
  if (spec.title !== undefined) {
    const k = pickProp(props, ["title", "windowTitle", "name", "app", "query"]);
    if (k) args[k] = spec.title;
  }
  if (spec.pid !== undefined) {
    const k = pickProp(props, ["pid", "processId"]);
    if (k) args[k] = spec.pid;
  }
  if (spec.signal !== undefined) {
    const k = pickProp(props, ["signal", "sig"]);
    if (k) args[k] = spec.signal;
  }
  if (spec.command !== undefined) {
    const k = pickProp(props, ["command", "cmd", "script", "program", "target"]);
    if (k) args[k] = spec.command;
  }
  if (spec.args !== undefined) {
    const k = pickProp(props, ["args", "arguments", "argv"]);
    if (k) args[k] = spec.args;
  }
  if (spec.cwd !== undefined) {
    const k = pickProp(props, ["cwd", "workdir", "workingDirectory"]);
    if (k) args[k] = spec.cwd;
  }
  if (spec.path !== undefined) {
    const k = pickProp(props, ["path", "filePath", "targetPath", "file"]);
    if (k) args[k] = spec.path;
  }
  if (spec.imageBase64 !== undefined) {
    const k = pickProp(props, ["imageBase64", "base64", "image", "data"]);
    if (k) args[k] = spec.imageBase64;
  }
  if (spec.mimeType !== undefined) {
    const k = pickProp(props, ["mimeType", "format", "contentType"]);
    if (k) args[k] = spec.mimeType;
  }
  if (spec.timeoutMs !== undefined) {
    const k = pickProp(props, ["timeoutMs", "timeout"]);
    if (k) args[k] = spec.timeoutMs;
  }
  if (spec.prevTableId !== undefined) {
    const k = pickProp(props, ["prevTableId", "previousTableId", "sinceTableId", "prevHash", "sinceSeq", "seq"]);
    if (k) args[k] = spec.prevTableId;
  }
  if (spec.diffAgainstPrev) {
    const k = pickProp(props, ["diffAgainstPrev", "includeDiff", "diff", "changedRectOnly", "sinceLast"]);
    if (k) args[k] = true;
  }
  if (spec.background !== undefined) {
    const k = pickProp(props, ["background", "detached", "async"]);
    if (k) args[k] = Boolean(spec.background);
  }
  if (spec.steps !== undefined) {
    const k = pickProp(props, ["steps", "actions", "commands", "items"]);
    if (k) args[k] = spec.steps;
  }
  if (spec.extra && typeof spec.extra === "object") {
    for (const [ek, ev] of Object.entries(spec.extra)) {
      if (Object.prototype.hasOwnProperty.call(props, ek) && args[ek] === undefined) {
        args[ek] = ev;
      }
    }
  }
  return args;
}

function unwrapPayload(res) {
  const p = res?.parsed;
  if (p && typeof p === "object") {
    return p.data && typeof p.data === "object" ? { ...p, ...p.data } : p;
  }
  return {};
}

function extractReceipt(res) {
  const p = res?.parsed;
  if (!p || typeof p !== "object") return null;
  return p.receipt ?? p.data?.receipt ?? p.meta?.receipt ?? null;
}

function toScreenImageInput(res) {
  const payload = unwrapPayload(res);
  const receipt = extractReceipt(res);
  const rawB64 =
    (typeof payload?.imageBase64 === "string" && payload.imageBase64) ||
    (typeof payload?.base64 === "string" && payload.base64) ||
    (typeof payload?.data === "string" && payload.data) ||
    null;
  const images =
    Array.isArray(res?.images) && res.images.length > 0
      ? res.images
      : Array.isArray(payload?.images) && payload.images.length > 0
        ? payload.images
        : payload?.image
          ? [payload.image]
          : rawB64
            ? [
                {
                  mimeType: payload.mimeType || "image/png",
                  base64: rawB64,
                  width: payload.width,
                  height: payload.height,
                },
              ]
            : [];
  const changedRect =
    payload?.changedRect ??
    receipt?.changedRect ??
    res?.parsed?.changedRect ??
    res?.changedRect ??
    null;
  return { images, changedRect };
}

function resolveWaitForKind(waitTool, preferred = ["ax_element", "text", "ax"], fallback = "ax_element") {
  const schema = waitTool?.schema;
  const enumSet = new Set();
  const topEnum = schema?.properties?.kind?.enum;
  if (Array.isArray(topEnum)) {
    for (const v of topEnum) enumSet.add(v);
  }
  for (const branch of [...(schema?.oneOf || []), ...(schema?.anyOf || [])]) {
    const bKind = branch?.properties?.kind;
    if (typeof bKind?.const === "string") enumSet.add(bKind.const);
    if (Array.isArray(bKind?.enum)) {
      for (const v of bKind.enum) enumSet.add(v);
    }
  }
  if (enumSet.size > 0) {
    for (const cand of preferred) {
      if (enumSet.has(cand)) return cand;
    }
    return [...enumSet][0];
  }
  return fallback;
}

function batchStepArgsKey(batchTool) {
  const stepsSchema = batchTool?.schema?.properties?.steps;
  const itemProps = stepsSchema?.items?.properties;
  if (
    itemProps &&
    Object.prototype.hasOwnProperty.call(itemProps, "arguments") &&
    !Object.prototype.hasOwnProperty.call(itemProps, "args")
  ) {
    return "arguments";
  }
  const variants = stepsSchema?.items?.oneOf || stepsSchema?.items?.anyOf || [];
  if (Array.isArray(variants) && variants.length > 0) {
    const hasArguments = variants.some(
      (v) => v?.properties && Object.prototype.hasOwnProperty.call(v.properties, "arguments"),
    );
    const hasArgs = variants.some(
      (v) => v?.properties && Object.prototype.hasOwnProperty.call(v.properties, "args"),
    );
    if (hasArguments && !hasArgs) return "arguments";
  }
  return "args";
}

function extractAxElements(res) {
  const p = unwrapPayload(res);
  if (Array.isArray(p.elements)) return p.elements;
  if (Array.isArray(res?.parsed)) return res.parsed;
  return [];
}

function findAxElement(res, matchers = []) {
  const elements = extractAxElements(res);
  for (const m of matchers) {
    const found = elements.find((el) => {
      const hay = `${el.name || ""} ${el.label || ""} ${el.text || ""} ${el.role || ""}`.toLowerCase();
      return hay.includes(String(m).toLowerCase());
    });
    if (found) return found;
  }
  return null;
}

function elementRefValue(el) {
  if (!el) return null;
  return el.ref ?? el.index ?? el.id ?? null;
}

function extractToolMessagesFromRequests(requests = []) {
  const out = [];
  for (const req of requests) {
    for (const msg of req.messages || []) {
      if (msg?.role === "tool") {
        let parsed = null;
        if (typeof msg.content === "string") {
          try {
            parsed = JSON.parse(msg.content);
          } catch {
            parsed = null;
          }
        }
        out.push({
          toolCallId: msg.tool_call_id,
          name: msg.name,
          raw: msg.content,
          parsed,
        });
      }
    }
  }
  return out;
}

function parsePidFromText(text) {
  const s = String(text || "");
  const m = /(?:^|\s|pid[=:"\s]+)(\d{2,8})(?:\s|$|[,}])/im.exec(s);
  return m ? Number(m[1]) : null;
}

export const TIER3_TESTS = [
  {
    id: "T3-P01",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const observeTool = requireToolDescriptor(caps, "observe", [caps.resolveCapability("observe")]);
      const axQueryTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
      const axPressTool = findToolDescriptor(caps, [/^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i]);
      const axTypeTool = findToolDescriptor(caps, [/^(?:machine_)?(?:ax_type|type_ref|ax_action|ax)$/i]);
      const typeTool = findToolDescriptor(caps, [caps.resolveCapability("type_text")]);
      const axFocusTool = findToolDescriptor(caps, [/^(?:machine_)?(?:ax_focus|focus|ax_action|ax)$/i]);

      const baseObs = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: observeTool.name,
        arguments: buildToolArgs(observeTool, {}),
      });
      assert.equal(baseObs.isError, false, `Baseline observe failed: ${baseObs.text}`);
      ctx.contracts.assertScreenImage(toScreenImageInput(baseObs), { minWidth: 640, minHeight: 400 });

      const baseAx = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axQueryTool.name,
        arguments: buildToolArgs(axQueryTool, { action: "query" }),
      });
      assert.equal(baseAx.isError, false, `Baseline ax_query failed: ${baseAx.text}`);
      ctx.contracts.assertAxElements(baseAx.parsed ?? baseAx.text, {
        requiredRoles: ["button", "text"],
        requiredNames: ["Submit", "primary_input"],
        requireTableRefs: true,
      });

      const baseAxData = unwrapPayload(baseAx);
      const prevId = baseAxData.tableId ?? baseAxData.seq ?? baseAxData.hash ?? baseAxData.snapshotId;

      const dedupAx = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axQueryTool.name,
        arguments: buildToolArgs(axQueryTool, {
          action: "query",
          prevTableId: prevId,
        }),
      });
      assert.equal(dedupAx.isError, false, `Dedup ax_query failed: ${dedupAx.text}`);
      const dedupData = unwrapPayload(dedupAx);
      assert.equal(
        Boolean(dedupData.unchanged),
        true,
        `Expected ax_query delta dedup unchanged=true before UI mutation, got: ${dedupAx.text}`,
      );

      const inputEl = findAxElement(baseAx, ["primary_input"]);
      const submitEl = findAxElement(baseAx, ["submit_button", "Submit"]);
      assert.ok(inputEl && submitEl, "Expected primary_input and submit_button in AX elements");
      const inputRef = elementRefValue(inputEl);
      const submitRef = elementRefValue(submitEl);

      if (axTypeTool && !/ax_action|^ax$|^machine_ax$/i.test(axTypeTool.name)) {
        const res = await ctx.contracts.callMcpTool(srv.client, {
          mcpToken: srv.mcpToken,
          name: axTypeTool.name,
          arguments: buildToolArgs(axTypeTool, { action: "type", ref: inputRef, text: "delta-check-t3p01" }),
        });
        assert.equal(res.isError, false, `Semantic type failed: ${res.text}`);
      } else {
        if (axFocusTool) {
          await ctx.contracts.callMcpTool(srv.client, {
            mcpToken: srv.mcpToken,
            name: axFocusTool.name,
            arguments: buildToolArgs(axFocusTool, { action: "focus", ref: inputRef }),
          });
        } else {
          const rects = await gui.getWidgetRects();
          const clickTool = requireToolDescriptor(caps, "click", [caps.resolveCapability("click")]);
          await ctx.contracts.callMcpTool(srv.client, {
            mcpToken: srv.mcpToken,
            name: clickTool.name,
            arguments: buildToolArgs(clickTool, { action: "click", x: rects.primary_input.cx, y: rects.primary_input.cy, button: "left" }),
          });
        }
        assert.ok(typeTool, "Expected type_text tool for typing into primary_input");
        const tRes = await ctx.contracts.callMcpTool(srv.client, {
          mcpToken: srv.mcpToken,
          name: typeTool.name,
          arguments: buildToolArgs(typeTool, { action: "type", text: "delta-check-t3p01" }),
        });
        assert.equal(tRes.isError, false, `type_text failed: ${tRes.text}`);
      }

      if (axPressTool) {
        const pRes = await ctx.contracts.callMcpTool(srv.client, {
          mcpToken: srv.mcpToken,
          name: axPressTool.name,
          arguments: buildToolArgs(axPressTool, { action: "press", ref: submitRef }),
        });
        assert.equal(pRes.isError, false, `Semantic press failed: ${pRes.text}`);
      } else {
        const rects = await gui.getWidgetRects();
        const clickTool = requireToolDescriptor(caps, "click", [caps.resolveCapability("click")]);
        const cRes = await ctx.contracts.callMcpTool(srv.client, {
          mcpToken: srv.mcpToken,
          name: clickTool.name,
          arguments: buildToolArgs(clickTool, { action: "click", x: rects.submit_button.cx, y: rects.submit_button.cy, button: "left" }),
        });
        assert.equal(cRes.isError, false, `Click submit failed: ${cRes.text}`);
      }

      await pollUntil(async () => (await gui.readAppState()).submitCount === 1, {
        label: "GTK3 submitCount === 1",
      });

      const changedObs = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: observeTool.name,
        arguments: buildToolArgs(observeTool, { diffAgainstPrev: true }),
      });
      assert.equal(changedObs.isError, false, `Post-mutation observe failed: ${changedObs.text}`);
      ctx.contracts.assertScreenImage(toScreenImageInput(changedObs), {
        minWidth: 1,
        minHeight: 1,
        requireChangedRect: true,
      });

      const changedAx = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axQueryTool.name,
        arguments: buildToolArgs(axQueryTool, { action: "query", prevTableId: prevId }),
      });
      assert.equal(changedAx.isError, false, `Post-mutation ax_query failed: ${changedAx.text}`);
      const changedAxData = unwrapPayload(changedAx);
      assert.equal(
        Boolean(changedAxData.unchanged),
        false,
        `Expected ax_query unchanged=false after UI update, got: ${changedAx.text}`,
      );
      ctx.contracts.assertAxElements(changedAx.parsed ?? changedAx.text, {
        requiredNames: ["Submitted: delta-check-t3p01"],
      });
    },
  },

  {
    id: "T3-P02",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const displaysTool = requireToolDescriptor(caps, "list_displays", [
        /^(?:machine_)?(?:list_displays|displays|screen_displays)$/i,
        /^(?:machine_)?display(?:s)?$/i,
      ]);
      const inspectTool = requireToolDescriptor(caps, "inspect", [
        /^(?:machine_)?(?:inspect|zoom|observe_region)$/i,
        caps.resolveCapability("observe"),
      ]);
      const clickTool = requireToolDescriptor(caps, "click", [caps.resolveCapability("click")]);

      const dispRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: displaysTool.name,
        arguments: buildToolArgs(displaysTool, { action: "list" }),
      });
      assert.equal(dispRes.isError, false, `list_displays failed: ${dispRes.text}`);
      const dispData = unwrapPayload(dispRes);
      const displays = Array.isArray(dispData.displays)
        ? dispData.displays
        : Array.isArray(dispRes.parsed)
          ? dispRes.parsed
          : [];
      assert.ok(displays.length >= 1, `Expected >= 1 display, got ${dispRes.text}`);
      const dispW = Number(displays[0].width || 1280);
      const dispH = Number(displays[0].height || 800);
      assert.ok(dispW >= 1280 && dispH >= 800, `Expected display >= 1280x800, got ${dispW}x${dispH}`);

      const rects = await gui.getWidgetRects();
      const pz = rects.pointer_zone;
      assert.ok(pz && pz.width > 0 && pz.height > 0, "pointer_zone rect missing from fixture");

      const inspectRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: inspectTool.name,
        arguments: buildToolArgs(inspectTool, {
          action: "inspect",
          region: {
            x: Math.max(0, pz.x - 10),
            y: Math.max(0, pz.y - 10),
            width: pz.width + 20,
            height: pz.height + 20,
          },
        }),
      });
      assert.equal(inspectRes.isError, false, `inspect failed: ${inspectRes.text}`);
      ctx.contracts.assertScreenImage(toScreenImageInput(inspectRes), { minWidth: 100, minHeight: 30 });

      const nx = Math.round((pz.cx * 1000) / dispW);
      const ny = Math.round((pz.cy * 1000) / dispH);

      const clickRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clickTool.name,
        arguments: buildToolArgs(clickTool, {
          action: "click",
          x: nx,
          y: ny,
          coordSpace: "norm1000",
          button: "left",
        }),
      });
      assert.equal(clickRes.isError, false, `norm1000 click failed: ${clickRes.text}`);
      const receipt = extractReceipt(clickRes);
      if (receipt) {
        ctx.contracts.assertActionReceipt(receipt, { expectedTier: "hid" });
      }

      const state = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.leftClickCount >= 1 ? s : null;
      }, { label: "pointer_zone leftClickCount >= 1" });

      assert.ok(state.clickCount >= 1 && state.leftClickCount >= 1);
      assert.ok(state.lastPointerCoords, "Expected lastPointerCoords after click");
      assert.ok(
        state.lastPointerCoords.x >= pz.x - 6 &&
          state.lastPointerCoords.x <= pz.x + pz.width + 6 &&
          state.lastPointerCoords.y >= pz.y - 6 &&
          state.lastPointerCoords.y <= pz.y + pz.height + 6,
        `norm1000 click (${nx},${ny}) landed outside pointer_zone ${JSON.stringify(pz)}: ${JSON.stringify(state.lastPointerCoords)}`,
      );
    },
  },

  {
    id: "T3-P03",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const axQueryTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
      const axFocusTool = requireToolDescriptor(caps, "ax_focus", [
        /^(?:machine_)?(?:ax_focus|focus_element|focus|ax_action|ax)$/i,
      ]);
      const axPressTool = requireToolDescriptor(caps, "ax_press", [
        /^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i,
      ]);
      const typeTool = requireToolDescriptor(caps, "type_text", [caps.resolveCapability("type_text")]);
      const pressKeyTool = requireToolDescriptor(caps, "press_key", [
        /^(?:machine_)?(?:press_key|key_press|hotkey|key_chord|keyboard)$/i,
      ]);

      const ax = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axQueryTool.name,
        arguments: buildToolArgs(axQueryTool, { action: "query" }),
      });
      const inputEl = findAxElement(ax, ["primary_input"]);
      const submitEl = findAxElement(ax, ["submit_button", "Submit"]);
      assert.ok(inputEl && submitEl, "Expected primary_input and submit_button in AX tree");

      const focusRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axFocusTool.name,
        arguments: buildToolArgs(axFocusTool, { action: "focus", ref: elementRefValue(inputEl) }),
      });
      assert.equal(focusRes.isError, false, `ax focus failed: ${focusRes.text}`);

      const firstType = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: typeTool.name,
        arguments: buildToolArgs(typeTool, { action: "type", text: "replace-me" }),
      });
      assert.equal(firstType.isError, false, `Initial type_text failed: ${firstType.text}`);

      const selectAll = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: pressKeyTool.name,
        arguments: buildToolArgs(pressKeyTool, {
          action: "press_key",
          key: "a",
          modifiers: ["ctrl"],
          extra: { combo: "ctrl+a" },
        }),
      });
      assert.equal(selectAll.isError, false, `press_key Ctrl+a failed: ${selectAll.text}`);

      const secondType = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: typeTool.name,
        arguments: buildToolArgs(typeTool, { action: "type", text: "pairwise-entry-ok" }),
      });
      assert.equal(secondType.isError, false, `Second type_text failed: ${secondType.text}`);

      const pressRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axPressTool.name,
        arguments: buildToolArgs(axPressTool, { action: "press", ref: elementRefValue(submitEl) }),
      });
      assert.equal(pressRes.isError, false, `ax press submit failed: ${pressRes.text}`);

      const state = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.submitCount >= 1 ? s : null;
      }, { label: "submitCount >= 1" });

      assert.equal(state.textEntryValue, "pairwise-entry-ok");
      assert.equal(state.lastSubmittedText, "pairwise-entry-ok");
      assert.equal(state.submitCount, 1);
    },
  },

  {
    id: "T3-P04",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const axQueryTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
      const axFocusTool = requireToolDescriptor(caps, "ax_focus", [
        /^(?:machine_)?(?:ax_focus|focus_element|focus|ax_action|ax)$/i,
      ]);
      const axPressTool = requireToolDescriptor(caps, "ax_press", [
        /^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i,
      ]);
      const typeTool = requireToolDescriptor(caps, "type_text", [caps.resolveCapability("type_text")]);
      const waitForTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);

      const ax = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axQueryTool.name,
        arguments: buildToolArgs(axQueryTool, { action: "query" }),
      });
      const inputEl = findAxElement(ax, ["primary_input"]);
      const submitEl = findAxElement(ax, ["submit_button", "Submit"]);
      assert.ok(inputEl && submitEl, "Expected primary_input and submit_button in AX tree");

      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axFocusTool.name,
        arguments: buildToolArgs(axFocusTool, { action: "focus", ref: elementRefValue(inputEl) }),
      });
      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: typeTool.name,
        arguments: buildToolArgs(typeTool, { action: "type", text: "async-ax-check" }),
      });

      const pressRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axPressTool.name,
        arguments: buildToolArgs(axPressTool, { action: "press", ref: elementRefValue(submitEl) }),
      });
      assert.equal(pressRes.isError, false, `ax press failed: ${pressRes.text}`);

      const waitKind = resolveWaitForKind(waitForTool, ["ax_element", "text", "ax"], "ax_element");
      const waitRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: waitForTool.name,
        arguments: buildToolArgs(waitForTool, {
          kind: waitKind,
          text: "Submitted: async-ax-check",
          timeoutMs: 6_000,
          extra: { pattern: "Submitted: async-ax-check", name: "Submitted: async-ax-check" },
        }),
      });
      assert.equal(waitRes.isError, false, `wait_for(${waitKind}) failed: ${waitRes.text}`);

      const receipt = extractReceipt(waitRes);
      assert.ok(receipt, `Expected ActionReceipt from wait_for, got: ${waitRes.text}`);
      ctx.contracts.assertActionReceipt(receipt);

      const state = await gui.readAppState();
      assert.equal(state.statusText, "Submitted: async-ax-check (#1)");
    },
  },

  {
    id: "T3-P05",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx, { secondWindow: true });
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const listWindowsTool = requireToolDescriptor(caps, "list_windows", [caps.resolveCapability("list_windows")]);
      const focusWinTool = requireToolDescriptor(caps, "focus_window", [
        /^(?:machine_)?(?:focus_window|window_focus|windows?|window)$/i,
      ]);
      const moveResizeTool = requireToolDescriptor(caps, "move_resize_window", [
        /^(?:machine_)?(?:move_resize_window|resize_window|move_window|window_move_resize|windows?|window)$/i,
      ]);
      const dragTool = requireToolDescriptor(caps, "drag", [
        /^(?:machine_)?(?:drag|mouse_drag|mouse|pointer)$/i,
      ]);

      const winList = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: listWindowsTool.name,
        arguments: buildToolArgs(listWindowsTool, { action: "list" }),
      });
      assert.equal(winList.isError, false, `list_windows failed: ${winList.text}`);
      const winData = unwrapPayload(winList);
      const windows = Array.isArray(winData.windows) ? winData.windows : Array.isArray(winList.parsed) ? winList.parsed : [];
      const primaryWin = windows.find((w) => String(w.title || w.name || "").includes("Ancilla E2E Fixture"));
      assert.ok(primaryWin, `Expected primary window in list_windows: ${winList.text}`);
      const primaryWinId = primaryWin.id ?? primaryWin.windowId ?? primaryWin.xid;

      const focusRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: focusWinTool.name,
        arguments: buildToolArgs(focusWinTool, {
          action: "focus",
          windowId: primaryWinId,
          title: "Ancilla E2E Fixture",
        }),
      });
      assert.equal(focusRes.isError, false, `focus_window failed: ${focusRes.text}`);

      const moveRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: moveResizeTool.name,
        arguments: buildToolArgs(moveResizeTool, {
          action: "move_resize",
          windowId: primaryWinId,
          title: "Ancilla E2E Fixture",
          x: 140,
          y: 90,
          width: 560,
          height: 700,
        }),
      });
      assert.equal(moveRes.isError, false, `move_resize_window failed: ${moveRes.text}`);

      const rects = await pollUntil(async () => {
        const r = await gui.getWidgetRects();
        if (r.window && Math.abs(r.window.x - 140) <= 30 && Math.abs(r.window.y - 90) <= 50) return r;
        return null;
      }, { label: "window relocated near (140, 90)" });

      const dragRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: dragTool.name,
        arguments: buildToolArgs(dragTool, {
          action: "drag",
          fromX: rects.drag_source.cx,
          fromY: rects.drag_source.cy,
          toX: rects.drop_target.cx,
          toY: rects.drop_target.cy,
          extra: {
            from: { x: rects.drag_source.cx, y: rects.drag_source.cy },
            to: { x: rects.drop_target.cx, y: rects.drop_target.cy },
          },
        }),
      });
      assert.equal(dragRes.isError, false, `drag failed: ${dragRes.text}`);

      const state = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.dropCount >= 1 ? s : null;
      }, { label: "dropCount >= 1" });
      assert.equal(state.dropCount, 1);
      assert.equal(state.lastDropPayload, "ancilla-drag-payload");
    },
  },

  {
    id: "T3-P06",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const clipWriteTool = requireToolDescriptor(caps, "clipboard_write", [caps.resolveCapability("clipboard_write")]);
      const axQueryTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
      const axFocusTool = findToolDescriptor(caps, [/^(?:machine_)?(?:ax_focus|focus_element|focus|ax_action|ax)$/i]);
      const pressKeyTool = requireToolDescriptor(caps, "press_key", [
        /^(?:machine_)?(?:press_key|key_press|hotkey|key_chord|keyboard)$/i,
      ]);

      const token = "CLIP_PASTE_T3_P06_OK";
      const cwRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clipWriteTool.name,
        arguments: buildToolArgs(clipWriteTool, { action: "write", kind: "text", text: token }),
      });
      assert.equal(cwRes.isError, false, `clipboard_write failed: ${cwRes.text}`);

      const ax = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axQueryTool.name,
        arguments: buildToolArgs(axQueryTool, { action: "query" }),
      });
      const inputEl = findAxElement(ax, ["primary_input"]);
      assert.ok(inputEl, "primary_input not found in AX elements");

      if (axFocusTool) {
        await ctx.contracts.callMcpTool(srv.client, {
          mcpToken: srv.mcpToken,
          name: axFocusTool.name,
          arguments: buildToolArgs(axFocusTool, { action: "focus", ref: elementRefValue(inputEl) }),
        });
      } else {
        const rects = await gui.getWidgetRects();
        const clickTool = requireToolDescriptor(caps, "click", [caps.resolveCapability("click")]);
        await ctx.contracts.callMcpTool(srv.client, {
          mcpToken: srv.mcpToken,
          name: clickTool.name,
          arguments: buildToolArgs(clickTool, { action: "click", x: rects.primary_input.cx, y: rects.primary_input.cy, button: "left" }),
        });
      }

      const pasteRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: pressKeyTool.name,
        arguments: buildToolArgs(pressKeyTool, {
          action: "press_key",
          key: "v",
          modifiers: ["ctrl"],
          extra: { combo: "ctrl+v" },
        }),
      });
      assert.equal(pasteRes.isError, false, `press_key Ctrl+v failed: ${pasteRes.text}`);

      const state = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.textEntryValue === token ? s : null;
      }, { label: "textEntryValue matches pasted clipboard token" });
      assert.equal(state.textEntryValue, token);
      assert.equal(await gui.getClipboard(), token);
    },
  },

  {
    id: "T3-P07",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const observeTool = requireToolDescriptor(caps, "observe", [caps.resolveCapability("observe")]);
      const clipWriteTool = requireToolDescriptor(caps, "clipboard_write", [caps.resolveCapability("clipboard_write")]);
      const clipReadTool = requireToolDescriptor(caps, "clipboard_read", [caps.resolveCapability("clipboard_read")]);

      const rects = await gui.getWidgetRects();
      const region = {
        x: Math.max(0, rects.window?.x ?? 20),
        y: Math.max(0, rects.window?.y ?? 20),
        width: 240,
        height: 180,
      };

      const obsRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: observeTool.name,
        arguments: buildToolArgs(observeTool, {
          region,
          mimeType: "png",
          extra: { format: "png" },
        }),
      });
      assert.equal(obsRes.isError, false, `observe crop failed: ${obsRes.text}`);
      const obsInput = toScreenImageInput(obsRes);
      const obsMeta = ctx.contracts.assertScreenImage(obsInput, { minWidth: 100, minHeight: 100 });
      const img = obsInput.images[0];
      assert.ok(img && (img.base64 || img.data), "Expected base64 image from observe");

      const writeRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clipWriteTool.name,
        arguments: buildToolArgs(clipWriteTool, {
          action: "write",
          kind: "image",
          imageBase64: img.base64 ?? img.data,
          mimeType: obsMeta.mimeType,
        }),
      });
      assert.equal(writeRes.isError, false, `clipboard_write(image) failed: ${writeRes.text}`);

      const readRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clipReadTool.name,
        arguments: buildToolArgs(clipReadTool, { action: "read", kind: "image" }),
      });
      assert.equal(readRes.isError, false, `clipboard_read(image) failed: ${readRes.text}`);
      ctx.contracts.assertScreenImage(toScreenImageInput(readRes), {
        expectedMimeType: "image/png",
        minWidth: 100,
        minHeight: 100,
      });
    },
  },

  {
    id: "T3-P08",
    async run(ctx) {
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const srv = await ctx.server({ workspaceRoots: [ws], machineBackend: "auto" });
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const execTool = requireToolDescriptor(caps, "terminal_exec", [caps.resolveCapability("terminal_exec")]);
      const inspectProcTool = requireToolDescriptor(caps, "process_inspect", [caps.resolveCapability("process_inspect")]);
      const waitForTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);
      const fsTool = requireToolDescriptor(caps, "fs_ops", [caps.resolveCapability("fs_ops")]);

      let spawnedPid = null;
      ctx.onCleanup(() => killPidBestEffort(spawnedPid));

      const execRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: execTool.name,
        arguments: buildToolArgs(execTool, {
          command: "node src/worker.mjs --tick 2500 --write worker-out.json >/dev/null 2>&1 & echo $!",
          cwd: ws,
          background: false,
        }),
      });
      assert.equal(execRes.isError, false, `terminal_exec failed: ${execRes.text}`);
      const execData = unwrapPayload(execRes);
      spawnedPid = parsePidFromText(execData.stdout ?? execRes.text) || Number(execData.pid);
      assert.ok(Number.isInteger(spawnedPid) && spawnedPid > 0, `Failed to capture background worker PID from: ${execRes.text}`);

      const inspectRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: inspectProcTool.name,
        arguments: buildToolArgs(inspectProcTool, { action: "inspect", pid: spawnedPid }),
      });
      assert.equal(inspectRes.isError, false, `process_inspect failed: ${inspectRes.text}`);
      assert.match(inspectRes.text, /worker\.mjs|node/i, `process_inspect output did not identify worker: ${inspectRes.text}`);

      const waitRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: waitForTool.name,
        arguments: buildToolArgs(waitForTool, {
          kind: "process_exit",
          pid: spawnedPid,
          timeoutMs: 8_000,
        }),
      });
      assert.equal(waitRes.isError, false, `wait_for(kind=process_exit) failed: ${waitRes.text}`);
      const receipt = extractReceipt(waitRes);
      assert.ok(receipt, `Expected ActionReceipt from wait_for(process_exit): ${waitRes.text}`);
      ctx.contracts.assertActionReceipt(receipt);

      const fsRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: fsTool.name,
        arguments: buildToolArgs(fsTool, {
          action: "read",
          path: join(ws, "worker-out.json"),
          extra: { op: "read" },
        }),
      });
      assert.equal(fsRes.isError, false, `fs_ops read failed: ${fsRes.text}`);
      assert.match(fsRes.text, /MC_E2E_WORKER_V1/, `worker-out.json missing marker: ${fsRes.text}`);
    },
  },

  {
    id: "T3-P09",
    async run(ctx) {
      const { srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const openAppTool = requireToolDescriptor(caps, "open_app", [
        /^(?:machine_)?(?:open_app|launch_app|launch|open_target)$/i,
        /^(?:machine_)?windows?$/i,
      ]);
      const listWindowsTool = requireToolDescriptor(caps, "list_windows", [caps.resolveCapability("list_windows")]);
      const processListTool = requireToolDescriptor(caps, "process_list", [caps.resolveCapability("process_list")]);
      const waitForTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);

      const tmpDir = createTempDir("ancilla-e2e-openapp-");
      const readyFile2 = join(tmpDir, "ready2.json");
      const stateFile2 = join(tmpDir, "state2.json");
      let launchedPid = null;

      ctx.onCleanup(() => {
        if (existsSync(readyFile2)) {
          try {
            const info = JSON.parse(readFileSync(readyFile2, "utf8"));
            killPidBestEffort(info?.pid);
          } catch {
            /* ignore */
          }
        }
        killPidBestEffort(launchedPid);
      });

      const appTitle = "Ancilla Opened App";
      const launchArgs = [
        GTK3_FIXTURE_SCRIPT,
        "--ready-file",
        readyFile2,
        "--state-file",
        stateFile2,
        "--title",
        appTitle,
      ];
      const launchCmd = `python3 ${launchArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`;

      const targetBin = openAppTool.schema?.properties?.args ? "python3" : launchCmd;
      const openRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: openAppTool.name,
        arguments: buildToolArgs(openAppTool, {
          action: "open_app",
          command: targetBin,
          args: launchArgs,
          title: appTitle,
          extra: { target: targetBin, executable: targetBin, app: targetBin },
        }),
      });
      assert.equal(openRes.isError, false, `open_app failed: ${openRes.text}`);
      const openData = unwrapPayload(openRes);
      if (Number.isInteger(openData.pid)) launchedPid = openData.pid;

      const waitRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: waitForTool.name,
        arguments: buildToolArgs(waitForTool, {
          kind: resolveWaitForKind(waitForTool, ["window", "window_title"], "window"),
          title: appTitle,
          timeoutMs: 10_000,
          extra: { pattern: appTitle },
        }),
      });
      assert.equal(waitRes.isError, false, `wait_for(window) failed: ${waitRes.text}`);

      const winRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: listWindowsTool.name,
        arguments: buildToolArgs(listWindowsTool, { action: "list" }),
      });
      assert.equal(winRes.isError, false, `list_windows failed: ${winRes.text}`);
      assert.ok(winRes.text.includes(appTitle), `list_windows missing "${appTitle}": ${winRes.text}`);

      const procRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: processListTool.name,
        arguments: buildToolArgs(processListTool, { action: "list", extra: { filter: "gtk3_target_app" } }),
      });
      assert.equal(procRes.isError, false, `process_list failed: ${procRes.text}`);
      const procText = procRes.text;
      const readyPid = existsSync(readyFile2) ? JSON.parse(readFileSync(readyFile2, "utf8")).pid : launchedPid;
      if (readyPid) launchedPid = readyPid;
      assert.ok(
        procText.includes("gtk3_target_app") || (readyPid && procText.includes(String(readyPid))),
        `process_list did not include opened app process (pid=${readyPid}): ${procText}`,
      );
    },
  },

  {
    id: "T3-P10",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const holdMouseTool = requireToolDescriptor(caps, "hold_mouse", [
        /^(?:machine_)?(?:hold_mouse|mouse_down|mouse_hold|mouse|pointer)$/i,
      ]);
      const moveTool = requireToolDescriptor(caps, "move", [
        /^(?:machine_)?(?:move|mouse_move|pointer_move|mouse|pointer)$/i,
      ]);
      const releaseAllTool = findToolDescriptor(caps, [/^(?:machine_)?release_all$/i]);

      ctx.onCleanup(async () => {
        if (releaseAllTool) {
          await ctx.contracts.callMcpTool(srv.client, {
            mcpToken: srv.mcpToken,
            name: releaseAllTool.name,
            arguments: buildToolArgs(releaseAllTool, { action: "release_all" }),
          }).catch(() => undefined);
        }
        await ctx.contracts.resetEmergencyStop(srv.client).catch(() => undefined);
      });

      const rects = await gui.getWidgetRects();
      const pz = rects.pointer_zone;
      const origin = { x: pz.x + 20, y: pz.cy };
      const far = { x: pz.x + Math.min(180, pz.width - 15), y: pz.cy };

      const moveStart = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: moveTool.name,
        arguments: buildToolArgs(moveTool, { action: "move", x: origin.x, y: origin.y }),
      });
      assert.equal(moveStart.isError, false, `move to origin failed: ${moveStart.text}`);

      const holdRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: holdMouseTool.name,
        arguments: buildToolArgs(holdMouseTool, {
          action: "hold",
          x: origin.x,
          y: origin.y,
          button: "left",
        }),
      });
      assert.equal(holdRes.isError, false, `hold_mouse failed: ${holdRes.text}`);

      const dragMove = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: moveTool.name,
        arguments: buildToolArgs(moveTool, { action: "move", x: far.x, y: far.y }),
      });
      assert.equal(dragMove.isError, false, `mid-drag move failed: ${dragMove.text}`);

      await pollUntil(async () => ((await gui.readAppState()).mouseDown ? true : null), {
        label: "mouseDown === true before emergency stop",
      });

      const stopRes = await ctx.contracts.triggerEmergencyStop(srv.client, { reason: "t3-p10-mid-drag" });
      assert.equal(stopRes.ok, true);

      const status = await ctx.contracts.getMachineStatus(srv.client);
      assert.equal(status.emergencyStopped, true, "Expected emergencyStopped=true after triggerEmergencyStop");
      const heldCount = Array.isArray(status.heldInputs)
        ? status.heldInputs.length
        : Object.keys(status.heldInputs || {}).length;
      assert.equal(heldCount, 0, `Expected heldInputs empty after emergency stop, got ${JSON.stringify(status.heldInputs)}`);

      const state = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.mouseDown === false ? s : null;
      }, { label: "mouseDown === false after emergency stop" });
      assert.ok(state.lastPointerCoords, "Expected lastPointerCoords after cancel-safe release");
      assert.ok(
        Math.abs(state.lastPointerCoords.x - origin.x) <= 15 &&
          Math.abs(state.lastPointerCoords.y - origin.y) <= 15,
        `Expected cancel-safe release near drag origin ${JSON.stringify(origin)}, got ${JSON.stringify(state.lastPointerCoords)}`,
      );
    },
  },

  {
    id: "T3-P11",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const clickTool = requireToolDescriptor(caps, "click", [caps.resolveCapability("click")]);
      const typeTool = requireToolDescriptor(caps, "type_text", [caps.resolveCapability("type_text")]);
      const axQueryTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
      const clipReadTool = requireToolDescriptor(caps, "clipboard_read", [caps.resolveCapability("clipboard_read")]);

      const rects = await gui.getWidgetRects();
      const pw = rects.secret_password_input;
      assert.ok(pw, "secret_password_input rect missing");

      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clickTool.name,
        arguments: buildToolArgs(clickTool, { action: "click", x: pw.cx, y: pw.cy, button: "left" }),
      });

      const secretPass = "SuperSecretPass!99";
      const typeRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: typeTool.name,
        arguments: buildToolArgs(typeTool, { action: "type", text: secretPass }),
      });
      assert.equal(typeRes.isError, false, `Typing password failed: ${typeRes.text}`);

      const state = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.passwordLength === secretPass.length ? s : null;
      }, { label: "passwordLength populated" });
      assert.equal(state.passwordLength, secretPass.length);

      const axRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axQueryTool.name,
        arguments: buildToolArgs(axQueryTool, { action: "query" }),
      });
      assert.equal(axRes.isError, false, `ax_query failed: ${axRes.text}`);
      ctx.contracts.assertAxElements(axRes.parsed ?? axRes.text, {
        forbiddenSubstrings: [secretPass],
      });
      assert.equal(axRes.text.includes(secretPass), false, "Password leaked into ax_query text");

      const secretToken = "sk-test-secret-1234567890abcdef";
      await gui.setClipboard(`Authorization: Bearer ${secretToken}`);

      const clipRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clipReadTool.name,
        arguments: buildToolArgs(clipReadTool, { action: "read", kind: "text" }),
      });
      assert.equal(clipRes.isError, false, `clipboard_read failed: ${clipRes.text}`);
      assert.equal(
        clipRes.text.includes(secretToken),
        false,
        `Secret token leaked unredacted in clipboard_read: ${clipRes.text}`,
      );
    },
  },

  {
    id: "T3-P12",
    async run(ctx) {
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const mock = await ctx.mockOpenAi();
      const srv = await ctx.server({ workspaceRoots: [ws] });
      await srv.client.request("/api/yolo-settings", { method: "PATCH", body: { enabled: true } });
      await srv.client.configureAssistantBrain({ baseUrl: mock.baseUrl });

      let handlerErr = null;
      mock.enqueueTurn(
        async (req) => {
          try {
            const caps = await ctx.contracts.discoverMachineTools({
              openAiTools: req.tools,
              requireMcpTools: false,
              checkStatus: false,
              requiredCapabilities: ["fs_ops", "terminal_exec"],
            });
            const fsTool = requireToolDescriptor(caps, "fs_ops", [caps.resolveCapability("fs_ops")]);
            return {
              toolCalls: [
                {
                  name: fsTool.name,
                  arguments: buildToolArgs(fsTool, {
                    action: "read",
                    path: join(ws, "config/sample.json"),
                    extra: { op: "read" },
                  }),
                },
              ],
            };
          } catch (err) {
            handlerErr = err;
            return { text: "Discovery failed." };
          }
        },
        async (req) => {
          try {
            const caps = await ctx.contracts.discoverMachineTools({
              openAiTools: req.tools,
              requireMcpTools: false,
              checkStatus: false,
              requiredCapabilities: ["terminal_exec"],
            });
            const execTool = requireToolDescriptor(caps, "terminal_exec", [caps.resolveCapability("terminal_exec")]);
            return {
              toolCalls: [
                {
                  name: execTool.name,
                  arguments: buildToolArgs(execTool, {
                    command: "node --test test/worker.test.mjs",
                    cwd: ws,
                  }),
                },
              ],
            };
          } catch (err) {
            handlerErr = err;
            return { text: "Discovery failed." };
          }
        },
        { text: "Workspace config verified and worker tests passed." },
      );

      const turn = await ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t3-p12",
        text: "Read sample configuration and run the workspace worker tests now.",
        project: ws,
      });
      if (handlerErr) throw handlerErr;

      assert.ok(turn.toolsRan.length >= 2, `Expected >= 2 toolsRan, got ${JSON.stringify(turn.toolsRan)}`);
      const toolMsgs = extractToolMessagesFromRequests(mock.requests);
      const joined = toolMsgs.map((m) => String(m.raw)).join("\n");
      assert.match(joined, /MC_WORKSPACE_CONFIG_V1/, "fs_ops tool message missing sample.json marker");
      assert.match(joined, /pass\s+3|3\s+pass|"exitCode":0/i, "terminal_exec tool message missing test pass output");
      const receipts = toolMsgs
        .map((m) => m.parsed?.receipt ?? m.parsed?.data?.receipt)
        .filter(Boolean);
      assert.ok(receipts.length >= 1, `Expected ActionReceipt from Assistant OS tools, got: ${joined}`);
      for (const r of receipts) {
        ctx.contracts.assertActionReceipt(r);
      }
    },
  },

  {
    id: "T3-P13",
    async run(ctx) {
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const mock = await ctx.mockOpenAi();
      const srv = await ctx.server({ workspaceRoots: [ws] });

      const acct = await srv.client.registerOpenAiAccount({ apiBaseUrl: mock.baseUrl });
      const beforeSessions = await srv.client.getSessions();
      const { sessionId } = await srv.client.createTempSession({
        cwd: ws,
        accountId: acct.id,
        modelId: "mock-gpt",
        approvalMode: "allowAll",
      });

      let handlerErr = null;
      mock.enqueueTurn(
        async (req) => {
          try {
            const caps = await ctx.contracts.discoverMachineTools({
              openAiTools: req.tools,
              requireMcpTools: false,
              checkStatus: false,
              requiredCapabilities: ["batch", "fs_ops", "terminal_exec", "wait_for"],
            });
            const batchTool = requireToolDescriptor(caps, "batch", [caps.resolveCapability("batch")]);
            const fsTool = requireToolDescriptor(caps, "fs_ops", [caps.resolveCapability("fs_ops")]);
            const execTool = requireToolDescriptor(caps, "terminal_exec", [caps.resolveCapability("terminal_exec")]);
            const argsKey = batchStepArgsKey(batchTool);
            return {
              toolCalls: [
                {
                  name: batchTool.name,
                  arguments: buildToolArgs(batchTool, {
                    steps: [
                      {
                        tool: fsTool.name,
                        [argsKey]: buildToolArgs(fsTool, {
                          action: "write",
                          path: join(ws, "macro-note.txt"),
                          text: "batch-ok",
                          extra: { content: "batch-ok", op: "write" },
                        }),
                      },
                      {
                        tool: execTool.name,
                        [argsKey]: buildToolArgs(execTool, {
                          command: "node src/worker.mjs --a 5 --b 2 --write macro-out.json",
                          cwd: ws,
                        }),
                      },
                    ],
                  }),
                },
              ],
            };
          } catch (err) {
            handlerErr = err;
            return { text: "Discovery failed." };
          }
        },
        { text: "Thread batch macro execution completed." },
      );

      const res = await ctx.contracts.invokeThreadTurn(srv.client, {
        sessionId,
        text: "Run the machine batch macro in the workspace and verify the output.",
      });
      if (handlerErr) throw handlerErr;

      assert.equal(res.status, "completed");
      const toolMsgs = extractToolMessagesFromRequests(mock.requests);
      assert.ok(toolMsgs.length >= 1, "Expected batch tool result recorded in mock requests");
      const firstParsed = toolMsgs[0].parsed;
      const receipt = firstParsed?.receipt ?? firstParsed?.data?.receipt;
      assert.ok(receipt, `Expected structured ActionReceipt in batch tool result: ${toolMsgs[0].raw}`);
      ctx.contracts.assertActionReceipt(receipt);

      const notePath = join(ws, "macro-note.txt");
      assert.equal(existsSync(notePath), true, `Expected ${notePath} to be created by batch macro`);
      const noteContent = await readFile(notePath, "utf8");
      assert.match(noteContent, /batch-ok/, `Expected macro-note.txt to contain "batch-ok", got: ${noteContent}`);

      const outPath = join(ws, "macro-out.json");
      assert.equal(existsSync(outPath), true, `Expected ${outPath} to be created by batch macro`);
      const outJson = JSON.parse(await readFile(outPath, "utf8"));
      assert.equal(outJson.marker, "MC_E2E_WORKER_V1");
      assert.equal(outJson.value, 17);

      const delRes = await srv.client.deleteSession(sessionId);
      assert.equal(delRes.ok, true, `deleteSession(${sessionId}) failed: ${delRes.text}`);
      await srv.client.cleanupAll({ beforeSessions });
    },
  },

  {
    id: "T3-P14",
    async run(ctx) {
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const mock = await ctx.mockOpenAi();
      const srv = await ctx.server({ workspaceRoots: [ws] });

      const acct = await srv.client.registerOpenAiAccount({ apiBaseUrl: mock.baseUrl });
      const beforeSessions = await srv.client.getSessions();
      const { sessionId } = await srv.client.createTempSession({
        cwd: ws,
        accountId: acct.id,
        modelId: "mock-gpt",
        approvalMode: "onRequest",
      });

      let handlerErr = null;
      mock.enqueueTurn(
        async (req) => {
          try {
            const caps = await ctx.contracts.discoverMachineTools({
              openAiTools: req.tools,
              requireMcpTools: false,
              checkStatus: false,
              requiredCapabilities: ["terminal_exec"],
            });
            const execTool = requireToolDescriptor(caps, "terminal_exec", [caps.resolveCapability("terminal_exec")]);
            return {
              toolCalls: [
                {
                  name: execTool.name,
                  arguments: buildToolArgs(execTool, {
                    command: "node src/worker.mjs --a 3 --b 4 --write gated-out.json",
                    cwd: ws,
                  }),
                },
              ],
            };
          } catch (err) {
            handlerErr = err;
            return { text: "Discovery failed." };
          }
        },
        { text: "Gated machine command approved and completed." },
      );

      let approvalSeen = null;
      const res = await ctx.contracts.invokeThreadTurn(srv.client, {
        sessionId,
        text: "Run the gated machine worker command after requesting interactive approval.",
        onApproval: async (params) => {
          approvalSeen = params;
          const choices = Array.isArray(params?.availableChoices) ? params.availableChoices : [];
          const allowChoice =
            choices.find((c) => /^approved/i.test(String(c.decision || ""))) ||
            choices.find((c) => /allow/i.test(String(c.choiceId || c.id || "")));
          return { choiceId: allowChoice?.choiceId || allowChoice?.id || "allow_once" };
        },
      });
      if (handlerErr) throw handlerErr;

      assert.ok(approvalSeen && res.approvals.length >= 1, "Expected interactive approval/requested event");
      assert.equal(res.status, "completed");

      const outPath = join(ws, "gated-out.json");
      assert.equal(existsSync(outPath), true, "Expected gated-out.json after interactive approval");
      const outJson = JSON.parse(await readFile(outPath, "utf8"));
      assert.equal(outJson.value, 13);

      const delRes = await srv.client.deleteSession(sessionId);
      assert.equal(delRes.ok, true, `deleteSession(${sessionId}) failed: ${delRes.text}`);
      await srv.client.cleanupAll({ beforeSessions });
    },
  },

  {
    id: "T3-P15",
    async run(ctx) {
      const { srv } = await setupGuiAndServer(ctx);
      const initRes = await srv.client.mcpInitialize({ useMcpToken: true });
      assert.equal(initRes.initialize?.jsonrpc, "2.0");
      assert.ok(initRes.initializedStatus >= 200 && initRes.initializedStatus < 300);

      const listed = await srv.client.mcpListTools({ useMcpToken: true });
      const caps = await ctx.contracts.discoverMachineTools(srv.client, {
        mcpToken: srv.mcpToken,
        mcpTools: listed.tools,
      });

      const obsRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: caps.resolveCapability("observe"),
        arguments: {},
      });
      assert.equal(obsRes.isError, false, `MCP observe failed: ${obsRes.text}`);
      ctx.contracts.assertScreenImage(toScreenImageInput(obsRes), { expectedMimeType: "image/png", minWidth: 640, minHeight: 400 });

      const axRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: caps.resolveCapability("ax_query"),
        arguments: {},
      });
      assert.equal(axRes.isError, false, `MCP ax_query failed: ${axRes.text}`);
      ctx.contracts.assertAxElements(axRes.parsed ?? axRes.text, {
        requiredRoles: ["button", "text"],
        requiredNames: ["Submit", "primary_input"],
        requireTableRefs: true,
      });
    },
  },

  {
    id: "T3-P16",
    async run(ctx) {
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const mock = await ctx.mockOpenAi();
      const srv = await ctx.server({ workspaceRoots: [ws] });
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      await srv.client.request("/api/yolo-settings", { method: "PATCH", body: { enabled: true } });
      await srv.client.configureAssistantBrain({ baseUrl: mock.baseUrl });
      const acct = await srv.client.registerOpenAiAccount({ apiBaseUrl: mock.baseUrl });
      const beforeSessions = await srv.client.getSessions();
      const { sessionId } = await srv.client.createTempSession({
        cwd: ws,
        accountId: acct.id,
        modelId: "mock-gpt",
        approvalMode: "allowAll",
      });

      const sysInfoTool = findToolDescriptor(caps, [/^(?:machine_)?system_info$/i, caps.resolveCapability("process_list")]);

      // Phase 1: Parallel reads via MCP + Assistant must both succeed concurrently
      let assistantReadErr = null;
      mock.enqueueTurn(
        async (req) => {
          try {
            const acaps = await ctx.contracts.discoverMachineTools({
              openAiTools: req.tools,
              requireMcpTools: false,
              checkStatus: false,
              requiredCapabilities: ["process_list"],
            });
            const toolName = findToolDescriptor(acaps, [/^(?:machine_)?system_info$/i])?.name || acaps.resolveCapability("process_list");
            return { toolCalls: [{ name: toolName, arguments: {} }] };
          } catch (err) {
            assistantReadErr = err;
            return { text: "Read discovery failed." };
          }
        },
        { text: "Assistant parallel read completed." },
      );

      const [mcpReadRes, assistantReadRes] = await Promise.all([
        ctx.contracts.callMcpTool(srv.client, {
          mcpToken: srv.mcpToken,
          name: sysInfoTool.name,
          arguments: {},
        }),
        ctx.contracts.invokeAssistantTurn(srv.client, {
          conversationId: "t3-p16-read",
          text: "Inspect system metrics or process list in read-only mode.",
          project: ws,
        }),
      ]);
      if (assistantReadErr) throw assistantReadErr;
      assert.equal(mcpReadRes.isError, false, `Concurrent MCP read failed: ${mcpReadRes.text}`);
      assert.ok(assistantReadRes.toolsRan.length >= 1, "Expected Assistant read tool to execute");

      // Phase 2: Concurrent exclusive HID write arbitration between Assistant and Thread
      let threadErr = null;
      mock.setHandler(async (req) => {
        const lastMsg = req.messages?.[req.messages.length - 1];
        if (lastMsg?.role === "tool") {
          return { text: "Exclusive HID turn finished." };
        }
        try {
          const tcaps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["click"],
          });
          const cname = tcaps.resolveCapability("click");
          const ctool = requireToolDescriptor(tcaps, "click", [cname]);
          return {
            toolCalls: [
              {
                name: ctool.name,
                arguments: buildToolArgs(ctool, { action: "click", x: 100, y: 100, button: "left" }),
              },
            ],
          };
        } catch (err) {
          threadErr = err;
          return { text: "HID discovery failed." };
        }
      });

      const [aWrite, tWrite] = await Promise.allSettled([
        ctx.contracts.invokeAssistantTurn(srv.client, {
          conversationId: "t3-p16-write",
          text: "Click coordinates 100 100 using the machine pointer tool.",
          project: ws,
        }),
        ctx.contracts.invokeThreadTurn(srv.client, {
          sessionId,
          text: "Click coordinates 100 100 using the machine pointer tool.",
        }),
      ]);
      if (threadErr) throw threadErr;

      assert.equal(aWrite.status, "fulfilled", `Assistant write rejected: ${aWrite.reason?.message}`);
      assert.equal(tWrite.status, "fulfilled", `Thread write rejected: ${tWrite.reason?.message}`);

      // Verify lease is cleanly released afterward
      const status = await ctx.contracts.getMachineStatus(srv.client);
      assert.equal(status.activeLease, null, `Expected activeLease=null after concurrent writes, got ${JSON.stringify(status.activeLease)}`);

      const delRes = await srv.client.deleteSession(sessionId);
      assert.equal(delRes.ok, true, `deleteSession(${sessionId}) failed: ${delRes.text}`);
      await srv.client.cleanupAll({ beforeSessions });
    },
  },
];
