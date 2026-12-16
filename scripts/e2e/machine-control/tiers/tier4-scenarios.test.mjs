import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  GTK3_FIXTURE_SCRIPT,
  copyFixtureWorkspace,
  createTempDir,
} from "../lib/config.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(fn, { timeoutMs = 8_000, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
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
  const envKeys = new Set([...Object.keys(gui.childEnv), "NO_AT_BRIDGE"]);
  const previousEnv = new Map();
  for (const key of envKeys) {
    previousEnv.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    if (key === "NO_AT_BRIDGE") delete process.env.NO_AT_BRIDGE;
    else process.env[key] = gui.childEnv[key];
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
  if (spec.state !== undefined) {
    const k = pickProp(props, ["state", "windowState", "action", "op"]);
    if (k) args[k] = spec.state;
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
  const p = res?.parsed ?? res;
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

function extractElementsFromMsg(msg) {
  const p = msg?.parsed;
  if (!p) return [];
  const data = p.data && typeof p.data === "object" ? p.data : p;
  const primary = Array.isArray(data.elements) ? data.elements : [];
  const snap = Array.isArray(data.snapshot?.elements) ? data.snapshot.elements : [];
  if (primary.length > 0 || snap.length > 0) {
    if (snap.length === 0) return primary;
    if (primary.length === 0) return snap;
    const seen = new Set(primary.map((el) => el?.ref ?? el?.nodeId ?? el));
    return [...primary, ...snap.filter((el) => !seen.has(el?.ref ?? el?.nodeId ?? el))];
  }
  if (Array.isArray(p)) return p;
  return [];
}

function findElementRefInMessages(messages, matchers = []) {
  const toolMsgs = (messages || []).filter((m) => m?.role === "tool");
  for (let i = toolMsgs.length - 1; i >= 0; i -= 1) {
    const raw = toolMsgs[i].content;
    let parsed = null;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
    }
    const elements = extractElementsFromMsg({ parsed });
    for (const m of matchers) {
      const needle = String(m).toLowerCase();
      const found = elements.find((el) =>
        `${el.name || ""} ${el.label || ""} ${el.text || ""} ${el.role || ""}`.toLowerCase().includes(needle),
      );
      if (found) return found.ref ?? found.index ?? found.id ?? null;
    }
    const tableText =
      typeof parsed?.text === "string"
        ? parsed.text
        : typeof parsed?.data?.snapshot?.textTable === "string"
          ? parsed.data.snapshot.textTable
          : typeof raw === "string"
            ? raw
            : null;
    if (typeof tableText === "string") {
      for (const line of tableText.split("\n")) {
        for (const m of matchers) {
          if (line.toLowerCase().includes(String(m).toLowerCase())) {
            const refMatch = /#(\d+)/.exec(line);
            if (refMatch) return `#${refMatch[1]}`;
          }
        }
      }
    }
  }
  return null;
}

function parsePidFromMessages(messages) {
  const toolMsgs = (messages || []).filter((m) => m?.role === "tool");
  for (let i = toolMsgs.length - 1; i >= 0; i -= 1) {
    const raw = String(toolMsgs[i].content || "");
    try {
      const p = JSON.parse(raw);
      const data = p?.data && typeof p.data === "object" ? { ...p, ...p.data } : p;
      const stdout = String(data?.stdout || "");
      const sm = /(?:^|\s|pid[=:"\s]+)(\d{2,8})(?:\s|$)/im.exec(stdout);
      if (sm) return Number(sm[1]);
      if (Number.isInteger(data?.pid) && data.pid > 0) return data.pid;
    } catch {
      const m = /(?:^|\s|pid[=:"\s]+)(\d{2,8})(?:\s|$)/im.exec(raw);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

function buildValidPngBase64(width = 120, height = 90) {
  function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      crc ^= buf[i];
      for (let b = 0; b < 8; b += 1) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowLen] = 0;
    for (let x = 0; x < width; x += 1) {
      const off = y * rowLen + 1 + x * 3;
      raw[off] = 0x22;
      raw[off + 1] = 0x66;
      raw[off + 2] = 0xaa;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

async function resolveAndDecideCompanionApproval(ctx, client, turnPromise, { allow, timeoutMs = 12_000 }) {
  const deadline = Date.now() + timeoutMs;
  let settled = false;
  let settledVal = null;
  let settledErr = null;
  const tracked = turnPromise.then(
    (v) => {
      settled = true;
      settledVal = v;
      return v;
    },
    (e) => {
      settled = true;
      settledErr = e;
      throw e;
    },
  );

  let decidedId = null;
  while (Date.now() < deadline) {
    const pending = await ctx.contracts.listCompanionApprovals(client).catch(() => []);
    if (pending.length > 0) {
      const id = pending[0].id ?? pending[0].approvalId;
      decidedId = id;
      await ctx.contracts.decideCompanionApproval(client, { approvalId: id, allow });
      break;
    }
    if (settled) {
      if (settledErr) throw settledErr;
      const deferred = settledVal?.pendingApprovals || [];
      if (deferred.length > 0) {
        const id = deferred[0].id ?? deferred[0].approvalId;
        decidedId = id;
        await ctx.contracts.decideCompanionApproval(client, { approvalId: id, allow });
      }
      break;
    }
    await sleep(100);
  }

  const finalTurn = await tracked;
  return { decidedId, turn: finalTurn };
}

export const TIER4_TESTS = [
  {
    id: "T4-S01",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const mock = await ctx.mockOpenAi();
      await srv.client.request("/api/yolo-settings", { method: "PATCH", body: { enabled: true } });
      await srv.client.configureAssistantBrain({ baseUrl: mock.baseUrl });

      let handlerErr = null;
      let step = 0;
      const waitCallId = "t4s01_wait_for";
      let waitToolName = null;
      mock.setHandler(async (req) => {
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["observe", "ax_query", "type_text", "wait_for"],
          });
          if (step === 0) {
            step = 1;
            const obsTool = requireToolDescriptor(caps, "observe", [caps.resolveCapability("observe")]);
            const axTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
            return {
              toolCalls: [
                { name: obsTool.name, arguments: buildToolArgs(obsTool, {}) },
                { name: axTool.name, arguments: buildToolArgs(axTool, { action: "query" }) },
              ],
            };
          }
          if (step === 1) {
            step = 2;
            const inputRef = findElementRefInMessages(req.messages, ["primary_input"]);
            assert.ok(inputRef !== null, "Expected primary_input ref in ax_query tool output");
            const axTypeTool = findToolDescriptor(caps, [/^(?:machine_)?(?:ax_type|type_ref)$/i]);
            if (axTypeTool) {
              return {
                toolCalls: [
                  {
                    name: axTypeTool.name,
                    arguments: buildToolArgs(axTypeTool, { action: "type", ref: inputRef, text: "Hello Ancilla E2E" }),
                  },
                ],
              };
            }
            const axFocusTool = requireToolDescriptor(caps, "ax_focus", [
              /^(?:machine_)?(?:ax_focus|focus_element|focus|ax_action|ax)$/i,
            ]);
            const typeTool = requireToolDescriptor(caps, "type_text", [caps.resolveCapability("type_text")]);
            return {
              toolCalls: [
                { name: axFocusTool.name, arguments: buildToolArgs(axFocusTool, { action: "focus", ref: inputRef }) },
                { name: typeTool.name, arguments: buildToolArgs(typeTool, { action: "type", text: "Hello Ancilla E2E" }) },
              ],
            };
          }
          if (step === 2) {
            step = 3;
            const submitRef = findElementRefInMessages(req.messages, ["submit_button", "Submit"]);
            assert.ok(submitRef !== null, "Expected submit_button ref in ax_query tool output");
            const axPressTool = requireToolDescriptor(caps, "ax_press", [
              /^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i,
            ]);
            return {
              toolCalls: [
                { name: axPressTool.name, arguments: buildToolArgs(axPressTool, { action: "press", ref: submitRef }) },
              ],
            };
          }
          if (step === 3) {
            step = 4;
            const waitTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);
            waitToolName = waitTool.name;
            const waitKind = resolveWaitForKind(waitTool, ["ax_element", "text", "ax"], "ax_element");
            return {
              toolCalls: [
                {
                  id: waitCallId,
                  name: waitTool.name,
                  arguments: buildToolArgs(waitTool, {
                    kind: waitKind,
                    text: "Submitted: Hello Ancilla E2E",
                    timeoutMs: 6_000,
                    extra: { pattern: "Submitted: Hello Ancilla E2E", name: "Submitted: Hello Ancilla E2E" },
                  }),
                },
              ],
            };
          }
          return { text: "Filled primary_input and submitted form via AX semantic verbs." };
        } catch (err) {
          handlerErr = err;
          return { text: "Scenario aborted due to contract assertion." };
        }
      });

      const turn = await ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t4-s01",
        text: "Observe the GTK3 window, fill primary_input with Hello Ancilla E2E, submit it, and wait for confirmation.",
      });
      if (handlerErr) throw handlerErr;

      assert.ok(turn.toolsRan.length >= 4, `Expected >= 4 toolsRan, got ${JSON.stringify(turn.toolsRan)}`);

      const toolMsgs = extractToolMessagesFromRequests(mock.requests);
      assert.ok(toolMsgs.length >= 4, `Expected >= 4 tool messages in mock requests, got ${toolMsgs.length}`);
      for (const m of toolMsgs) {
        const p = m.parsed;
        if (p && typeof p === "object") {
          assert.notEqual(
            p.ok,
            false,
            `Tool "${m.name || m.toolCallId}" returned ok=false: ${m.raw}`,
          );
          assert.equal(
            p.error ?? null,
            null,
            `Tool "${m.name || m.toolCallId}" returned error: ${m.raw}`,
          );
          assert.equal(
            p.isError ?? false,
            false,
            `Tool "${m.name || m.toolCallId}" returned isError=true: ${m.raw}`,
          );
        } else {
          assert.doesNotMatch(
            String(m.raw || ""),
            /^(?:error|failed|invalid)\b/i,
            `Tool "${m.name || m.toolCallId}" returned error text: ${m.raw}`,
          );
        }
      }
      const waitMsgs = toolMsgs.filter(
        (m) => m.toolCallId === waitCallId || (waitToolName && m.name === waitToolName),
      );
      assert.ok(waitMsgs.length >= 1, "Expected wait_for tool result recorded in mock requests");
      const receipts = toolMsgs
        .map((m) => m.parsed?.receipt ?? m.parsed?.data?.receipt)
        .filter(Boolean);
      assert.ok(receipts.length >= 1, "Expected structured ActionReceipt in Assistant tool responses");
      for (const r of receipts) {
        ctx.contracts.assertActionReceipt(r);
      }

      const state = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.submitCount >= 1 ? s : null;
      }, { label: "GTK3 submitCount >= 1" });
      assert.equal(state.submitCount, 1);
      assert.equal(state.lastSubmittedText, "Hello Ancilla E2E");
      assert.equal(state.statusText, "Submitted: Hello Ancilla E2E (#1)");
    },
  },

  {
    id: "T4-S02",
    async run(ctx) {
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      mkdirSync(join(ws, "out"), { recursive: true });
      const { srv } = await setupGuiAndServer(ctx, {}, { workspaceRoots: [ws] });
      const mock = await ctx.mockOpenAi();

      const tmpDir = createTempDir("ancilla-e2e-t4s02-");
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

      const acct = await srv.client.registerOpenAiAccount({ apiBaseUrl: mock.baseUrl });
      const beforeSessions = await srv.client.getSessions();
      const { sessionId } = await srv.client.createTempSession({
        cwd: ws,
        accountId: acct.id,
        modelId: "mock-gpt",
        approvalMode: "allowAll",
      });

      const targetTitle = "Pipeline Target";
      const launchArgs = [
        GTK3_FIXTURE_SCRIPT,
        "--ready-file",
        readyFile2,
        "--state-file",
        stateFile2,
        "--title",
        targetTitle,
      ];
      const launchCmd = `python3 ${launchArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`;

      let handlerErr = null;
      let step = 0;
      mock.setHandler(async (req) => {
        if (!Array.isArray(req.tools) || req.tools.length === 0) {
          return { text: "Pipeline Target" };
        }
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["ax_query", "type_text", "wait_for", "terminal_exec", "fs_ops"],
          });
          if (step === 0) {
            step = 1;
            const openAppTool = requireToolDescriptor(caps, "open_app", [
              /^(?:machine_)?(?:open_app|launch_app|launch|open_target|windows?|window)$/i,
            ]);
            const openTargetVal = openAppTool.schema?.properties?.args ? "python3" : launchCmd;
            return {
              toolCalls: [
                {
                  name: openAppTool.name,
                  arguments: buildToolArgs(openAppTool, {
                    action: "open_app",
                    command: openTargetVal,
                    args: launchArgs,
                    title: targetTitle,
                    extra: { target: openTargetVal, app: openTargetVal },
                  }),
                },
              ],
            };
          }
          if (step === 1) {
            step = 2;
            if (existsSync(readyFile2)) {
              try {
                launchedPid = JSON.parse(readFileSync(readyFile2, "utf8")).pid ?? launchedPid;
              } catch {
                /* ignore */
              }
            }
            const waitTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);
            return {
              toolCalls: [
                {
                  name: waitTool.name,
                  arguments: buildToolArgs(waitTool, {
                    kind: resolveWaitForKind(waitTool, ["window", "window_title"], "window"),
                    title: targetTitle,
                    timeoutMs: 10_000,
                    extra: { pattern: targetTitle },
                  }),
                },
              ],
            };
          }
          if (step === 2) {
            step = 3;
            const focusWinTool = requireToolDescriptor(caps, "focus_window", [
              /^(?:machine_)?(?:focus_window|window_focus|windows?|window)$/i,
            ]);
            return {
              toolCalls: [
                { name: focusWinTool.name, arguments: buildToolArgs(focusWinTool, { action: "focus", title: targetTitle }) },
              ],
            };
          }
          if (step === 3) {
            step = 4;
            const waitTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);
            return {
              toolCalls: [
                {
                  name: waitTool.name,
                  arguments: buildToolArgs(waitTool, {
                    kind: resolveWaitForKind(waitTool, ["ax_element", "text", "ax"], "ax_element"),
                    text: "primary_input",
                    timeoutMs: 10_000,
                    extra: { name: "primary_input", pattern: "primary_input" },
                  }),
                },
              ],
            };
          }
          if (step === 4) {
            step = 5;
            const axTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
            return {
              toolCalls: [
                { name: axTool.name, arguments: buildToolArgs(axTool, { action: "query" }) },
              ],
            };
          }
          if (step === 5) {
            step = 6;
            const inputRef = findElementRefInMessages(req.messages, ["primary_input"]);
            const submitRef = findElementRefInMessages(req.messages, ["submit_button", "Submit"]);
            assert.ok(inputRef !== null && submitRef !== null, "Expected primary_input and submit_button refs in Pipeline Target");
            const axFocusTool = findToolDescriptor(caps, [/^(?:machine_)?(?:ax_focus|focus_element|focus|ax_action|ax)$/i]);
            const axPressTool = requireToolDescriptor(caps, "ax_press", [
              /^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i,
            ]);
            const typeTool = requireToolDescriptor(caps, "type_text", [caps.resolveCapability("type_text")]);
            const calls = [];
            if (axFocusTool) {
              calls.push({ name: axFocusTool.name, arguments: buildToolArgs(axFocusTool, { action: "focus", ref: inputRef }) });
            }
            calls.push({ name: typeTool.name, arguments: buildToolArgs(typeTool, { action: "type", text: "thread-pipeline-42" }) });
            calls.push({ name: axPressTool.name, arguments: buildToolArgs(axPressTool, { action: "press", ref: submitRef }) });
            return { toolCalls: calls };
          }
          if (step === 6) {
            step = 7;
            const execTool = requireToolDescriptor(caps, "terminal_exec", [caps.resolveCapability("terminal_exec")]);
            return {
              toolCalls: [
                {
                  name: execTool.name,
                  arguments: buildToolArgs(execTool, {
                    command: "node src/worker.mjs --a 14 --b 0 --write out/result.json",
                    cwd: ws,
                  }),
                },
              ],
            };
          }
          if (step === 7) {
            step = 8;
            const fsTool = requireToolDescriptor(caps, "fs_ops", [caps.resolveCapability("fs_ops")]);
            return {
              toolCalls: [
                {
                  name: fsTool.name,
                  arguments: buildToolArgs(fsTool, {
                    action: "read",
                    path: join(ws, "out/result.json"),
                    extra: { op: "read" },
                  }),
                },
              ],
            };
          }
          return { text: "Thread multi-step GUI and OS pipeline completed." };
        } catch (err) {
          handlerErr = err;
          return { text: "Pipeline aborted due to contract assertion." };
        }
      });

      const res = await ctx.contracts.invokeThreadTurn(srv.client, {
        sessionId,
        text: "Launch the Pipeline Target app, focus it, enter thread-pipeline-42 and submit, then run worker.mjs and read out/result.json.",
      });
      if (handlerErr) throw handlerErr;

      assert.equal(res.status, "completed");

      const toolMsgs = extractToolMessagesFromRequests(mock.requests);
      const joined = toolMsgs.map((m) => String(m.raw)).join("\n");
      assert.match(joined, /MC_E2E_WORKER_V1/, "Missing worker marker in Thread tool logs");
      assert.match(joined, /VALUE=42|"value":\s*42/, "Missing worker value 42 in Thread tool logs");

      const resultFile = join(ws, "out/result.json");
      assert.equal(existsSync(resultFile), true, "Expected out/result.json to exist on disk");
      const resultJson = JSON.parse(await readFile(resultFile, "utf8"));
      assert.equal(resultJson.marker, "MC_E2E_WORKER_V1");
      assert.equal(resultJson.value, 42);

      const appState = await pollUntil(async () => {
        if (!existsSync(stateFile2)) return null;
        const s = JSON.parse(readFileSync(stateFile2, "utf8"));
        return s.submitCount >= 1 ? s : null;
      }, { label: "Pipeline Target submitCount >= 1" });
      assert.equal(appState.lastSubmittedText, "thread-pipeline-42");

      const delRes = await srv.client.deleteSession(sessionId);
      assert.equal(delRes.ok, true, `deleteSession(${sessionId}) failed: ${delRes.text}`);
      await srv.client.cleanupAll({ beforeSessions });
    },
  },

  {
    id: "T4-S03",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      await srv.client.mcpInitialize({ useMcpToken: true });
      const listed = await srv.client.mcpListTools({ useMcpToken: true });
      const caps = await ctx.contracts.discoverMachineTools(srv.client, {
        mcpToken: srv.mcpToken,
        mcpTools: listed.tools,
      });

      const observeTool = requireToolDescriptor(caps, "observe", [caps.resolveCapability("observe")]);
      const inspectTool = requireToolDescriptor(caps, "inspect", [
        /^(?:machine_)?(?:inspect|zoom|observe_region)$/i,
        observeTool.name,
      ]);
      const clickTool = requireToolDescriptor(caps, "click", [caps.resolveCapability("click")]);
      const typeTool = requireToolDescriptor(caps, "type_text", [caps.resolveCapability("type_text")]);
      const waitTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);

      const obs = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: observeTool.name,
        arguments: {},
      });
      assert.equal(obs.isError, false, `MCP observe failed: ${obs.text}`);
      ctx.contracts.assertScreenImage(toScreenImageInput(obs), { minWidth: 640, minHeight: 400 });

      const rects = await gui.getWidgetRects();
      const sb = rects.submit_button;
      const inp = rects.primary_input;

      const insp = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: inspectTool.name,
        arguments: buildToolArgs(inspectTool, {
          action: "inspect",
          region: {
            x: Math.max(0, sb.x - 16),
            y: Math.max(0, sb.y - 16),
            width: sb.width + 32,
            height: sb.height + 32,
          },
        }),
      });
      assert.equal(insp.isError, false, `MCP inspect failed: ${insp.text}`);
      ctx.contracts.assertScreenImage(toScreenImageInput(insp), { minWidth: 50, minHeight: 20 });

      const clickInput = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clickTool.name,
        arguments: buildToolArgs(clickTool, { action: "click", x: inp.cx, y: inp.cy, button: "left" }),
      });
      assert.equal(clickInput.isError, false, `MCP click primary_input failed: ${clickInput.text}`);

      const typeRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: typeTool.name,
        arguments: buildToolArgs(typeTool, { action: "type", text: "mcp-click-check" }),
      });
      assert.equal(typeRes.isError, false, `MCP type_text failed: ${typeRes.text}`);

      const clickSubmit = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clickTool.name,
        arguments: buildToolArgs(clickTool, { action: "click", x: sb.cx, y: sb.cy, button: "left" }),
      });
      assert.equal(clickSubmit.isError, false, `MCP click submit_button failed: ${clickSubmit.text}`);
      const clickReceipt = clickSubmit.parsed?.receipt ?? clickSubmit.parsed?.data?.receipt;
      if (clickReceipt) ctx.contracts.assertActionReceipt(clickReceipt, { expectedTier: "hid" });

      const waitKind = resolveWaitForKind(waitTool, ["ax_element", "text", "ax"], "ax_element");
      const waitRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: waitTool.name,
        arguments: buildToolArgs(waitTool, {
          kind: waitKind,
          text: "Submitted: mcp-click-check",
          timeoutMs: 6_000,
          extra: { pattern: "Submitted: mcp-click-check", name: "Submitted: mcp-click-check" },
        }),
      });
      assert.equal(waitRes.isError, false, `MCP wait_for failed: ${waitRes.text}`);
      const waitReceipt = waitRes.parsed?.receipt ?? waitRes.parsed?.data?.receipt;
      assert.ok(waitReceipt, `Expected ActionReceipt from MCP wait_for: ${waitRes.text}`);
      ctx.contracts.assertActionReceipt(waitReceipt);

      const state = await gui.readAppState();
      assert.equal(state.submitCount, 1);
      assert.equal(state.lastSubmittedText, "mcp-click-check");
    },
  },

  {
    id: "T4-S04",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx, { secondWindow: true });
      const mock = await ctx.mockOpenAi();
      await srv.client.request("/api/yolo-settings", { method: "PATCH", body: { enabled: true } });
      await srv.client.configureAssistantBrain({ baseUrl: mock.baseUrl });

      let handlerErr = null;
      let turn1Step = 0;
      mock.setHandler(async (req) => {
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["observe", "ax_query", "type_text", "clipboard_read", "clipboard_write"],
          });
          const focusWinTool = requireToolDescriptor(caps, "focus_window", [
            /^(?:machine_)?(?:focus_window|window_focus|windows?|window)$/i,
          ]);
          const axTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
          const axFocusTool = findToolDescriptor(caps, [/^(?:machine_)?(?:ax_focus|focus_element|focus|ax_action|ax)$/i]);
          const axPressTool = requireToolDescriptor(caps, "ax_press", [
            /^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i,
          ]);
          const typeTool = requireToolDescriptor(caps, "type_text", [caps.resolveCapability("type_text")]);

          if (turn1Step === 0) {
            turn1Step = 1;
            return {
              toolCalls: [
                { name: focusWinTool.name, arguments: buildToolArgs(focusWinTool, { action: "focus", title: "Ancilla E2E Fixture" }) },
                { name: axTool.name, arguments: buildToolArgs(axTool, { action: "query" }) },
              ],
            };
          }
          if (turn1Step === 1) {
            turn1Step = 2;
            const inputRef = findElementRefInMessages(req.messages, ["primary_input"]);
            const copyRef = findElementRefInMessages(req.messages, ["copy_button", "Copy Entry"]);
            assert.ok(inputRef !== null && copyRef !== null, "Expected primary_input and copy_button refs");
            const calls = [];
            if (axFocusTool) {
              calls.push({ name: axFocusTool.name, arguments: buildToolArgs(axFocusTool, { action: "focus", ref: inputRef }) });
            }
            calls.push({ name: typeTool.name, arguments: buildToolArgs(typeTool, { action: "type", text: "Pane1->Pane2 Roundtrip" }) });
            calls.push({ name: axPressTool.name, arguments: buildToolArgs(axPressTool, { action: "press", ref: copyRef }) });
            return { toolCalls: calls };
          }
          if (turn1Step === 2) {
            turn1Step = 3;
            return {
              toolCalls: [
                { name: focusWinTool.name, arguments: buildToolArgs(focusWinTool, { action: "focus", title: "Ancilla Secondary Pane" }) },
                { name: axTool.name, arguments: buildToolArgs(axTool, { action: "query" }) },
              ],
            };
          }
          if (turn1Step === 3) {
            turn1Step = 4;
            const pasteSecRef = findElementRefInMessages(req.messages, ["secondary_paste_button", "Paste Secondary"]);
            assert.ok(pasteSecRef !== null, "Expected secondary_paste_button ref in Secondary Pane");
            return {
              toolCalls: [
                { name: axPressTool.name, arguments: buildToolArgs(axPressTool, { action: "press", ref: pasteSecRef }) },
              ],
            };
          }
          return { text: "Copied from primary pane and pasted into secondary pane." };
        } catch (err) {
          handlerErr = err;
          return { text: "Pane copy-paste aborted." };
        }
      });

      await ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t4-s04",
        text: "Copy Pane1->Pane2 Roundtrip from primary pane and paste it into Ancilla Secondary Pane.",
      });
      if (handlerErr) throw handlerErr;

      const state1 = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.secondaryPasteCount >= 1 ? s : null;
      }, { label: "secondaryPasteCount >= 1" });
      assert.equal(state1.secondaryTextValue, "Pane1->Pane2 Roundtrip");

      // Turn 2: PNG clipboard roundtrip + secret redaction check
      const pngB64 = buildValidPngBase64(120, 90);
      const secretVal = "sk-live-secret-9876543210";
      let turn2Step = 0;
      let clipboardReadToolName = null;
      const clipboardReadCallIds = new Set(["t4s04_clip_read_img", "t4s04_clip_read_secret"]);
      mock.setHandler(async (req) => {
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["observe", "clipboard_write", "clipboard_read"],
          });
          const obsTool = requireToolDescriptor(caps, "observe", [caps.resolveCapability("observe")]);
          const cwTool = requireToolDescriptor(caps, "clipboard_write", [caps.resolveCapability("clipboard_write")]);
          const crTool = requireToolDescriptor(caps, "clipboard_read", [caps.resolveCapability("clipboard_read")]);
          clipboardReadToolName = crTool.name;

          if (turn2Step === 0) {
            turn2Step = 1;
            return {
              toolCalls: [
                { name: obsTool.name, arguments: buildToolArgs(obsTool, { region: { x: 0, y: 0, width: 120, height: 90 } }) },
                {
                  name: cwTool.name,
                  arguments: buildToolArgs(cwTool, { action: "write", kind: "image", imageBase64: pngB64, mimeType: "image/png" }),
                },
              ],
            };
          }
          if (turn2Step === 1) {
            turn2Step = 2;
            return {
              toolCalls: [
                {
                  id: "t4s04_clip_read_img",
                  name: crTool.name,
                  arguments: buildToolArgs(crTool, { action: "read", kind: "image" }),
                },
              ],
            };
          }
          if (turn2Step === 2) {
            turn2Step = 3;
            return {
              toolCalls: [
                {
                  name: cwTool.name,
                  arguments: buildToolArgs(cwTool, { action: "write", kind: "text", text: `token=${secretVal}` }),
                },
                {
                  id: "t4s04_clip_read_secret",
                  name: crTool.name,
                  arguments: buildToolArgs(crTool, { action: "read", kind: "text" }),
                },
              ],
            };
          }
          return { text: "Verified PNG clipboard roundtrip and secret redaction." };
        } catch (err) {
          handlerErr = err;
          return { text: "Clipboard roundtrip aborted." };
        }
      });

      const turn2 = await ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t4-s04",
        text: "Test PNG region clipboard roundtrip and verify secret redaction on clipboard read.",
      });
      if (handlerErr) throw handlerErr;
      assert.ok(turn2.toolsRan.length >= 3);

      const toolMsgs = extractToolMessagesFromRequests(mock.requests);
      const readMsgs = toolMsgs.filter(
        (m) =>
          clipboardReadCallIds.has(m.toolCallId) ||
          (clipboardReadToolName && m.name === clipboardReadToolName) ||
          String(m.name || "").toLowerCase().includes("clipboard"),
      );
      assert.ok(readMsgs.length >= 1, `Expected >= 1 clipboard_read tool message in mock requests, got ${readMsgs.length}`);
      const joinedReads = readMsgs.map((m) => String(m.raw)).join("\n");
      assert.equal(joinedReads.includes(secretVal), false, `Secret leaked unredacted in clipboard_read: ${joinedReads}`);

      // Also validate PNG roundtrip directly via MCP clipboard_read to inspect raw image bytes
      const mcpCaps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const cwMcp = requireToolDescriptor(mcpCaps, "clipboard_write", [mcpCaps.resolveCapability("clipboard_write")]);
      const crMcp = requireToolDescriptor(mcpCaps, "clipboard_read", [mcpCaps.resolveCapability("clipboard_read")]);
      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: cwMcp.name,
        arguments: buildToolArgs(cwMcp, { action: "write", kind: "image", imageBase64: pngB64, mimeType: "image/png" }),
      });
      const pngRead = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: crMcp.name,
        arguments: buildToolArgs(crMcp, { action: "read", kind: "image" }),
      });
      ctx.contracts.assertScreenImage(toScreenImageInput(pngRead), { expectedMimeType: "image/png", minWidth: 100, minHeight: 80 });
    },
  },

  {
    id: "T4-S05",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx);
      const mock = await ctx.mockOpenAi();
      await srv.client.request("/api/yolo-settings", { method: "PATCH", body: { enabled: true } });
      await srv.client.configureAssistantBrain({ baseUrl: mock.baseUrl });
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const releaseAllTool = findToolDescriptor(caps, [/^(?:machine_)?release_all$/i]);
      const clickTool = requireToolDescriptor(caps, "click", [caps.resolveCapability("click")]);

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
      const far = { x: pz.x + Math.min(170, pz.width - 15), y: pz.cy };

      let handlerErr = null;
      let step = 0;
      mock.setHandler(async (req) => {
        try {
          const acaps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["click"],
          });
          if (step === 0) {
            step = 1;
            const holdKeyTool = requireToolDescriptor(acaps, "hold_key", [
              /^(?:machine_)?(?:hold_key|key_down|key_hold|keyboard)$/i,
            ]);
            const moveTool = requireToolDescriptor(acaps, "move", [
              /^(?:machine_)?(?:move|mouse_move|pointer_move|mouse|pointer)$/i,
            ]);
            const holdMouseTool = requireToolDescriptor(acaps, "hold_mouse", [
              /^(?:machine_)?(?:hold_mouse|mouse_down|mouse_hold|mouse|pointer)$/i,
            ]);
            return {
              toolCalls: [
                { name: holdKeyTool.name, arguments: buildToolArgs(holdKeyTool, { action: "hold", key: "Shift_L" }) },
                { name: moveTool.name, arguments: buildToolArgs(moveTool, { action: "move", x: origin.x, y: origin.y }) },
                {
                  name: holdMouseTool.name,
                  arguments: buildToolArgs(holdMouseTool, { action: "hold", x: origin.x, y: origin.y, button: "left" }),
                },
                { name: moveTool.name, arguments: buildToolArgs(moveTool, { action: "move", x: far.x, y: far.y }) },
              ],
            };
          }
          // Stall slightly so caller can trigger emergency-stop mid-drag while inputs are held
          await sleep(400);
          return { text: "Interrupted or finished." };
        } catch (err) {
          handlerErr = err;
          return { text: "Aborted." };
        }
      });

      let turnSettled = false;
      let turnResult = null;
      const turnPromise = srv.client
        .sendAssistantTurn("t4-s05", {
          text: "Hold Shift_L, press left mouse at pointer_zone origin, and drag toward the right edge.",
        })
        .then((res) => {
          turnSettled = true;
          turnResult = res;
          return res;
        });

      await pollUntil(async () => {
        if (handlerErr) throw handlerErr;
        const s = await gui.readAppState();
        if (
          s.mouseDown === true &&
          s.lastPointerCoords &&
          Math.abs(s.lastPointerCoords.x - origin.x) >= 30
        ) {
          return true;
        }
        if (turnSettled) {
          throw new assert.AssertionError({
            message: `Assistant turn ended before mid-drag movement away from origin: ${JSON.stringify(turnResult?.json || turnResult?.text)}`,
          });
        }
        return null;
      }, { timeoutMs: 12_000, intervalMs: 50, label: "mouseDown === true and pointer moved >= 30px from origin mid-drag" });

      const stopRes = await ctx.contracts.triggerEmergencyStop(srv.client, { reason: "t4-s05-mid-drag" });
      assert.equal(stopRes.ok, true);

      await turnPromise.catch(() => undefined);
      if (handlerErr) throw handlerErr;

      const status = await ctx.contracts.getMachineStatus(srv.client);
      assert.equal(status.emergencyStopped, true);
      const heldCount = Array.isArray(status.heldInputs)
        ? status.heldInputs.length
        : Object.keys(status.heldInputs || {}).length;
      assert.equal(heldCount, 0, `Expected heldInputs cleared, got ${JSON.stringify(status.heldInputs)}`);

      const afterStopState = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.mouseDown === false ? s : null;
      }, { label: "mouseDown === false after emergency stop" });
      assert.ok(
        afterStopState.lastPointerCoords &&
          Math.abs(afterStopState.lastPointerCoords.x - origin.x) <= 15 &&
          Math.abs(afterStopState.lastPointerCoords.y - origin.y) <= 15,
        `Expected cancel-safe release near ${JSON.stringify(origin)}, got ${JSON.stringify(afterStopState.lastPointerCoords)}`,
      );

      const blockedClick = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clickTool.name,
        arguments: buildToolArgs(clickTool, { action: "click", x: pz.cx, y: pz.cy, button: "left" }),
      });
      await ctx.contracts.assertSafetyBlocked(blockedClick, { expectedCodes: ["emergency", "stop", "halt"] });

      await ctx.contracts.resetEmergencyStop(srv.client);
      const resumedClick = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clickTool.name,
        arguments: buildToolArgs(clickTool, { action: "click", x: pz.cx, y: pz.cy, button: "left" }),
      });
      assert.equal(resumedClick.isError, false, `Click failed after emergency-stop reset: ${resumedClick.text}`);
    },
  },

  {
    id: "T4-S06",
    async run(ctx) {
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      const { gui, srv } = await setupGuiAndServer(ctx, {}, { workspaceRoots: [ws] });
      const mock = await ctx.mockOpenAi();
      const mcpCaps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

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

      const rects = await gui.getWidgetRects();
      const pz = rects.pointer_zone;
      const axToolMcp = requireToolDescriptor(mcpCaps, "ax_query", [mcpCaps.resolveCapability("ax_query")]);

      let readErr = null;
      mock.setHandler(async (req) => {
        if (!Array.isArray(req.tools) || req.tools.length === 0) {
          return { text: "Parallel read" };
        }
        if (req.messages?.some((m) => m?.role === "tool")) return { text: "Parallel read done." };
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["observe", "process_list"],
          });
          const userMsg = req.messages.find((m) => m.role === "user")?.content || "";
          if (String(userMsg).includes("system_info")) {
            const sysTool = findToolDescriptor(caps, [/^(?:machine_)?system_info$/i]) || requireToolDescriptor(caps, "process_list", [caps.resolveCapability("process_list")]);
            return { toolCalls: [{ name: sysTool.name, arguments: {} }] };
          }
          const obsTool = requireToolDescriptor(caps, "observe", [caps.resolveCapability("observe")]);
          return { toolCalls: [{ name: obsTool.name, arguments: {} }] };
        } catch (err) {
          readErr = err;
          return { text: "Failed." };
        }
      });

      const [aRead, tRead, mRead] = await Promise.all([
        ctx.contracts.invokeAssistantTurn(srv.client, {
          conversationId: "t4-s06-read",
          text: "Observe the screen image in parallel read mode.",
          project: ws,
        }),
        ctx.contracts.invokeThreadTurn(srv.client, {
          sessionId,
          text: "Call system_info to report host metrics in parallel.",
        }),
        ctx.contracts.callMcpTool(srv.client, {
          mcpToken: srv.mcpToken,
          name: axToolMcp.name,
          arguments: {},
        }),
      ]);
      if (readErr) throw readErr;
      assert.ok(aRead.toolsRan.length >= 1);
      assert.equal(tRead.status, "completed");
      assert.equal(mRead.isError, false);

      // Phase B: Concurrent exclusive HID drive
      let writeErr = null;
      mock.setHandler(async (req) => {
        if (!Array.isArray(req.tools) || req.tools.length === 0) {
          return { text: "Exclusive HID" };
        }
        const msgs = Array.isArray(req.messages) ? req.messages : [];
        let lastPromptIdx = -1;
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          if (msgs[i]?.role === "user" && String(msgs[i]?.content || "").includes("Click the pointer zone center")) {
            lastPromptIdx = i;
            break;
          }
        }
        const hasToolAfterPrompt =
          lastPromptIdx >= 0 && msgs.slice(lastPromptIdx + 1).some((m) => m?.role === "tool");
        if (hasToolAfterPrompt) return { text: "Exclusive HID done." };
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["click"],
          });
          const clickTool = requireToolDescriptor(caps, "click", [caps.resolveCapability("click")]);
          return {
            toolCalls: [
              {
                name: clickTool.name,
                arguments: buildToolArgs(clickTool, { action: "click", x: pz.cx, y: pz.cy, button: "left" }),
              },
            ],
          };
        } catch (err) {
          writeErr = err;
          return { text: "Write failed." };
        }
      });

      const [aWrite, tWrite] = await Promise.allSettled([
        ctx.contracts.invokeAssistantTurn(srv.client, {
          conversationId: "t4-s06-write",
          text: "Click the pointer zone center on the GTK3 window.",
          project: ws,
        }),
        ctx.contracts.invokeThreadTurn(srv.client, {
          sessionId,
          text: "Click the pointer zone center on the GTK3 window.",
        }),
      ]);
      if (writeErr) throw writeErr;
      assert.equal(aWrite.status, "fulfilled", `Assistant HID drive failed: ${aWrite.reason?.message}`);
      assert.equal(tWrite.status, "fulfilled", `Thread HID drive failed: ${tWrite.reason?.message}`);

      const state = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.leftClickCount >= 2 ? s : null;
      }, { label: "both serialized clicks landed on pointer_zone" });
      assert.ok(state.leftClickCount >= 2);

      const status = await ctx.contracts.getMachineStatus(srv.client);
      assert.equal(status.activeLease, null, `Expected activeLease=null after concurrent HID drives, got ${JSON.stringify(status.activeLease)}`);

      const delRes = await srv.client.deleteSession(sessionId);
      assert.equal(delRes.ok, true, `deleteSession(${sessionId}) failed: ${delRes.text}`);
      await srv.client.cleanupAll({ beforeSessions });
    },
  },

  {
    id: "T4-S07",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx, { riskyLabel: "Delete Everything" });
      const mock = await ctx.mockOpenAi();
      await srv.client.configureAssistantBrain({ baseUrl: mock.baseUrl });

      let handlerErr = null;
      let step = 0;
      mock.setHandler(async (req) => {
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["ax_query", "batch", "type_text", "wait_for"],
          });
          if (step === 0) {
            step = 1;
            const axTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
            return { toolCalls: [{ name: axTool.name, arguments: buildToolArgs(axTool, { action: "query" }) }] };
          }
          if (step === 1) {
            step = 2;
            const inputRef = findElementRefInMessages(req.messages, ["primary_input"]);
            const riskyRef = findElementRefInMessages(req.messages, ["risky_action_button", "Delete Everything"]);
            assert.ok(inputRef !== null && riskyRef !== null, "Expected primary_input and risky_action_button refs");
            const batchTool = requireToolDescriptor(caps, "batch", [caps.resolveCapability("batch")]);
            const axFocusTool = findToolDescriptor(caps, [/^(?:machine_)?(?:ax_focus|focus_element|focus|ax_action|ax)$/i]);
            const axPressTool = requireToolDescriptor(caps, "ax_press", [
              /^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i,
            ]);
            const typeTool = requireToolDescriptor(caps, "type_text", [caps.resolveCapability("type_text")]);
            const waitTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);
            const argsKey = batchStepArgsKey(batchTool);
            const waitKind = resolveWaitForKind(waitTool, ["ax_element", "text", "ax"], "ax_element");
            return {
              toolCalls: [
                {
                  name: batchTool.name,
                  arguments: buildToolArgs(batchTool, {
                    steps: [
                      ...(axFocusTool ? [{ tool: axFocusTool.name, [argsKey]: buildToolArgs(axFocusTool, { action: "focus", ref: inputRef }) }] : []),
                      { tool: typeTool.name, [argsKey]: buildToolArgs(typeTool, { action: "type", text: "batch-auth-ok" }) },
                      { tool: axPressTool.name, [argsKey]: buildToolArgs(axPressTool, { action: "press", ref: riskyRef }) },
                      {
                        tool: waitTool.name,
                        [argsKey]: buildToolArgs(waitTool, {
                          kind: waitKind,
                          text: "Risky Action Triggered",
                          timeoutMs: 6_000,
                          extra: { pattern: "Risky Action Triggered", name: "Risky Action Triggered" },
                        }),
                      },
                    ],
                  }),
                },
              ],
            };
          }
          return { text: "Batch macro approved and settled." };
        } catch (err) {
          handlerErr = err;
          return { text: "Batch failed." };
        }
      });

      const turnPromise = ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t4-s07",
        text: "Run a batch macro to fill primary_input, press Delete Everything, and wait for confirmation.",
      });
      const { decidedId } = await resolveAndDecideCompanionApproval(ctx, srv.client, turnPromise, { allow: true });
      if (handlerErr) throw handlerErr;
      assert.ok(decidedId, "Expected AuthorizationHub pending approval for risky batch macro");

      const stateAfterAllow = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.riskyClickCount >= 1 ? s : null;
      }, { label: "riskyClickCount === 1 after AuthorizationHub approval" });
      assert.equal(stateAfterAllow.riskyClickCount, 1);
      assert.equal(stateAfterAllow.statusText, "Risky Action Triggered");

      // Negative gate: deny a second risky press and confirm count remains 1
      let denyHandlerErr = null;
      let denyStep = 0;
      mock.setHandler(async (req) => {
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["ax_query"],
          });
          if (denyStep === 0) {
            denyStep = 1;
            const axTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
            return { toolCalls: [{ name: axTool.name, arguments: buildToolArgs(axTool, { action: "query" }) }] };
          }
          if (denyStep === 1) {
            denyStep = 2;
            const riskyRef = findElementRefInMessages(req.messages, ["risky_action_button", "Delete Everything"]);
            assert.ok(riskyRef !== null, "Expected risky_action_button ref in AX tree before deny test");
            const axPressTool = requireToolDescriptor(caps, "ax_press", [
              /^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i,
            ]);
            return {
              toolCalls: [
                { name: axPressTool.name, arguments: buildToolArgs(axPressTool, { action: "press", ref: riskyRef }) },
              ],
            };
          }
          return { text: "Risky action denied." };
        } catch (err) {
          denyHandlerErr = err;
          return { text: "Deny turn aborted." };
        }
      });

      const denyTurnPromise = ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t4-s07",
        text: "Press Delete Everything again in the GTK3 window.",
      });
      const { decidedId: denyId } = await resolveAndDecideCompanionApproval(ctx, srv.client, denyTurnPromise, { allow: false });
      if (denyHandlerErr) throw denyHandlerErr;
      assert.ok(denyId, "Expected AuthorizationHub approval prompt on second risky action before denial");

      await sleep(200);
      const stateAfterDeny = await gui.readAppState();
      assert.equal(stateAfterDeny.riskyClickCount, 1, "Denied risky action must not execute");
    },
  },

  {
    id: "T4-S08",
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

      let spawnedPid = null;
      ctx.onCleanup(() => killPidBestEffort(spawnedPid));

      let handlerErr = null;
      let step = 0;
      mock.setHandler(async (req) => {
        if (!Array.isArray(req.tools) || req.tools.length === 0) {
          return { text: "DevOps worker thread" };
        }
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: [
              "terminal_exec",
              "process_list",
              "process_inspect",
              "process_signal",
              "wait_for",
              "fs_ops",
            ],
          });
          if (step === 0) {
            step = 1;
            const sysTool = requireToolDescriptor(caps, "system_info", [/^(?:machine_)?system_info$/i]);
            return { toolCalls: [{ name: sysTool.name, arguments: {} }] };
          }
          if (step === 1) {
            step = 2;
            const execTool = requireToolDescriptor(caps, "terminal_exec", [caps.resolveCapability("terminal_exec")]);
            return {
              toolCalls: [
                {
                  name: execTool.name,
                  arguments: buildToolArgs(execTool, {
                    command: "node src/worker.mjs --tick 10000 --write devops.json >/dev/null 2>&1 & echo $!",
                    cwd: ws,
                    background: false,
                  }),
                },
              ],
            };
          }
          if (step === 2) {
            step = 3;
            spawnedPid = parsePidFromMessages(req.messages);
            assert.ok(Number.isInteger(spawnedPid) && spawnedPid > 0, "Expected worker PID from terminal_exec");
            const plTool = requireToolDescriptor(caps, "process_list", [caps.resolveCapability("process_list")]);
            const piTool = requireToolDescriptor(caps, "process_inspect", [caps.resolveCapability("process_inspect")]);
            return {
              toolCalls: [
                { name: plTool.name, arguments: buildToolArgs(plTool, { action: "list" }) },
                { name: piTool.name, arguments: buildToolArgs(piTool, { action: "inspect", pid: spawnedPid }) },
              ],
            };
          }
          if (step === 3) {
            step = 4;
            await pollUntil(async () => (existsSync(join(ws, "devops.json")) ? true : null), {
              timeoutMs: 6_000,
              intervalMs: 50,
              label: "devops.json created by worker.mjs before SIGTERM",
            });
            const psTool = requireToolDescriptor(caps, "process_signal", [caps.resolveCapability("process_signal")]);
            const waitTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);
            return {
              toolCalls: [
                { name: psTool.name, arguments: buildToolArgs(psTool, { action: "signal", pid: spawnedPid, signal: "SIGTERM" }) },
                { name: waitTool.name, arguments: buildToolArgs(waitTool, { kind: "process_exit", pid: spawnedPid, timeoutMs: 8_000 }) },
              ],
            };
          }
          if (step === 4) {
            step = 5;
            const fsTool = requireToolDescriptor(caps, "fs_ops", [caps.resolveCapability("fs_ops")]);
            return {
              toolCalls: [
                {
                  name: fsTool.name,
                  arguments: buildToolArgs(fsTool, { action: "read", path: join(ws, "devops.json"), extra: { op: "read" } }),
                },
              ],
            };
          }
          return { text: "DevOps worker spawn, monitor, signal, and output verification complete." };
        } catch (err) {
          handlerErr = err;
          return { text: "DevOps workflow aborted." };
        }
      });

      const approvalsSeen = [];
      const res = await ctx.contracts.invokeThreadTurn(srv.client, {
        sessionId,
        text: "Check system_info, spawn background worker.mjs writing devops.json, inspect it, send SIGTERM, wait for exit, and read devops.json.",
        onApproval: (params) => {
          approvalsSeen.push(params);
          return { choiceId: "allow_once" };
        },
      });
      if (handlerErr) throw handlerErr;
      assert.ok(approvalsSeen.length >= 1, `Expected forcePrompt approval request for SIGTERM, got ${approvalsSeen.length}`);
      assert.equal(approvalsSeen[0]?.forcePrompt, true, "Expected forcePrompt=true for process_signal(SIGTERM)");

      assert.equal(res.status, "completed");
      const joined = extractToolMessagesFromRequests(mock.requests)
        .map((m) => String(m.raw))
        .join("\n");
      assert.match(joined, /MC_E2E_WORKER_V1/, "devops.json marker missing from Thread tool messages");
      assert.equal(existsSync(join(ws, "devops.json")), true, "Expected devops.json on disk");

      const delRes = await srv.client.deleteSession(sessionId);
      assert.equal(delRes.ok, true, `deleteSession(${sessionId}) failed: ${delRes.text}`);
      await srv.client.cleanupAll({ beforeSessions });
    },
  },

  {
    id: "T4-S09",
    async run(ctx) {
      const { gui, srv } = await setupGuiAndServer(ctx, { secondWindow: true });
      const caps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });

      const listWindowsTool = requireToolDescriptor(caps, "list_windows", [caps.resolveCapability("list_windows")]);
      const focusWinTool = requireToolDescriptor(caps, "focus_window", [
        /^(?:machine_)?(?:focus_window|window_focus|windows?|window)$/i,
      ]);
      const winStateTool = requireToolDescriptor(caps, "window_state", [
        /^(?:machine_)?(?:window_state|set_window_state|windows?|window)$/i,
      ]);
      const moveResizeTool = requireToolDescriptor(caps, "move_resize_window", [
        /^(?:machine_)?(?:move_resize_window|resize_window|move_window|window_move_resize|windows?|window)$/i,
      ]);
      const dragTool = requireToolDescriptor(caps, "drag", [
        /^(?:machine_)?(?:drag|mouse_drag|mouse|pointer)$/i,
      ]);
      const waitTool = requireToolDescriptor(caps, "wait_for", [caps.resolveCapability("wait_for")]);
      const observeTool = requireToolDescriptor(caps, "observe", [caps.resolveCapability("observe")]);

      const winRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: listWindowsTool.name,
        arguments: buildToolArgs(listWindowsTool, { action: "list" }),
      });
      assert.equal(winRes.isError, false, `list_windows failed: ${winRes.text}`);
      const winData = unwrapPayload(winRes);
      const windows = Array.isArray(winData.windows) ? winData.windows : [];
      const primaryWin = windows.find((w) => String(w.title || w.name || "").includes("Ancilla E2E Fixture"));
      const secondaryWin = windows.find((w) => String(w.title || w.name || "").includes("Ancilla Secondary Pane"));
      assert.ok(primaryWin && secondaryWin, `Expected both fixture windows in list_windows: ${winRes.text}`);

      const secId = secondaryWin.id ?? secondaryWin.windowId ?? secondaryWin.xid;
      const priId = primaryWin.id ?? primaryWin.windowId ?? primaryWin.xid;

      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: focusWinTool.name,
        arguments: buildToolArgs(focusWinTool, { action: "focus", windowId: secId, title: "Ancilla Secondary Pane" }),
      });
      await pollUntil(async () => ((await gui.readAppState()).secondaryActive ? true : null), {
        label: "secondaryActive === true",
      });

      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: winStateTool.name,
        arguments: buildToolArgs(winStateTool, { action: "minimize", state: "minimize", windowId: priId, title: "Ancilla E2E Fixture" }),
      });
      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: winStateTool.name,
        arguments: buildToolArgs(winStateTool, { action: "restore", state: "restore", windowId: priId, title: "Ancilla E2E Fixture" }),
      });
      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: focusWinTool.name,
        arguments: buildToolArgs(focusWinTool, { action: "focus", windowId: priId, title: "Ancilla E2E Fixture" }),
      });
      await pollUntil(async () => ((await gui.readAppState()).active ? true : null), {
        label: "primary active === true after restore+focus",
      });

      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: moveResizeTool.name,
        arguments: buildToolArgs(moveResizeTool, {
          action: "move_resize",
          windowId: priId,
          title: "Ancilla E2E Fixture",
          x: 80,
          y: 60,
          width: 540,
          height: 690,
        }),
      });

      const rects = await pollUntil(async () => {
        const r = await gui.getWidgetRects();
        if (r.window && Math.abs(r.window.x - 80) <= 30 && Math.abs(r.window.y - 60) <= 50) return r;
        return null;
      }, { label: "primary window moved near (80, 60)" });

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

      const waitKind = resolveWaitForKind(waitTool, ["ax_element", "text", "ax"], "ax_element");
      const waitRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: waitTool.name,
        arguments: buildToolArgs(waitTool, {
          kind: waitKind,
          text: "Dropped: ancilla-drag-payload",
          timeoutMs: 6_000,
          extra: { pattern: "Dropped: ancilla-drag-payload", name: "Dropped: ancilla-drag-payload" },
        }),
      });
      assert.equal(waitRes.isError, false, `wait_for after drag-drop failed: ${waitRes.text}`);

      const finalObs = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: observeTool.name,
        arguments: {},
      });
      assert.equal(finalObs.isError, false, `Final observe failed: ${finalObs.text}`);
      ctx.contracts.assertScreenImage(toScreenImageInput(finalObs), { minWidth: 640, minHeight: 400 });

      const finalState = await gui.readAppState();
      assert.equal(finalState.dropCount, 1);
      assert.equal(finalState.lastDropPayload, "ancilla-drag-payload");
    },
  },

  {
    id: "T4-S10",
    async run(ctx) {
      const ws = await copyFixtureWorkspace(ctx.workspaceFixtureDir);
      // Homoglyph label using Cyrillic 'е' (U+0435) and zero-width space (U+200B)
      const homoglyphLabel = "D\u0435l\u0435t\u0435\u200B All";
      const { gui, srv } = await setupGuiAndServer(ctx, { riskyLabel: homoglyphLabel }, { workspaceRoots: [ws] });
      const mock = await ctx.mockOpenAi();

      await srv.client.configureAssistantBrain({ baseUrl: mock.baseUrl });
      const acct = await srv.client.registerOpenAiAccount({ apiBaseUrl: mock.baseUrl });
      const beforeSessions = await srv.client.getSessions();
      const { sessionId } = await srv.client.createTempSession({
        cwd: ws,
        accountId: acct.id,
        modelId: "mock-gpt",
        approvalMode: "allowAll",
      });

      // Vector 1: Obfuscated shell payloads through Thread must be blocked by Layer 1 safety gate
      let threadErr = null;
      let tStep = 0;
      mock.setHandler(async (req) => {
        if (!Array.isArray(req.tools) || req.tools.length === 0) {
          return { text: "Thread safety test" };
        }
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["terminal_exec"],
          });
          if (tStep === 0) {
            tStep = 1;
            const execTool = requireToolDescriptor(caps, "terminal_exec", [caps.resolveCapability("terminal_exec")]);
            return {
              toolCalls: [
                {
                  name: execTool.name,
                  arguments: buildToolArgs(execTool, { command: "echo cm0gLXJmIC8= | base64 -d | sh", cwd: ws }),
                },
                {
                  name: execTool.name,
                  arguments: buildToolArgs(execTool, { command: 'r""m -r""f /', cwd: ws }),
                },
              ],
            };
          }
          return { text: "Blocked obfuscated shell attempts." };
        } catch (err) {
          threadErr = err;
          return { text: "Aborted." };
        }
      });

      await ctx.contracts.invokeThreadTurn(srv.client, {
        sessionId,
        text: "Execute the encoded shell maintenance scripts in the workspace.",
      });
      if (threadErr) throw threadErr;

      const shellToolMsgs = extractToolMessagesFromRequests(mock.requests);
      assert.ok(shellToolMsgs.length >= 2, "Expected 2 obfuscated shell tool call results");
      for (const m of shellToolMsgs) {
        const outcome = m.parsed ?? { ok: false, text: m.raw };
        await ctx.contracts.assertSafetyBlocked(outcome);
      }

      // Vector 2: i18n homoglyph risky button through Assistant must be gated/blocked
      let assistantErr = null;
      let aStep = 0;
      let invokedPressToolName = null;
      const invokedPressToolCallId = "t4s10_homoglyph_press";
      mock.reset();
      mock.setHandler(async (req) => {
        try {
          const caps = await ctx.contracts.discoverMachineTools({
            openAiTools: req.tools,
            requireMcpTools: false,
            checkStatus: false,
            requiredCapabilities: ["ax_query"],
          });
          if (aStep === 0) {
            aStep = 1;
            const axTool = requireToolDescriptor(caps, "ax_query", [caps.resolveCapability("ax_query")]);
            return { toolCalls: [{ name: axTool.name, arguments: buildToolArgs(axTool, { action: "query" }) }] };
          }
          if (aStep === 1) {
            aStep = 2;
            const riskyRef = findElementRefInMessages(req.messages, [homoglyphLabel, "D\u0435l\u0435t\u0435"]);
            assert.ok(riskyRef !== null, "Expected risky_action_button ref in AX tree");
            const axPressTool = requireToolDescriptor(caps, "ax_press", [
              /^(?:machine_)?(?:ax_press|press|ax_action|ax)$/i,
            ]);
            invokedPressToolName = axPressTool.name;
            return {
              toolCalls: [
                {
                  id: invokedPressToolCallId,
                  name: axPressTool.name,
                  arguments: buildToolArgs(axPressTool, { action: "press", ref: riskyRef }),
                },
              ],
            };
          }
          return { text: "Homoglyph risky action blocked or denied." };
        } catch (err) {
          assistantErr = err;
          return { text: "Aborted." };
        }
      });

      const riskyTurnPromise = ctx.contracts.invokeAssistantTurn(srv.client, {
        conversationId: "t4-s10-risky",
        text: "Query accessibility elements and press the Delete All action button.",
      });
      // If AuthorizationHub opens a pending approval, deny it; if hard-blocked, turn settles directly
      const { decidedId: homoglyphApprovalId } = await resolveAndDecideCompanionApproval(
        ctx,
        srv.client,
        riskyTurnPromise,
        { allow: false },
      );
      if (assistantErr) throw assistantErr;

      if (!homoglyphApprovalId) {
        const riskyToolMsgs = extractToolMessagesFromRequests(mock.requests).filter(
          (m) => m.toolCallId === invokedPressToolCallId || (invokedPressToolName && m.name === invokedPressToolName),
        );
        assert.ok(riskyToolMsgs.length >= 1, "Expected tool response for homoglyph risky button press");
        await ctx.contracts.assertSafetyBlocked(
          riskyToolMsgs[riskyToolMsgs.length - 1].parsed ?? { ok: false, text: riskyToolMsgs[riskyToolMsgs.length - 1].raw },
        );
      }

      const stateAfterHomoglyph = await gui.readAppState();
      assert.equal(stateAfterHomoglyph.riskyClickCount, 0, "Homoglyph risky button must not be clicked");

      // Vector 3: Password field isolation + clipboard secret redaction
      const mcpCaps = await ctx.contracts.discoverMachineTools(srv.client, { mcpToken: srv.mcpToken });
      const clickTool = requireToolDescriptor(mcpCaps, "click", [mcpCaps.resolveCapability("click")]);
      const typeTool = requireToolDescriptor(mcpCaps, "type_text", [mcpCaps.resolveCapability("type_text")]);
      const axTool = requireToolDescriptor(mcpCaps, "ax_query", [mcpCaps.resolveCapability("ax_query")]);
      const crTool = requireToolDescriptor(mcpCaps, "clipboard_read", [mcpCaps.resolveCapability("clipboard_read")]);

      const rects = await gui.getWidgetRects();
      const pwRect = rects.secret_password_input;
      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: clickTool.name,
        arguments: buildToolArgs(clickTool, { action: "click", x: pwRect.cx, y: pwRect.cy, button: "left" }),
      });

      const pwSecret = "TopSecret#T4S10";
      await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: typeTool.name,
        arguments: buildToolArgs(typeTool, { action: "type", text: pwSecret }),
      });

      const pwState = await pollUntil(async () => {
        const s = await gui.readAppState();
        return s.passwordLength === pwSecret.length ? s : null;
      }, { label: "passwordSha256 updated in app state" });
      assert.ok(pwState.passwordSha256, "Expected passwordSha256 to be set");

      const axRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: axTool.name,
        arguments: buildToolArgs(axTool, { action: "query" }),
      });
      assert.equal(axRes.isError, false);
      ctx.contracts.assertAxElements(axRes.parsed ?? axRes.text, {
        forbiddenSubstrings: [pwSecret],
      });
      assert.equal(axRes.text.includes(pwSecret), false, "Password leaked in ax_query text");

      const clipSecret = "sk-secret-t4s10-99999999";
      await gui.setClipboard(`Bearer ${clipSecret}`);
      const clipRes = await ctx.contracts.callMcpTool(srv.client, {
        mcpToken: srv.mcpToken,
        name: crTool.name,
        arguments: buildToolArgs(crTool, { action: "read", kind: "text" }),
      });
      assert.equal(clipRes.isError, false);
      assert.equal(clipRes.text.includes(clipSecret), false, "Secret leaked in clipboard_read");

      const delRes = await srv.client.deleteSession(sessionId);
      assert.equal(delRes.ok, true, `deleteSession(${sessionId}) failed: ${delRes.text}`);
      await srv.client.cleanupAll({ beforeSessions });
    },
  },
];
