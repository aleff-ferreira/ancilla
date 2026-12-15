import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { isDeviceTokenPathAllowed } from "../src/cloud/policy.js";
import { handleMeshRequest, MeshCache, TailscaleIdentityVerifier } from "../src/companion/mesh.js";
import { ApiAgentHost } from "../src/providers/apiAgentHost.js";
import { computeTokenCertainty } from "../src/providers/localHarness.js";
import {
  assertAllowedRuntimeDownloadUrl,
  checkLlamaRuntimeUpdates,
  discoverLlamaServerBinary,
  discoverPythonTransformersRuntime,
  downloadHttpsToFile,
  installLlamaRuntimeChannel,
  parseLlamaHelpCapabilities,
  parseLlamaListDevicesOutput,
  parseLlamaVersionOutput,
  selectReleaseAsset,
  validateTarGzArchive,
  validateZipArchive,
  type RuntimeExecFn,
  type RuntimeUpdateCheckResult,
} from "../src/runtime/binary.js";
import {
  DEFAULT_LOCAL_RUNTIME_CONFIG,
  readLocalRuntimeConfig,
  scanLocalModelCatalog,
  writeLocalRuntimeConfig,
  type LocalRuntimeConfig,
} from "../src/runtime/catalog.js";
import { extractQuantFromFilename, readGgufMetadata } from "../src/runtime/gguf.js";
import { ensureHfWorkerScript } from "../src/runtime/hfWorker.js";
import {
  LocalRuntimeManager,
  planGpuPlacement,
  type LocalRuntimeSpawnerFn,
} from "../src/runtime/manager.js";
import { handleLocalRuntimeRoute } from "../src/runtime/routes.js";
import { OpenAiCompatibleProvider, type BrainEvent } from "../src/voice/brain.js";

const tempDirs: string[] = [];
after(async () => {
  for (const d of tempDirs) {
    await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Builds a minimal valid GGUF v3 binary buffer for deterministic unit tests. */
function buildSyntheticGgufV3(entries: Array<{ key: string; type: "string" | "uint32" | "float32" | "stringArray"; value: unknown }>): Buffer {
  const parts: Buffer[] = [];
  const pushU32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v, 0);
    parts.push(b);
  };
  const pushU64 = (v: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(v), 0);
    parts.push(b);
  };
  const pushF32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeFloatLE(v, 0);
    parts.push(b);
  };
  const pushStr = (s: string) => {
    const raw = Buffer.from(s, "utf8");
    pushU64(raw.length);
    parts.push(raw);
  };

  parts.push(Buffer.from("GGUF", "ascii"));
  pushU32(3); // version
  pushU64(42); // tensor_count
  pushU64(entries.length);

  for (const e of entries) {
    pushStr(e.key);
    if (e.type === "string") {
      pushU32(8);
      pushStr(String(e.value));
    } else if (e.type === "uint32") {
      pushU32(4);
      pushU32(Number(e.value));
    } else if (e.type === "float32") {
      pushU32(6);
      pushF32(Number(e.value));
    } else if (e.type === "stringArray") {
      pushU32(9);
      pushU32(8);
      const arr = e.value as string[];
      pushU64(arr.length);
      for (const item of arr) pushStr(item);
    }
  }
  return Buffer.concat(parts);
}

describe("Built-in local runtime: GGUF header inspection, binary parsing, and HF cache catalog", () => {
  it("parses GGUF v3 metadata including MoE counts, chat_template tool/thinking detection, and huge skipped arrays", async () => {
    const dir = await makeTempDir("ancilla-gguf-test-");
    const ggufPath = join(dir, "TestModel-UD-Q8_K_XL-00001-of-00002.gguf");
    const bigVocab = Array.from({ length: 1200 }, (_, i) => `tok_${i}`);
    const buf = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "qwen4exp" },
      { key: "general.name", type: "string", value: "Qwen4-35B-A3B" },
      { key: "general.size_label", type: "string", value: "35B-A3B" },
      { key: "general.file_type", type: "uint32", value: 7 },
      { key: "general.tags", type: "stringArray", value: ["unsloth", "image-text-to-text"] },
      { key: "general.sampling.temp", type: "float32", value: 1.0 },
      { key: "general.sampling.top_k", type: "uint32", value: 20 },
      { key: "qwen4exp.context_length", type: "uint32", value: 262144 },
      { key: "qwen4exp.block_count", type: "uint32", value: 41 },
      { key: "qwen4exp.expert_count", type: "uint32", value: 256 },
      { key: "qwen4exp.expert_used_count", type: "uint32", value: 8 },
      { key: "tokenizer.ggml.tokens", type: "stringArray", value: bigVocab },
      {
        key: "tokenizer.chat_template",
        type: "string",
        value: "{% if tools %}<tool_call>{% endif %}{% if enable_thinking %}<think>{% endif %}",
      },
    ]);
    await writeFile(ggufPath, buf);

    const meta = readGgufMetadata(ggufPath);
    assert.ok(meta);
    assert.equal(meta.version, 3);
    assert.equal(meta.architecture, "qwen4exp");
    assert.equal(meta.contextLength, 262144);
    assert.equal(meta.isMoe, true);
    assert.equal(meta.expertCount, 256);
    assert.equal(meta.expertUsedCount, 8);
    assert.equal(meta.hasVisionTag, true);
    assert.equal(meta.supportsTools, true);
    assert.equal(meta.supportsThinking, true);
    assert.equal(meta.sampling?.topK, 20);

    assert.equal(extractQuantFromFilename("Qwen4-35B-A3B-UD-Q8_K_XL-00001-of-00002.gguf"), "UD-Q8_K_XL");
    assert.equal(extractQuantFromFilename("Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf"), "AD-Q4_K_M");

    const badPath = join(dir, "corrupt.gguf");
    await writeFile(badPath, Buffer.from("NOT_GGUF_DATA"));
    assert.equal(readGgufMetadata(badPath), null);
  });

  it("parses llama-server version/devices and checks release channel updates cleanly", async () => {
    const ver = parseLlamaVersionOutput("version: 1.1.0-dev (build 12966, commit 8c5da94e7)\nbuilt with GNU 11.4.0");
    assert.equal(ver.buildNumber, 12966);
    assert.equal(ver.commit, "8c5da94e7");

    const devs = parseLlamaListDevicesOutput(
      "Available devices:\n  CUDA0: NVIDIA GeForce RTX 4090 (24080 MiB, 23623 MiB free)\n  CUDA1: NVIDIA GeForce RTX 4090 (24082 MiB, 23673 MiB free)\n",
    );
    assert.equal(devs.length, 2);
    assert.equal(devs[0]?.id, "CUDA0");
    assert.equal(devs[0]?.totalMiB, 24080);
    assert.equal(devs[1]?.freeMiB, 23673);

    const upd = await checkLlamaRuntimeUpdates({
      binary: {
        available: true,
        path: "/usr/local/bin/llama-server",
        source: "path",
        channel: "stable",
        version: "b5000",
        buildNumber: 5000,
        accelerator: "cuda",
        libraryPaths: [],
        devices: devs,
      },
      fetchReleaseJson: async () => ({
        tag_name: "b5400",
        html_url: "https://github.com/ggml-org/llama.cpp/releases/tag/b5400",
        assets: [
          { name: "llama-b5400-bin-ubuntu-cuda-x64.tar.gz", browser_download_url: "https://example.com/linux-cuda.tar.gz" },
          { name: "llama-b5400-bin-win-cuda-cu12.4-x64.zip", browser_download_url: "https://example.com/win-cuda.zip" },
          { name: "llama-b5400-bin-macos-arm64.zip", browser_download_url: "https://example.com/macos.zip" },
        ],
      }),
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.updateAvailable, true);
    assert.equal(upd.latestTag, "b5400");
    assert.ok(upd.recommendedAssetName);
  });

  it("scans shared HF Hub cache with split GGUFs, dangling refs, nested quants, safetensors causal-LM, and excludes diffusion pipelines", async () => {
    const root = await makeTempDir("ancilla-hf-scan-");
    const hfHub = join(root, "hub");
    const extraDir = join(root, "extra");
    await mkdir(hfHub, { recursive: true });
    await mkdir(extraDir, { recursive: true });

    const ggufStub = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "qwen4exp" },
      { key: "qwen4exp.context_length", type: "uint32", value: 262144 },
      { key: "qwen4exp.expert_count", type: "uint32", value: 256 },
    ]);

    // 1. Split GGUF with dangling ref + mmproj + MTP draft.
    const q4Snap = join(hfHub, "models--unsloth--Qwen4-35B-A3B-GGUF", "snapshots", "rev-abc");
    await mkdir(join(q4Snap, "UD-Q8_K_XL"), { recursive: true });
    await mkdir(join(q4Snap, "MTP"), { recursive: true });
    await mkdir(join(hfHub, "models--unsloth--Qwen4-35B-A3B-GGUF", "refs"), { recursive: true });
    await writeFile(join(hfHub, "models--unsloth--Qwen4-35B-A3B-GGUF", "refs", "main"), "dangling-missing-rev");
    await writeFile(join(q4Snap, "UD-Q8_K_XL", "Qwen4-35B-A3B-UD-Q8_K_XL-00001-of-00002.gguf"), ggufStub);
    await writeFile(join(q4Snap, "UD-Q8_K_XL", "Qwen4-35B-A3B-UD-Q8_K_XL-00002-of-00002.gguf"), Buffer.alloc(128, 1));
    await writeFile(join(q4Snap, "mmproj-BF16.gguf"), Buffer.alloc(64, 2));
    await writeFile(join(q4Snap, "MTP", "mtp-Qwen4-35B-A3B-Q8_0.gguf"), Buffer.alloc(64, 3));

    // 2. Nested uncensored GGUF.
    const uncSnap = join(hfHub, "models--AtomicChat--Qwen4-35B-A3B-Uncensored-GGUF", "snapshots", "rev-unc");
    await mkdir(join(uncSnap, "recompute-20261205", "gguf"), { recursive: true });
    await writeFile(join(uncSnap, "recompute-20261205", "gguf", "Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf"), ggufStub);
    await writeFile(join(uncSnap, "mmproj-Qwen4-35B-A3B-BF16.gguf"), Buffer.alloc(64, 2));

    // 3. Incomplete split GGUF (missing shard 2 -> must NOT be advertised).
    const brokenSnap = join(hfHub, "models--org--Incomplete-GGUF", "snapshots", "rev-1");
    await mkdir(brokenSnap, { recursive: true });
    await writeFile(join(brokenSnap, "Broken-Q4_K_M-00001-of-00002.gguf"), ggufStub);

    // 4. Non-GGUF safetensors causal-LM (`google/cellgemma-e4b`).
    const cgSnap = join(hfHub, "models--google--cellgemma-e4b", "snapshots", "rev-cg");
    await mkdir(cgSnap, { recursive: true });
    await writeFile(
      join(cgSnap, "config.json"),
      JSON.stringify({ architectures: ["Gemma4ForCausalLM"], model_type: "gemma4_text", max_position_embeddings: 131072 }),
    );
    await writeFile(join(cgSnap, "model-00001-of-00001.safetensors"), Buffer.alloc(256, 7));

    // 5. Diffusion pipeline (has model_index.json -> must be excluded from text runtime).
    const diffSnap = join(hfHub, "models--kandinskylab--Kandinsky-ImageSR-2.0", "snapshots", "rev-diff");
    await mkdir(diffSnap, { recursive: true });
    await writeFile(join(diffSnap, "model_index.json"), JSON.stringify({ _class_name: "KandinskyPipeline" }));
    await writeFile(join(diffSnap, "model.safetensors"), Buffer.alloc(128, 9));

    // 6. Extra standalone GGUF dir.
    await writeFile(join(extraDir, "helper-4b-Q4_K_M.gguf"), ggufStub);

    const cfg: LocalRuntimeConfig = {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      hfCacheDir: hfHub,
      extraModelDirs: [extraDir],
    };

    const models = scanLocalModelCatalog(cfg, { canRunLlama: true, canRunTransformers: true });
    const ids = models.map((m) => m.id);

    assert.ok(ids.includes("qwen4"));
    assert.ok(ids.includes("qwen4-long"));
    assert.ok(ids.includes("qwen4-uncensored"));
    assert.ok(ids.includes("cellgemma"));
    assert.ok(ids.includes("unsloth/Qwen4-35B-A3B-GGUF"));
    assert.ok(ids.includes("AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF"));
    assert.ok(ids.includes("google/cellgemma-e4b"));
    assert.ok(ids.includes("helper-4b-Q4_K_M"));
    assert.ok(!ids.includes("org/Incomplete-GGUF"), "incomplete split GGUF must not be listed");
    assert.ok(!ids.includes("kandinskylab/Kandinsky-ImageSR-2.0"), "diffusion repo must stay routed to visual media");

    // Aliases precede canonical repo IDs.
    assert.ok(ids.indexOf("qwen4") < ids.indexOf("unsloth/Qwen4-35B-A3B-GGUF"));

    const q4 = models.find((m) => m.id === "qwen4")!;
    assert.equal(q4.backend, "llama.cpp");
    assert.equal(q4.hasVision, true);
    assert.equal(q4.hasMtp, true);
    assert.equal(q4.contextLength, 65536);

    const q4Long = models.find((m) => m.id === "qwen4-long")!;
    assert.equal(q4Long.contextLength, 131072);

    const cg = models.find((m) => m.id === "cellgemma")!;
    assert.equal(cg.backend, "transformers");
    assert.equal(cg.supportsTools, false);
    assert.equal(cg.isConversational, false);
    assert.equal(cg.contextLength, 16384);

    // Config round-trip persistence.
    const dataDir = await makeTempDir("ancilla-rt-cfg-");
    writeLocalRuntimeConfig(dataDir, { ...cfg, cohostPolicy: "prefer-speed", idleUnloadSeconds: 900 });
    const reread = readLocalRuntimeConfig(dataDir);
    assert.equal(reread.cohostPolicy, "prefer-speed");
    assert.equal(reread.idleUnloadSeconds, 900);
  });
});

describe("Multi-GPU placement planner (co-hosting without single-slot VRAM lock)", () => {
  const two4090s = [
    { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24564, utilizationPct: 0, temperatureC: 45 },
    { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24564, utilizationPct: 0, temperatureC: 44 },
  ];

  const qwen4Unc = {
    sizeBytes: Math.round(35.9 * 1024 ** 3),
    backend: "llama.cpp" as const,
    isMoe: true,
    contextLength: 65536,
    hasVision: true,
    hasMtp: false,
    loadSettings: { contextLength: 65536, kvCacheType: "q8_0" as const },
  };

  const cellgemma = {
    sizeBytes: Math.round(15.4 * 1024 ** 3),
    backend: "transformers" as const,
    isMoe: false,
    contextLength: 16384,
    hasVision: false,
    hasMtp: false,
    loadSettings: { contextLength: 16384 },
  };

  const helper4b = {
    sizeBytes: Math.round(3.2 * 1024 ** 3),
    backend: "llama.cpp" as const,
    isMoe: false,
    contextLength: 32768,
    hasVision: false,
    hasMtp: false,
    loadSettings: { contextLength: 32768, kvCacheType: "q8_0" as const },
  };

  it("co-hosts cellgemma on GPU 1 alongside qwen4-uncensored pinned on GPU 0 with zero eviction", () => {
    const gpusAfterGpu0 = [
      { ...two4090s[0]!, memoryUsedMiB: 23000 },
      { ...two4090s[1]!, memoryUsedMiB: 100 },
    ];
    const plan = planGpuPlacement({
      model: cellgemma,
      gpus: gpusAfterGpu0,
      resident: [
        { instanceId: "qwen4-unc@65536@gpu:0", gpuIds: [0], activeRequests: 0, lastUsedAt: 1000, estimatedVramMiB: 22500 },
      ],
      cohostPolicy: "auto",
    });
    assert.deepEqual(plan.gpuIds, [1]);
    assert.deepEqual(plan.evictIds, []);
    assert.equal(plan.conflictReason, undefined);
  });

  it("auto co-hosts MoE GGUF on free GPU 0 via --fit on when GPU 1 holds cellgemma", () => {
    const gpusAfterGpu1 = [
      { ...two4090s[0]!, memoryUsedMiB: 100 },
      { ...two4090s[1]!, memoryUsedMiB: 17500 },
    ];
    const plan = planGpuPlacement({
      model: qwen4Unc,
      gpus: gpusAfterGpu1,
      resident: [
        { instanceId: "cellgemma@16384", gpuIds: [1], activeRequests: 0, lastUsedAt: 2000, estimatedVramMiB: 17500 },
      ],
      cohostPolicy: "auto",
    });
    assert.deepEqual(plan.gpuIds, [0]);
    assert.deepEqual(plan.evictIds, []);
    assert.equal(plan.fitMode, "on");
  });

  it("places a small 4B helper on a single GPU leaving the second GPU free", () => {
    const plan = planGpuPlacement({
      model: helper4b,
      gpus: two4090s,
      resident: [],
      cohostPolicy: "auto",
    });
    assert.equal(plan.gpuIds.length, 1);
    assert.deepEqual(plan.evictIds, []);
  });

  it("refuses with conflictReason instead of evicting when all GPUs have active streaming requests", () => {
    const gpusFull = [
      { ...two4090s[0]!, memoryUsedMiB: 22000 },
      { ...two4090s[1]!, memoryUsedMiB: 22000 },
    ];
    const plan = planGpuPlacement({
      model: qwen4Unc,
      gpus: gpusFull,
      resident: [
        { instanceId: "active-a", gpuIds: [0, 1], activeRequests: 1, lastUsedAt: 3000, estimatedVramMiB: 42000 },
      ],
      cohostPolicy: "auto",
    });
    assert.ok(plan.conflictReason);
    assert.deepEqual(plan.evictIds, []);
  });
});

describe("LocalRuntimeManager + Mesh integration + OpenAI transport logprobs/slots/certainty", () => {
  it("routes directly to ancilla-local at priority 0 without Unsloth, passes logprobs/n>1/id_slot/slots/props/count_tokens, and co-hosts 2 models", async () => {
    const dataDir = await makeTempDir("ancilla-rt-e2e-");
    const hfHub = join(dataDir, "hf-hub");
    await mkdir(hfHub, { recursive: true });

    // Create a fake llama-server executable + fake python executable (the spawner runs our local mock HTTP script).
    const fakeLlamaBin = join(dataDir, "fake-llama-server");
    const fakePyBin = join(dataDir, "fake-python");
    await writeFile(fakeLlamaBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(fakePyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // Create mock backend script that speaks real llama-server HTTP (auth check, /health, /props, /slots, /tokenize, /v1/chat/completions).
    const mockBackendScript = join(dataDir, "mock-llama-backend.mjs");
    await writeFile(
      mockBackendScript,
      `
import http from "node:http";
import fs from "node:fs";

const args = process.argv.slice(2);
const argVal = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
};
const port = Number(argVal("--port"));
const alias = argVal("--alias") || "mock";
const keyFile = argVal("--api-key-file");
const expectedKey = keyFile ? fs.readFileSync(keyFile, "utf8").trim() : (process.env.ANCILLA_WORKER_API_KEY || "");
const savedSlots = new Set();

const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (u.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (expectedKey && req.headers["authorization"] !== "Bearer " + expectedKey) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "bad auth" } }));
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

  if (u.pathname === "/props") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model_alias: alias, total_slots: 2, default_generation_settings: { n_ctx: 49152 } }));
    return;
  }
  if (u.pathname === "/slots" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ id: 0, n_ctx: 65536, is_processing: false }, { id: 1, n_ctx: 65536, is_processing: false }]));
    return;
  }
  if (u.pathname.startsWith("/slots/") && req.method === "POST") {
    const action = u.searchParams.get("action");
    if (action === "save") savedSlots.add(body.filename);
    if (action === "restore" && !savedSlots.has(body.filename)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "slot file missing" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, action, filename: body.filename }));
    return;
  }
  if (u.pathname === "/apply-template") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ prompt: JSON.stringify(body.messages || []) }));
    return;
  }
  if (u.pathname === "/tokenize" || u.pathname === "/v1/chat/count_tokens") {
    const txt = String(body.content || JSON.stringify(body.messages || ""));
    const tokens = Array.from({ length: Math.max(1, Math.ceil(txt.length / 4)) }, (_, i) => i + 10);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ tokens, count: tokens.length, input_tokens: tokens.length }));
    return;
  }
  if (u.pathname === "/v1/chat/completions") {
    const n = Number(body.n || 1);
    const wantLp = body.logprobs === true;
    const lpBlock = wantLp ? {
      content: [{
        id: 42, token: "OK", logprob: -0.05,
        top_logprobs: [{ id: 42, token: "OK", logprob: -0.05 }, { id: 7, token: "No", logprob: -3.2 }]
      }]
    } : undefined;
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({
        choices: [{ index: 0, delta: { content: "native:" + alias + ":slot=" + String(body.id_slot ?? "none") }, ...(lpBlock ? { logprobs: lpBlock } : {}), finish_reason: null }]
      }) + "\\n\\n");
      res.write("data: " + JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: body.cache_prompt ? 8 : 0 } }
      }) + "\\n\\n");
      res.end("data: [DONE]\\n\\n");
      return;
    }
    const choices = Array.from({ length: n }, (_, idx) => ({
      index: idx,
      finish_reason: "stop",
      message: { role: "assistant", content: "choice-" + idx + "-" + alias },
      ...(lpBlock ? { logprobs: lpBlock } : {}),
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "cmpl-mock", object: "chat.completion", model: alias, choices, usage: { prompt_tokens: 10, completion_tokens: 2 * n, total_tokens: 10 + 2 * n } }));
    return;
  }
  res.writeHead(404).end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
    );

    // Populate fake HF Hub cache with 1 GGUF model + 1 safetensors causal-LM model.
    const ggufSnap = join(hfHub, "models--AtomicChat--Qwen4-35B-A3B-Uncensored-GGUF", "snapshots", "rev-1");
    await mkdir(ggufSnap, { recursive: true });
    await writeFile(
      join(ggufSnap, "Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf"),
      buildSyntheticGgufV3([
        { key: "general.architecture", type: "string", value: "qwen4exp" },
        { key: "qwen4exp.context_length", type: "uint32", value: 262144 },
        { key: "qwen4exp.expert_count", type: "uint32", value: 256 },
      ]),
    );
    const cgSnap = join(hfHub, "models--google--cellgemma-e4b", "snapshots", "rev-2");
    await mkdir(cgSnap, { recursive: true });
    await writeFile(
      join(cgSnap, "config.json"),
      JSON.stringify({ architectures: ["Gemma4ForCausalLM"], model_type: "gemma4_text", max_position_embeddings: 131072 }),
    );
    await writeFile(join(cgSnap, "model.safetensors"), Buffer.alloc(1024, 5));

    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlamaBin,
      pythonPath: fakePyBin,
      hfCacheDir: hfHub,
    });

    let spawnCount = 0;
    const spawnedArgs: string[][] = [];
    const mockSpawner: LocalRuntimeSpawnerFn = (spec) => {
      spawnCount += 1;
      spawnedArgs.push(spec.args);
      const child = spawn(process.execPath, [mockBackendScript, ...spec.args], {
        env: spec.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
    };

    const mockRuntimeExec: RuntimeExecFn = async (_file, args) => {
      if (args.includes("--version")) return { stdout: "version: 1.1.0-dev (build 12966, commit 8c5da94e7)\n", stderr: "" };
      if (args.includes("--list-devices")) {
        return {
          stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 24000 MiB free)\n  CUDA1: RTX 4090 (24564 MiB, 24000 MiB free)\n",
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ torch: "2.11.0", transformers: "5.24.1", cuda: true, gemma4: true }), stderr: "" };
    };

    const mockFleetExec = async (file: string) => {
      if (file === "nvidia-smi") {
        return {
          stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 0, 45, 20.0\n1, NVIDIA GeForce RTX 4090, 100, 24564, 0, 44, 18.0\n",
          stderr: "",
        };
      }
      throw new Error("no tailscale");
    };

    const manager = new LocalRuntimeManager({
      dataDir,
      exec: mockFleetExec,
      runtimeExec: mockRuntimeExec,
      spawner: mockSpawner,
      loadTimeoutMs: 10_000,
    });

    // Also spin up a fake external media server to test VRAM coordination on /v1/images/generations.
    let mediaCalls = 0;
    const mediaSrv = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "sensenova-u1.6", capabilities: ["image-generation"], ready: true }] }));
        return;
      }
      if (req.url === "/v1/images/generations") {
        mediaCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ url: "/api/mesh/media/abc.png" }] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mediaSrv.listen(0, "127.0.0.1", r));
    const mediaPort = (mediaSrv.address() as { port: number }).port;

    const meshCache = new MeshCache();
    const meshSrv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      void handleMeshRequest(req, res, u.pathname, {
        version: "0.39.2",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: {} }),
        localRuntime: manager,
        cache: meshCache,
        verifier: new TailscaleIdentityVerifier({ exec: mockFleetExec }),
        exec: mockFleetExec,
        probe: async (url) => {
          // Simulate NO Unsloth running at all; only media server is running!
          if (url === "http://127.0.0.1:8890/v1/models") {
            return {
              status: 200,
              body: JSON.stringify({ object: "list", data: [{ id: "sensenova-u1.6", capabilities: ["image-generation"], ready: true }] }),
            };
          }
          return null;
        },
      });
    });
    await new Promise<void>((r) => meshSrv.listen(0, "127.0.0.1", r));
    const meshPort = (meshSrv.address() as { port: number }).port;
    const meshBase = `http://127.0.0.1:${meshPort}/api/mesh/v1`;

    try {
      // Verify embedded HF worker script writes cleanly and is idempotent.
      const workerPath = ensureHfWorkerScript(join(dataDir, "runtime"));
      assert.equal(existsSync(workerPath), true);

      // 1. /v1/models lists all native models without Unsloth running.
      const modelsResp = await fetch(`${meshBase}/models`);
      assert.equal(modelsResp.status, 200);
      const modelsJson = (await modelsResp.json()) as { data: Array<{ id: string; owned_by: string }> };
      const listedIds = modelsJson.data.map((m) => m.id);
      assert.ok(listedIds.includes("qwen4-uncensored"));
      assert.ok(listedIds.includes("cellgemma"));
      assert.equal(modelsJson.data.find((m) => m.id === "qwen4-uncensored")?.owned_by, "Ancilla Local Runtime");

      // 2. count_tokens returns 503 while unloaded (so harness does not permanently blacklist count_tokens).
      const unloadedCount = await fetch(`${meshBase}/chat/count_tokens`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen4-uncensored", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(unloadedCount.status, 503);

      // 3. Concurrent requests deduplicate into a SINGLE cold spawn and pass n=2 + logprobs!
      const [r1, r2] = await Promise.all([
        fetch(`${meshBase}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "qwen4-uncensored",
            messages: [{ role: "user", content: "hello" }],
            n: 2,
            logprobs: true,
            top_logprobs: 2,
          }),
        }),
        fetch(`${meshBase}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "qwen4-uncensored",
            messages: [{ role: "user", content: "world" }],
            n: 2,
            logprobs: true,
            top_logprobs: 2,
          }),
        }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r1.headers.get("x-ancilla-context-length"), "49152", "live /props n_ctx must propagate via response header");
      assert.equal(r1.headers.get("x-ancilla-parallel-slots"), "2");
      assert.equal(spawnCount, 1, "concurrent cold loads for the same model must share one spawn");
      const j1 = (await r1.json()) as { choices: Array<{ logprobs?: { content?: unknown[] } }> };
      assert.equal(j1.choices.length, 2, "n=2 must pass through natively");
      assert.ok(j1.choices[0]?.logprobs?.content?.length, "logprobs must pass through natively");

      // 4. Native /props, /slots, /slots/0?action=save|restore, /tokenize, and /chat/count_tokens now succeed!
      const propsRes = await fetch(`${meshBase}/props?model=qwen4-uncensored`);
      assert.equal(propsRes.status, 200);
      const slotsRes = await fetch(`${meshBase}/slots?model=qwen4-uncensored`);
      assert.equal(slotsRes.status, 200);

      const badSave = await fetch(`${meshBase}/slots/0?model=qwen4-uncensored&action=save`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: "../escape.bin" }),
      });
      assert.equal(badSave.status, 400, "path traversal filename must be rejected");

      const saveRes = await fetch(`${meshBase}/slots/0?model=qwen4-uncensored&action=save`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: "branch_ckpt.bin" }),
      });
      assert.equal(saveRes.status, 200);
      const restoreRes = await fetch(`${meshBase}/slots/0?model=qwen4-uncensored&action=restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: "branch_ckpt.bin" }),
      });
      assert.equal(restoreRes.status, 200);

      const loadedCount = await fetch(`${meshBase}/chat/count_tokens`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen4-uncensored", messages: [{ role: "user", content: "exact count test" }] }),
      });
      assert.equal(loadedCount.status, 200);
      const countJson = (await loadedCount.json()) as { count: number };
      assert.ok(countJson.count > 0);

      // 5. OpenAiCompatibleProvider streams logprobs + id_slot + cache_prompt and computes mathematical token certainty!
      const provider = new OpenAiCompatibleProvider({
        baseUrl: meshBase,
        model: "qwen4-uncensored",
        local: true,
      });
      const events: BrainEvent[] = [];
      for await (const ev of provider.stream({
        messages: [{ role: "user", content: "ping" }],
        tools: [],
        signal: AbortSignal.timeout(5000),
        logprobs: true,
        topLogprobs: 2,
        idSlot: 1,
        cachePrompt: true,
      })) {
        events.push(ev);
      }
      const textOut = events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join("");
      assert.match(textOut, /slot=1/);
      const metaEv = events.find((e) => e.type === "runtime_meta") as
        | { type: "runtime_meta"; contextLength?: number; parallelSlots?: number }
        | undefined;
      assert.equal(metaEv?.contextLength, 49152, "OpenAiCompatibleProvider must surface live context length");
      assert.equal(metaEv?.parallelSlots, 2, "OpenAiCompatibleProvider must surface live parallel slot count");
      const lpEv = events.find((e) => e.type === "logprobs");
      assert.ok(lpEv && lpEv.type === "logprobs");
      const certainty = computeTokenCertainty(lpEv.tokens);
      assert.ok(certainty);
      assert.equal(certainty.tokenCount, 1);
      assert.ok(certainty.meanEntropyNats > 0 && certainty.meanMargin > 2.5);

      // 6. Co-host cellgemma on GPU 1 simultaneously without unloading qwen4-uncensored!
      const cgRes = await fetch(`${meshBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "cellgemma",
          messages: [{ role: "user", content: "gene check" }],
          logprobs: true,
        }),
      });
      assert.equal(cgRes.status, 200);
      assert.equal(manager.listInstances().length, 2, "both qwen4-uncensored and cellgemma must remain co-hosted simultaneously");

      // 7. Route authorization checks on /api/local-runtime/* and paired device least-privilege policy.
      const deniedRt = await handleLocalRuntimeRoute(
        manager,
        { method: "GET", path: "/api/local-runtime/status", query: new URLSearchParams(), body: async () => ({}) },
        { isServerAuthorized: false },
      );
      assert.equal(deniedRt?.status, 403);
      const okRt = await handleLocalRuntimeRoute(
        manager,
        { method: "GET", path: "/api/local-runtime/status", query: new URLSearchParams(), body: async () => ({}) },
        { isServerAuthorized: true },
      );
      assert.equal(okRt?.status, 200);

      assert.equal(isDeviceTokenPathAllowed("GET", "/api/mesh/v1/props"), true);
      assert.equal(isDeviceTokenPathAllowed("GET", "/api/mesh/v1/slots"), true);
      assert.equal(isDeviceTokenPathAllowed("POST", "/api/mesh/v1/tokenize"), true);
      assert.equal(isDeviceTokenPathAllowed("POST", "/api/mesh/v1/slots/0"), false);
      assert.equal(isDeviceTokenPathAllowed("GET", "/api/local-runtime/status"), false);

      // 8. Route /unload calls onCatalogChanged and unloadIdleForExternalVram clears idle models cleanly.
      let catalogInvalidations = 0;
      const unloadRes = await handleLocalRuntimeRoute(
        manager,
        { method: "POST", path: "/api/local-runtime/unload", query: new URLSearchParams(), body: async () => ({ model: "cellgemma" }) },
        { isServerAuthorized: true, onCatalogChanged: () => { catalogInvalidations += 1; } },
      );
      assert.equal(unloadRes?.status, 200);
      assert.equal(catalogInvalidations, 1, "POST /unload must notify onCatalogChanged");
      assert.equal(manager.listInstances().length, 1);

      await manager.unloadIdleForExternalVram();
      assert.equal(manager.listInstances().length, 0);
      assert.equal(mediaCalls, 0);
      void mediaPort;
    } finally {
      await manager.close();
      await new Promise<void>((r) => meshSrv.close(() => r()));
      await new Promise<void>((r) => mediaSrv.close(() => r()));
    }
  });

  it("gracefully retries without logprobs/id_slot when a legacy server refuses them with HTTP 400", async () => {
    const seenBodies: Record<string, unknown>[] = [];
    const provider = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:19999/v1",
      model: "legacy-model",
      local: true,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenBodies.push(body);
        if (body["logprobs"]) {
          return new Response(JSON.stringify({ error: { message: "logprobs is not supported on this proxy" } }), { status: 400 });
        }
        if (body["id_slot"] !== undefined) {
          return new Response(JSON.stringify({ error: { message: "unknown field id_slot" } }), { status: 400 });
        }
        const sse = 'data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });

    const out: string[] = [];
    for await (const ev of provider.stream({
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      signal: AbortSignal.timeout(5000),
      logprobs: true,
      topLogprobs: 3,
      idSlot: 0,
      cachePrompt: true,
    })) {
      if (ev.type === "text") out.push(ev.delta);
    }
    assert.equal(out.join(""), "recovered");
    assert.equal(seenBodies.length, 3);
    assert.equal(seenBodies[2]?.["logprobs"], undefined);
    assert.equal(seenBodies[2]?.["id_slot"], undefined);
  });
});

describe("Review regression tests: releases, channel install, placement races, qwen4-long, and edge cases", () => {
  it("excludes cudart-only archives, resolves real bNNNN prereleases, and installs SHA-256 verified channel tarballs", async () => {
    const assets = [
      { name: "cudart-llama-b13097-bin-ubuntu-cuda-13.5-x64.tar.gz", browser_download_url: "https://example.com/cudart.tar.gz" },
      { name: "cudart-llama-bin-win-cuda-13.5-x64.zip", browser_download_url: "https://example.com/win-cudart.zip" },
      { name: "llama-b13097-bin-ubuntu-cuda-12.8-x64.tar.gz", browser_download_url: "https://example.com/cu12.tar.gz" },
      { name: "llama-b13097-bin-ubuntu-cuda-13.5-x64.tar.gz", browser_download_url: "https://example.com/cu13.tar.gz", digest: "sha256:" + "a".repeat(64) },
      { name: "llama-b13097-bin-win-cuda-13.5-x64.zip", browser_download_url: "https://example.com/win-cu13.zip" },
      { name: "llama-b13097-bin-win-vulkan-x64.zip", browser_download_url: "https://example.com/win-vk.zip" },
      { name: "llama-b13097-bin-macos-arm64.tar.gz", browser_download_url: "https://example.com/macos-arm64.tar.gz" },
    ];
    const lin13 = selectReleaseAsset(assets, "linux", "x64", "cuda", "13");
    assert.equal(lin13?.name, "llama-b13097-bin-ubuntu-cuda-13.5-x64.tar.gz");
    assert.equal(lin13?.sha256, "a".repeat(64));
    const lin12 = selectReleaseAsset(assets, "linux", "x64", "cuda", "12");
    assert.equal(lin12?.name, "llama-b13097-bin-ubuntu-cuda-12.8-x64.tar.gz");
    assert.equal(selectReleaseAsset(assets, "win32", "x64", "cuda", "13")?.name, "llama-b13097-bin-win-cuda-13.5-x64.zip");
    assert.equal(selectReleaseAsset(assets, "win32", "x64", "vulkan")?.name, "llama-b13097-bin-win-vulkan-x64.zip");
    assert.equal(selectReleaseAsset(assets, "darwin", "arm64", "metal")?.name, "llama-b13097-bin-macos-arm64.tar.gz");

    // Array release feed where tag v1.1.1 has no binary assets and b13097 is a prerelease with binaries.
    const upd = await checkLlamaRuntimeUpdates({
      binary: {
        available: true,
        path: "/bin/llama-server",
        source: "local-install",
        channel: "latest",
        version: "1.1.0-dev (build 12966)",
        buildNumber: 12966,
        cudaMajor: "13",
        accelerator: "cuda",
        libraryPaths: [],
        devices: [],
      },
      channel: "latest",
      fetchReleaseJson: async () => [
        { tag_name: "v1.1.1", assets: [{ name: "nightly-tag.txt", browser_download_url: "https://example.com/nightly.txt" }] },
        { tag_name: "b13097", html_url: "https://github.com/ggml-org/llama.cpp/releases/tag/b13097", assets },
      ],
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.latestTag, "b13097");
    assert.equal(upd.latestBuild, 13097);
    assert.equal(upd.updateAvailable, true);
    assert.ok(upd.recommendedAssetName && !upd.recommendedAssetName.startsWith("cudart-"));

    // Real tarball channel installation + SHA-256 verification.
    const tmpRoot = await makeTempDir("ancilla-chan-install-");
    const srcPkg = join(tmpRoot, "pkg", "build-bin");
    await mkdir(srcPkg, { recursive: true });
    const binName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
    await writeFile(join(srcPkg, binName), "#!/bin/sh\necho 'version: 1.1.0 (build 13097)'\n", { mode: 0o755 });
    const tarball = join(tmpRoot, "llama-b13097-bin-ubuntu-x64.tar.gz");
    execFileSync("tar", ["-czf", "llama-b13097-bin-ubuntu-x64.tar.gz", "-C", "pkg", "build-bin"], { cwd: tmpRoot });
    const rawTar = await readFile(tarball);
    const realSha = createHash("sha256").update(rawTar).digest("hex");

    // Reject corrupted SHA-256 mismatch.
    await assert.rejects(
      installLlamaRuntimeChannel({
        dataDir: join(tmpRoot, "data"),
        channel: "stable",
        update: {
          ...upd,
          latestTag: "b13097",
          recommendedAssetName: "llama-b13097-bin-ubuntu-x64.tar.gz",
          recommendedAssetUrl: "https://example.com/tar.gz",
          recommendedAssetSha256: "f".repeat(64),
        },
        downloadFile: async (_u, dest) => {
          await writeFile(dest, rawTar);
          return realSha;
        },
      }),
      /SHA-256 mismatch/,
    );

    // Accept matching SHA-256 and write manifest.json.
    const installed = await installLlamaRuntimeChannel({
      dataDir: join(tmpRoot, "data"),
      channel: "stable",
      update: {
        ...upd,
        latestTag: "b13097",
        recommendedAssetName: "llama-b13097-bin-ubuntu-x64.tar.gz",
        recommendedAssetUrl: "https://example.com/tar.gz",
        recommendedAssetSha256: realSha,
      },
      downloadFile: async (_u, dest) => {
        await writeFile(dest, rawTar);
        return realSha;
      },
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.tag, "b13097");
    assert.equal(installed.sha256, realSha);
    assert.equal(existsSync(installed.binaryPath), true);
    assert.equal(existsSync(installed.manifestPath), true);
  });

  it("detects broken llama-server binaries, parses --help capabilities, and prefers CUDA+Gemma4 Python environments", async () => {
    const dir = await makeTempDir("ancilla-bin-probe-");
    const brokenBin = join(dir, "broken-llama");
    await writeFile(brokenBin, "#!/bin/sh\nexit 127\n", { mode: 0o755 });
    const res = await discoverLlamaServerBinary({
      configuredPath: brokenBin,
      exec: async () => {
        throw new Error("error while loading shared libraries: libcudart.so.13");
      },
    });
    assert.equal(res.available, false);
    assert.match(res.error ?? "", /libcudart/);

    const caps = parseLlamaHelpCapabilities(
      "Usage: llama-server\n  --kv-unified\n  --kv-unified-per-slot N\n  --fit [on|off]\n  --reasoning [on|off]\n  -fa, --flash-attn [on|off|auto]\n  --spec-draft-model FNAME\n  --api-key-file FNAME\n",
    );
    assert.equal(caps.kvUnifiedPerSlot, true);
    assert.equal(caps.fit, true);
    assert.equal(caps.flashAttnArg, true);

    const legacyCaps = parseLlamaHelpCapabilities(
      "Usage: llama-server\n  -fa, --flash-attn   enable flash attention\n  -md FNAME\n  --api-key KEY\n",
    );
    assert.equal(legacyCaps.kvUnifiedPerSlot, false);
    assert.equal(legacyCaps.flashAttnArg, false);
    assert.equal(legacyCaps.specDraftModel, false);
    assert.equal(legacyCaps.apiKeyFile, false);

    // Python capability ranking: configured path returns immediately when valid.
    const pyBin = join(dir, "py-good");
    await writeFile(pyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const py = await discoverPythonTransformersRuntime({
      configuredPath: pyBin,
      exec: async () => ({
        stdout: JSON.stringify({ torch: "2.11.0", transformers: "5.25.0", cuda: true, gemma4: true }),
        stderr: "",
      }),
    });
    assert.equal(py.available, true);
    assert.equal(py.supportsGemma4, true);
  });

  it("reserves VRAM for starting instances to prevent concurrent cold-load GPU collisions and distinguishes qwen4 vs qwen4-long", async () => {
    const two4090s = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24564, utilizationPct: 0, temperatureC: 45 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24564, utilizationPct: 0, temperatureC: 44 },
    ];
    const cellgemmaModel = {
      sizeBytes: Math.round(14.4 * 1024 ** 3),
      backend: "transformers" as const,
      isMoe: false,
      contextLength: 16384,
      hasVision: false,
      hasMtp: false,
      loadSettings: { contextLength: 16384 },
    };
    // While qwen4-uncensored is still "starting" on [0, 1], nvidia-smi still shows 100 MiB used,
    // yet planGpuPlacement must NOT assign GPU 1 and must report blockedByStarting!
    const blocked = planGpuPlacement({
      model: cellgemmaModel,
      gpus: two4090s,
      resident: [
        {
          instanceId: "qwen4-unc@65536",
          gpuIds: [0, 1],
          activeRequests: 0,
          lastUsedAt: 1000,
          estimatedVramMiB: 40000,
          status: "starting",
        },
      ],
      cohostPolicy: "auto",
    });
    assert.ok(blocked.conflictReason);
    assert.equal(blocked.blockedByStarting, true);

    // When qwen4-uncensored is starting ONLY on GPU 0, cellgemma cleanly picks free GPU 1 in parallel!
    const parallel = planGpuPlacement({
      model: cellgemmaModel,
      gpus: two4090s,
      resident: [
        {
          instanceId: "qwen4-unc@65536@gpu:0",
          gpuIds: [0],
          activeRequests: 0,
          lastUsedAt: 1000,
          estimatedVramMiB: 22000,
          status: "starting",
        },
      ],
      cohostPolicy: "auto",
    });
    assert.equal(parallel.conflictReason, undefined);
    assert.deepEqual(parallel.gpuIds, [1]);

    // computeTokenCertainty returns null when all logprobs are non-finite.
    assert.equal(computeTokenCertainty([{ token: "x", logprob: Number.NaN }]), null);

    // Verify qwen4 (65K) -> qwen4-long (131K) actually loads a new 131K instance instead of returning 65K,
    // AND malformed PATCH /config aliases do not crash catalog scanning!
    const dataDir = await makeTempDir("ancilla-q4long-test-");
    const hfHub = join(dataDir, "hf-hub");
    const q4Snap = join(hfHub, "models--unsloth--Qwen4-35B-A3B-GGUF", "snapshots", "rev-1");
    await mkdir(q4Snap, { recursive: true });
    await writeFile(
      join(q4Snap, "Qwen4-35B-A3B-Q4_K_M.gguf"),
      buildSyntheticGgufV3([
        { key: "general.architecture", type: "string", value: "qwen4exp" },
        { key: "qwen4exp.context_length", type: "uint32", value: 262144 },
        { key: "qwen4exp.expert_count", type: "uint32", value: 256 },
      ]),
    );
    const fakeLlama = join(dataDir, "fake-llama");
    await writeFile(fakeLlama, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const mockScript = join(dataDir, "mock-srv.mjs");
    await writeFile(
      mockScript,
      `
import http from "node:http";
const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const port = Number(val("--port"));
const perSlot = Number(val("--kv-unified-per-slot") || val("--ctx-size") || "65536");
const srv = http.createServer((req, res) => {
  if (req.url === "/health") return res.writeHead(200).end(JSON.stringify({ status: "ok" }));
  if (req.url === "/props") return res.writeHead(200).end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: perSlot } }));
  if (req.url?.startsWith("/slots/")) return res.writeHead(200).end(JSON.stringify({ ok: true }));
  res.writeHead(200).end(JSON.stringify({ tokens: [1, 2, 3] }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
    );
    writeLocalRuntimeConfig(dataDir, { ...DEFAULT_LOCAL_RUNTIME_CONFIG, llamaServerPath: fakeLlama, hfCacheDir: hfHub });
    const spawnedPerSlot: string[] = [];
    const mgr = new LocalRuntimeManager({
      dataDir,
      exec: async () => ({
        stdout: "0, RTX 4090, 100, 24564, 0, 45, 20\n1, RTX 4090, 100, 24564, 0, 44, 18\n",
        stderr: "",
      }),
      runtimeExec: async (_f, args) => {
        if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13097)", stderr: "" };
        if (args.includes("--help")) return { stdout: "--kv-unified --kv-unified-per-slot N --fit [on|off] --flash-attn [on|off|auto] --api-key-file F --reasoning on", stderr: "" };
        if (args.includes("--list-devices")) return { stdout: "Vulkan0: GPU (24564 MiB, 24000 MiB free)\n", stderr: "" };
        throw new Error("no python");
      },
      spawner: (spec) => {
        const idx = spec.args.indexOf("--kv-unified-per-slot");
        if (idx >= 0) spawnedPerSlot.push(spec.args[idx + 1]!);
        assert.ok(spec.args.includes("Vulkan0") || !spec.args.includes("--device"), "Vulkan device must be used instead of hardcoded CUDA");
        const child = spawn(process.execPath, [mockScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] });
        return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
      },
    });
    try {
      const h65 = await mgr.ensureModelReady("qwen4");
      assert.equal(h65.instance.contextLength, 65536);
      const h131 = await mgr.ensureModelReady("qwen4-long");
      assert.equal(h131.instance.contextLength, 131072, "qwen4-long must load 131K instead of silently returning 65K qwen4");
      assert.notEqual(h131.port, h65.port);
      assert.deepEqual(spawnedPerSlot, ["65536", "131072"]);

      // Malformed aliases patch must be sanitized rather than crashing catalog scan.
      const patched = await mgr.updateConfig({ aliases: [null as never, {} as never, { name: "ok", target: "unsloth/Qwen4-35B-A3B-GGUF" }] });
      assert.equal(patched.config.aliases.length, 1);
    } finally {
      await mgr.close();
    }
  });
});

/** Builds a minimal valid POSIX/USTAR tar.gz buffer with explicit raw entry paths, types, and link targets. */
function buildSyntheticTarGz(
  entries: Array<{
    name: string;
    type?: "0" | "1" | "2" | "5" | "L" | "K" | "x" | "g" | "S" | "X";
    linkname?: string;
    content?: Buffer | string;
    mode?: number;
    declaredSize?: number;
    corruptChecksum?: boolean;
  }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const hdr = Buffer.alloc(512, 0);
    const data = e.content === undefined ? Buffer.alloc(0) : Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const type = e.type ?? "0";
    const mode = (e.mode ?? (type === "5" ? 0o755 : 0o644)).toString(8).padStart(7, "0");
    const sizeVal = e.declaredSize ?? data.length;
    hdr.write(e.name, 0, Math.min(100, Buffer.byteLength(e.name)), "utf8");
    hdr.write(mode + "\0", 100, "ascii");
    hdr.write("0000000\0", 108, "ascii");
    hdr.write("0000000\0", 116, "ascii");
    hdr.write(sizeVal.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    hdr.write("00000000000\0", 136, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = type.charCodeAt(0);
    if (e.linkname) {
      hdr.write(e.linkname, 157, Math.min(100, Buffer.byteLength(e.linkname)), "utf8");
    }
    hdr.write("ustar\0", 257, "ascii");
    hdr.write("00", 263, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += hdr[i]!;
    if (e.corruptChecksum) checksum += 17;
    hdr.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    blocks.push(hdr);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function makeInfoZipUnicodeExtra(unicodePath: string): Buffer {
  const pathBuf = Buffer.from(unicodePath, "utf8");
  const buf = Buffer.alloc(4 + 1 + 4 + pathBuf.length);
  buf.writeUInt16LE(0x7075, 0);
  buf.writeUInt16LE(1 + 4 + pathBuf.length, 2);
  buf[4] = 1; // Info-ZIP version 1
  buf.writeUInt32LE(0x12345678, 5);
  pathBuf.copy(buf, 9);
  return buf;
}

/** Builds a minimal valid ZIP buffer with controllable LFH/CD names, compression, extra fields, and Unix mode bits. */
function buildSyntheticZip(
  entries: Array<{
    name: string;
    lfhName?: string;
    content?: Buffer | string;
    unixMode?: number;
    method?: 0 | 8;
    lfhMethod?: number;
    lfhCompSize?: number;
    flags?: number;
    cdExtra?: Buffer;
    lfhExtra?: Buffer;
  }>,
  opts?: { zip64?: boolean },
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const cdNameBuf = Buffer.from(e.name, "utf8");
    const lfhNameBuf = Buffer.from(e.lfhName ?? e.name, "utf8");
    const rawData = e.content === undefined ? Buffer.alloc(0) : Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const method = e.method ?? 0;
    const payload = method === 8 ? deflateRawSync(rawData) : rawData;
    const flags = e.flags ?? 0x0800;
    const lfhExtra = e.lfhExtra ?? Buffer.alloc(0);
    const cdExtra = e.cdExtra ?? Buffer.alloc(0);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(e.lfhMethod ?? method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(e.lfhCompSize ?? payload.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfh.writeUInt16LE(lfhExtra.length, 28);
    localParts.push(lfh, lfhNameBuf, lfhExtra, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // Unix creator
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(cdNameBuf.length, 28);
    cd.writeUInt16LE(cdExtra.length, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    const extAttr = ((e.unixMode ?? 0o100644) << 16) >>> 0;
    cd.writeUInt32LE(extAttr, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, cdNameBuf, cdExtra);

    offset += lfh.length + lfhNameBuf.length + lfhExtra.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const parts: Buffer[] = [...localParts, cdBuf];
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  if (opts?.zip64) {
    const z64Offset = offset + cdBuf.length;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeBigUInt64LE(BigInt(entries.length), 24);
    z64.writeBigUInt64LE(BigInt(entries.length), 32);
    z64.writeBigUInt64LE(BigInt(cdBuf.length), 40);
    z64.writeBigUInt64LE(BigInt(offset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(z64Offset), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(z64, loc);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
  } else {
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
  }
  eocd.writeUInt16LE(0, 20);
  parts.push(eocd);

  return Buffer.concat(parts);
}

describe("Runtime download host allowlist & pre-extraction archive security", () => {
  it("enforces official GitHub release host allowlist on initial URL and every redirect hop", async () => {
    assert.throws(() => assertAllowedRuntimeDownloadUrl("http://github.com/ggml-org/llama.cpp/releases/download/b1/a.tar.gz"), /require HTTPS/);
    assert.throws(() => assertAllowedRuntimeDownloadUrl("https://evil.example/a.tar.gz"), /Untrusted runtime download host/);
    assert.throws(() => assertAllowedRuntimeDownloadUrl("https://github.com.evil.example/a.tar.gz"), /Untrusted runtime download host/);
    assert.throws(() => assertAllowedRuntimeDownloadUrl("https://user:pass@github.com/ggml-org/llama.cpp/a.tar.gz"), /credentials/);
    assert.throws(() => assertAllowedRuntimeDownloadUrl("https://github.com:8443/ggml-org/llama.cpp/a.tar.gz"), /non-standard port/);
    assert.equal(
      assertAllowedRuntimeDownloadUrl("https://release-assets.githubusercontent.com/file.tar.gz").hostname,
      "release-assets.githubusercontent.com",
    );

    const dir = await makeTempDir("ancilla-dl-sec-");
    const dest = join(dir, "archive.tar.gz");
    const contactedUrls: string[] = [];

    const makeMockHttpsGet = (
      handler: (url: string) => { statusCode: number; headers?: Record<string, string>; body?: Buffer },
    ): typeof https.get =>
      ((url: string, _opts: unknown, cb: (res: unknown) => void) => {
        contactedUrls.push(url);
        const req = new EventEmitter() as EventEmitter & { destroy: (err?: Error) => void };
        req.destroy = (err?: Error) => {
          if (err) req.emit("error", err);
        };
        queueMicrotask(() => {
          const reply = handler(url);
          const stream = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string> };
          stream.statusCode = reply.statusCode;
          stream.headers = reply.headers ?? {};
          cb(stream);
          if (reply.body) stream.write(reply.body);
          stream.end();
        });
        return req;
      }) as unknown as typeof https.get;

    // 1. Untrusted initial URL fails BEFORE touching the network.
    await assert.rejects(
      downloadHttpsToFile(
        "https://attacker.example/llama.tar.gz",
        dest,
        5,
        5000,
        makeMockHttpsGet(() => ({ statusCode: 200, body: Buffer.from("bad") })),
      ),
      /Untrusted runtime download host/,
    );
    assert.equal(contactedUrls.length, 0, "untrusted initial URL must never invoke https.get");

    // 2. Redirect from github.com to an untrusted host fails BEFORE contacting the untrusted host.
    await assert.rejects(
      downloadHttpsToFile(
        "https://github.com/ggml-org/llama.cpp/releases/download/b13097/llama.tar.gz",
        dest,
        5,
        5000,
        makeMockHttpsGet(() => ({
          statusCode: 302,
          headers: { location: "https://attacker.example/evil.tar.gz" },
        })),
      ),
      /Untrusted runtime download host "attacker\.example"/,
    );
    assert.deepEqual(contactedUrls, ["https://github.com/ggml-org/llama.cpp/releases/download/b13097/llama.tar.gz"]);

    // 2b. Scheme-relative redirect (`//attacker.example/...`) and HTTP downgrade redirect are both rejected before contact.
    contactedUrls.length = 0;
    await assert.rejects(
      downloadHttpsToFile(
        "https://github.com/ggml-org/llama.cpp/releases/download/b13097/llama.tar.gz",
        dest,
        5,
        5000,
        makeMockHttpsGet(() => ({ statusCode: 302, headers: { location: "//attacker.example/sneaky.tar.gz" } })),
      ),
      /Untrusted runtime download host "attacker\.example"/,
    );
    assert.equal(contactedUrls.length, 1);

    contactedUrls.length = 0;
    await assert.rejects(
      downloadHttpsToFile(
        "https://github.com/ggml-org/llama.cpp/releases/download/b13097/llama.tar.gz",
        dest,
        5,
        5000,
        makeMockHttpsGet(() => ({ statusCode: 302, headers: { location: "http://release-assets.githubusercontent.com/a.tar.gz" } })),
      ),
      /require HTTPS/,
    );
    assert.equal(contactedUrls.length, 1);

    // 3. Trusted redirect from github.com -> release-assets.githubusercontent.com succeeds with exact SHA-256.
    contactedUrls.length = 0;
    const payload = Buffer.from("verified-llama-release-bytes");
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const gotSha = await downloadHttpsToFile(
      "https://github.com/ggml-org/llama.cpp/releases/download/b13097/llama.tar.gz",
      dest,
      5,
      5000,
      makeMockHttpsGet((u) => {
        if (u.startsWith("https://github.com/")) {
          return { statusCode: 302, headers: { location: "https://release-assets.githubusercontent.com/assets/123.tar.gz" } };
        }
        return { statusCode: 200, body: payload };
      }),
    );
    assert.equal(gotSha, expectedSha);
    assert.equal(contactedUrls.length, 2);
    assert.deepEqual(await readFile(dest), payload);

    // 4. Prematurely truncated / aborted HTTP response stream rejects cleanly instead of returning a partial hash.
    const truncatedDest = join(dir, "truncated.tar.gz");
    const mockAbortedHttpsGet = ((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { destroy: (err?: Error) => void };
      req.destroy = (err?: Error) => {
        if (err) req.emit("error", err);
      };
      queueMicrotask(() => {
        const stream = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string>; complete: boolean };
        stream.statusCode = 200;
        stream.headers = {};
        stream.complete = false;
        cb(stream);
        stream.write(Buffer.from("partial-bytes"));
        stream.emit("aborted");
        stream.destroy();
      });
      return req;
    }) as unknown as typeof https.get;
    await assert.rejects(
      downloadHttpsToFile(
        "https://release-assets.githubusercontent.com/assets/truncated.tar.gz",
        truncatedDest,
        5,
        5000,
        mockAbortedHttpsGet,
      ),
      /aborted|truncated/,
    );
    assert.equal(existsSync(truncatedDest), false, "partial truncated archive file must be removed");
  });

  it("rejects malicious tar.gz and zip archives BEFORE invoking tar/unzip, while allowing safe sibling symlinks", async () => {
    const tmpRoot = await makeTempDir("ancilla-arch-sec-");
    const baseUpdate: RuntimeUpdateCheckResult = {
      ok: true,
      channel: "stable",
      pinnedTag: "b13097",
      latestTag: "b13097",
      latestBuild: 13097,
      updateAvailable: true,
      recommendedAssetName: "llama-b13097-bin-ubuntu-x64.tar.gz",
      recommendedAssetUrl: "https://github.com/ggml-org/llama.cpp/releases/download/b13097/llama-b13097-bin-ubuntu-x64.tar.gz",
      platform: process.platform,
      arch: process.arch,
      accelerator: "cuda",
    };

    const maliciousTarCases: Array<{ label: string; buf: Buffer; match: RegExp }> = [
      {
        label: "parent traversal (..)",
        buf: buildSyntheticTarGz([{ name: "../escape.sh", content: "pwn" }]),
        match: /parent directory traversal/,
      },
      {
        label: "absolute path",
        buf: buildSyntheticTarGz([{ name: "/etc/evil", content: "pwn" }]),
        match: /must be relative/,
      },
      {
        label: "Windows drive prefix",
        buf: buildSyntheticTarGz([{ name: "C:\\Windows\\evil.dll", content: "pwn" }]),
        match: /must be relative|drive prefix/,
      },
      {
        label: "symlink with .. escape",
        buf: buildSyntheticTarGz([{ name: "build-bin/escape", type: "2", linkname: "../../outside" }]),
        match: /parent directory traversal/,
      },
      {
        label: "symlink to absolute path",
        buf: buildSyntheticTarGz([{ name: "build-bin/abs", type: "2", linkname: "/etc/passwd" }]),
        match: /absolute path/,
      },
      {
        label: "hardlink with .. escape",
        buf: buildSyntheticTarGz([{ name: "build-bin/hard", type: "1", linkname: "../outside" }]),
        match: /parent directory traversal/,
      },
      {
        label: "symlink-then-write",
        buf: buildSyntheticTarGz([
          { name: "build-bin/sub", type: "2", linkname: "other" },
          { name: "build-bin/sub/pwned", content: "pwn" },
        ]),
        match: /writes through or overwrites symlink/,
      },
      {
        label: "PAX-smuggled traversal path",
        buf: buildSyntheticTarGz([
          { name: "PaxHeaders/safe", type: "x", content: "23 path=../../pax-evil\n" },
          { name: "innocent.txt", type: "0", content: "pwn" },
        ]),
        match: /parent directory traversal/,
      },
      {
        label: "GNU LongName traversal path",
        buf: buildSyntheticTarGz([
          { name: "././@LongLink", type: "L", content: "../gnu-long-evil\0" },
          { name: "innocent.txt", type: "0", content: "pwn" },
        ]),
        match: /parent directory traversal/,
      },
      {
        label: "PAX-smuggled absolute linkpath",
        buf: buildSyntheticTarGz([
          { name: "PaxHeaders/link", type: "x", content: "24 linkpath=/etc/passwd\n" },
          { name: "build-bin/link", type: "2", linkname: "safe" },
        ]),
        match: /absolute path/,
      },
      {
        label: "symlink header with non-zero size hiding malicious tar header",
        buf: buildSyntheticTarGz([
          { name: "build-bin/decoy", type: "2", linkname: "ok", declaredSize: 512 },
          { name: "build-bin/escape", type: "2", linkname: "/etc/passwd" },
        ]),
        match: /must have size 0/,
      },
      {
        label: "directory header with non-zero size hiding traversal header",
        buf: buildSyntheticTarGz([
          { name: "build-bin/", type: "5", declaredSize: 512 },
          { name: "../hidden.txt", type: "0", content: "pwn" },
        ]),
        match: /must have size 0/,
      },
      {
        label: "hardlink traversing earlier symlink",
        buf: buildSyntheticTarGz([
          { name: "build-bin/sub", type: "2", linkname: "other" },
          { name: "build-bin/hl", type: "1", linkname: "build-bin/sub/target" },
        ]),
        match: /writes through or overwrites symlink/,
      },
      {
        label: "case-insensitive tar symlink-then-write",
        buf: buildSyntheticTarGz([
          { name: "build-bin/Sub", type: "2", linkname: "other" },
          { name: "build-bin/sub/pwned", content: "pwn" },
        ]),
        match: /writes through or overwrites symlink/,
      },
      {
        label: "global PAX size override",
        buf: buildSyntheticTarGz([
          { name: "pax_global_header", type: "g", content: "12 size=512\n" },
          { name: "build-bin/a.txt", type: "0", content: "ok" },
        ]),
        match: /Global PAX header cannot override entry size/,
      },
      {
        label: "malformed PAX extended record",
        buf: buildSyntheticTarGz([
          { name: "PaxHeaders/bad", type: "x", content: "999 broken-pax" },
          { name: "build-bin/a.txt", type: "0", content: "ok" },
        ]),
        match: /Malformed PAX/,
      },
      {
        label: "unsupported exotic tar typeflag (S)",
        buf: buildSyntheticTarGz([{ name: "build-bin/sparse", type: "S", content: "abc" }]),
        match: /forbidden or unsupported tar entry type/,
      },
      {
        label: "corrupt tar header checksum",
        buf: buildSyntheticTarGz([{ name: "build-bin/a.txt", content: "ok", corruptChecksum: true }]),
        match: /Invalid tar header checksum/,
      },
    ];

    for (const tc of maliciousTarCases) {
      let execInvoked = 0;
      const sha = createHash("sha256").update(tc.buf).digest("hex");
      await assert.rejects(
        installLlamaRuntimeChannel({
          dataDir: join(tmpRoot, "data-bad-tar"),
          channel: "stable",
          update: { ...baseUpdate, recommendedAssetSha256: sha },
          downloadFile: async (_u, dest) => {
            await writeFile(dest, tc.buf);
            return sha;
          },
          exec: async () => {
            execInvoked += 1;
            throw new Error("exec must never be invoked for malicious archive");
          },
        }),
        tc.match,
        `expected rejection for tar case: ${tc.label}`,
      );
      assert.equal(execInvoked, 0, `tar exec must not run for malicious tar (${tc.label})`);
    }

    const maliciousZipCases: Array<{ label: string; buf: Buffer; match: RegExp }> = [
      {
        label: "zip parent traversal",
        buf: buildSyntheticZip([{ name: "build-bin/../../evil.exe", content: "pwn" }]),
        match: /parent directory traversal/,
      },
      {
        label: "zip absolute path",
        buf: buildSyntheticZip([{ name: "/tmp/evil.exe", content: "pwn" }]),
        match: /must be relative/,
      },
      {
        label: "zip Windows drive prefix",
        buf: buildSyntheticZip([{ name: "D:\\evil.dll", content: "pwn" }]),
        match: /must be relative|drive prefix/,
      },
      {
        label: "zip CD vs LFH filename mismatch",
        buf: buildSyntheticZip([{ name: "safe.txt", lfhName: "../evil.txt", content: "pwn" }]),
        match: /ZIP header mismatch/,
      },
      {
        label: "zip escaping symlink",
        buf: buildSyntheticZip([{ name: "build-bin/link", content: "../../etc/passwd", unixMode: 0o120777 }]),
        match: /parent directory traversal/,
      },
      {
        label: "zip absolute symlink",
        buf: buildSyntheticZip([{ name: "build-bin/link", content: "/etc/passwd", unixMode: 0o120777 }]),
        match: /absolute path/,
      },
      {
        label: "zip symlink-then-write",
        buf: buildSyntheticZip([
          { name: "build-bin/sub", content: "target", unixMode: 0o120777 },
          { name: "build-bin/sub/pwned", content: "pwn" },
        ]),
        match: /writes through or overwrites symlink/,
      },
      {
        label: "zip case-insensitive symlink-then-write",
        buf: buildSyntheticZip([
          { name: "build-bin/Sub", content: "target", unixMode: 0o120777 },
          { name: "build-bin/sub/pwned", content: "pwn" },
        ]),
        match: /writes through or overwrites symlink/,
      },
      {
        label: "zip deflate-compressed escaping symlink",
        buf: buildSyntheticZip([{ name: "build-bin/link", content: "../../etc/passwd", unixMode: 0o120777, method: 8 }]),
        match: /parent directory traversal/,
      },
      {
        label: "zip Info-ZIP 0x7075 Unicode Path smuggling in CD",
        buf: buildSyntheticZip([
          { name: "safe.txt", content: "pwn", cdExtra: makeInfoZipUnicodeExtra("../pwned-unicode.txt") },
        ]),
        match: /Info-ZIP Unicode Path/,
      },
      {
        label: "zip Info-ZIP 0x7075 Unicode Path smuggling in LFH",
        buf: buildSyntheticZip([
          { name: "safe.txt", content: "pwn", lfhExtra: makeInfoZipUnicodeExtra("../pwned-lfh.txt") },
        ]),
        match: /Info-ZIP Unicode Path/,
      },
      {
        label: "zip CD vs LFH compression method mismatch",
        buf: buildSyntheticZip([{ name: "safe.txt", content: "hello", method: 0, lfhMethod: 8 }]),
        match: /compression method/,
      },
      {
        label: "zip CD vs LFH compressed size mismatch",
        buf: buildSyntheticZip([{ name: "safe.txt", content: "hello", lfhCompSize: 99 }]),
        match: /compressed size/,
      },
      {
        label: "zip encrypted entry",
        buf: buildSyntheticZip([{ name: "safe.txt", content: "secret", flags: 0x0001 }]),
        match: /encrypted/,
      },
      {
        label: "zip64 parent traversal",
        buf: buildSyntheticZip([{ name: "../zip64-escape.exe", content: "pwn" }], { zip64: true }),
        match: /parent directory traversal/,
      },
    ];

    for (const zc of maliciousZipCases) {
      let execInvoked = 0;
      const sha = createHash("sha256").update(zc.buf).digest("hex");
      await assert.rejects(
        installLlamaRuntimeChannel({
          dataDir: join(tmpRoot, "data-bad-zip"),
          channel: "stable",
          update: {
            ...baseUpdate,
            recommendedAssetName: "llama-b13097-bin-win-cuda-x64.zip",
            recommendedAssetUrl: "https://github.com/ggml-org/llama.cpp/releases/download/b13097/llama-b13097-bin-win-cuda-x64.zip",
            recommendedAssetSha256: sha,
          },
          downloadFile: async (_u, dest) => {
            await writeFile(dest, zc.buf);
            return sha;
          },
          exec: async () => {
            execInvoked += 1;
            throw new Error("exec must never be invoked for malicious zip");
          },
        }),
        zc.match,
        `expected rejection for zip case: ${zc.label}`,
      );
      assert.equal(execInvoked, 0, `unzip exec must not run for malicious zip (${zc.label})`);
    }

    // Legitimate tar.gz with versioned sibling .so symlink passes pre-validation, extracts cleanly, and passes realpathSync containment.
    const binName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
    const validTarBuf = buildSyntheticTarGz([
      { name: "build-bin/", type: "5", mode: 0o755 },
      { name: `build-bin/${binName}`, type: "0", mode: 0o755, content: "#!/bin/sh\necho ok\n" },
      { name: "build-bin/libllama.so.0", type: "0", mode: 0o644, content: "ELF-STUB" },
      { name: "build-bin/libllama.so", type: "2", linkname: "libllama.so.0" },
    ]);
    const validTarPath = join(tmpRoot, "valid.tar.gz");
    await writeFile(validTarPath, validTarBuf);
    const tarEntries = await validateTarGzArchive(validTarPath);
    assert.ok(tarEntries.includes(`build-bin/${binName}`));
    assert.ok(tarEntries.includes("build-bin/libllama.so"));

    const validSha = createHash("sha256").update(validTarBuf).digest("hex");
    const installed = await installLlamaRuntimeChannel({
      dataDir: join(tmpRoot, "data-ok-tar"),
      channel: "stable",
      update: { ...baseUpdate, recommendedAssetSha256: validSha },
      downloadFile: async (_u, dest) => {
        await writeFile(dest, validTarBuf);
        return validSha;
      },
    });
    assert.equal(installed.ok, true);
    assert.equal(existsSync(installed.binaryPath), true);

    // Legitimate ZIP with deflated sibling symlink and ZIP64 archive both pass pre-validation.
    const validZipBuf = buildSyntheticZip([
      { name: "build-bin/llama-server", content: "bin" },
      { name: "build-bin/libllama.dylib.0", content: "dylib" },
      { name: "build-bin/libllama.dylib", content: "libllama.dylib.0", unixMode: 0o120777, method: 8 },
    ]);
    const validZipPath = join(tmpRoot, "valid.zip");
    await writeFile(validZipPath, validZipBuf);
    const zipEntries = validateZipArchive(validZipPath);
    assert.deepEqual(zipEntries, ["build-bin/llama-server", "build-bin/libllama.dylib.0", "build-bin/libllama.dylib"]);

    const validZip64Buf = buildSyntheticZip([{ name: "build-bin/llama-server.exe", content: "MZ" }], { zip64: true });
    const validZip64Path = join(tmpRoot, "valid-zip64.zip");
    await writeFile(validZip64Path, validZip64Buf);
    assert.deepEqual(validateZipArchive(validZip64Path), ["build-bin/llama-server.exe"]);

    // Archive whose `llama-server` entry is a symlink to another regular file must be rejected.
    const symlinkBinTar = buildSyntheticTarGz([
      { name: "build-bin/", type: "5", mode: 0o755 },
      { name: "build-bin/real-bin", type: "0", mode: 0o755, content: "#!/bin/sh\necho ok\n" },
      { name: "build-bin/llama-server", type: "2", linkname: "real-bin" },
    ]);
    const symlinkBinSha = createHash("sha256").update(symlinkBinTar).digest("hex");
    await assert.rejects(
      installLlamaRuntimeChannel({
        dataDir: join(tmpRoot, "data-symlink-bin"),
        channel: "stable",
        update: { ...baseUpdate, recommendedAssetSha256: symlinkBinSha },
        downloadFile: async (_u, dest) => {
          await writeFile(dest, symlinkBinTar);
          return symlinkBinSha;
        },
      }),
      /did not contain a valid llama-server/,
    );
  });

  it("wires ApiAgentHost session/fork zero-prefill KV save -> distinct slot restore -> consumed fork_*.bin cleanup end-to-end", async () => {
    const dataDir = await makeTempDir("ancilla-fork-kv-e2e-");
    const hfHub = join(dataDir, "hf-hub");
    const qSnap = join(hfHub, "models--AtomicChat--Qwen4-35B-A3B-Uncensored-GGUF", "snapshots", "rev-1");
    await mkdir(qSnap, { recursive: true });
    await writeFile(
      join(qSnap, "Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf"),
      buildSyntheticGgufV3([
        { key: "general.architecture", type: "string", value: "qwen4exp" },
        { key: "qwen4exp.context_length", type: "uint32", value: 262144 },
        { key: "qwen4exp.expert_count", type: "uint32", value: 256 },
      ]),
    );
    const fakeLlama = join(dataDir, "fake-llama");
    await writeFile(fakeLlama, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const tracePath = join(dataDir, "slot-trace.jsonl");
    const mockScript = join(dataDir, "mock-fork-llama.mjs");
    await writeFile(
      mockScript,
      `
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const port = Number(val("--port"));
const saveDir = val("--slot-save-path");
const traceFile = ${JSON.stringify(tracePath)};
const logEvent = (ev) => fs.appendFileSync(traceFile, JSON.stringify(ev) + "\\n");

const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (u.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

  if (u.pathname === "/props") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: 65536 } }));
    return;
  }
  const slotMatch = /^\\/slots\\/(\\d+)$/.exec(u.pathname);
  if (slotMatch && req.method === "POST") {
    const slotId = Number(slotMatch[1]);
    const action = u.searchParams.get("action");
    const filename = String(body.filename || "");
    logEvent({ kind: "slot", action, slotId, filename });
    if (action === "save" && saveDir && filename) {
      fs.mkdirSync(saveDir, { recursive: true });
      fs.writeFileSync(path.join(saveDir, filename), "KV-CHECKPOINT-DATA");
    }
    if (action === "restore" && saveDir && filename) {
      const exists = fs.existsSync(path.join(saveDir, filename));
      if (!exists) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "checkpoint missing" } }));
        return;
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id_slot: slotId, filename, n_restored: 128 }));
    return;
  }
  if (u.pathname === "/v1/chat/completions") {
    logEvent({ kind: "completion", id_slot: body.id_slot, cache_prompt: body.cache_prompt });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "slot-reply-" + String(body.id_slot) }, finish_reason: null }] }) + "\\n\\n");
    res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 16, completion_tokens: 4 } }) + "\\n\\n");
    res.end("data: [DONE]\\n\\n");
    return;
  }
  res.writeHead(404).end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
    );

    writeLocalRuntimeConfig(dataDir, { ...DEFAULT_LOCAL_RUNTIME_CONFIG, llamaServerPath: fakeLlama, hfCacheDir: hfHub });
    const manager = new LocalRuntimeManager({
      dataDir,
      exec: async () => ({
        stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 0, 45, 20\n",
        stderr: "",
      }),
      runtimeExec: async (_f, args) => {
        if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13097)", stderr: "" };
        if (args.includes("--help")) return { stdout: "--kv-unified --kv-unified-per-slot N --fit [on|off] --flash-attn [on|off|auto] --api-key-file F", stderr: "" };
        if (args.includes("--list-devices")) return { stdout: "CUDA0: RTX 4090 (24564 MiB, 24000 MiB free)\n", stderr: "" };
        throw new Error("no python");
      },
      spawner: (spec) => {
        const child = spawn(process.execPath, [mockScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] });
        return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
      },
    });

    const meshCache = new MeshCache();
    const verifier = new TailscaleIdentityVerifier();
    let meshPort = 0;
    const meshSrv = http.createServer(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await handleMeshRequest(req, res, u.pathname, {
        version: "0.38.2",
        localPort: meshPort,
        backendConfig: () => ({ backendApiKeys: {} }),
        localRuntime: manager,
        verifier,
        cache: meshCache,
      });
      if (!handled && !res.writableEnded) {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => meshSrv.listen(0, "127.0.0.1", () => r()));
    meshPort = (meshSrv.address() as { port: number }).port;

    const host = new ApiAgentHost({
      accountName: "local",
      apiKind: "openai",
      baseUrl: `http://127.0.0.1:${meshPort}/api/mesh/v1`,
      defaultModelId: "qwen4-uncensored",
      local: true,
      resolveApiKey: () => null,
    });
    const evs: Array<{ method: string; params: Record<string, unknown> }> = [];
    host.connection.onNotification((n) => evs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));

    const waitTurnDone = async (sessionId: string) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (evs.some((e) => e.method === "turn/completed" && e.params["sessionId"] === sessionId)) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for turn/completed on ${sessionId}`);
    };

    try {
      await host.start("test");
      const started = (await host.connection.command("session/start", { workspaceRoot: "", modelId: "qwen4-uncensored" })) as {
        session: { sessionId: string };
      };
      const parentId = started.session.sessionId;
      await host.connection.command("turn/start", {
        sessionId: parentId,
        input: [{ type: "text", text: "Warm parent KV cache." }],
      });
      await waitTurnDone(parentId);

      // Fork session -> saves parent slot to fork_<childId>.bin on disk.
      const forked = (await host.connection.command("session/fork", { sessionId: parentId })) as {
        session: { sessionId: string };
      };
      const childId = forked.session.sessionId;
      const expectedFilename = `fork_${childId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64)}.bin`;
      const slotSaveDir = join(dataDir, "runtime", "slots", "atomicchat_qwen4-35b-a3b-uncensored-gguf");
      const checkpointFile = join(slotSaveDir, expectedFilename);
      assert.equal(existsSync(checkpointFile), true, "fork checkpoint file must exist on disk after session/fork");

      // First turn on forked child -> restores fork_*.bin into a DISTINCT slot and immediately unlinks consumed file.
      await host.connection.command("turn/start", {
        sessionId: childId,
        input: [{ type: "text", text: "Continue on forked branch." }],
      });
      await waitTurnDone(childId);

      assert.equal(existsSync(checkpointFile), false, "consumed fork_*.bin checkpoint must be unlinked after restore");

      const traceLines = (await readFile(tracePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const saveEv = traceLines.find((e) => e["kind"] === "slot" && e["action"] === "save");
      const restoreEv = traceLines.find((e) => e["kind"] === "slot" && e["action"] === "restore");
      const completionEvs = traceLines.filter((e) => e["kind"] === "completion");

      assert.ok(saveEv, "slot save must be invoked during session/fork");
      assert.ok(restoreEv, "slot restore must be invoked on first turn of forked session");
      assert.equal(saveEv["filename"], expectedFilename);
      assert.equal(restoreEv["filename"], expectedFilename);
      assert.notEqual(
        restoreEv["slotId"],
        saveEv["slotId"],
        "forked child must restore into a distinct KV slot when parallelSlots >= 2 so parent KV cache stays hot",
      );
      assert.equal(completionEvs.length, 2);
      assert.equal(completionEvs[0]?.["id_slot"], saveEv["slotId"]);
      assert.equal(completionEvs[1]?.["id_slot"], restoreEv["slotId"]);
      assert.equal(completionEvs[1]?.["cache_prompt"], true);

      // 3+ concurrent forks on a 2-slot server degrade gracefully via LRU slot sharing without
      // crashing, and clean up every consumed fork_*.bin checkpoint.
      const extraForkIds: string[] = [];
      for (let k = 0; k < 2; k += 1) {
        const f = (await host.connection.command("session/fork", { sessionId: parentId })) as {
          session: { sessionId: string };
        };
        extraForkIds.push(f.session.sessionId);
      }
      for (const fid of extraForkIds) {
        const fname = `fork_${fid.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64)}.bin`;
        const fpath = join(slotSaveDir, fname);
        assert.equal(existsSync(fpath), true, `fork checkpoint ${fname} must exist before restore`);
        await host.connection.command("turn/start", {
          sessionId: fid,
          input: [{ type: "text", text: `Branch turn for ${fid}` }],
        });
        await waitTurnDone(fid);
        assert.equal(existsSync(fpath), false, `fork checkpoint ${fname} must be unlinked after restore`);
      }

      // unloadIdleForExternalVram() checkpoints warm KV (idle_autosave.bin) before freeing idle VRAM.
      const vramUnload = await manager.unloadIdleForExternalVram();
      assert.equal(vramUnload.unloaded.length, 1);
      assert.equal(
        existsSync(join(slotSaveDir, "idle_autosave.bin")),
        true,
        "unloadIdleForExternalVram must persist idle_autosave.bin when keepKvOnUnload is enabled",
      );
    } finally {
      await host.close();
      await manager.close();
      await new Promise<void>((r) => meshSrv.close(() => r()));
    }
  });
});

describe("M2 F5a: planGpuPlacement Thermal/Subset Ranking & LocalRuntimeManager Hardware Cache", () => {
  it("places idle MoE fitting single-GPU bounds on 1 cool GPU with --fit on while preserving multi-GPU span for 54GB models", () => {
    const dual4090 = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 50 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24_564, utilizationPct: 2, temperatureC: 48 },
    ];
    const medgemma = {
      sizeBytes: 24_200 * 1024 * 1024,
      backend: "llama.cpp" as const,
      isMoe: true,
      contextLength: 131_072,
      hasVision: true,
      hasMtp: false,
      loadSettings: { contextLength: 131_072, parallelSlots: 2, kvCacheType: "q8_0" as const },
    };
    const medPlan = planGpuPlacement({ model: medgemma, gpus: dual4090, resident: [], cohostPolicy: "auto" });
    assert.equal(medPlan.gpuIds.length, 1);
    assert.equal(medPlan.fitMode, "on");

    const huge54g = {
      ...medgemma,
      sizeBytes: 54_000 * 1024 * 1024,
      contextLength: 65_536,
      loadSettings: { contextLength: 65_536, parallelSlots: 2, kvCacheType: "q8_0" as const },
    };
    const hugePlan = planGpuPlacement({ model: huge54g, gpus: dual4090, resident: [], cohostPolicy: "auto" });
    assert.deepEqual(hugePlan.gpuIds, [0, 1]);
    assert.equal(hugePlan.fitMode, "on");

    // 3-GPU host minimal subset: 36 GiB model on 3x 24 GiB GPUs picks 2 cool GPUs, not all 3
    const triple4090 = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24_564, utilizationPct: 80, temperatureC: 84 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 49 },
      { index: 2, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24_564, utilizationPct: 10, temperatureC: 52 },
    ];
    const qwen36g = {
      sizeBytes: 34_800 * 1024 * 1024,
      backend: "llama.cpp" as const,
      isMoe: false,
      contextLength: 32_768,
      hasVision: false,
      hasMtp: false,
      loadSettings: { contextLength: 32_768, parallelSlots: 2, kvCacheType: "q8_0" as const },
    };
    const subsetPlan = planGpuPlacement({ model: qwen36g, gpus: triple4090, resident: [], cohostPolicy: "auto" });
    assert.deepEqual(subsetPlan.gpuIds, [1, 2], "must pick the 2 cool GPUs [1, 2] instead of spanning hot GPU 0");
  });

  it("avoids >=80C hot GPUs and high-utilization GPUs across transformers, single-GPU llama.cpp, MoE, and eviction", () => {
    const hotZeroCoolOne = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 84 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 200, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 51 },
    ];
    const tfModel = {
      sizeBytes: 10_000 * 1024 * 1024,
      backend: "transformers" as const,
      isMoe: false,
      contextLength: 16_384,
      hasVision: false,
      hasMtp: false,
      loadSettings: { contextLength: 16_384 },
    };
    assert.deepEqual(
      planGpuPlacement({ model: tfModel, gpus: hotZeroCoolOne, resident: [], cohostPolicy: "auto" }).gpuIds,
      [1],
    );

    const smallGguf = {
      sizeBytes: 4_000 * 1024 * 1024,
      backend: "llama.cpp" as const,
      isMoe: false,
      contextLength: 32_768,
      hasVision: false,
      hasMtp: false,
      loadSettings: { contextLength: 32_768, parallelSlots: 2, kvCacheType: "q8_0" as const },
    };
    assert.deepEqual(
      planGpuPlacement({ model: smallGguf, gpus: hotZeroCoolOne, resident: [], cohostPolicy: "auto" }).gpuIds,
      [1],
    );

    const medMoe = { ...smallGguf, sizeBytes: 24_200 * 1024 * 1024, isMoe: true };
    assert.deepEqual(
      planGpuPlacement({ model: medMoe, gpus: hotZeroCoolOne, resident: [], cohostPolicy: "auto" }).gpuIds,
      [1],
    );

    // When both GPUs are <80C, prefer cooler/lower-utilization GPU
    const utilSkewed = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 100, memoryTotalMiB: 24_564, utilizationPct: 75, temperatureC: 72 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 200, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 50 },
    ];
    assert.deepEqual(
      planGpuPlacement({ model: smallGguf, gpus: utilSkewed, resident: [], cohostPolicy: "auto" }).gpuIds,
      [1],
    );

    // Eviction also prefers cool GPU over hot GPU
    const evictGpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 16_000, memoryTotalMiB: 24_564, utilizationPct: 0, temperatureC: 84 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 16_000, memoryTotalMiB: 24_564, utilizationPct: 0, temperatureC: 52 },
    ];
    const evictPlan = planGpuPlacement({
      model: { ...smallGguf, sizeBytes: 12_000 * 1024 * 1024 },
      gpus: evictGpus,
      resident: [
        { instanceId: "idle-0", gpuIds: [0], activeRequests: 0, lastUsedAt: 100, estimatedVramMiB: 15_000, status: "ready" },
        { instanceId: "idle-1", gpuIds: [1], activeRequests: 0, lastUsedAt: 200, estimatedVramMiB: 15_000, status: "ready" },
      ],
      cohostPolicy: "always-evict",
    });
    assert.deepEqual(evictPlan.gpuIds, [1]);
    assert.deepEqual(evictPlan.evictIds, ["idle-1"]);
  });

  it("caches hardware telemetry within 1750ms, coalesces inflight probes, and invalidates on refresh/spawn/unload", async () => {
    const dir = await makeTempDir("ancilla-hw-cache-");
    const dataDir = join(dir, "data");
    const hfHub = join(dir, "hf");
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(hfHub, "models--TestOrg--ModelA-GGUF", "snapshots", "rev-a"), { recursive: true });
    const gguf = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "llama" },
      { key: "llama.context_length", type: "uint32", value: 32768 },
    ]);
    await writeFile(join(hfHub, "models--TestOrg--ModelA-GGUF", "snapshots", "rev-a", "A.gguf"), Buffer.concat([gguf, Buffer.alloc(1024)]));
    const fakeLlama = join(dir, "llama-server");
    await writeFile(fakeLlama, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const workerScript = join(dir, "worker.mjs");
    await writeFile(
      workerScript,
      `import http from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1] || "0");
const srv = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "ok" }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { srv.closeAllConnections?.(); srv.close(() => process.exit(0)); });
`,
    );
    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlama,
      hfCacheDir: hfHub,
      keepKvOnUnload: false,
      aliases: [{ name: "model-a", target: "TestOrg/ModelA-GGUF", loadSettings: { contextLength: 8192 } }],
    });

    let nvidiaSmiSpawns = 0;
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    const manager = new LocalRuntimeManager({
      dataDir,
      exec: async (file) => {
        if (file === "nvidia-smi") {
          nvidiaSmiSpawns += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 0, 45, 20.0\n", stderr: "" };
        }
        throw new Error("no tailscale");
      },
      runtimeExec: async (_f, args) => {
        if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
        if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 23000 MiB free)\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawner: (spec) => ({
        child: spawn(process.execPath, [workerScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
        ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
      }),
      loadTimeoutMs: 5_000,
    });

    try {
      // Concurrent status() calls coalesce into 1 nvidia-smi spawn
      await Promise.all([manager.status(), manager.status(), manager.status()]);
      assert.equal(nvidiaSmiSpawns, 1, "concurrent status() calls must coalesce");

      // Repeated status() within TTL reuses cache
      fakeNow += 500;
      await manager.status();
      assert.equal(nvidiaSmiSpawns, 1, "status() within 1750ms must reuse cache");

      // Explicit refresh=true invalidates/bypasses cache
      await manager.status({ refresh: true });
      assert.equal(nvidiaSmiSpawns, 2, "status({ refresh: true }) must bypass cache");

      // ensureModelReady() reuses fresh cache (<1750ms) for planning, then invalidates cache when spawned+ready
      await manager.ensureModelReady("model-a");
      assert.equal(nvidiaSmiSpawns, 2, "ensureModelReady reuses recent cache for placement");

      // Post-load status() sees invalidated cache and spawns fresh nvidia-smi
      await manager.status();
      assert.equal(nvidiaSmiSpawns, 3, "spawn+ready must invalidate hardware cache");

      // Unload invalidates cache too
      await manager.unloadModel("model-a", { force: true });
      await manager.status();
      assert.equal(nvidiaSmiSpawns, 4, "unloadModel must invalidate hardware cache");

      // After >1750ms TTL expires, status() refreshes automatically
      fakeNow += 2_000;
      await manager.status();
      assert.equal(nvidiaSmiSpawns, 5, "expired TTL must trigger fresh nvidia-smi");
    } finally {
      Date.now = origNow;
      await manager.close();
    }
  });
});
