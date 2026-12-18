import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { ReasoningEffort } from "@ancilla/daemon";
import type { FleetModelDetails } from "../companion/fleet.js";
import type { RuntimeChannel } from "./binary.js";
import { extractQuantFromFilename, readGgufMetadata, type GgufMetadata } from "./gguf.js";

export type LocalModelBackend = "llama.cpp" | "transformers";
export type CohostPolicy = "auto" | "prefer-speed" | "always-evict";

export interface LocalModelLoadSettings {
  contextLength?: number;
  kvCacheType?: "f16" | "q8_0" | "q4_0";
  parallelSlots?: number;
  gpuIds?: number[] | null;
  fitMode?: "on" | "off";
  useMtp?: boolean;
  reasoning?: "on" | "off" | "auto";
}

export interface LocalRuntimeAliasConfig {
  name: string;
  target: string;
  loadSettings?: LocalModelLoadSettings;
}

export interface LocalRuntimeConfig {
  enabled: boolean;
  channel: RuntimeChannel;
  llamaServerPath?: string | null;
  pythonPath?: string | null;
  hfCacheDir?: string | null;
  extraModelDirs: string[];
  idleUnloadSeconds: number;
  keepKvOnUnload: boolean;
  cohostPolicy: CohostPolicy;
  defaultParallelSlots: number;
  defaultKvCacheType: "f16" | "q8_0" | "q4_0";
  waitTimeoutMs?: number;
  aliases: LocalRuntimeAliasConfig[];
  modelOverrides: Record<string, LocalModelLoadSettings>;
}

export interface DiscoveredLocalModel {
  id: string;
  canonicalId: string;
  aliasFor?: string;
  displayName: string;
  description: string;
  backend: LocalModelBackend;
  modelPath: string;
  mmprojPath?: string;
  mtpDraftPath?: string;
  quantization?: string;
  sizeBytes: number;
  contextLength: number;
  maxContextLength?: number;
  architecture?: string;
  isMoe: boolean;
  hasVision: boolean;
  hasMtp: boolean;
  supportsTools: boolean;
  isConversational: boolean;
  supportedReasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  modelFamily?: string;
  loadSettings: LocalModelLoadSettings;
  sourceDir: string;
}

export const DEFAULT_LOCAL_RUNTIME_CONFIG: LocalRuntimeConfig = {
  enabled: true,
  channel: "stable",
  llamaServerPath: null,
  pythonPath: null,
  hfCacheDir: null,
  extraModelDirs: [],
  idleUnloadSeconds: 1800,
  keepKvOnUnload: true,
  cohostPolicy: "auto",
  defaultParallelSlots: 2,
  defaultKvCacheType: "q8_0",
  aliases: [],
  modelOverrides: {},
};

const SPLIT_GGUF_RE = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i;
const MMPROJ_RE = /(?:^|[-_.])mmproj(?:[-_.].*)?\.gguf$/i;
const MTP_RE = /(?:^|[\\/])(?:mtp|MTP)[\\/-].*\.gguf$|^mtp[-_.].*\.gguf$/i;

export function resolveHfHubCacheDir(configured?: string | null): string {
  if (configured?.trim()) return resolve(configured.trim());
  if (process.env["ANCILLA_HF_HUB_CACHE"]?.trim()) return resolve(process.env["ANCILLA_HF_HUB_CACHE"]!.trim());
  if (process.env["HF_HUB_CACHE"]?.trim()) return resolve(process.env["HF_HUB_CACHE"]!.trim());
  if (process.env["HUGGINGFACE_HUB_CACHE"]?.trim()) return resolve(process.env["HUGGINGFACE_HUB_CACHE"]!.trim());
  if (process.env["HF_HOME"]?.trim()) return join(resolve(process.env["HF_HOME"]!.trim()), "hub");
  return join(os.homedir(), ".cache", "huggingface", "hub");
}

export function readLocalRuntimeConfig(dataDir: string): LocalRuntimeConfig {
  const base: LocalRuntimeConfig = {
    ...DEFAULT_LOCAL_RUNTIME_CONFIG,
    extraModelDirs: [],
    aliases: [],
    modelOverrides: {},
  };
  if (process.env["ANCILLA_LOCAL_RUNTIME"] === "0" || process.env["ANCILLA_LOCAL_RUNTIME"] === "false") {
    base.enabled = false;
  }
  if (process.env["ANCILLA_MODELS_DIR"]?.trim()) {
    base.extraModelDirs.push(resolve(process.env["ANCILLA_MODELS_DIR"]!.trim()));
  }
  if (!dataDir || dataDir === ":memory:") return base;
  const cfgPath = join(dataDir, "local-runtime.json");
  if (!existsSync(cfgPath)) return base;
  try {
    const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as Partial<LocalRuntimeConfig>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : base.enabled,
      channel: raw.channel === "latest" || raw.channel === "custom" ? raw.channel : "stable",
      llamaServerPath: typeof raw.llamaServerPath === "string" && raw.llamaServerPath.trim() ? raw.llamaServerPath.trim() : null,
      pythonPath: typeof raw.pythonPath === "string" && raw.pythonPath.trim() ? raw.pythonPath.trim() : null,
      hfCacheDir: typeof raw.hfCacheDir === "string" && raw.hfCacheDir.trim() ? raw.hfCacheDir.trim() : null,
      extraModelDirs: Array.isArray(raw.extraModelDirs)
        ? [...new Set([...base.extraModelDirs, ...raw.extraModelDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0).map((d) => resolve(d.trim()))])]
        : base.extraModelDirs,
      idleUnloadSeconds:
        typeof raw.idleUnloadSeconds === "number" && Number.isFinite(raw.idleUnloadSeconds) && raw.idleUnloadSeconds >= 0
          ? Math.trunc(raw.idleUnloadSeconds)
          : base.idleUnloadSeconds,
      keepKvOnUnload: typeof raw.keepKvOnUnload === "boolean" ? raw.keepKvOnUnload : base.keepKvOnUnload,
      cohostPolicy:
        raw.cohostPolicy === "prefer-speed" || raw.cohostPolicy === "always-evict" ? raw.cohostPolicy : "auto",
      defaultParallelSlots:
        typeof raw.defaultParallelSlots === "number" && Number.isFinite(raw.defaultParallelSlots) && raw.defaultParallelSlots >= 1 && raw.defaultParallelSlots <= 16
          ? Math.trunc(raw.defaultParallelSlots)
          : base.defaultParallelSlots,
      defaultKvCacheType:
        raw.defaultKvCacheType === "f16" || raw.defaultKvCacheType === "q4_0" ? raw.defaultKvCacheType : "q8_0",
      ...(typeof raw.waitTimeoutMs === "number" &&
      Number.isFinite(raw.waitTimeoutMs) &&
      raw.waitTimeoutMs >= 0 &&
      raw.waitTimeoutMs <= 600_000
        ? { waitTimeoutMs: Math.trunc(raw.waitTimeoutMs) }
        : {}),
      aliases: Array.isArray(raw.aliases)
        ? raw.aliases.filter(
            (a): a is LocalRuntimeAliasConfig =>
              Boolean(a && typeof a === "object" && typeof a.name === "string" && a.name.trim() && typeof a.target === "string" && a.target.trim()),
          )
        : [],
      modelOverrides:
        raw.modelOverrides && typeof raw.modelOverrides === "object" && !Array.isArray(raw.modelOverrides)
          ? (raw.modelOverrides as Record<string, LocalModelLoadSettings>)
          : {},
    };
  } catch {
    return base;
  }
}

export function writeLocalRuntimeConfig(dataDir: string, config: LocalRuntimeConfig): void {
  if (!dataDir || dataDir === ":memory:") return;
  mkdirSync(dataDir, { recursive: true });
  const target = join(dataDir, "local-runtime.json");
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, target);
}

function walkFiles(dir: string, maxDepth: number, depth = 0, out: string[] = []): string[] {
  if (depth > maxDepth) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        walkFiles(full, maxDepth, depth + 1, out);
      } else if (st.isFile() && st.size > 0) {
        out.push(full);
      }
    } catch {
      /* skip broken symlinks or unreadable entries */
    }
  }
  return out;
}

function pickBestMmproj(files: readonly string[]): string | undefined {
  const mmprojs = files.filter((f) => MMPROJ_RE.test(basename(f)));
  if (mmprojs.length === 0) return undefined;
  return (
    mmprojs.find((f) => /bf16/i.test(basename(f))) ??
    mmprojs.find((f) => /f16/i.test(basename(f))) ??
    mmprojs[0]
  );
}

function pickBestMtp(files: readonly string[], snapshotRoot: string): string | undefined {
  const mtps = files.filter((f) => {
    const rel = relative(snapshotRoot, f);
    return MTP_RE.test(rel) || MTP_RE.test(basename(f));
  });
  if (mtps.length === 0) return undefined;
  return mtps.find((f) => /q8_0/i.test(basename(f))) ?? mtps[0];
}

interface PrimaryGgufGroup {
  entryFile: string;
  totalSizeBytes: number;
  quantization?: string;
}

function groupPrimaryGgufFiles(files: readonly string[], snapshotRoot: string): PrimaryGgufGroup[] {
  const ggufs = files.filter((f) => {
    if (!/\.gguf$/i.test(f)) return false;
    const name = basename(f);
    const rel = relative(snapshotRoot, f);
    if (MMPROJ_RE.test(name)) return false;
    if (MTP_RE.test(rel) || MTP_RE.test(name)) return false;
    if (/^ggml-vocab-/i.test(name)) return false;
    return true;
  });

  const splitBuckets = new Map<string, { shard1?: string; expectedCount: number; shards: Map<number, { path: string; size: number }> }>();
  const singles: PrimaryGgufGroup[] = [];

  for (const file of ggufs) {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      continue;
    }
    const name = basename(file);
    const splitMatch = SPLIT_GGUF_RE.exec(name);
    if (splitMatch) {
      const stem = join(dirname(file), splitMatch[1]!);
      const shardNo = Number.parseInt(splitMatch[2]!, 10);
      const shardTotal = Number.parseInt(splitMatch[3]!, 10);
      let bucket = splitBuckets.get(stem);
      if (!bucket) {
        bucket = { expectedCount: shardTotal, shards: new Map() };
        splitBuckets.set(stem, bucket);
      }
      bucket.shards.set(shardNo, { path: file, size });
      if (shardNo === 1) bucket.shard1 = file;
    } else {
      singles.push({
        entryFile: file,
        totalSizeBytes: size,
        quantization: extractQuantFromFilename(name),
      });
    }
  }

  for (const bucket of splitBuckets.values()) {
    if (!bucket.shard1) continue;
    // Require all shards to be present before advertising a split model as runnable.
    if (bucket.shards.size < bucket.expectedCount) continue;
    let total = 0;
    for (const s of bucket.shards.values()) total += s.size;
    singles.push({
      entryFile: bucket.shard1,
      totalSizeBytes: total,
      quantization: extractQuantFromFilename(basename(bucket.shard1)),
    });
  }

  // Prefer higher-quality / larger primary quant when a repo has multiple quants.
  singles.sort((a, b) => b.totalSizeBytes - a.totalSizeBytes);
  return singles;
}

interface ProfileInference {
  contextLength: number;
  supportsTools: boolean;
  isConversational: boolean;
  supportedReasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  modelFamily?: string;
}

export function inferCapabilitiesForModel(repoId: string, meta: GgufMetadata | null, isSafetensors: boolean): ProfileInference {
  const lower = repoId.toLowerCase();
  if (lower.includes("cellgemma")) {
    return {
      contextLength: 16384,
      supportsTools: false,
      isConversational: false,
      supportedReasoningEfforts: [],
      defaultReasoningEffort: null,
      modelFamily: "cellgemma",
    };
  }
  if (lower.includes("qwen4") && lower.includes("uncensored")) {
    return {
      contextLength: 65536,
      supportsTools: true,
      isConversational: true,
      supportedReasoningEfforts: ["low", "high", "xhigh"],
      defaultReasoningEffort: null,
      modelFamily: "qwen",
    };
  }
  if (lower.includes("qwen4")) {
    return {
      contextLength: 65536,
      supportsTools: true,
      isConversational: true,
      supportedReasoningEfforts: ["none", "low", "high", "xhigh"],
      defaultReasoningEffort: null,
      modelFamily: "qwen",
    };
  }
  if (lower.includes("medgemma")) {
    return {
      contextLength: 131072,
      supportsTools: true,
      isConversational: true,
      supportedReasoningEfforts: ["none", "low", "medium", "high"],
      defaultReasoningEffort: null,
      modelFamily: "gemma4",
    };
  }

  const arch = meta?.architecture?.toLowerCase() ?? "";
  const rawCtx = meta?.contextLength ?? (isSafetensors ? 32768 : 65536);
  const clampedCtx = Math.min(262144, Math.max(4096, rawCtx));
  const supportsTools = meta?.supportsTools ?? !isSafetensors;
  const supportsThinking = meta?.supportsThinking ?? /(?:qwen3|qwen4|deepseek|r1|qwq|gemma4)/i.test(`${lower} ${arch}`);
  const modelFamily =
    arch.startsWith("qwen") || lower.includes("qwen")
      ? "qwen"
      : arch.startsWith("gemma") || lower.includes("gemma")
        ? arch || "gemma"
        : arch.startsWith("llama") || lower.includes("llama")
          ? "llama"
          : arch || undefined;

  return {
    contextLength: clampedCtx,
    supportsTools,
    isConversational: true,
    supportedReasoningEfforts: supportsThinking ? ["none", "low", "medium", "high"] : [],
    defaultReasoningEffort: null,
    ...(modelFamily ? { modelFamily } : {}),
  };
}

function formatGiB(bytes: number): string {
  return `${(bytes / (1024 ** 3)).toFixed(1)} GiB`;
}

function buildDescription(model: {
  aliasFor?: string;
  quantization?: string;
  contextLength: number;
  backend: LocalModelBackend;
  sizeBytes: number;
  hasVision: boolean;
  hasMtp: boolean;
}): string {
  const parts: string[] = [];
  if (model.aliasFor) parts.push(`Alias for ${model.aliasFor}`);
  else if (model.quantization) parts.push(model.quantization);
  else parts.push(model.backend === "transformers" ? "PyTorch BF16" : "GGUF");
  parts.push(`${Math.round(model.contextLength / 1024)}K ctx`);
  if (model.sizeBytes > 0) parts.push(formatGiB(model.sizeBytes));
  if (model.hasVision) parts.push("vision");
  if (model.hasMtp) parts.push("MTP");
  return parts.join(" · ");
}

function parseHfRepoDirName(dirName: string): string | null {
  if (!dirName.startsWith("models--")) return null;
  const rest = dirName.slice("models--".length);
  if (!rest) return null;
  const idx = rest.indexOf("--");
  if (idx < 0) return rest;
  if (idx === 0 || idx >= rest.length - 2) return null;
  return `${rest.slice(0, idx)}/${rest.slice(idx + 2)}`;
}

function isCausalLmSafetensorsSnapshot(snapshotDir: string, files: readonly string[]): {
  ok: boolean;
  architecture?: string;
  maxPositionEmbeddings?: number;
  totalWeightBytes: number;
} {
  // Diffusion pipelines ship `model_index.json`; keep those routed to visual media backends.
  if (existsSync(join(snapshotDir, "model_index.json"))) {
    return { ok: false, totalWeightBytes: 0 };
  }
  const cfgPath = join(snapshotDir, "config.json");
  if (!existsSync(cfgPath)) return { ok: false, totalWeightBytes: 0 };

  // Collect top-level safetensors weight shards (not decoder subdirs).
  let totalWeightBytes = 0;
  for (const f of files) {
    if (dirname(f) === snapshotDir && /\.safetensors$/i.test(basename(f))) {
      try {
        totalWeightBytes += statSync(f).size;
      } catch {
        /* ignore */
      }
    }
  }
  if (totalWeightBytes <= 0) return { ok: false, totalWeightBytes: 0 };

  try {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    const archs = Array.isArray(cfg["architectures"])
      ? cfg["architectures"].filter((a): a is string => typeof a === "string")
      : [];
    const modelType = typeof cfg["model_type"] === "string" ? cfg["model_type"] : "";
    const isCausal = archs.some((a) => /(?:ForCausalLM|ForConditionalGeneration|LMHeadModel)$/i.test(a));
    if (!isCausal) return { ok: false, totalWeightBytes: 0 };
    if (/image|diffusion|upscal|mot$/i.test(modelType)) return { ok: false, totalWeightBytes: 0 };
    const maxPos =
      typeof cfg["max_position_embeddings"] === "number" && Number.isFinite(cfg["max_position_embeddings"])
        ? Math.trunc(cfg["max_position_embeddings"])
        : undefined;
    return {
      ok: true,
      architecture: archs[0] ?? modelType,
      ...(maxPos !== undefined ? { maxPositionEmbeddings: maxPos } : {}),
      totalWeightBytes,
    };
  } catch {
    return { ok: false, totalWeightBytes: 0 };
  }
}

function chooseBestSnapshotDirs(repoRoot: string): string[] {
  const snapshotsRoot = join(repoRoot, "snapshots");
  if (!existsSync(snapshotsRoot)) return [];
  const refsMain = join(repoRoot, "refs", "main");
  const preferredRev = existsSync(refsMain)
    ? (() => {
        try {
          return readFileSync(refsMain, "utf8").trim() || null;
        } catch {
          return null;
        }
      })()
    : null;

  let revNames: string[] = [];
  try {
    revNames = readdirSync(snapshotsRoot).filter((name) => {
      try {
        return statSync(join(snapshotsRoot, name)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }

  revNames.sort((a, b) => {
    if (a === preferredRev) return -1;
    if (b === preferredRev) return 1;
    try {
      return statSync(join(snapshotsRoot, b)).mtimeMs - statSync(join(snapshotsRoot, a)).mtimeMs;
    } catch {
      return 0;
    }
  });
  return revNames.map((rev) => join(snapshotsRoot, rev));
}

function builtInAliasesForCanonicals(
  canonicals: readonly DiscoveredLocalModel[],
  defaults: { kvCacheType: "f16" | "q8_0" | "q4_0"; parallelSlots: number },
): LocalRuntimeAliasConfig[] {
  const out: LocalRuntimeAliasConfig[] = [];
  const byLower = new Map<string, DiscoveredLocalModel>();
  for (const m of canonicals) byLower.set(m.canonicalId.toLowerCase(), m);

  const qwen4 = byLower.get("unsloth/qwen4-35b-a3b-gguf");
  if (qwen4) {
    out.push({
      name: "qwen4",
      target: qwen4.canonicalId,
      loadSettings: {
        contextLength: 65536,
        kvCacheType: defaults.kvCacheType,
        parallelSlots: defaults.parallelSlots,
        useMtp: qwen4.hasMtp,
      },
    });
    out.push({
      name: "qwen4-long",
      target: qwen4.canonicalId,
      loadSettings: {
        contextLength: 131072,
        kvCacheType: defaults.kvCacheType,
        parallelSlots: defaults.parallelSlots,
        useMtp: qwen4.hasMtp,
      },
    });
  }

  const qwen4Unc = byLower.get("atomicchat/qwen4-35b-a3b-uncensored-gguf");
  if (qwen4Unc) {
    out.push({
      name: "qwen4-uncensored",
      target: qwen4Unc.canonicalId,
      loadSettings: {
        contextLength: 65536,
        kvCacheType: defaults.kvCacheType,
        parallelSlots: defaults.parallelSlots,
      },
    });
  }

  const medgemma = byLower.get("unsloth/medgemma-2-26b-a4b-it-gguf");
  if (medgemma) {
    out.push({
      name: "medgemma",
      target: medgemma.canonicalId,
      loadSettings: {
        contextLength: 131072,
        kvCacheType: defaults.kvCacheType,
        parallelSlots: defaults.parallelSlots,
      },
    });
  }

  const cellgemma = byLower.get("google/cellgemma-e4b");
  if (cellgemma) {
    out.push({
      name: "cellgemma",
      target: cellgemma.canonicalId,
      loadSettings: {
        contextLength: 16384,
      },
    });
  }

  return out;
}

/**
 * Scans the shared HuggingFace Hub cache (`~/.cache/huggingface/hub/`) and any configured extra
 * local directories to build a zero-duplication catalog of runnable GGUF (`llama.cpp`) and
 * safetensors (`transformers`) models plus friendly aliases.
 */
export function scanLocalModelCatalog(
  config: LocalRuntimeConfig,
  opts: { canRunLlama: boolean; canRunTransformers: boolean },
): DiscoveredLocalModel[] {
  const canonicals: DiscoveredLocalModel[] = [];
  const seenCanonical = new Set<string>();
  const hfHubDir = resolveHfHubCacheDir(config.hfCacheDir);

  const defaults = {
    kvCacheType: config.defaultKvCacheType,
    parallelSlots: config.defaultParallelSlots,
  };

  if (existsSync(hfHubDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(hfHubDir).sort();
    } catch {
      entries = [];
    }

    for (const dirName of entries) {
      const repoId = parseHfRepoDirName(dirName);
      if (!repoId || seenCanonical.has(repoId)) continue;
      const repoRoot = join(hfHubDir, dirName);
      const snapshotDirs = chooseBestSnapshotDirs(repoRoot);

      let foundForRepo = false;
      for (const snapDir of snapshotDirs) {
        const files = walkFiles(snapDir, 4);
        const ggufGroups = groupPrimaryGgufFiles(files, snapDir);
        if (ggufGroups.length > 0 && opts.canRunLlama) {
          const primary = ggufGroups[0]!;
          const mmprojPath = pickBestMmproj(files);
          const mtpDraftPath = pickBestMtp(files, snapDir);
          const meta = readGgufMetadata(primary.entryFile);
          const inferred = inferCapabilitiesForModel(repoId, meta, false);
          const override = config.modelOverrides[repoId] ?? {};
          const ctxLen = override.contextLength ?? inferred.contextLength;
          const quant = primary.quantization ?? meta?.quantization;
          const hasVision = Boolean(mmprojPath || meta?.hasVisionTag);
          const hasMtp = Boolean(mtpDraftPath);
          const displayName = repoId.includes("/") ? repoId.slice(repoId.indexOf("/") + 1) : repoId;
          const loadSettings: LocalModelLoadSettings = {
            contextLength: ctxLen,
            kvCacheType: override.kvCacheType ?? defaults.kvCacheType,
            parallelSlots: override.parallelSlots ?? defaults.parallelSlots,
            ...(override.gpuIds !== undefined ? { gpuIds: override.gpuIds } : {}),
            ...(override.fitMode ? { fitMode: override.fitMode } : {}),
            ...(override.useMtp !== undefined ? { useMtp: override.useMtp } : hasMtp ? { useMtp: true } : {}),
            ...(override.reasoning ? { reasoning: override.reasoning } : {}),
          };

          canonicals.push({
            id: repoId,
            canonicalId: repoId,
            displayName,
            description: buildDescription({
              quantization: quant,
              contextLength: ctxLen,
              backend: "llama.cpp",
              sizeBytes: primary.totalSizeBytes,
              hasVision,
              hasMtp,
            }),
            backend: "llama.cpp",
            modelPath: primary.entryFile,
            ...(mmprojPath ? { mmprojPath } : {}),
            ...(mtpDraftPath ? { mtpDraftPath } : {}),
            ...(quant ? { quantization: quant } : {}),
            sizeBytes: primary.totalSizeBytes,
            contextLength: ctxLen,
            ...(meta?.contextLength ? { maxContextLength: meta.contextLength } : {}),
            ...(meta?.architecture ? { architecture: meta.architecture } : {}),
            isMoe: meta?.isMoe ?? /\bA\d+B\b/i.test(repoId),
            hasVision,
            hasMtp,
            supportsTools: inferred.supportsTools,
            isConversational: inferred.isConversational,
            supportedReasoningEfforts: inferred.supportedReasoningEfforts,
            defaultReasoningEffort: inferred.defaultReasoningEffort,
            ...(inferred.modelFamily ? { modelFamily: inferred.modelFamily } : {}),
            loadSettings,
            sourceDir: snapDir,
          });
          seenCanonical.add(repoId);
          foundForRepo = true;
          break;
        }

        const sf = isCausalLmSafetensorsSnapshot(snapDir, files);
        if (sf.ok && opts.canRunTransformers) {
          const inferred = inferCapabilitiesForModel(repoId, null, true);
          const override = config.modelOverrides[repoId] ?? {};
          const ctxLen = override.contextLength ?? inferred.contextLength;
          const displayName = repoId.includes("/") ? repoId.slice(repoId.indexOf("/") + 1) : repoId;
          canonicals.push({
            id: repoId,
            canonicalId: repoId,
            displayName,
            description: buildDescription({
              contextLength: ctxLen,
              backend: "transformers",
              sizeBytes: sf.totalWeightBytes,
              hasVision: false,
              hasMtp: false,
            }),
            backend: "transformers",
            modelPath: snapDir,
            sizeBytes: sf.totalWeightBytes,
            contextLength: ctxLen,
            ...(sf.maxPositionEmbeddings ? { maxContextLength: sf.maxPositionEmbeddings } : {}),
            ...(sf.architecture ? { architecture: sf.architecture } : {}),
            isMoe: false,
            hasVision: false,
            hasMtp: false,
            supportsTools: inferred.supportsTools,
            isConversational: inferred.isConversational,
            supportedReasoningEfforts: inferred.supportedReasoningEfforts,
            defaultReasoningEffort: inferred.defaultReasoningEffort,
            ...(inferred.modelFamily ? { modelFamily: inferred.modelFamily } : {}),
            loadSettings: {
              contextLength: ctxLen,
              ...(override.gpuIds !== undefined ? { gpuIds: override.gpuIds } : {}),
            },
            sourceDir: snapDir,
          });
          seenCanonical.add(repoId);
          foundForRepo = true;
          break;
        }
      }
      if (foundForRepo) continue;
    }
  }

  // Scan user-configured extra directories for standalone GGUF files.
  if (opts.canRunLlama) {
    for (const extraDir of config.extraModelDirs) {
      if (!existsSync(extraDir)) continue;
      const files = walkFiles(extraDir, 3);
      const groups = groupPrimaryGgufFiles(files, extraDir);
      for (const group of groups) {
        const stem = basename(group.entryFile)
          .replace(/\.gguf$/i, "")
          .replace(/-\d{5}-of-\d{5}$/i, "");
        if (!stem || seenCanonical.has(stem)) continue;
        const siblingFiles = walkFiles(dirname(group.entryFile), 1);
        const mmprojPath = pickBestMmproj(siblingFiles);
        const mtpDraftPath = pickBestMtp(siblingFiles, dirname(group.entryFile));
        const meta = readGgufMetadata(group.entryFile);
        const inferred = inferCapabilitiesForModel(stem, meta, false);
        const override = config.modelOverrides[stem] ?? {};
        const ctxLen = override.contextLength ?? inferred.contextLength;
        const quant = group.quantization ?? meta?.quantization;
        const hasVision = Boolean(mmprojPath || meta?.hasVisionTag);
        const hasMtp = Boolean(mtpDraftPath);
        canonicals.push({
          id: stem,
          canonicalId: stem,
          displayName: meta?.name ?? stem,
          description: buildDescription({
            quantization: quant,
            contextLength: ctxLen,
            backend: "llama.cpp",
            sizeBytes: group.totalSizeBytes,
            hasVision,
            hasMtp,
          }),
          backend: "llama.cpp",
          modelPath: group.entryFile,
          ...(mmprojPath ? { mmprojPath } : {}),
          ...(mtpDraftPath ? { mtpDraftPath } : {}),
          ...(quant ? { quantization: quant } : {}),
          sizeBytes: group.totalSizeBytes,
          contextLength: ctxLen,
          ...(meta?.contextLength ? { maxContextLength: meta.contextLength } : {}),
          ...(meta?.architecture ? { architecture: meta.architecture } : {}),
          isMoe: meta?.isMoe ?? false,
          hasVision,
          hasMtp,
          supportsTools: inferred.supportsTools,
          isConversational: inferred.isConversational,
          supportedReasoningEfforts: inferred.supportedReasoningEfforts,
          defaultReasoningEffort: inferred.defaultReasoningEffort,
          ...(inferred.modelFamily ? { modelFamily: inferred.modelFamily } : {}),
          loadSettings: {
            contextLength: ctxLen,
            kvCacheType: override.kvCacheType ?? defaults.kvCacheType,
            parallelSlots: override.parallelSlots ?? defaults.parallelSlots,
            ...(override.gpuIds !== undefined ? { gpuIds: override.gpuIds } : {}),
            ...(override.fitMode ? { fitMode: override.fitMode } : {}),
            ...(override.useMtp !== undefined ? { useMtp: override.useMtp } : hasMtp ? { useMtp: true } : {}),
          },
          sourceDir: dirname(group.entryFile),
        });
        seenCanonical.add(stem);
      }
    }
  }

  // Build friendly aliases ahead of canonical repo IDs (user aliases override built-in ones).
  const canonicalMap = new Map<string, DiscoveredLocalModel>();
  for (const m of canonicals) canonicalMap.set(m.canonicalId.toLowerCase(), m);

  const mergedAliases = new Map<string, LocalRuntimeAliasConfig>();
  for (const a of builtInAliasesForCanonicals(canonicals, defaults)) {
    mergedAliases.set(a.name.toLowerCase(), a);
  }
  for (const a of config.aliases) {
    mergedAliases.set(a.name.toLowerCase(), a);
  }

  const aliasModels: DiscoveredLocalModel[] = [];
  const usedIds = new Set<string>(canonicals.map((c) => c.id));
  for (const alias of mergedAliases.values()) {
    const cleanTarget = alias.target.includes(":") ? alias.target.slice(0, alias.target.indexOf(":")) : alias.target;
    const base = canonicalMap.get(cleanTarget.toLowerCase());
    if (!base || usedIds.has(alias.name)) continue;
    usedIds.add(alias.name);
    const mergedSettings: LocalModelLoadSettings = {
      ...base.loadSettings,
      ...(alias.loadSettings ?? {}),
      ...(config.modelOverrides[alias.name] ?? {}),
    };
    const ctxLen = mergedSettings.contextLength ?? base.contextLength;
    const aliasForLabel = base.quantization ? `${base.canonicalId}:${base.quantization}` : base.canonicalId;
    aliasModels.push({
      ...base,
      id: alias.name,
      canonicalId: base.canonicalId,
      aliasFor: aliasForLabel,
      displayName: alias.name,
      contextLength: ctxLen,
      loadSettings: { ...mergedSettings, contextLength: ctxLen },
      description: buildDescription({
        aliasFor: aliasForLabel,
        contextLength: ctxLen,
        backend: base.backend,
        sizeBytes: base.sizeBytes,
        hasVision: base.hasVision,
        hasMtp: base.hasMtp && mergedSettings.useMtp !== false,
      }),
    });
  }

  return [...aliasModels, ...canonicals];
}

export function discoveredModelToFleetDetails(
  m: DiscoveredLocalModel,
  opts?: { ready?: boolean },
): FleetModelDetails {
  return {
    displayName: m.displayName,
    description: m.description,
    contextLength: m.contextLength,
    ...(m.canonicalId ? { canonicalId: m.canonicalId } : {}),
    ...(m.aliasFor ? { aliasFor: m.aliasFor } : {}),
    ready: opts?.ready === true,
    supportsTools: m.supportsTools,
    isConversational: m.isConversational,
    supportedReasoningEfforts: [...m.supportedReasoningEfforts],
    defaultReasoningEffort: m.defaultReasoningEffort,
    hasVision: m.hasVision,
    isMoe: m.isMoe,
    ...(m.loadSettings.parallelSlots !== undefined ? { parallelSlots: m.loadSettings.parallelSlots } : {}),
    ...(m.modelFamily ? { modelFamily: m.modelFamily } : {}),
  };
}
