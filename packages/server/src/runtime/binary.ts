import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import os from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { createGunzip, inflateRawSync } from "node:zlib";

const execFileAsync = promisify(execFile);

export type RuntimeChannel = "stable" | "latest" | "custom";
export type AcceleratorKind = "cuda" | "vulkan" | "metal" | "rocm" | "cpu";

export interface DetectedDeviceInfo {
  id: string;
  description: string;
  totalMiB?: number;
  freeMiB?: number;
}

export interface LlamaBinaryCapabilities {
  kvUnified: boolean;
  kvUnifiedPerSlot: boolean;
  fit: boolean;
  reasoning: boolean;
  flashAttnArg: boolean;
  specDraftModel: boolean;
  apiKeyFile: boolean;
}

export interface ResolvedLlamaBinary {
  available: boolean;
  path: string | null;
  source: "env" | "config" | "channel" | "path" | "local-install" | "none";
  channel: RuntimeChannel;
  version?: string;
  buildNumber?: number;
  commit?: string;
  cudaMajor?: "12" | "13";
  accelerator: AcceleratorKind;
  libraryPaths: string[];
  devices: DetectedDeviceInfo[];
  capabilities?: LlamaBinaryCapabilities;
  error?: string;
}

export interface ResolvedPythonRuntime {
  available: boolean;
  path: string | null;
  source: "env" | "config" | "ancilla-venv" | "system" | "fallback" | "none";
  torchVersion?: string;
  transformersVersion?: string;
  cudaAvailable?: boolean;
  supportsGemma4?: boolean;
  error?: string;
}

export interface RuntimeChannelManifest {
  channel: RuntimeChannel;
  pinnedTag: string;
  repo: string;
  updatedAt?: string;
  installedTag?: string;
  installedSha256?: string;
  binaryPath?: string;
}

export interface RuntimeUpdateCheckResult {
  ok: boolean;
  channel: RuntimeChannel;
  currentVersion?: string;
  currentBuild?: number;
  pinnedTag: string;
  latestTag?: string;
  latestBuild?: number;
  updateAvailable: boolean;
  recommendedAssetName?: string;
  recommendedAssetUrl?: string;
  recommendedAssetSha256?: string;
  releaseUrl?: string;
  platform: string;
  arch: string;
  accelerator: AcceleratorKind;
  error?: string;
}

export interface RuntimeInstallResult {
  ok: boolean;
  channel: RuntimeChannel;
  tag: string;
  assetName: string;
  sha256: string;
  binaryPath: string;
  manifestPath: string;
}

export const PINNED_LLAMA_CPP_REPO = "ggml-org/llama.cpp";
export const PINNED_LLAMA_CPP_TAG = "b13097";

export type RuntimeExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; env?: NodeJS.ProcessEnv; cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: RuntimeExecFn = (file, args, options) => execFileAsync(file, args, options);

const DEFAULT_LLAMA_CAPABILITIES: LlamaBinaryCapabilities = {
  kvUnified: true,
  kvUnifiedPerSlot: false,
  fit: true,
  reasoning: true,
  flashAttnArg: true,
  specDraftModel: true,
  apiKeyFile: true,
};

function isExecutableFile(candidate: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function searchPathForBinary(names: readonly string[]): string | null {
  const rawPath = process.env["PATH"] ?? "";
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const full = join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

/**
 * Inspects only the ELF64 `.dynstr` section table of `libggml-cuda.so` (<256 KiB read)
 * to determine whether the binary is linked against CUDA 13 or CUDA 12, avoiding loading
 * a 250+ MiB shared library into memory.
 */
export function detectNeededCudaMajor(libGgmlCudaPath: string): "13" | "12" | null {
  let fd: number | null = null;
  try {
    fd = openSync(libGgmlCudaPath, "r");
    const hdr = Buffer.alloc(64);
    const hdrRead = readSync(fd, hdr, 0, 64, 0);
    if (hdrRead < 64) return null;

    const scanBuf = (buf: Buffer): "13" | "12" | null => {
      if (buf.includes("libcudart.so.13") || buf.includes("libcublas.so.13")) return "13";
      if (buf.includes("libcudart.so.12") || buf.includes("libcublas.so.12")) return "12";
      return null;
    };

    // ELF64 little-endian: magic 0x7f 'E' 'L' 'F', class=2 (64-bit), data=1 (LE)
    if (hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46 && hdr[4] === 2 && hdr[5] === 1) {
      const eShoff = Number(hdr.readBigUInt64LE(40));
      const eShentsize = hdr.readUInt16LE(58);
      const eShnum = hdr.readUInt16LE(60);
      if (eShoff > 0 && eShentsize >= 64 && eShnum > 0 && eShnum <= 4096) {
        const shTableSize = eShentsize * eShnum;
        if (shTableSize <= 1024 * 1024) {
          const shTable = Buffer.alloc(shTableSize);
          const shRead = readSync(fd, shTable, 0, shTableSize, eShoff);
          if (shRead === shTableSize) {
            for (let i = 0; i < eShnum; i += 1) {
              const base = i * eShentsize;
              const shType = shTable.readUInt32LE(base + 4);
              // SHT_STRTAB === 3 (covers .dynstr and .strtab)
              if (shType !== 3) continue;
              const shOffset = Number(shTable.readBigUInt64LE(base + 24));
              const shSize = Number(shTable.readBigUInt64LE(base + 32));
              if (shSize <= 0 || shSize > 4 * 1024 * 1024 || !Number.isSafeInteger(shOffset)) continue;
              const strBuf = Buffer.alloc(shSize);
              const strRead = readSync(fd, strBuf, 0, shSize, shOffset);
              const hit = scanBuf(strBuf.subarray(0, strRead));
              if (hit) return hit;
            }
            return null;
          }
        }
      }
    }

    // Fallback for non-ELF / stripped section headers: scan only the first 512 KiB.
    const fallback = Buffer.alloc(512 * 1024);
    const n = readSync(fd, fallback, 0, fallback.length, 0);
    return scanBuf(fallback.subarray(0, n));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function addIfContainsLib(dirs: string[], candidate: string, pattern: RegExp): void {
  if (!candidate || dirs.includes(candidate)) return;
  try {
    if (!existsSync(candidate)) return;
    const entries = readdirSync(candidate);
    if (entries.some((e) => pattern.test(e))) {
      dirs.push(candidate);
    }
  } catch {
    /* ignore unreadable directory */
  }
}

function scanVenvSiteNvidiaLibs(venvRoot: string, targetDirs: string[], pattern: RegExp): void {
  const libDir = join(venvRoot, "lib");
  if (!existsSync(libDir)) return;
  try {
    for (const pyDir of readdirSync(libDir)) {
      if (!pyDir.startsWith("python")) continue;
      const nvidiaRoot = join(libDir, pyDir, "site-packages", "nvidia");
      if (!existsSync(nvidiaRoot)) continue;
      for (const pkg of readdirSync(nvidiaRoot)) {
        addIfContainsLib(targetDirs, join(nvidiaRoot, pkg, "lib"), pattern);
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Resolves runtime shared-library directories needed by `llama-server` (including CUDA 12/13
 * runtimes on Linux when `libggml-cuda.so` is dynamically linked against wheel-provided CUDA libs).
 */
export function resolveLibraryPathsForLlama(binPath: string, dataDir?: string): {
  accelerator: AcceleratorKind;
  libraryPaths: string[];
  cudaMajor?: "12" | "13";
} {
  const binDir = dirname(resolve(binPath));
  const paths: string[] = [binDir];
  if (dataDir && dataDir !== ":memory:") {
    const runtimeLib = join(dataDir, "runtime", "lib");
    if (existsSync(runtimeLib)) paths.push(runtimeLib);
  }

  let accelerator: AcceleratorKind = process.platform === "darwin" ? "metal" : "cpu";
  const hasCudaLib =
    existsSync(join(binDir, "libggml-cuda.so")) ||
    existsSync(join(binDir, "ggml-cuda.dll"));
  const hasVulkanLib =
    existsSync(join(binDir, "libggml-vulkan.so")) ||
    existsSync(join(binDir, "ggml-vulkan.dll"));
  const hasHipLib =
    existsSync(join(binDir, "libggml-hip.so")) ||
    existsSync(join(binDir, "ggml-hip.dll"));
  const hasMetalLib =
    existsSync(join(binDir, "libggml-metal.dylib")) ||
    (process.platform === "darwin" && process.arch === "arm64");

  if (hasCudaLib) accelerator = "cuda";
  else if (hasMetalLib) accelerator = "metal";
  else if (hasHipLib) accelerator = "rocm";
  else if (hasVulkanLib) accelerator = "vulkan";

  let cudaMajor: "12" | "13" | undefined;
  if (process.platform === "linux" && hasCudaLib) {
    const cudaSoPath = join(binDir, "libggml-cuda.so");
    const major = detectNeededCudaMajor(cudaSoPath);
    if (major) cudaMajor = major;
    const libPattern = major
      ? new RegExp(`^lib(?:cudart|cublas|cublasLt)\\.so\\.${major}$`)
      : /^lib(?:cudart|cublas|cublasLt)\.so\.\d+$/;

    const home = os.homedir();
    const systemCandidates = [
      process.env["CUDA_HOME"] ? join(process.env["CUDA_HOME"], "lib64") : "",
      process.env["CUDA_PATH"] ? join(process.env["CUDA_PATH"], "lib64") : "",
      major ? `/usr/local/cuda-${major}/lib64` : "",
      "/usr/local/cuda/lib64",
      "/usr/lib/x86_64-linux-gnu",
      "/usr/lib/aarch64-linux-gnu",
    ].filter(Boolean);
    for (const sysDir of systemCandidates) {
      addIfContainsLib(paths, sysDir, libPattern);
    }

    const venvRoots = [
      dataDir && dataDir !== ":memory:" ? join(dataDir, "runtime", "venv") : "",
      join(home, ".local", "share", "ancilla-media", "venv"),
      join(home, ".local", "opt", "cellgemma", ".venv"),
      join(home, ".unsloth", "studio", "unsloth_studio"),
    ].filter(Boolean);
    for (const root of venvRoots) {
      scanVenvSiteNvidiaLibs(root, paths, libPattern);
    }
  }

  return { accelerator, libraryPaths: paths, ...(cudaMajor ? { cudaMajor } : {}) };
}

export function parseCudaVisibleDevicesEnv(
  env: NodeJS.ProcessEnv = process.env,
): { restricted: boolean; disableAll: boolean; numericIndices: number[] | null; tokens: string[] } {
  const raw = env["CUDA_VISIBLE_DEVICES"];
  if (raw === undefined) {
    return { restricted: false, disableAll: false, numericIndices: null, tokens: [] };
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "-1" || /^nodevfiles$/i.test(trimmed)) {
    return { restricted: true, disableAll: true, numericIndices: [], tokens: [] };
  }
  const tokens = trimmed
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return { restricted: true, disableAll: true, numericIndices: [], tokens: [] };
  }
  const allNumeric = tokens.every((t) => /^\d+$/.test(t));
  return {
    restricted: true,
    disableAll: false,
    numericIndices: allNumeric ? tokens.map((t) => Number.parseInt(t, 10)) : null,
    tokens,
  };
}

export function buildRuntimeSpawnEnv(libraryPaths: readonly string[], extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(extraEnv ?? {}) };
  env["CUDA_DEVICE_ORDER"] = "PCI_BUS_ID";
  if (libraryPaths.length > 0) {
    if (process.platform === "linux") {
      const existing = env["LD_LIBRARY_PATH"] ? env["LD_LIBRARY_PATH"].split(":").filter(Boolean) : [];
      const merged = [...new Set([...libraryPaths, ...existing])];
      env["LD_LIBRARY_PATH"] = merged.join(":");
    } else if (process.platform === "darwin") {
      const existing = env["DYLD_LIBRARY_PATH"] ? env["DYLD_LIBRARY_PATH"].split(":").filter(Boolean) : [];
      const merged = [...new Set([...libraryPaths, ...existing])];
      env["DYLD_LIBRARY_PATH"] = merged.join(":");
    } else if (process.platform === "win32") {
      const existing = env["PATH"] ? env["PATH"].split(";").filter(Boolean) : [];
      const merged = [...new Set([...libraryPaths, ...existing])];
      env["PATH"] = merged.join(";");
    }
  }
  return env;
}

export function parseLlamaVersionOutput(raw: string): { version?: string; buildNumber?: number; commit?: string } {
  const versionMatch = /version:\s*([^\r\n]+)/i.exec(raw);
  const buildMatch = /\bbuild\s+(\d+)\b/i.exec(raw) ?? /\bb(\d{3,6})\b/.exec(raw);
  const commitMatch = /\bcommit\s+([0-9a-f]{6,40})\b/i.exec(raw) ?? /\(([0-9a-f]{7,12})\)/i.exec(raw);
  return {
    ...(versionMatch?.[1] ? { version: versionMatch[1].trim() } : {}),
    ...(buildMatch?.[1] ? { buildNumber: Number.parseInt(buildMatch[1], 10) } : {}),
    ...(commitMatch?.[1] ? { commit: commitMatch[1] } : {}),
  };
}

export function parseLlamaListDevicesOutput(raw: string): DetectedDeviceInfo[] {
  const devices: DetectedDeviceInfo[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^([A-Za-z][A-Za-z0-9_-]*\d*)\s*:\s*(.+)$/.exec(line);
    if (!match) continue;
    const id = match[1]!.trim();
    if (/^available$/i.test(id) || /^devices?$/i.test(id)) continue;
    const description = match[2]!.trim();
    const memMatch = /\((\d+)\s*MiB,\s*(\d+)\s*MiB\s*free\)/i.exec(description);
    devices.push({
      id,
      description,
      ...(memMatch?.[1] ? { totalMiB: Number.parseInt(memMatch[1], 10) } : {}),
      ...(memMatch?.[2] ? { freeMiB: Number.parseInt(memMatch[2], 10) } : {}),
    });
  }
  return devices;
}

export function parseLlamaHelpCapabilities(raw: string): LlamaBinaryCapabilities {
  if (!raw || raw.trim().length < 40) {
    return { ...DEFAULT_LLAMA_CAPABILITIES };
  }
  return {
    kvUnified: /--kv-unified\b/.test(raw),
    kvUnifiedPerSlot: /--kv-unified-per-slot\b/.test(raw),
    fit: /--fit\b/.test(raw),
    reasoning: /--reasoning\b/.test(raw),
    flashAttnArg: /--flash-attn\s+\[?on\|off/i.test(raw),
    specDraftModel: /--spec-draft-model\b/.test(raw),
    apiKeyFile: /--api-key-file\b/.test(raw),
  };
}

export function readChannelManifest(dataDir: string, channel: RuntimeChannel): RuntimeChannelManifest | null {
  if (!dataDir || dataDir === ":memory:") return null;
  const manifestPath = join(dataDir, "runtime", "channels", channel, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<RuntimeChannelManifest>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      channel,
      pinnedTag: typeof parsed.pinnedTag === "string" ? parsed.pinnedTag : PINNED_LLAMA_CPP_TAG,
      repo: typeof parsed.repo === "string" ? parsed.repo : PINNED_LLAMA_CPP_REPO,
      ...(typeof parsed.updatedAt === "string" ? { updatedAt: parsed.updatedAt } : {}),
      ...(typeof parsed.installedTag === "string" ? { installedTag: parsed.installedTag } : {}),
      ...(typeof parsed.installedSha256 === "string" ? { installedSha256: parsed.installedSha256 } : {}),
      ...(typeof parsed.binaryPath === "string" ? { binaryPath: parsed.binaryPath } : {}),
    };
  } catch {
    return null;
  }
}

export async function discoverLlamaServerBinary(opts: {
  dataDir?: string;
  configuredPath?: string | null;
  channel?: RuntimeChannel;
  exec?: RuntimeExecFn;
} = {}): Promise<ResolvedLlamaBinary> {
  const exec = opts.exec ?? defaultExec;
  const channel: RuntimeChannel = opts.channel ?? "stable";
  const exeName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const home = os.homedir();

  const candidates: Array<{ path: string; source: ResolvedLlamaBinary["source"] }> = [];
  const envBin = process.env["ANCILLA_LLAMA_SERVER_BIN"]?.trim();
  if (envBin) candidates.push({ path: envBin, source: "env" });
  if (opts.configuredPath?.trim()) candidates.push({ path: opts.configuredPath.trim(), source: "config" });

  if (opts.dataDir && opts.dataDir !== ":memory:") {
    const manifest = readChannelManifest(opts.dataDir, channel);
    if (manifest?.binaryPath) {
      candidates.push({ path: manifest.binaryPath, source: "channel" });
    }
    candidates.push({ path: join(opts.dataDir, "runtime", "channels", channel, exeName), source: "channel" });
    candidates.push({ path: join(opts.dataDir, "runtime", "bin", exeName), source: "channel" });
  }

  const fromPath = searchPathForBinary([exeName]);
  if (fromPath) candidates.push({ path: fromPath, source: "path" });

  const localInstalls =
    process.platform === "win32"
      ? [
          join(process.env["LOCALAPPDATA"] ?? join(home, "AppData", "Local"), "llama.cpp", exeName),
          join(home, ".unsloth", "llama.cpp", "build", "bin", "Release", exeName),
          join(home, ".unsloth", "llama.cpp", "build", "bin", exeName),
        ]
      : [
          join(home, ".local", "bin", exeName),
          join(home, ".unsloth", "llama.cpp", "build", "bin", exeName),
          join(home, ".unsloth", "llama.cpp", exeName),
          "/usr/local/bin/llama-server",
          "/opt/homebrew/bin/llama-server",
        ];
  for (const p of localInstalls) {
    candidates.push({ path: p, source: "local-install" });
  }

  const seen = new Set<string>();
  const executableCandidates: Array<{ path: string; source: ResolvedLlamaBinary["source"] }> = [];
  for (const cand of candidates) {
    const resolvedPath = resolve(cand.path);
    if (seen.has(resolvedPath)) continue;
    seen.add(resolvedPath);
    if (isExecutableFile(cand.path)) {
      executableCandidates.push(cand);
    }
  }

  if (executableCandidates.length === 0) {
    return {
      available: false,
      path: null,
      source: "none",
      channel,
      accelerator: process.platform === "darwin" ? "metal" : "cpu",
      libraryPaths: [],
      devices: [],
      error: "No llama-server executable found. Install a llama.cpp runtime channel or set a custom binary path.",
    };
  }

  let lastBrokenError: string | undefined;
  let lastBrokenPath: string | null = null;
  let lastBrokenSource: ResolvedLlamaBinary["source"] = "none";

  for (const selected of executableCandidates) {
    const { accelerator, libraryPaths, cudaMajor } = resolveLibraryPathsForLlama(selected.path, opts.dataDir);
    const spawnEnv = buildRuntimeSpawnEnv(libraryPaths);

    let verErr: string | undefined;
    const [verRes, devRes, helpRes] = await Promise.all([
      exec(selected.path, ["--version"], { timeout: 5000, windowsHide: true, env: spawnEnv }).catch((err) => {
        verErr = err instanceof Error ? err.message : String(err);
        return null;
      }),
      exec(selected.path, ["--list-devices"], { timeout: 5000, windowsHide: true, env: spawnEnv }).catch(() => null),
      exec(selected.path, ["--help"], { timeout: 5000, windowsHide: true, env: spawnEnv }).catch(() => null),
    ]);

    if (!verRes) {
      lastBrokenError = verErr ?? `Failed to execute ${selected.path} --version`;
      lastBrokenPath = selected.path;
      lastBrokenSource = selected.source;
      // If an explicit env/config binary is broken, don't silently mask it with a different binary.
      if (selected.source === "env" || selected.source === "config") {
        break;
      }
      continue;
    }

    const versionInfo = parseLlamaVersionOutput(`${verRes.stdout}\n${verRes.stderr}`);
    const devices = devRes ? parseLlamaListDevicesOutput(`${devRes.stdout}\n${devRes.stderr}`) : [];
    const capabilities = helpRes
      ? parseLlamaHelpCapabilities(`${helpRes.stdout}\n${helpRes.stderr}`)
      : { ...DEFAULT_LLAMA_CAPABILITIES };

    let effectiveAccelerator = accelerator;
    if (devices.some((d) => /^cuda/i.test(d.id))) effectiveAccelerator = "cuda";
    else if (devices.some((d) => /^metal/i.test(d.id))) effectiveAccelerator = "metal";
    else if (devices.some((d) => /^rocm|hip/i.test(d.id))) effectiveAccelerator = "rocm";
    else if (devices.some((d) => /^vulkan/i.test(d.id))) effectiveAccelerator = "vulkan";

    return {
      available: true,
      path: selected.path,
      source: selected.source,
      channel,
      ...versionInfo,
      ...(cudaMajor ? { cudaMajor } : {}),
      accelerator: effectiveAccelerator,
      libraryPaths,
      devices,
      capabilities,
    };
  }

  return {
    available: false,
    path: lastBrokenPath,
    source: lastBrokenSource,
    channel,
    accelerator: process.platform === "darwin" ? "metal" : "cpu",
    libraryPaths: [],
    devices: [],
    error: lastBrokenError ?? "llama-server binary failed to execute.",
  };
}

function compareSemverLoose(a?: string, b?: string): number {
  const parse = (s?: string) =>
    (s ?? "")
      .split(".")
      .slice(0, 3)
      .map((part) => Number.parseInt(part.replace(/[^\d].*$/, ""), 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/**
 * Discovers a local Python environment capable of running safetensors causal-LM models
 * (such as `google/cellgemma-e4b`) via PyTorch + Transformers, completely independent of Unsloth Studio.
 */
export async function discoverPythonTransformersRuntime(opts: {
  dataDir?: string;
  configuredPath?: string | null;
  exec?: RuntimeExecFn;
} = {}): Promise<ResolvedPythonRuntime> {
  const exec = opts.exec ?? defaultExec;
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const venvPy = (root: string): string => (isWin ? join(root, "Scripts", "python.exe") : join(root, "bin", "python"));

  const candidates: Array<{ path: string; source: ResolvedPythonRuntime["source"] }> = [];
  const envPy = process.env["ANCILLA_PYTHON_BIN"]?.trim();
  if (envPy) candidates.push({ path: envPy, source: "env" });
  if (opts.configuredPath?.trim()) candidates.push({ path: opts.configuredPath.trim(), source: "config" });

  if (opts.dataDir && opts.dataDir !== ":memory:") {
    candidates.push({ path: venvPy(join(opts.dataDir, "runtime", "venv")), source: "ancilla-venv" });
  }
  candidates.push({ path: venvPy(join(home, ".local", "opt", "cellgemma", ".venv")), source: "ancilla-venv" });
  candidates.push({ path: venvPy(join(home, ".local", "share", "ancilla-media", "venv")), source: "ancilla-venv" });

  const sysPy = searchPathForBinary(isWin ? ["python.exe", "python3.exe"] : ["python3", "python"]);
  if (sysPy) candidates.push({ path: sysPy, source: "system" });

  // Last-resort fallback: reuse an existing Python environment if no dedicated venv has torch+transformers.
  candidates.push({ path: venvPy(join(home, ".unsloth", "studio", "unsloth_studio")), source: "fallback" });

  const seen = new Set<string>();
  const probeScript =
    "import json, torch, transformers; " +
    "print(json.dumps({'torch': torch.__version__, 'transformers': transformers.__version__, " +
    "'cuda': bool(torch.cuda.is_available()), 'gemma4': hasattr(transformers, 'Gemma4ForCausalLM')}))";

  let lastError: string | undefined;
  let bestCandidate: { runtime: ResolvedPythonRuntime; score: number } | null = null;

  for (const cand of candidates) {
    const resolved = resolve(cand.path);
    if (seen.has(resolved) || !isExecutableFile(resolved)) continue;
    seen.add(resolved);
    try {
      const { stdout } = await exec(resolved, ["-c", probeScript], {
        timeout: 15_000,
        windowsHide: true,
        env: { ...process.env, CUDA_DEVICE_ORDER: "PCI_BUS_ID" },
      });
      const lastLine = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .pop();
      if (!lastLine) continue;
      const parsed = JSON.parse(lastLine) as {
        torch?: string;
        transformers?: string;
        cuda?: boolean;
        gemma4?: boolean;
      };
      if (parsed.torch && parsed.transformers) {
        const runtime: ResolvedPythonRuntime = {
          available: true,
          path: resolved,
          source: cand.source,
          torchVersion: parsed.torch,
          transformersVersion: parsed.transformers,
          cudaAvailable: parsed.cuda === true,
          supportsGemma4: parsed.gemma4 === true,
        };
        // Explicit env/config override wins immediately once verified.
        if (cand.source === "env" || cand.source === "config") {
          return runtime;
        }
        const score =
          (runtime.cudaAvailable ? 4 : 0) +
          (runtime.supportsGemma4 ? 4 : 0) +
          (cand.source === "ancilla-venv" ? 2 : cand.source === "system" ? 1 : 0);
        if (
          !bestCandidate ||
          score > bestCandidate.score ||
          (score === bestCandidate.score && compareSemverLoose(runtime.transformersVersion, bestCandidate.runtime.transformersVersion) > 0)
        ) {
          bestCandidate = { runtime, score };
        }
        // Short-circuit once we find a top-tier dedicated venv with CUDA + Gemma4 support.
        if (score >= 10) {
          return runtime;
        }
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (bestCandidate) {
    return bestCandidate.runtime;
  }

  return {
    available: false,
    path: null,
    source: "none",
    ...(lastError ? { error: lastError } : { error: "No Python environment with torch and transformers found." }),
  };
}

interface RawReleaseAsset {
  name?: string;
  browser_download_url?: string;
  digest?: string;
}

export function selectReleaseAsset(
  assets: readonly RawReleaseAsset[],
  platform: string,
  arch: string,
  accelerator: AcceleratorKind,
  cudaMajor?: "12" | "13",
): { name: string; url: string; sha256?: string } | null {
  // Strictly select llama.cpp binary bundles (`llama-*-bin-*`) and exclude CUDA runtime-only
  // bundles (`cudart-llama-*`), UI tarballs, and xcframeworks.
  const valid = assets.filter(
    (a): a is { name: string; browser_download_url: string; digest?: string } =>
      typeof a.name === "string" &&
      typeof a.browser_download_url === "string" &&
      /^llama-.*-bin-/i.test(a.name) &&
      !/^cudart-/i.test(a.name) &&
      /\.(?:zip|tar\.gz|tgz)$/i.test(a.name),
  );
  const patterns: RegExp[] = [];
  if (platform === "win32") {
    const winArch = arch === "arm64" ? "arm64" : "x64";
    if (accelerator === "cuda") {
      if (cudaMajor === "13") patterns.push(new RegExp(`win-cuda-13.*${winArch}`, "i"));
      else if (cudaMajor === "12") patterns.push(new RegExp(`win-cuda-12.*${winArch}`, "i"));
      patterns.push(new RegExp(`win-cuda.*${winArch}`, "i"), new RegExp(`win-vulkan-${winArch}`, "i"));
    } else if (accelerator === "vulkan") {
      patterns.push(new RegExp(`win-vulkan-${winArch}`, "i"));
    } else if (accelerator === "rocm") {
      patterns.push(new RegExp(`win-rocm.*${winArch}`, "i"), new RegExp(`win-vulkan-${winArch}`, "i"));
    }
    patterns.push(new RegExp(`win-cpu-${winArch}`, "i"));
  } else if (platform === "darwin") {
    if (arch === "arm64") patterns.push(/macos-arm64/i);
    else patterns.push(/macos-x64/i);
  } else {
    const linArch = arch === "arm64" ? "arm64" : "x64";
    if (accelerator === "cuda") {
      if (cudaMajor === "13") patterns.push(new RegExp(`(?:ubuntu|linux).*cuda-13.*${linArch}`, "i"));
      else if (cudaMajor === "12") patterns.push(new RegExp(`(?:ubuntu|linux).*cuda-12.*${linArch}`, "i"));
      patterns.push(
        new RegExp(`(?:ubuntu|linux).*cuda.*${linArch}`, "i"),
        new RegExp(`(?:ubuntu|linux)-vulkan-${linArch}`, "i"),
      );
    } else if (accelerator === "vulkan") {
      patterns.push(new RegExp(`(?:ubuntu|linux).*vulkan.*${linArch}`, "i"));
    } else if (accelerator === "rocm") {
      patterns.push(new RegExp(`(?:ubuntu|linux).*rocm.*${linArch}`, "i"));
    }
    patterns.push(new RegExp(`(?:ubuntu|linux)-${linArch}\\.(?:tar\\.gz|tgz|zip)$`, "i"));
  }
  for (const re of patterns) {
    const hit = valid.find((a) => re.test(a.name));
    if (hit) {
      const shaMatch = typeof hit.digest === "string" ? /^sha256:([0-9a-f]{64})$/i.exec(hit.digest.trim()) : null;
      return {
        name: hit.name,
        url: hit.browser_download_url,
        ...(shaMatch?.[1] ? { sha256: shaMatch[1].toLowerCase() } : {}),
      };
    }
  }
  return null;
}

export const ALLOWED_RUNTIME_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.github.com",
]);

const MAX_ARCHIVE_ENTRIES = 20_000;
const MAX_TAR_META_BYTES = 64 * 1024;
const MAX_ZIP_CD_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_SYMLINK_BYTES = 4096;

/**
 * Validates that a runtime release or archive download URL uses HTTPS without embedded
 * credentials and points strictly to an official GitHub release host.
 */
export function assertAllowedRuntimeDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid runtime archive download URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Runtime archive downloads require HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Runtime archive download URL must not contain embedded credentials.");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error(`Runtime archive download URL uses non-standard port "${parsed.port}".`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_RUNTIME_DOWNLOAD_HOSTS.has(host)) {
    throw new Error(`Untrusted runtime download host "${host}". Only official GitHub release hosts are allowed.`);
  }
  return parsed;
}

function fetchHttpsJson(url: string, timeoutMs = 8000): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    try {
      assertAllowedRuntimeDownloadUrl(url);
    } catch (err) {
      rejectPromise(err);
      return;
    }
    const req = https.get(
      url,
      {
        timeout: timeoutMs,
        headers: {
          "user-agent": "Ancilla/1.0 (+https://github.com/aleff-ferreira/ancilla)",
          accept: "application/vnd.github+json",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 0) !== 200) {
            rejectPromise(new Error(`GitHub API HTTP ${res.statusCode ?? 0}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolvePromise(JSON.parse(text));
          } catch (err) {
            rejectPromise(err);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Release check timed out."));
    });
    req.on("error", rejectPromise);
  });
}

function pickBinaryReleaseRecord(raw: unknown): Record<string, unknown> | null {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const tag = typeof rec["tag_name"] === "string" ? rec["tag_name"].trim() : "";
      const assets = Array.isArray(rec["assets"]) ? (rec["assets"] as RawReleaseAsset[]) : [];
      if (/^b\d+$/i.test(tag) && assets.some((a) => typeof a.name === "string" && /^llama-.*-bin-/i.test(a.name))) {
        return rec;
      }
    }
    const first = raw.find((item) => item && typeof item === "object") as Record<string, unknown> | undefined;
    return first ?? null;
  }
  if (raw && typeof raw === "object") {
    return raw as Record<string, unknown>;
  }
  return null;
}

export async function checkLlamaRuntimeUpdates(opts: {
  binary: ResolvedLlamaBinary;
  channel?: RuntimeChannel;
  pinnedTag?: string;
  fetchReleaseJson?: (url: string) => Promise<unknown>;
}): Promise<RuntimeUpdateCheckResult> {
  const channel = opts.channel ?? opts.binary.channel;
  const pinnedTag = opts.pinnedTag ?? PINNED_LLAMA_CPP_TAG;
  // ggml-org/llama.cpp publishes bNNNN binary builds as prereleases; `/releases/latest` only
  // carries tag metadata without binary tarballs/zips.
  const endpoint =
    channel === "stable"
      ? `https://api.github.com/repos/${PINNED_LLAMA_CPP_REPO}/releases/tags/${encodeURIComponent(pinnedTag)}`
      : `https://api.github.com/repos/${PINNED_LLAMA_CPP_REPO}/releases?per_page=10`;

  try {
    const raw = await (opts.fetchReleaseJson ? opts.fetchReleaseJson(endpoint) : fetchHttpsJson(endpoint));
    const json = pickBinaryReleaseRecord(raw);
    if (!json) {
      throw new Error("No llama.cpp release with binary assets was found.");
    }
    const latestTag = typeof json["tag_name"] === "string" ? json["tag_name"].trim() : undefined;
    const latestBuildMatch = latestTag ? /^b(\d+)$/i.exec(latestTag) : null;
    const latestBuild = latestBuildMatch?.[1] ? Number.parseInt(latestBuildMatch[1], 10) : undefined;
    const releaseUrl = typeof json["html_url"] === "string" ? json["html_url"] : undefined;
    const assets = Array.isArray(json["assets"]) ? (json["assets"] as RawReleaseAsset[]) : [];
    const chosen = selectReleaseAsset(assets, process.platform, process.arch, opts.binary.accelerator, opts.binary.cudaMajor);
    const updateAvailable =
      !opts.binary.available ||
      (latestBuild !== undefined &&
        (opts.binary.buildNumber === undefined || latestBuild > opts.binary.buildNumber));
    return {
      ok: true,
      channel,
      ...(opts.binary.version ? { currentVersion: opts.binary.version } : {}),
      ...(opts.binary.buildNumber !== undefined ? { currentBuild: opts.binary.buildNumber } : {}),
      pinnedTag,
      ...(latestTag ? { latestTag } : {}),
      ...(latestBuild !== undefined ? { latestBuild } : {}),
      updateAvailable,
      ...(chosen ? { recommendedAssetName: chosen.name, recommendedAssetUrl: chosen.url } : {}),
      ...(chosen?.sha256 ? { recommendedAssetSha256: chosen.sha256 } : {}),
      ...(releaseUrl ? { releaseUrl } : {}),
      platform: process.platform,
      arch: process.arch,
      accelerator: opts.binary.accelerator,
    };
  } catch (err) {
    return {
      ok: false,
      channel,
      ...(opts.binary.version ? { currentVersion: opts.binary.version } : {}),
      ...(opts.binary.buildNumber !== undefined ? { currentBuild: opts.binary.buildNumber } : {}),
      pinnedTag,
      updateAvailable: false,
      platform: process.platform,
      arch: process.arch,
      accelerator: opts.binary.accelerator,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function downloadHttpsToFile(
  url: string,
  destPath: string,
  redirectsLeft = 5,
  timeoutMs = 180_000,
  httpsGet: typeof https.get = https.get,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let validatedUrl: URL;
    try {
      validatedUrl = assertAllowedRuntimeDownloadUrl(url);
    } catch (err) {
      rejectPromise(err);
      return;
    }
    const req = httpsGet(
      validatedUrl.toString(),
      {
        timeout: timeoutMs,
        headers: {
          "user-agent": "Ancilla/1.0 (+https://github.com/aleff-ferreira/ancilla)",
          accept: "application/octet-stream",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            rejectPromise(new Error("Too many redirects while downloading runtime archive."));
            return;
          }
          let nextUrl: string;
          try {
            nextUrl = assertAllowedRuntimeDownloadUrl(new URL(res.headers.location, validatedUrl).toString()).toString();
          } catch (err) {
            rejectPromise(err);
            return;
          }
          downloadHttpsToFile(nextUrl, destPath, redirectsLeft - 1, timeoutMs, httpsGet).then(resolvePromise, rejectPromise);
          return;
        }
        if (status !== 200) {
          res.resume();
          rejectPromise(new Error(`Runtime archive download failed with HTTP ${status}.`));
          return;
        }
        const hash = createHash("sha256");
        const out = createWriteStream(destPath, { mode: 0o600 });
        let settled = false;
        let resEnded = false;
        const failDownload = (err: Error) => {
          if (settled) return;
          settled = true;
          res.destroy();
          out.destroy();
          rmSync(destPath, { force: true });
          rejectPromise(err);
        };
        res.on("data", (chunk: Buffer) => {
          hash.update(chunk);
        });
        res.on("end", () => {
          resEnded = true;
        });
        res.on("aborted", () => {
          failDownload(new Error("Runtime archive download aborted before completion."));
        });
        res.on("close", () => {
          if (!settled && (!resEnded || (typeof res.complete === "boolean" && !res.complete))) {
            failDownload(new Error("Runtime archive download truncated before completion."));
          }
        });
        res.pipe(out);
        out.on("finish", () => {
          if (settled) return;
          if (!resEnded || (typeof res.complete === "boolean" && !res.complete)) {
            failDownload(new Error("Runtime archive download truncated before completion."));
            return;
          }
          settled = true;
          out.close(() => resolvePromise(hash.digest("hex")));
        });
        out.on("error", (err) => {
          failDownload(err instanceof Error ? err : new Error(String(err)));
        });
        res.on("error", (err) => {
          failDownload(err instanceof Error ? err : new Error(String(err)));
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("Runtime archive download timed out.")));
    req.on("error", rejectPromise);
  });
}

/**
 * Validates that an archive entry path is strictly relative, free of control characters,
 * Windows drive prefixes, or `..` traversal segments.
 */
export function assertSafeArchiveEntryPath(rawPath: string, opts: { allowRootDir?: boolean } = {}): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error("Archive contains an empty entry path.");
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error(`Archive entry path contains control characters: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Archive entry path must be relative: ${rawPath}`);
  }
  const rawSegments = rawPath.replace(/\\/g, "/").split("/");
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "..") {
      throw new Error(`Archive entry path contains parent directory traversal: ${rawPath}`);
    }
    if (seg === "" || seg === ".") {
      continue;
    }
    if (/^[A-Za-z]:/.test(seg)) {
      throw new Error(`Archive entry path contains a drive prefix: ${rawPath}`);
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    if (opts.allowRootDir) return "";
    throw new Error(`Archive entry path resolves to archive root: ${rawPath}`);
  }
  return cleanSegments.join("/");
}

/**
 * Validates that a symlink or hardlink target inside an archive cannot escape `extractDir`
 * (forbids absolute paths, Windows drive prefixes, control characters, and `..` segments).
 */
export function assertSafeArchiveLinkTarget(entryPath: string, linkTarget: string, kind: "symlink" | "hardlink"): void {
  if (typeof linkTarget !== "string" || linkTarget.trim().length === 0) {
    throw new Error(`Archive ${kind} "${entryPath}" has an empty target.`);
  }
  if (/[\x00-\x1f\x7f]/.test(linkTarget)) {
    throw new Error(`Archive ${kind} "${entryPath}" target contains control characters.`);
  }
  if (linkTarget.startsWith("/") || linkTarget.startsWith("\\") || /^[A-Za-z]:/.test(linkTarget)) {
    throw new Error(`Archive ${kind} "${entryPath}" points to an absolute path: ${linkTarget}`);
  }
  for (const seg of linkTarget.replace(/\\/g, "/").split("/")) {
    if (seg === "..") {
      throw new Error(`Archive ${kind} "${entryPath}" contains parent directory traversal: ${linkTarget}`);
    }
    if (/^[A-Za-z]:/.test(seg)) {
      throw new Error(`Archive ${kind} "${entryPath}" contains a drive prefix: ${linkTarget}`);
    }
  }
}

function assertNotTraversingSymlink(normalizedPath: string, seenSymlinksLower: ReadonlySet<string>): void {
  if (!normalizedPath) return;
  const parts = normalizedPath.split("/");
  let prefix = "";
  for (let i = 0; i < parts.length; i += 1) {
    prefix = i === 0 ? parts[i]! : `${prefix}/${parts[i]!}`;
    if (seenSymlinksLower.has(prefix.toLowerCase())) {
      throw new Error(`Archive entry "${normalizedPath}" writes through or overwrites symlink "${prefix}".`);
    }
  }
}

function verifyTarHeaderChecksum(buf: Buffer): void {
  const raw = buf.subarray(148, 156).toString("ascii").replace(/\0.*$/, "").trim();
  if (!raw || !/^[0-7]+$/.test(raw)) {
    throw new Error("Invalid tar header checksum.");
  }
  const expected = Number.parseInt(raw, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const b = i >= 148 && i < 156 ? 0x20 : buf[i]!;
    unsignedSum += b;
    signedSum += b >= 128 ? b - 256 : b;
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new Error(`Invalid tar header checksum (expected ${expected}, computed ${unsignedSum}).`);
  }
}

function readTarCString(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString("utf8");
}

function parseTarSize(field: Buffer): number {
  if (field.length === 0) return 0;
  if ((field[0]! & 0x80) !== 0) {
    let val = BigInt(field[0]! & 0x7f);
    for (let i = 1; i < field.length; i += 1) {
      val = (val << 8n) | BigInt(field[i]!);
    }
    const num = Number(val);
    if (!Number.isSafeInteger(num) || num < 0) {
      throw new Error("Invalid binary size in tar header.");
    }
    return num;
  }
  const raw = field.toString("ascii").replace(/\0.*$/, "").trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid octal size "${raw}" in tar header.`);
  }
  const num = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error("Tar entry size exceeds safe integer range.");
  }
  return num;
}

function parsePaxRecords(buf: Buffer): { path?: string; linkpath?: string; size?: number } {
  const out: { path?: string; linkpath?: string; size?: number } = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp <= pos) {
      throw new Error("Malformed PAX extended header record (missing length delimiter).");
    }
    const lenStr = buf.subarray(pos, sp).toString("ascii");
    if (!/^\d+$/.test(lenStr)) {
      throw new Error("Malformed PAX extended header record (non-numeric length).");
    }
    const len = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(len) || len <= sp - pos + 1 || pos + len > buf.length) {
      throw new Error("Malformed PAX extended header record (length out of bounds).");
    }
    if (buf[pos + len - 1] !== 0x0a) {
      throw new Error("Malformed PAX extended header record (missing newline terminator).");
    }
    const trimmed = buf.subarray(sp + 1, pos + len - 1);
    const eq = trimmed.indexOf(0x3d);
    if (eq <= 0) {
      throw new Error("Malformed PAX extended header record (missing key=value separator).");
    }
    const key = trimmed.subarray(0, eq).toString("utf8");
    const val = trimmed.subarray(eq + 1).toString("utf8");
    if (key.startsWith("GNU.sparse.")) {
      throw new Error(`Unsupported PAX sparse tar attribute: ${key}`);
    }
    if (key === "path") out.path = val;
    else if (key === "linkpath") out.linkpath = val;
    else if (key === "size") {
      if (!/^\d+$/.test(val)) {
        throw new Error(`Invalid PAX size attribute: ${val}`);
      }
      const n = Number(val);
      if (!Number.isSafeInteger(n) || n < 0) {
        throw new Error(`PAX size attribute exceeds safe integer range: ${val}`);
      }
      out.size = n;
    }
    pos += len;
  }
  return out;
}

const ALLOWED_TAR_TYPEFLAGS = new Set(["0", "1", "2", "5", "L", "K", "x", "g"]);

/**
 * Streams a `.tar.gz`/`.tgz` archive through `gunzip` and validates every header entry,
 * symlink, and hardlink before any extraction command runs.
 */
export function validateTarGzArchive(archivePath: string): Promise<string[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const entries: string[] = [];
    const seenSymlinksLower = new Set<string>();
    const seenParentDirsLower = new Set<string>();
    const headerBuf = Buffer.alloc(512);
    let headerPos = 0;
    let state: "header" | "meta" | "skip" | "done" = "header";
    let skipRemaining = 0;
    let metaKind: "L" | "K" | "x" | "g" = "L";
    let metaBuf = Buffer.alloc(0);
    let metaPos = 0;
    let metaPad = 0;
    let zeroBlocks = 0;
    let pendingLongName: string | undefined;
    let pendingLongLink: string | undefined;
    let pendingPax: { path?: string; linkpath?: string; size?: number } = {};
    let globalPax: { path?: string; linkpath?: string } = {};
    let settled = false;

    const src = createReadStream(archivePath);
    const gunzip = createGunzip();
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      src.destroy();
      gunzip.destroy();
      rejectPromise(err);
    };

    const recordParentDirs = (normalizedPath: string) => {
      const parts = normalizedPath.split("/");
      let prefix = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        prefix = i === 0 ? parts[i]! : `${prefix}/${parts[i]!}`;
        seenParentDirsLower.add(prefix.toLowerCase());
      }
    };

    const processHeader = () => {
      let allZero = true;
      for (let i = 0; i < 512; i += 1) {
        if (headerBuf[i] !== 0) {
          allZero = false;
          break;
        }
      }
      if (allZero) {
        zeroBlocks += 1;
        if (zeroBlocks >= 2) {
          state = "done";
        }
        return;
      }
      zeroBlocks = 0;

      verifyTarHeaderChecksum(headerBuf);

      const rawTypeByte = headerBuf[156]!;
      const typeflag = rawTypeByte === 0 ? "0" : String.fromCharCode(rawTypeByte);
      if (!ALLOWED_TAR_TYPEFLAGS.has(typeflag)) {
        throw new Error(`Archive contains forbidden or unsupported tar entry type (${typeflag}).`);
      }

      const rawSize = parseTarSize(headerBuf.subarray(124, 136));
      const paddedRaw = Math.ceil(rawSize / 512) * 512;

      if (typeflag === "L" || typeflag === "K" || typeflag === "x" || typeflag === "g") {
        if (rawSize > MAX_TAR_META_BYTES) {
          throw new Error(`Tar metadata header (${typeflag}) exceeds ${MAX_TAR_META_BYTES} bytes.`);
        }
        metaKind = typeflag;
        metaBuf = Buffer.alloc(rawSize);
        metaPos = 0;
        metaPad = paddedRaw - rawSize;
        if (rawSize > 0) {
          state = "meta";
        } else if (metaPad > 0) {
          skipRemaining = metaPad;
          state = "skip";
        }
        return;
      }

      if (entries.length >= MAX_ARCHIVE_ENTRIES) {
        throw new Error(`Archive exceeds maximum allowed entry count (${MAX_ARCHIVE_ENTRIES}).`);
      }

      const rawName = readTarCString(headerBuf, 0, 100);
      const rawLink = readTarCString(headerBuf, 157, 257);
      const magic = headerBuf.subarray(257, 262).toString("ascii");
      const rawPrefix = magic === "ustar" ? readTarCString(headerBuf, 345, 500) : "";

      const fullName =
        pendingPax.path ??
        pendingLongName ??
        globalPax.path ??
        (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
      const fullLink = pendingPax.linkpath ?? pendingLongLink ?? globalPax.linkpath ?? rawLink;
      const effectiveSize = pendingPax.size ?? rawSize;
      const effectivePadded = Math.ceil(effectiveSize / 512) * 512;

      pendingLongName = undefined;
      pendingLongLink = undefined;
      pendingPax = {};

      const isDir = typeflag === "5" || fullName.endsWith("/");
      // POSIX/GNU tar ignores payload sizes on directories, symlinks, and hardlinks and reads
      // the immediately following 512-byte block as the next header; reject non-zero sizes to
      // prevent hidden-header smuggling parser differentials.
      if ((typeflag === "1" || typeflag === "2" || typeflag === "5" || isDir) && (rawSize !== 0 || effectiveSize !== 0)) {
        throw new Error(
          `Archive non-data entry "${fullName}" (type ${typeflag}) must have size 0, got ${Math.max(rawSize, effectiveSize)}.`,
        );
      }
      if ((typeflag === "1" || typeflag === "2") && fullName.endsWith("/")) {
        throw new Error(`Archive link entry "${fullName}" cannot have a trailing slash.`);
      }

      const normalized = assertSafeArchiveEntryPath(fullName, { allowRootDir: isDir });
      if (normalized) {
        const lower = normalized.toLowerCase();
        assertNotTraversingSymlink(normalized, seenSymlinksLower);
        if (typeflag === "2") {
          if (seenParentDirsLower.has(lower)) {
            throw new Error(`Archive symlink "${normalized}" collides with an existing directory path.`);
          }
          assertSafeArchiveLinkTarget(normalized, fullLink, "symlink");
          seenSymlinksLower.add(lower);
        } else if (typeflag === "1") {
          assertSafeArchiveLinkTarget(normalized, fullLink, "hardlink");
          const normalizedLink = assertSafeArchiveEntryPath(fullLink);
          assertNotTraversingSymlink(normalizedLink, seenSymlinksLower);
        }
        recordParentDirs(normalized);
        entries.push(normalized);
      }

      if (effectivePadded > 0) {
        skipRemaining = effectivePadded;
        state = "skip";
      }
    };

    gunzip.on("data", (chunk: Buffer) => {
      if (settled) return;
      let offset = 0;
      try {
        while (offset < chunk.length && state !== "done") {
          if (state === "skip") {
            const take = Math.min(chunk.length - offset, skipRemaining);
            offset += take;
            skipRemaining -= take;
            if (skipRemaining === 0) {
              state = "header";
            }
          } else if (state === "meta") {
            const take = Math.min(chunk.length - offset, metaBuf.length - metaPos);
            chunk.copy(metaBuf, metaPos, offset, offset + take);
            offset += take;
            metaPos += take;
            if (metaPos === metaBuf.length) {
              if (metaKind === "L") {
                pendingLongName = readTarCString(metaBuf, 0, metaBuf.length);
              } else if (metaKind === "K") {
                pendingLongLink = readTarCString(metaBuf, 0, metaBuf.length);
              } else if (metaKind === "x") {
                pendingPax = { ...pendingPax, ...parsePaxRecords(metaBuf) };
              } else if (metaKind === "g") {
                const parsed = parsePaxRecords(metaBuf);
                if (parsed.size !== undefined) {
                  throw new Error("Global PAX header cannot override entry size.");
                }
                globalPax = {
                  ...(parsed.path ? { path: parsed.path } : globalPax.path ? { path: globalPax.path } : {}),
                  ...(parsed.linkpath ? { linkpath: parsed.linkpath } : globalPax.linkpath ? { linkpath: globalPax.linkpath } : {}),
                };
              }
              if (metaPad > 0) {
                skipRemaining = metaPad;
                state = "skip";
              } else {
                state = "header";
              }
            }
          } else {
            const take = Math.min(chunk.length - offset, 512 - headerPos);
            chunk.copy(headerBuf, headerPos, offset, offset + take);
            offset += take;
            headerPos += take;
            if (headerPos === 512) {
              headerPos = 0;
              processHeader();
            }
          }
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    gunzip.on("end", () => {
      if (settled) return;
      if (state === "meta" || state === "skip" || headerPos !== 0) {
        fail(new Error("Tar archive ended unexpectedly (truncated header or payload)."));
        return;
      }
      if (pendingLongName !== undefined || pendingLongLink !== undefined || Object.keys(pendingPax).length > 0) {
        fail(new Error("Tar archive ended with dangling metadata header."));
        return;
      }
      if (entries.length === 0) {
        fail(new Error("Tar archive contains no extractable entries."));
        return;
      }
      settled = true;
      resolvePromise(entries);
    });
    src.on("error", (err) => fail(err));
    gunzip.on("error", (err) => fail(err));
    src.pipe(gunzip);
  });
}

function readExact(fd: number, buf: Buffer, position: number): void {
  let offset = 0;
  while (offset < buf.length) {
    const n = readSync(fd, buf, offset, buf.length - offset, position + offset);
    if (n <= 0) {
      throw new Error("ZIP archive ended unexpectedly.");
    }
    offset += n;
  }
}

function extractZipUnicodePaths(extraBuf: Buffer): string[] {
  const unicodePaths: string[] = [];
  let ep = 0;
  while (ep + 4 <= extraBuf.length) {
    const id = extraBuf.readUInt16LE(ep);
    const sz = extraBuf.readUInt16LE(ep + 2);
    ep += 4;
    if (ep + sz > extraBuf.length) {
      throw new Error("ZIP entry contains a truncated extra field.");
    }
    // Info-ZIP Unicode Path Extra Field (0x7075): version (1B) + nameCRC32 (4B) + UTF-8 path.
    if (id === 0x7075) {
      if (sz < 5 || extraBuf[ep] !== 1) {
        throw new Error("ZIP entry contains a malformed Info-ZIP Unicode Path (0x7075) extra field.");
      }
      unicodePaths.push(extraBuf.subarray(ep + 5, ep + sz).toString("utf8"));
    }
    ep += sz;
  }
  return unicodePaths;
}

/**
 * Inspects a `.zip` archive's Central Directory and Local File Headers before extraction,
 * rejecting traversal paths, absolute paths, parser-differential mismatches, Info-ZIP 0x7075
 * path smuggling, encrypted entries, and escaping symlinks.
 */
export function validateZipArchive(archivePath: string): string[] {
  const fd = openSync(archivePath, "r");
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize < 22) {
      throw new Error("ZIP archive is too small to contain an End of Central Directory record.");
    }
    const tailLen = Math.min(fileSize, 65_557);
    const tailStart = fileSize - tailLen;
    const tail = Buffer.alloc(tailLen);
    readExact(fd, tail, tailStart);

    let eocdOffsetInTail = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdOffsetInTail = i;
          break;
        }
      }
    }
    if (eocdOffsetInTail < 0) {
      throw new Error("Invalid ZIP archive: End of Central Directory signature not found.");
    }

    let cdEntries = tail.readUInt16LE(eocdOffsetInTail + 10);
    let cdSize = tail.readUInt32LE(eocdOffsetInTail + 12);
    let cdOffset = tail.readUInt32LE(eocdOffsetInTail + 16);

    if (cdEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const eocdAbs = tailStart + eocdOffsetInTail;
      if (eocdAbs < 20) {
        throw new Error("Invalid ZIP64 archive: missing ZIP64 EOCD locator.");
      }
      const loc = Buffer.alloc(20);
      readExact(fd, loc, eocdAbs - 20);
      if (loc.readUInt32LE(0) !== 0x07064b50) {
        throw new Error("Invalid ZIP64 archive: ZIP64 EOCD locator signature mismatch.");
      }
      const zip64EocdOffset = Number(loc.readBigUInt64LE(8));
      const z64 = Buffer.alloc(56);
      readExact(fd, z64, zip64EocdOffset);
      if (z64.readUInt32LE(0) !== 0x06064b50) {
        throw new Error("Invalid ZIP64 archive: ZIP64 EOCD signature mismatch.");
      }
      cdEntries = Number(z64.readBigUInt64LE(32));
      cdSize = Number(z64.readBigUInt64LE(40));
      cdOffset = Number(z64.readBigUInt64LE(48));
    }

    if (!Number.isSafeInteger(cdEntries) || cdEntries <= 0 || cdEntries > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`ZIP archive entry count (${cdEntries}) is invalid or exceeds limit (${MAX_ARCHIVE_ENTRIES}).`);
    }
    if (!Number.isSafeInteger(cdSize) || cdSize <= 0 || cdSize > MAX_ZIP_CD_BYTES || cdOffset < 0 || cdOffset + cdSize > fileSize) {
      throw new Error("ZIP archive Central Directory bounds are invalid.");
    }

    const cdBuf = Buffer.alloc(cdSize);
    readExact(fd, cdBuf, cdOffset);

    const entries: string[] = [];
    const seenSymlinksLower = new Set<string>();
    const seenParentDirsLower = new Set<string>();
    let pos = 0;

    for (let idx = 0; idx < cdEntries; idx += 1) {
      if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error("Invalid ZIP Central Directory entry header.");
      }
      const cdFlags = cdBuf.readUInt16LE(pos + 8);
      const method = cdBuf.readUInt16LE(pos + 10);
      let compSize = cdBuf.readUInt32LE(pos + 20);
      let uncompSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const externalAttr = cdBuf.readUInt32LE(pos + 38);
      let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

      const nameEnd = pos + 46 + nameLen;
      const extraEnd = nameEnd + extraLen;
      const recordEnd = extraEnd + commentLen;
      if (recordEnd > cdBuf.length) {
        throw new Error("Truncated ZIP Central Directory entry.");
      }
      const entryName = cdBuf.subarray(pos + 46, nameEnd).toString("utf8");
      const cdExtra = cdBuf.subarray(nameEnd, extraEnd);

      // Parse ZIP64 extra field (header ID 0x0001) if any 32-bit field overflowed.
      if (uncompSize === 0xffffffff || compSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        let ep = 0;
        while (ep + 4 <= cdExtra.length) {
          const id = cdExtra.readUInt16LE(ep);
          const sz = cdExtra.readUInt16LE(ep + 2);
          ep += 4;
          if (id === 0x0001 && ep + sz <= cdExtra.length) {
            let zp = ep;
            if (uncompSize === 0xffffffff && zp + 8 <= ep + sz) {
              uncompSize = Number(cdExtra.readBigUInt64LE(zp));
              zp += 8;
            }
            if (compSize === 0xffffffff && zp + 8 <= ep + sz) {
              compSize = Number(cdExtra.readBigUInt64LE(zp));
              zp += 8;
            }
            if (localHeaderOffset === 0xffffffff && zp + 8 <= ep + sz) {
              localHeaderOffset = Number(cdExtra.readBigUInt64LE(zp));
            }
            break;
          }
          ep += sz;
        }
      }

      if (localHeaderOffset < 0 || localHeaderOffset + 30 > fileSize) {
        throw new Error(`ZIP entry "${entryName}" has an out-of-bounds local header offset.`);
      }
      const lfh = Buffer.alloc(30);
      readExact(fd, lfh, localHeaderOffset);
      if (lfh.readUInt32LE(0) !== 0x04034b50) {
        throw new Error(`ZIP entry "${entryName}" has an invalid Local File Header signature.`);
      }
      const lfhFlags = lfh.readUInt16LE(6);
      const lfhMethod = lfh.readUInt16LE(8);
      const lfhCompSize = lfh.readUInt32LE(18);
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      if ((cdFlags & 0x01) !== 0 || (lfhFlags & 0x01) !== 0) {
        throw new Error(`ZIP entry "${entryName}" is encrypted, which is forbidden for runtime archives.`);
      }
      if (lfhMethod !== method) {
        throw new Error(`ZIP header mismatch for "${entryName}": compression method CD=${method} vs LFH=${lfhMethod}.`);
      }
      if ((lfhFlags & 0x08) === 0 && compSize < 0xffffffff && lfhCompSize !== 0xffffffff && lfhCompSize !== compSize) {
        throw new Error(`ZIP header mismatch for "${entryName}": compressed size CD=${compSize} vs LFH=${lfhCompSize}.`);
      }
      if (localHeaderOffset + 30 + lfhNameLen + lfhExtraLen > fileSize) {
        throw new Error(`ZIP entry "${entryName}" local header metadata is truncated.`);
      }
      const lfhNameBuf = Buffer.alloc(lfhNameLen);
      if (lfhNameLen > 0) {
        readExact(fd, lfhNameBuf, localHeaderOffset + 30);
      }
      const lfhName = lfhNameBuf.toString("utf8");
      if (lfhName !== entryName) {
        throw new Error(`ZIP header mismatch between Central Directory ("${entryName}") and Local Header ("${lfhName}").`);
      }
      const lfhExtra = Buffer.alloc(lfhExtraLen);
      if (lfhExtraLen > 0) {
        readExact(fd, lfhExtra, localHeaderOffset + 30 + lfhNameLen);
      }
      for (const unicodePath of [...extractZipUnicodePaths(cdExtra), ...extractZipUnicodePaths(lfhExtra)]) {
        if (unicodePath !== entryName) {
          throw new Error(
            `ZIP header mismatch between entry name ("${entryName}") and Info-ZIP Unicode Path ("${unicodePath}").`,
          );
        }
      }

      const isDir = entryName.endsWith("/");
      const unixMode = (externalAttr >>> 16) & 0o170000;
      const isSymlink = unixMode === 0o120000;
      if (isSymlink && isDir) {
        throw new Error(`ZIP symlink "${entryName}" cannot have a trailing slash.`);
      }

      const normalized = assertSafeArchiveEntryPath(entryName, { allowRootDir: isDir });
      if (normalized) {
        const lower = normalized.toLowerCase();
        assertNotTraversingSymlink(normalized, seenSymlinksLower);
        if (isSymlink) {
          if (seenParentDirsLower.has(lower)) {
            throw new Error(`ZIP symlink "${normalized}" collides with an existing directory path.`);
          }
          if (compSize > MAX_ZIP_SYMLINK_BYTES * 2 || uncompSize > MAX_ZIP_SYMLINK_BYTES) {
            throw new Error(`ZIP symlink "${normalized}" target exceeds maximum allowed length.`);
          }
          const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
          if (dataOffset + compSize > fileSize) {
            throw new Error(`ZIP symlink "${normalized}" payload is out of bounds.`);
          }
          const rawLinkBuf = Buffer.alloc(compSize);
          if (compSize > 0) {
            readExact(fd, rawLinkBuf, dataOffset);
          }
          let linkTarget: string;
          if (method === 0) {
            linkTarget = rawLinkBuf.toString("utf8");
          } else if (method === 8) {
            linkTarget = inflateRawSync(rawLinkBuf, { maxOutputLength: MAX_ZIP_SYMLINK_BYTES }).toString("utf8");
          } else {
            throw new Error(`ZIP symlink "${normalized}" uses unsupported compression method ${method}.`);
          }
          assertSafeArchiveLinkTarget(normalized, linkTarget, "symlink");
          seenSymlinksLower.add(lower);
        }
        const parts = normalized.split("/");
        let prefix = "";
        for (let p = 0; p < parts.length - 1; p += 1) {
          prefix = p === 0 ? parts[p]! : `${prefix}/${parts[p]!}`;
          seenParentDirsLower.add(prefix.toLowerCase());
        }
        entries.push(normalized);
      }

      pos = recordEnd;
    }

    if (entries.length === 0) {
      throw new Error("ZIP archive contains no extractable entries.");
    }

    return entries;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore close error */
    }
  }
}

function findExtractedBinary(rootDir: string, exeName: string, depth = 0): string | null {
  if (depth > 4) return null;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    const full = join(rootDir, e.name);
    if (e.isFile() && !e.isSymbolicLink() && e.name.toLowerCase() === exeName.toLowerCase()) {
      return full;
    }
  }
  for (const e of entries) {
    if (e.isDirectory() && !e.isSymbolicLink()) {
      const hit = findExtractedBinary(join(rootDir, e.name), exeName, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function assertPathInsideRoot(candidatePath: string, realRoot: string): void {
  const realCandidate = realpathSync(candidatePath);
  if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Extracted path escapes staging directory: ${candidatePath}`);
  }
}

function assertExtractedTreeContained(dirPath: string, realRoot: string, depth = 0): void {
  if (depth > 16) {
    throw new Error("Extracted runtime archive exceeds maximum directory depth.");
  }
  assertPathInsideRoot(dirPath, realRoot);
  for (const e of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, e.name);
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) {
      assertPathInsideRoot(full, realRoot);
    } else if (lst.isDirectory()) {
      assertExtractedTreeContained(full, realRoot, depth + 1);
    } else {
      assertPathInsideRoot(full, realRoot);
    }
  }
}

/**
 * Downloads, SHA-256 verifies, pre-validates archive entries, and extracts a managed
 * llama.cpp runtime binary into `${dataDir}/runtime/channels/<channel>/` with an atomic `manifest.json`.
 */
export async function installLlamaRuntimeChannel(opts: {
  dataDir: string;
  channel: RuntimeChannel;
  update: RuntimeUpdateCheckResult;
  downloadFile?: (url: string, destPath: string) => Promise<string>;
  exec?: RuntimeExecFn;
}): Promise<RuntimeInstallResult> {
  if (!opts.dataDir || opts.dataDir === ":memory:") {
    throw new Error("Cannot install a managed runtime channel into an in-memory data directory.");
  }
  if (!opts.update.recommendedAssetUrl || !opts.update.recommendedAssetName || !opts.update.latestTag) {
    throw new Error("No compatible llama.cpp release archive is available for this platform and accelerator.");
  }
  const channel: RuntimeChannel = opts.channel === "custom" ? "stable" : opts.channel;
  const channelDir = join(opts.dataDir, "runtime", "channels", channel);
  const stagingDir = join(opts.dataDir, "runtime", "channels", `.${channel}.staging-${process.pid}-${Date.now()}`);
  const archiveName = basename(opts.update.recommendedAssetName);
  if (!/^[A-Za-z0-9._+-]+$/.test(archiveName) || archiveName.includes("..")) {
    throw new Error(`Invalid runtime archive filename: ${opts.update.recommendedAssetName}`);
  }
  const archivePath = join(stagingDir, archiveName);
  const extractDir = join(stagingDir, "extracted");
  mkdirSync(extractDir, { recursive: true });

  const exec = opts.exec ?? defaultExec;
  const download = opts.downloadFile ?? ((u, d) => downloadHttpsToFile(u, d));

  try {
    const sha256 = await download(opts.update.recommendedAssetUrl, archivePath);
    if (opts.update.recommendedAssetSha256 && sha256.toLowerCase() !== opts.update.recommendedAssetSha256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for ${archiveName}: expected ${opts.update.recommendedAssetSha256}, got ${sha256}.`,
      );
    }

    if (/\.(?:tar\.gz|tgz)$/i.test(archiveName)) {
      await validateTarGzArchive(archivePath);
      await exec("tar", ["-xzf", archiveName, "-C", "extracted"], { cwd: stagingDir, timeout: 120_000, windowsHide: true });
    } else if (/\.zip$/i.test(archiveName)) {
      validateZipArchive(archivePath);
      if (process.platform === "win32") {
        await exec(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "Expand-Archive -LiteralPath $env:ANCILLA_ARCHIVE_PATH -DestinationPath $env:ANCILLA_EXTRACT_DIR -Force",
          ],
          {
            timeout: 120_000,
            windowsHide: true,
            env: {
              ...process.env,
              ANCILLA_ARCHIVE_PATH: archivePath,
              ANCILLA_EXTRACT_DIR: extractDir,
            },
          },
        );
      } else {
        await exec("unzip", ["-oq", archivePath, "-d", extractDir], { timeout: 120_000, windowsHide: true });
      }
    } else {
      throw new Error(`Unsupported runtime archive format: ${archiveName}`);
    }

    const exeName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
    const stagedBin = findExtractedBinary(extractDir, exeName);
    const realExtractRoot = realpathSync(extractDir);
    if (!stagedBin || !resolve(stagedBin).startsWith(`${resolve(extractDir)}${sep}`)) {
      throw new Error(`Archive ${archiveName} did not contain a valid ${exeName}.`);
    }
    const realStagedBin = realpathSync(stagedBin);
    if (!realStagedBin.startsWith(`${realExtractRoot}${sep}`) || !statSync(realStagedBin).isFile()) {
      throw new Error(`Archive ${archiveName} resolved ${exeName} outside extraction root.`);
    }

    assertExtractedTreeContained(extractDir, realExtractRoot);
    const stagedBinDir = dirname(stagedBin);
    assertExtractedTreeContained(stagedBinDir, realpathSync(stagedBinDir));

    const prevDir = join(stagingDir, "previous-channel");
    const hadPrevious = existsSync(channelDir);
    if (hadPrevious) {
      renameSync(channelDir, prevDir);
    }
    try {
      mkdirSync(dirname(channelDir), { recursive: true });
      renameSync(stagedBinDir, channelDir);
    } catch (err) {
      if (hadPrevious && existsSync(prevDir) && !existsSync(channelDir)) {
        try {
          renameSync(prevDir, channelDir);
        } catch {
          /* ignore rollback failure */
        }
      }
      throw err;
    }

    const finalBinaryPath = join(channelDir, basename(stagedBin));
    if (process.platform !== "win32") {
      try {
        chmodSync(finalBinaryPath, 0o755);
      } catch {
        /* ignore chmod failure */
      }
    }
    const manifest: RuntimeChannelManifest = {
      channel,
      pinnedTag: opts.update.pinnedTag,
      repo: PINNED_LLAMA_CPP_REPO,
      updatedAt: new Date().toISOString(),
      installedTag: opts.update.latestTag,
      installedSha256: sha256,
      binaryPath: finalBinaryPath,
    };
    const manifestPath = join(channelDir, "manifest.json");
    const tmpManifest = `${manifestPath}.${process.pid}.tmp`;
    writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmpManifest, manifestPath);

    return {
      ok: true,
      channel,
      tag: opts.update.latestTag,
      assetName: archiveName,
      sha256,
      binaryPath: finalBinaryPath,
      manifestPath,
    };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}
