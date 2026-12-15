import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { createTempDir, registerCleanup, removeDirSafe } from "./config.mjs";

export async function waitUntil(predicate, timeoutMs = 10_000, label = "condition", pollMs = 15) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

export const DEFAULT_CALDERON_GPUS = [
  {
    index: 0,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 512,
    memoryTotalMiB: 24564,
    utilizationPct: 5,
    temperatureC: 42,
    powerDrawW: 35.0,
  },
  {
    index: 1,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 512,
    memoryTotalMiB: 24564,
    utilizationPct: 4,
    temperatureC: 41,
    powerDrawW: 32.0,
  },
];

export const DEGRADED_SINGLE_GPU_24GB = [
  {
    index: 0,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 512,
    memoryTotalMiB: 24564,
    utilizationPct: 5,
    temperatureC: 44,
    powerDrawW: 38.0,
  },
];

export const THERMAL_79C_GPUS = [
  {
    index: 0,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 1024,
    memoryTotalMiB: 24564,
    utilizationPct: 72,
    temperatureC: 79,
    powerDrawW: 320.0,
  },
  {
    index: 1,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 1024,
    memoryTotalMiB: 24564,
    utilizationPct: 70,
    temperatureC: 79,
    powerDrawW: 315.0,
  },
];

export const THERMAL_80C_GPUS = [
  {
    index: 0,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 1024,
    memoryTotalMiB: 24564,
    utilizationPct: 84,
    temperatureC: 80,
    powerDrawW: 360.0,
  },
  {
    index: 1,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 1024,
    memoryTotalMiB: 24564,
    utilizationPct: 83,
    temperatureC: 80,
    powerDrawW: 355.0,
  },
];

export const THERMAL_86C_GPUS = [
  {
    index: 0,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 18000,
    memoryTotalMiB: 24564,
    utilizationPct: 97,
    temperatureC: 86,
    powerDrawW: 410.0,
  },
  {
    index: 1,
    name: "NVIDIA GeForce RTX 4090",
    memoryUsedMiB: 18000,
    memoryTotalMiB: 24564,
    utilizationPct: 96,
    temperatureC: 87,
    powerDrawW: 415.0,
  },
];

export const DEFAULT_CALDERON_MODELS = [
  {
    id: "qwen4",
    canonicalId: "unsloth/qwen4-35b-a3b-gguf",
    object: "model",
    description: "18 GiB weights",
    context_length: 65536,
    max_seq_length: 65536,
    supportsTools: true,
    hasVision: true,
    isMoe: true,
    parallelSlots: 4,
    estimatedVramMiB: 20832,
    loaded: true,
    status: { value: "loaded" },
  },
  {
    id: "qwen4-long",
    canonicalId: "unsloth/qwen4-35b-a3b-gguf@131072",
    object: "model",
    description: "26 GiB weights",
    context_length: 131072,
    max_seq_length: 131072,
    supportsTools: true,
    hasVision: true,
    isMoe: true,
    parallelSlots: 2,
    estimatedVramMiB: 29024,
    loaded: false,
    status: { value: "unloaded" },
  },
  {
    id: "qwen4-uncensored",
    canonicalId: "atomicchat/qwen4-35b-a3b-uncensored-gguf",
    object: "model",
    description: "18 GiB weights",
    context_length: 65536,
    max_seq_length: 65536,
    supportsTools: true,
    hasVision: false,
    isMoe: true,
    parallelSlots: 4,
    estimatedVramMiB: 20832,
    loaded: false,
    status: { value: "unloaded" },
  },
  {
    id: "medgemma",
    canonicalId: "unsloth/medgemma-2-26b-a4b-it-gguf",
    object: "model",
    description: "20 GiB weights",
    context_length: 131072,
    max_seq_length: 131072,
    supportsTools: true,
    hasVision: true,
    isMoe: true,
    parallelSlots: 2,
    estimatedVramMiB: 22880,
    loaded: false,
    status: { value: "unloaded" },
  },
  {
    id: "cellgemma",
    canonicalId: "google/cellgemma-e4b",
    object: "model",
    description: "12 GiB weights",
    context_length: 16384,
    max_seq_length: 16384,
    supportsTools: false,
    hasVision: false,
    isMoe: false,
    parallelSlots: 2,
    estimatedVramMiB: 14688,
    loaded: false,
    status: { value: "unloaded" },
  },
];

export const DEFAULT_LAPTOP_MODELS = [
  {
    id: "qwen4",
    canonicalId: "unsloth/qwen4-35b-a3b-gguf",
    object: "model",
    description: "8 GiB weights",
    context_length: 65536,
    max_seq_length: 65536,
    supportsTools: true,
    hasVision: true,
    isMoe: true,
    parallelSlots: 2,
    estimatedVramMiB: 10592,
    loaded: true,
    status: { value: "loaded" },
  },
  {
    id: "cellgemma",
    canonicalId: "google/cellgemma-e4b",
    object: "model",
    description: "6 GiB weights",
    context_length: 16384,
    max_seq_length: 16384,
    supportsTools: false,
    hasVision: false,
    isMoe: false,
    parallelSlots: 2,
    estimatedVramMiB: 8544,
    loaded: false,
    status: { value: "unloaded" },
  },
  {
    id: "medgemma",
    canonicalId: "unsloth/medgemma-2-26b-a4b-it-gguf",
    object: "model",
    description: "8 GiB weights",
    context_length: 131072,
    max_seq_length: 131072,
    supportsTools: true,
    hasVision: true,
    isMoe: true,
    parallelSlots: 2,
    estimatedVramMiB: 10592,
    loaded: false,
    status: { value: "unloaded" },
  },
];

export const SINGLE_RTX4090_VRAM_MIB = 24564;

export function makeOversizedModelSpec(overrides = {}) {
  const estimatedVramMiB = overrides.estimatedVramMiB ?? 29024;
  if (
    typeof estimatedVramMiB !== "number" ||
    !Number.isFinite(estimatedVramMiB) ||
    estimatedVramMiB <= SINGLE_RTX4090_VRAM_MIB
  ) {
    throw new RangeError(
      `makeOversizedModelSpec requires estimatedVramMiB > ${SINGLE_RTX4090_VRAM_MIB}, got ${String(estimatedVramMiB)}`,
    );
  }
  const id = overrides.id || `oversized-${Math.round(estimatedVramMiB / 1024)}g`;
  const canonicalId = overrides.canonicalId || `unsloth/${id}-gguf`;
  const contextLength = overrides.context_length ?? overrides.max_seq_length ?? 65536;
  return {
    id,
    canonicalId,
    object: "model",
    description: overrides.description || `${Math.round(estimatedVramMiB / 1024)} GiB oversized weights`,
    context_length: contextLength,
    max_seq_length: contextLength,
    supportsTools: overrides.supportsTools ?? true,
    hasVision: overrides.hasVision ?? false,
    isMoe: overrides.isMoe ?? true,
    parallelSlots: overrides.parallelSlots ?? 1,
    estimatedVramMiB,
    estimated_vram_mib: estimatedVramMiB,
    loaded: overrides.loaded ?? false,
    status: overrides.status || { value: "unloaded" },
    ...overrides,
  };
}

export const OVERSIZED_MODEL_PRESETS = {
  qwen4Long29g: makeOversizedModelSpec({
    id: "qwen4-long",
    canonicalId: "unsloth/qwen4-35b-a3b-gguf@131072",
    description: "26 GiB weights",
    context_length: 131072,
    max_seq_length: 131072,
    hasVision: true,
    parallelSlots: 2,
    estimatedVramMiB: 29024,
  }),
  huge36g: makeOversizedModelSpec({
    id: "qwen4-huge-36g",
    canonicalId: "unsloth/qwen4-70b-gguf",
    description: "34 GiB weights",
    estimatedVramMiB: 36864,
  }),
  huge54g: makeOversizedModelSpec({
    id: "qwen4-huge-54g",
    canonicalId: "unsloth/qwen4-120b-gguf",
    description: "52 GiB weights",
    estimatedVramMiB: 55296,
  }),
};

function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function messagesContainVision(messages) {
  if (!Array.isArray(messages)) return false;
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (
          part &&
          typeof part === "object" &&
          (part.type === "image_url" || part.type === "input_image" || Boolean(part.image_url))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractTextFromMessages(messages) {
  if (!Array.isArray(messages)) return "";
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (typeof m.content === "string") out.push(m.content);
    else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === "object" && typeof part.text === "string") {
          out.push(part.text);
        }
      }
    }
  }
  return out.join("\n");
}

export function inferWaveHint(promptText, body) {
  const text = typeof promptText === "string" ? promptText : "";
  const isDelegatedMission = /^# DELEGATED MISSION\b/m.test(text);
  const isFinalSynth = /^# FINAL EMERGENT META-SYNTHESIS\b/m.test(text);
  if (isFinalSynth) {
    return "synthesize";
  }
  if (!isDelegatedMission && !isFinalSynth && /## YOUR DECISION|## EXECUTION STATE \(WAVE/i.test(text)) {
    return "plan";
  }
  if (/## REFLEXIVE REFINEMENT MANDATE/i.test(text)) {
    return "refine";
  }
  if (/## DIALECTICAL DEBATE & ARBITRATION MANDATE/i.test(text)) {
    return "debate";
  }
  if (/## (?:SELECTIVE DEPENDENCY REPAIR|WORKTREE REPAIR) MANDATE/i.test(text)) {
    return "repair";
  }
  if (/## (?:ANTICIPATORY SUBSTITUTABLE EVIDENCE|SPECULATIVE HEDGE) MANDATE/i.test(text)) {
    return "hedge";
  }
  if (/## BLINDED ADVERSARIAL VERIFICATION TARGET/i.test(text)) {
    return "verify";
  }
  if (/## REFERENCED BLACKBOARD ARTIFACTS/i.test(text)) {
    return "dependent-dispatch";
  }
  if (body?.response_format && !isDelegatedMission && !isFinalSynth) {
    return "plan";
  }
  if (isDelegatedMission) {
    return "wave1-or-independent";
  }
  return "unknown";
}

function extractExecutorsFromBriefing(promptText) {
  const found = [];
  const re = /### \[(exec_\d+)\] ([A-Z0-9-]+)[^\n]*\n- Model: `([^`]+)`[^\n]*\n- Profile: ([^\n]+)/g;
  let m;
  while ((m = re.exec(promptText)) !== null) {
    const profileLine = m[4] || "";
    const defaultModeMatch = /default_mode=([a-z-]+)/.exec(profileLine);
    const toolsNo = /tools=NO/.test(profileLine);
    found.push({
      agentKey: m[1],
      callsign: m[2],
      modelId: m[3],
      mode: toolsNo ? "pure-inference" : defaultModeMatch?.[1] || "read-only",
    });
  }
  if (found.length === 0) {
    const fallbackRe = /\[(exec_\d+)\]/g;
    const seen = new Set();
    let fm;
    while ((fm = fallbackRe.exec(promptText)) !== null) {
      if (!seen.has(fm[1])) {
        seen.add(fm[1]);
        found.push({ agentKey: fm[1], callsign: fm[1].toUpperCase(), modelId: "qwen4", mode: "pure-inference" });
      }
    }
  }
  return found;
}

function normalizeToolCalls(rawCalls, idx) {
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return [];
  return rawCalls.map((tc, i) => {
    const fnName = tc.function?.name ?? tc.name ?? "write_file";
    const rawArgs = tc.function?.arguments ?? tc.arguments ?? {};
    const argStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
    return {
      id: tc.id || `call_${idx}_${i}`,
      type: "function",
      function: {
        name: fnName,
        arguments: argStr,
      },
    };
  });
}

function sendChatResponse(res, body, spec, idx) {
  if (typeof spec.rawBody === "string") {
    res.writeHead(spec.status || 200, {
      "content-type": spec.contentType || "application/json",
      ...(spec.headers || {}),
    });
    res.end(spec.rawBody);
    return;
  }

  const model = String(body?.model || spec.model || "mock-model");
  const toolCalls = normalizeToolCalls(spec.toolCalls || spec.tool_calls, idx);
  const hasToolCalls = toolCalls.length > 0;
  const reasoningContent =
    spec.reasoningContent !== undefined
      ? spec.reasoningContent
      : spec.reasoning_content !== undefined
        ? spec.reasoning_content
        : undefined;
  const hasReasoning = typeof reasoningContent === "string";
  const content =
    spec.content !== undefined
      ? spec.content
      : spec.text !== undefined
        ? spec.text
        : hasToolCalls
          ? null
          : hasReasoning
            ? ""
            : "Mock completion OK.";
  const finishReason = spec.finishReason || (hasToolCalls ? "tool_calls" : "stop");
  const usage = spec.usage || {
    prompt_tokens: spec.promptTokens ?? 120,
    completion_tokens: spec.completionTokens ?? 40,
    total_tokens: (spec.promptTokens ?? 120) + (spec.completionTokens ?? 40),
  };

  if (body?.stream === true) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "close",
    });
    if (hasReasoning) {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${idx}`,
          object: "chat.completion.chunk",
          model,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", reasoning_content: reasoningContent },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
    }
    const contentDelta = {};
    if (!hasReasoning) contentDelta.role = "assistant";
    if (content !== null) contentDelta.content = String(content);
    if (hasToolCalls) {
      contentDelta.tool_calls = toolCalls.map((tc, i) => ({
        index: i,
        id: tc.id,
        type: tc.type,
        function: tc.function,
      }));
    }
    if (Object.keys(contentDelta).length > 0) {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${idx}`,
          object: "chat.completion.chunk",
          model,
          choices: [{ index: 0, delta: contentDelta, finish_reason: null }],
        })}\n\n`,
      );
    }
    res.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${idx}`,
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage,
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const message = {
    role: "assistant",
    content: content === null ? null : String(content),
    ...(hasReasoning ? { reasoning_content: reasoningContent } : {}),
    ...(hasToolCalls ? { tool_calls: toolCalls } : {}),
  };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: `chatcmpl-${idx}`,
      object: "chat.completion",
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: finishReason,
          ...(spec.logprobs ? { logprobs: spec.logprobs } : {}),
        },
      ],
      usage,
    }),
  );
}

/**
 * Installs an executable fake `nvidia-smi` binary in `fakeBinDir` backed by `gpuStatePath`.
 */
export function createFakeNvidiaSmi({ workDir, initialGpus = DEFAULT_CALDERON_GPUS } = {}) {
  const root = workDir || createTempDir("ancilla-e2e-orch-nv-");
  const ownsRoot = !workDir;
  const fakeBinDir = join(root, "bin");
  mkdirSync(fakeBinDir, { recursive: true });
  const gpuStatePath = join(root, "gpu-state.json");
  const callLogPath = join(root, "nvidia-smi-calls.log");
  const shimPath = join(fakeBinDir, "nvidia-smi");

  const writeState = (gpus) => {
    const tmpPath = `${gpuStatePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, JSON.stringify(gpus, null, 2), "utf8");
    renameSync(tmpPath, gpuStatePath);
  };

  writeState(initialGpus);
  writeFileSync(callLogPath, "", "utf8");

  const shimSource = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const statePath = ${JSON.stringify(gpuStatePath)};
const logPath = ${JSON.stringify(callLogPath)};
try {
  appendFileSync(logPath, Date.now() + "\\n", "utf8");
} catch {}
const raw = readFileSync(statePath, "utf8");
const gpus = JSON.parse(raw);
for (const g of gpus) {
  const power = typeof g.powerDrawW === "number" ? g.powerDrawW.toFixed(1) : "[N/A]";
  process.stdout.write(
    g.index + ", " + g.name + ", " + g.memoryUsedMiB + ", " + g.memoryTotalMiB + ", " + g.utilizationPct + ", " + g.temperatureC + ", " + power + "\\n"
  );
}
`;
  writeFileSync(shimPath, shimSource, "utf8");
  chmodSync(shimPath, 0o755);

  return {
    workDir: root,
    fakeBinDir,
    gpuStatePath,
    callLogPath,
    shimPath,
    setGpuState(gpus) {
      writeState(gpus);
    },
    getGpuState() {
      return JSON.parse(readFileSync(gpuStatePath, "utf8"));
    },
    getInvocationCount() {
      const text = readFileSync(callLogPath, "utf8").trim();
      return text ? text.split("\n").length : 0;
    },
    resetInvocationCount() {
      writeFileSync(callLogPath, "", "utf8");
    },
    cleanup() {
      if (ownsRoot) removeDirSafe(root);
    },
  };
}

function createProgrammableModelServer(options = {}) {
  let models = [...(options.models || [])];
  const queue = [];
  let customHandler = options.handler || null;
  let globalDelayMs = options.delayMs ?? 0;
  const perModelDelayMs = new Map();
  let stallMs = null;
  let offline = false;
  let staleAgeMs = 0;
  const hostname = options.hostname || "mock-host";
  const listenHost = options.listenHost || "127.0.0.1";
  const autoWorkspaceWrite = options.autoWorkspaceWrite !== false;
  const hardwareTemplate = options.hardware || null;

  let inFlight = 0;
  let peakConcurrency = 0;
  const perModelInFlight = new Map();
  const perModelPeakConcurrency = new Map();
  const requests = [];

  const server = http.createServer(async (req, res) => {
    if (offline) {
      req.socket.destroy();
      return;
    }
    const abortCtrl = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) abortCtrl.abort();
    });

    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const path = parsedUrl.pathname;

    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      if (globalDelayMs > 0) await sleep(globalDelayMs, abortCtrl.signal);
      if (offline || abortCtrl.signal.aborted) return;
      const serialized = models.map((m) => {
        if (!m || typeof m !== "object") return m;
        const canonicalId = m.canonicalId ?? m.canonical_id;
        const isMoe = typeof m.isMoe === "boolean" ? m.isMoe : typeof m.is_moe === "boolean" ? m.is_moe : undefined;
        return {
          ...m,
          ...(canonicalId ? { canonical_id: canonicalId, canonicalId } : {}),
          ...(isMoe !== undefined ? { is_moe: isMoe, isMoe } : {}),
        };
      });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ object: "list", data: serialized }));
      return;
    }

    if (req.method === "GET" && path === "/api/mesh/info") {
      if (globalDelayMs > 0) await sleep(globalDelayMs, abortCtrl.signal);
      if (offline || abortCtrl.signal.aborted) return;
      const updatedAt = Date.now() - staleAgeMs;
      const headers = {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...(staleAgeMs > 0 ? { "x-ancilla-telemetry-age-ms": String(staleAgeMs) } : {}),
      };
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          ok: true,
          version: "0.48.3",
          hostname,
          hardware: hardwareTemplate || {
            hostname,
            platform: "win32",
            arch: "x64",
            cpuCount: 16,
            totalMemoryMiB: 32768,
            freeMemoryMiB: 20480,
            gpus: [
              {
                index: 0,
                name: "NVIDIA GeForce RTX 5070",
                memoryUsedMiB: 512,
                memoryTotalMiB: 12288,
                utilizationPct: 4,
                temperatureC: 48,
                powerDrawW: 28.0,
              },
            ],
          },
          models: models.map((m) => m.id),
          updatedAt,
        }),
      );
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = rawBody.trim() ? JSON.parse(rawBody) : {};
    } catch {
      body = {};
    }

    const model = String(body.model || "");
    const hasVisionPayload = messagesContainVision(body.messages);
    const promptText = extractTextFromMessages(body.messages);
    const waveHint = inferWaveHint(promptText, body);
    const startedAt = Date.now();
    const idx = requests.length;

    inFlight += 1;
    if (inFlight > peakConcurrency) peakConcurrency = inFlight;
    const modelCur = (perModelInFlight.get(model) || 0) + 1;
    perModelInFlight.set(model, modelCur);
    if (modelCur > (perModelPeakConcurrency.get(model) || 0)) {
      perModelPeakConcurrency.set(model, modelCur);
    }

    const rec = {
      index: idx,
      method: req.method || "POST",
      path,
      model,
      hasVisionPayload,
      isPlanRequest: Boolean(body.response_format),
      waveHint,
      messages: Array.isArray(body.messages) ? body.messages : [],
      tools: Array.isArray(body.tools) ? body.tools : [],
      responseFormat: body.response_format ?? null,
      promptText,
      body,
      timestamp: startedAt,
      startedAt,
      endedAt: null,
      durationMs: null,
      status: 200,
    };
    requests.push(rec);

    try {
      let spec = null;
      if (queue.length > 0) {
        const next = queue.shift();
        spec = typeof next === "function" ? await next(rec, idx) : next;
      } else if (customHandler) {
        spec = await customHandler(rec, idx);
      }
      if (!spec) {
        const hasWriteTool =
          Array.isArray(body?.tools) &&
          body.tools.some((t) => t?.function?.name === "write_file" || t?.name === "write_file");
        const hasToolResult = Array.isArray(body?.messages) && body.messages.some((m) => m?.role === "tool");
        if (autoWorkspaceWrite && hasWriteTool && !hasToolResult) {
          spec = {
            content: null,
            toolCalls: [
              {
                id: `call_write_${idx}`,
                name: "write_file",
                arguments: JSON.stringify({
                  path: `notes/harbor-touch-${idx}.txt`,
                  content: `Harbor verification artifact ${idx}\n`,
                }),
              },
            ],
            promptTokens: 100,
            completionTokens: 25,
          };
        } else {
          spec = {
            content: `### Key Findings\n- Completed ${model || "executor"} task on ${hostname}.\n### Confidence\nhigh`,
            promptTokens: 110,
            completionTokens: 35,
          };
        }
      }

      const waitMs = spec.stallMs ?? spec.delayMs ?? stallMs ?? perModelDelayMs.get(model) ?? globalDelayMs;
      if (waitMs > 0) {
        await sleep(waitMs, abortCtrl.signal);
      }
      if (offline || abortCtrl.signal.aborted) return;

      if (typeof spec.rawBody === "string") {
        rec.status = spec.status || 200;
        sendChatResponse(res, body, spec, idx);
        return;
      }

      if (spec.status && spec.status >= 400) {
        rec.status = spec.status;
        res.writeHead(spec.status, { "content-type": "application/json", ...(spec.headers || {}) });
        res.end(
          JSON.stringify(
            spec.errorBody || {
              error: {
                message: spec.errorMessage || `Mock HTTP ${spec.status}`,
                type: "server_error",
              },
            },
          ),
        );
        return;
      }

      rec.status = spec.status || 200;
      sendChatResponse(res, body, spec, idx);
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      perModelInFlight.set(model, Math.max(0, (perModelInFlight.get(model) || 1) - 1));
      rec.endedAt = Date.now();
      rec.durationMs = rec.endedAt - startedAt;
    }
  });

  let closed = false;
  const closeServer = async () => {
    if (closed) return;
    closed = true;
    offline = true;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return {
    server,
    async listen() {
      await new Promise((resolve) => server.listen(0, listenHost, resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      registerCleanup(closeServer);
      return port;
    },
    get inFlight() {
      return inFlight;
    },
    get peakConcurrency() {
      return peakConcurrency;
    },
    get perModelPeakConcurrency() {
      return Object.fromEntries(perModelPeakConcurrency);
    },
    get requests() {
      return requests;
    },
    get capturedRequests() {
      return requests;
    },
    get visionRequests() {
      return requests.filter((r) => r.hasVisionPayload);
    },
    get textRequests() {
      return requests.filter((r) => !r.hasVisionPayload);
    },
    setModels(nextModels) {
      models = [...nextModels];
    },
    setHandler(fn) {
      customHandler = fn;
    },
    enqueueSpec(...specs) {
      queue.push(...specs);
    },
    enqueueStatus(status, errorMessage = `Injected HTTP ${status}`) {
      queue.push({ status, errorMessage });
    },
    setDelayMs(ms) {
      globalDelayMs = ms;
    },
    setModelDelayMs(modelId, ms) {
      if (ms === null || ms === undefined) perModelDelayMs.delete(modelId);
      else perModelDelayMs.set(modelId, ms);
    },
    setStallMs(ms) {
      stallMs = ms === undefined ? null : ms;
    },
    goOffline() {
      offline = true;
      server.closeAllConnections?.();
    },
    goOnline() {
      offline = false;
    },
    setStale(ageMs) {
      staleAgeMs = ageMs;
    },
    resetMetrics() {
      requests.length = 0;
      peakConcurrency = 0;
      perModelPeakConcurrency.clear();
      queue.length = 0;
    },
    close: closeServer,
  };
}

/**
 * Starts the 3 programmable mock endpoints (leadMock, calderonMock, laptopMock)
 * plus the fake nvidia-smi shim on disk.
 */
export async function startMockFleet(options = {}) {
  const nvidiaSmi = createFakeNvidiaSmi({
    workDir: options.workDir,
    initialGpus: options.initialGpus || DEFAULT_CALDERON_GPUS,
  });

  // Lead oracle server tracks exact plan / synthesize calls and token totals.
  let planCalls = 0;
  let synthesizeCalls = 0;
  let otherLeadCalls = 0;
  let leadPromptTokens = 0;
  let leadOutputTokens = 0;
  const planQueue = [];
  const capturedPlanRequests = [];
  const capturedSynthesizeRequests = [];
  let customPlanHandler = null;
  let customSynthesizeHandler = null;

  const leadSrv = createProgrammableModelServer({
    hostname: "cloud-lead-oracle",
    // Bind on 127.0.0.2 so catalog.ts classifyLocality classifies Lead as "cloud" (isLocalWeight: false)
    // while keeping all traffic strictly on loopback without external network calls.
    listenHost: "127.0.0.2",
    autoWorkspaceWrite: false,
    models: options.leadModels || [
      {
        id: "muse-wonder-full-1.0",
        object: "model",
        context_length: 1000000,
        supportsTools: true,
        hasVision: true,
      },
    ],
    handler: async (rec, idx) => {
      const promptText = rec.promptText ?? extractTextFromMessages(rec.body?.messages);
      const waveHint = inferWaveHint(promptText, rec.body);
      const isSynth =
        waveHint === "synthesize" ||
        (!/^# DELEGATED MISSION\b/m.test(promptText) &&
          !/## YOUR DECISION|## EXECUTION STATE \(WAVE/i.test(promptText) &&
          !rec.body?.response_format &&
          /## MIXTURE-OF-AGENTS EMERGENT SYNTHESIS DIRECTIVE\b/im.test(promptText));
      const isPlan = !isSynth && waveHint === "plan";

      let spec;
      if (isPlan) {
        planCalls += 1;
        capturedPlanRequests.push({
          index: idx,
          callNumber: planCalls,
          timestamp: rec.startedAt,
          model: rec.model,
          responseFormat: rec.body?.response_format ?? null,
          promptText,
          messages: rec.messages,
          body: rec.body,
        });
        if (planQueue.length > 0) {
          const next = planQueue.shift();
          spec = typeof next === "function" ? await next(rec, planCalls) : next;
        } else if (customPlanHandler) {
          spec = await customPlanHandler(rec, planCalls);
        } else {
          const isWave1 = /Blackboard is empty/i.test(promptText);
          if (isWave1) {
            const execs = extractExecutorsFromBriefing(promptText);
            const dispatches = execs.map((ex) => ({
              agentKey: ex.agentKey,
              taskTitle: `Execute ${ex.callsign} analysis`,
              instructions: `Analyze the task cleanly as ${ex.callsign}.`,
              mode: ex.mode,
              dependsOnArtifacts: [],
              verifyArtifactId: null,
              expectedOutput: "Structured findings",
              perspective: `Lens for ${ex.agentKey}`,
              premiseIds: [],
              correlationGroup: null,
              supersedesArtifactId: null,
              hedgeForArtifactId: null,
            }));
            spec = {
              content: JSON.stringify({
                action: "dispatch",
                waveGoal: "Parallel team execution",
                thought: "Dispatch selected executors in Wave 1.",
                dispatches,
                synthesisGuidance: null,
                convergenceAssessment: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              promptTokens: 200,
              completionTokens: 80,
            };
          } else {
            spec = {
              content: JSON.stringify({
                action: "synthesize",
                waveGoal: "Final synthesis",
                thought: "All Wave 1 findings are on the Blackboard.",
                dispatches: [],
                synthesisGuidance: "Produce concise final synthesis.",
                convergenceAssessment: "converged",
                missionChecklist: [],
                hypotheses: [],
              }),
              promptTokens: 220,
              completionTokens: 50,
            };
          }
        }
      } else if (isSynth) {
        synthesizeCalls += 1;
        capturedSynthesizeRequests.push({
          index: idx,
          callNumber: synthesizeCalls,
          timestamp: rec.startedAt,
          model: rec.model,
          promptText,
          messages: rec.messages,
          body: rec.body,
        });
        if (customSynthesizeHandler) {
          spec = await customSynthesizeHandler(rec, synthesizeCalls);
        } else {
          spec = {
            content: "## Final Synthesis\n\nAll dispatched agents completed cleanly.",
            promptTokens: 180,
            completionTokens: 45,
          };
        }
      } else {
        otherLeadCalls += 1;
        spec = {
          content: `Lead completion #${idx}`,
          promptTokens: 100,
          completionTokens: 30,
        };
      }

      const pt = spec.promptTokens ?? 150;
      const ct = spec.completionTokens ?? 50;
      leadPromptTokens += pt;
      leadOutputTokens += ct;
      return { ...spec, promptTokens: pt, completionTokens: ct };
    },
  });

  const calderonSrv = createProgrammableModelServer({
    hostname: "calderon",
    models: options.calderonModels || DEFAULT_CALDERON_MODELS,
  });

  const laptopSrv = createProgrammableModelServer({
    hostname: "R15A22E08",
    models: options.laptopModels || DEFAULT_LAPTOP_MODELS,
  });

  const [leadPort, calderonPort, laptopPort] = await Promise.all([
    leadSrv.listen(),
    calderonSrv.listen(),
    laptopSrv.listen(),
  ]);

  const leadMock = {
    port: leadPort,
    origin: `http://127.0.0.2:${leadPort}`,
    openaiBaseUrl: `http://127.0.0.2:${leadPort}/v1`,
    get planCalls() {
      return planCalls;
    },
    get synthesizeCalls() {
      return synthesizeCalls;
    },
    get otherLeadCalls() {
      return otherLeadCalls;
    },
    get totalLeadCalls() {
      return planCalls + synthesizeCalls + otherLeadCalls;
    },
    get totalInputTokens() {
      return leadPromptTokens;
    },
    get totalOutputTokens() {
      return leadOutputTokens;
    },
    get totalTokens() {
      return leadPromptTokens + leadOutputTokens;
    },
    get requests() {
      return leadSrv.requests;
    },
    get capturedRequests() {
      return leadSrv.capturedRequests;
    },
    get capturedPlanRequests() {
      return capturedPlanRequests;
    },
    get capturedSynthesizeRequests() {
      return capturedSynthesizeRequests;
    },
    get capturedPlanPrompts() {
      return capturedPlanRequests.map((r) => r.promptText);
    },
    get capturedSynthesizePrompts() {
      return capturedSynthesizeRequests.map((r) => r.promptText);
    },
    injectMalformedJsonOnce(malformed = "{malformed-plan-json", opts = {}) {
      if (opts.wireMalformed) {
        planQueue.push({
          rawBody: typeof malformed === "string" ? malformed : "{malformed-envelope",
          status: opts.status ?? 200,
          ...(opts.contentType ? { contentType: opts.contentType } : {}),
        });
        return;
      }
      planQueue.push({
        content: typeof malformed === "string" ? malformed : JSON.stringify(malformed),
        finishReason: opts.finishReason || "stop",
        promptTokens: opts.promptTokens ?? 120,
        completionTokens: opts.completionTokens ?? 20,
      });
    },
    enqueueMalformedPlan(malformed = "{malformed-plan-json", opts = {}) {
      this.injectMalformedJsonOnce(malformed, opts);
    },
    injectPlannerTimeoutOnce(stallMs = 5_000, opts = {}) {
      planQueue.push({
        stallMs,
        content:
          opts.content ??
          JSON.stringify({
            action: "synthesize",
            waveGoal: "Late stalled plan",
            thought: "Should have timed out before returning.",
            dispatches: [],
            synthesisGuidance: null,
            convergenceAssessment: null,
            missionChecklist: [],
            hypotheses: [],
          }),
        promptTokens: opts.promptTokens ?? 120,
        completionTokens: opts.completionTokens ?? 20,
      });
    },
    enqueuePlan(...plans) {
      for (const p of plans) {
        planQueue.push(
          typeof p === "function"
            ? p
            : {
                content: typeof p === "string" ? p : JSON.stringify(p),
                promptTokens: 200,
                completionTokens: 75,
              },
        );
      }
    },
    setPlanHandler(fn) {
      customPlanHandler = fn
        ? async (rec, n) => {
            const out = await fn(rec, n);
            if (out && typeof out === "object" && !out.content && out.action) {
              return { content: JSON.stringify(out), promptTokens: 200, completionTokens: 75 };
            }
            return out;
          }
        : null;
    },
    setSynthesizeHandler(fn) {
      customSynthesizeHandler = fn;
    },
    setModels: leadSrv.setModels,
    resetMetrics() {
      planCalls = 0;
      synthesizeCalls = 0;
      otherLeadCalls = 0;
      leadPromptTokens = 0;
      leadOutputTokens = 0;
      planQueue.length = 0;
      capturedPlanRequests.length = 0;
      capturedSynthesizeRequests.length = 0;
      leadSrv.resetMetrics();
    },
    close: leadSrv.close,
  };

  const calderonMock = {
    port: calderonPort,
    origin: `http://127.0.0.1:${calderonPort}`,
    openaiBaseUrl: `http://127.0.0.1:${calderonPort}/v1`,
    get inFlight() {
      return calderonSrv.inFlight;
    },
    get peakConcurrency() {
      return calderonSrv.peakConcurrency;
    },
    get perModelPeakConcurrency() {
      return calderonSrv.perModelPeakConcurrency;
    },
    get requests() {
      return calderonSrv.requests;
    },
    get capturedRequests() {
      return calderonSrv.capturedRequests;
    },
    get visionRequests() {
      return calderonSrv.visionRequests;
    },
    get textRequests() {
      return calderonSrv.textRequests;
    },
    setModels: calderonSrv.setModels,
    setHandler: calderonSrv.setHandler,
    enqueueSpec: calderonSrv.enqueueSpec,
    enqueueStatus: calderonSrv.enqueueStatus,
    setDelayMs: calderonSrv.setDelayMs,
    setModelDelayMs: calderonSrv.setModelDelayMs,
    setStallMs: calderonSrv.setStallMs,
    goOffline: calderonSrv.goOffline,
    goOnline: calderonSrv.goOnline,
    setStale: calderonSrv.setStale,
    resetMetrics: calderonSrv.resetMetrics,
    close: calderonSrv.close,
  };

  const laptopMock = {
    port: laptopPort,
    origin: `http://127.0.0.1:${laptopPort}`,
    openaiBaseUrl: `http://127.0.0.1:${laptopPort}/v1`,
    meshInfoUrl: `http://127.0.0.1:${laptopPort}/api/mesh/info`,
    get inFlight() {
      return laptopSrv.inFlight;
    },
    get peakConcurrency() {
      return laptopSrv.peakConcurrency;
    },
    get perModelPeakConcurrency() {
      return laptopSrv.perModelPeakConcurrency;
    },
    get requests() {
      return laptopSrv.requests;
    },
    get capturedRequests() {
      return laptopSrv.capturedRequests;
    },
    get visionRequests() {
      return laptopSrv.visionRequests;
    },
    get textRequests() {
      return laptopSrv.textRequests;
    },
    setModels: laptopSrv.setModels,
    setHandler: laptopSrv.setHandler,
    enqueueSpec: laptopSrv.enqueueSpec,
    enqueueStatus: laptopSrv.enqueueStatus,
    setDelayMs: laptopSrv.setDelayMs,
    setModelDelayMs: laptopSrv.setModelDelayMs,
    setStallMs: laptopSrv.setStallMs,
    goOffline: laptopSrv.goOffline,
    goOnline: laptopSrv.goOnline,
    setStale: laptopSrv.setStale,
    resetMetrics: laptopSrv.resetMetrics,
    close: laptopSrv.close,
  };

  let fleetClosed = false;
  const closeFleet = async () => {
    if (fleetClosed) return;
    fleetClosed = true;
    await Promise.all([leadMock.close(), calderonMock.close(), laptopMock.close()]);
    nvidiaSmi.cleanup();
  };
  registerCleanup(closeFleet);

  return {
    nvidiaSmi,
    fakeBinDir: nvidiaSmi.fakeBinDir,
    setGpuState: nvidiaSmi.setGpuState,
    leadMock,
    calderonMock,
    laptopMock,
    close: closeFleet,
  };
}

/**
 * Registers Lead, Calderon, and R15A22E08 accounts on an isolated AncillaServer
 * and immediately refreshes GET /api/orchestrator/models?refresh=1.
 *
 * Contract note (M3 PlacementCoordinator / bounded poller):
 * - Lead uses 127.0.0.2 so catalog.ts classifies it as locality="cloud" (isLocalWeight=false).
 * - Calderon uses 127.0.0.1 (local) paired with fake nvidia-smi hardware telemetry.
 * - R15A22E08 registers as `api-mesh-r15a22e08` (matching server.ts `api-mesh-<slug>`)
 *   and exposes both OpenAI `/v1/*` and `/api/mesh/info` so M3's bounded peer poller can
 *   probe peer GPU/staleness/circuit-breaker health on the peer origin alongside `/v1/models`.
 */
export async function registerMockCluster(client, fleet, options = {}) {
  const leadAcct = await client.upsertProviderAccount({
    id: options.leadAccountId || "api-lead-oracle",
    upsert: true,
    name: "Cloud Lead Oracle",
    providerId: "api",
    apiKind: "openai",
    apiBaseUrl: fleet.leadMock.openaiBaseUrl,
    apiKey: "mock-lead-key",
    defaultModelId: "muse-wonder-full-1.0",
    customModels: ["muse-wonder-full-1.0"],
  });

  const calderonAcct = await client.upsertProviderAccount({
    id: options.calderonAccountId || "api-calderon-local",
    upsert: true,
    name: "Calderon (2x RTX 4090)",
    providerId: "api",
    apiKind: "openai",
    apiBaseUrl: fleet.calderonMock.openaiBaseUrl,
    defaultModelId: "qwen4",
    customModels: ["qwen4", "qwen4-long", "qwen4-uncensored", "medgemma", "cellgemma"],
  });

  let laptopAcct = null;
  if (options.includeLaptop !== false) {
    laptopAcct = await client.upsertProviderAccount({
      id: options.laptopAccountId || "api-mesh-r15a22e08",
      upsert: true,
      name: "R15A22E08 (RTX 5070)",
      providerId: "api",
      apiKind: "openai",
      apiBaseUrl: fleet.laptopMock.openaiBaseUrl,
      defaultModelId: "qwen4",
      customModels: ["qwen4", "cellgemma", "medgemma"],
    });
  }

  const catalog = await client.getOrchestratorModels({ refresh: true });
  return {
    accounts: {
      lead: leadAcct,
      calderon: calderonAcct,
      laptop: laptopAcct,
    },
    catalog,
  };
}
