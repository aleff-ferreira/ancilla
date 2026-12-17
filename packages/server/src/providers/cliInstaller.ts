import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { copyFile, chmod, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import {
  descriptorForProvider,
  MANAGED_CLI_MANIFEST_FILE,
  resolveManagedProviderCli,
  type ManagedProviderCliInfo,
  type ProviderBinaryInstaller,
  type ProviderId,
} from "@ancilla/daemon";

const gunzipAsync = promisify(gunzip);

const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";
const ANTIGRAVITY_ALLOWED_HOSTS = new Set([
  "antigravity-cli-auto-updater-974169037036.us-central1.run.app",
  "storage.googleapis.com",
]);
export const MAX_TARBALL_BYTES = 250 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const MAX_TAR_ENTRIES = 50_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60_000;
const METADATA_TIMEOUT_MS = 30_000;

/** Pure-JS self-contained CLI packages that require zero optional native deps or postinstall scripts. */
const PURE_NODE_DIRECT_PACKAGES = new Set([
  "@google/gemini-cli",
  "@moonshot-ai/kimi-code",
  "@qwen-code/qwen-code",
]);

export interface ParsedIntegrity {
  algorithm: "sha512" | "sha256" | "sha1";
  digest: string;
  encoding: "base64" | "hex";
}

export function parseIntegrity(integrity: string | null | undefined, shasum?: string | null): ParsedIntegrity | null {
  if (typeof integrity === "string" && integrity.trim()) {
    for (const token of integrity.trim().split(/\s+/)) {
      const m = /^(sha512|sha256)-([A-Za-z0-9+/=]+)$/.exec(token);
      if (m) {
        return { algorithm: m[1] as "sha512" | "sha256", digest: m[2]!, encoding: "base64" };
      }
    }
  }
  if (typeof shasum === "string" && /^[0-9a-f]{40}$/i.test(shasum.trim())) {
    return { algorithm: "sha1", digest: shasum.trim().toLowerCase(), encoding: "hex" };
  }
  return null;
}

export function verifyIntegrity(
  bytes: Uint8Array,
  integrity: string | null | undefined,
  shasum?: string | null,
): void {
  const expected = parseIntegrity(integrity, shasum);
  if (!expected) {
    throw new Error("Package registry metadata is missing a supported integrity checksum.");
  }
  const actual = createHash(expected.algorithm).update(bytes).digest(expected.encoding);
  if (actual !== expected.digest) {
    throw new Error(
      `Downloaded package failed ${expected.algorithm} integrity verification.`,
    );
  }
}

export interface ParsedNpmSpec {
  installName: string;
  fetchPkg: string;
  versionSpec: string;
}

/** Parses regular semver specs as well as `npm:<actualPkg>@<version>` aliases. */
export function parseNpmAliasSpec(depName: string, rawSpec: string): ParsedNpmSpec {
  const trimmed = rawSpec.trim();
  if (trimmed.startsWith("npm:")) {
    const rest = trimmed.slice(4);
    const atIdx = rest.lastIndexOf("@");
    if (atIdx > 0) {
      return {
        installName: depName,
        fetchPkg: rest.slice(0, atIdx),
        versionSpec: rest.slice(atIdx + 1),
      };
    }
    return { installName: depName, fetchPkg: rest, versionSpec: "latest" };
  }
  return { installName: depName, fetchPkg: depName, versionSpec: trimmed || "latest" };
}

function detectLinuxMusl(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
    if (report?.header) {
      return !report.header.glibcVersionRuntime;
    }
  } catch {
    /* ignore */
  }
  return existsSync("/etc/alpine-release");
}

/**
 * Selects whether an optionalDependency package name targets the current OS/CPU/libc.
 * Avoids pulling unrelated OS binaries or optional native compilation packages (e.g. `node-pty`, `keytar`, `sharp`).
 */
export function matchesPlatformOptionalDep(
  pkgName: string,
  platform: string = process.platform,
  arch: string = process.arch,
  isMusl = false,
): boolean {
  const lower = pkgName.toLowerCase();
  const hasOsToken = /(?:^|[-/@])(linux|linuxmusl|darwin|win32|windows)(?:[-]|$)/i.test(lower);
  if (!hasOsToken) {
    return false;
  }

  const targetOsRegex =
    platform === "win32"
      ? /(?:^|[-/@])(win32|windows)(?:[-]|$)/i
      : platform === "darwin"
        ? /(?:^|[-/@])darwin(?:[-]|$)/i
        : /(?:^|[-/@])(linux|linuxmusl)(?:[-]|$)/i;
  if (!targetOsRegex.test(lower)) {
    return false;
  }

  const targetArchRegex =
    arch === "arm64"
      ? /(?:^|[-])(arm64|aarch64)(?:[-]|$)/i
      : arch === "x64"
        ? /(?:^|[-])(x64|amd64)(?:[-]|$)/i
        : new RegExp(`(?:^|[-])${arch.replace(/[^a-z0-9]/gi, "")}(?:[-]|$)`, "i");
  if (!targetArchRegex.test(lower)) {
    return false;
  }

  const pkgIsMusl = /(?:linuxmusl|[-_]musl(?:$|[-_]))/i.test(lower);
  if (platform === "linux" && pkgIsMusl !== isMusl) {
    return false;
  }

  // Skip legacy non-AVX baseline variants when the standard binary matches.
  if (/(?:^|[-])baseline(?:$|[-])/i.test(lower)) {
    return false;
  }

  return true;
}

/**
 * Selects platform-specific optionalDependencies for the current OS/arch/libc.
 * On musl Linux, prefers musl-specific variants and falls back to generic Linux packages
 * when a vendor (e.g. `@openai/codex`) ships a unified static Linux binary without a `-musl` suffix.
 */
export function selectPlatformOptionalDeps(
  optionalDeps: Record<string, string> | null | undefined,
  platform: string = process.platform,
  arch: string = process.arch,
  isMusl = false,
): Array<[string, string]> {
  const entries = Object.entries(optionalDeps ?? {});
  const exact = entries.filter(([name]) => matchesPlatformOptionalDep(name, platform, arch, isMusl));
  if (exact.length > 0 || platform !== "linux" || !isMusl) {
    return exact;
  }
  return entries.filter(([name]) => matchesPlatformOptionalDep(name, platform, arch, false));
}

function readTarOctalOrBase256(buf: Uint8Array, offset: number, length: number): number {
  const first = buf[offset] ?? 0;
  if ((first & 0x80) !== 0) {
    let val = first & 0x7f;
    for (let i = 1; i < length; i += 1) {
      val = val * 256 + (buf[offset + i] ?? 0);
    }
    return val;
  }
  const str = Buffer.from(buf.subarray(offset, offset + length))
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function readTarString(buf: Uint8Array, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const zeroIdx = slice.indexOf(0);
  return Buffer.from(zeroIdx >= 0 ? slice.subarray(0, zeroIdx) : slice).toString("utf8");
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const buf = Buffer.from(data);
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < buf.length) {
    const spaceIdx = buf.indexOf(0x20, pos);
    if (spaceIdx < 0) break;
    const len = Number.parseInt(buf.subarray(pos, spaceIdx).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const recordEnd = pos + len;
    if (recordEnd > buf.length || recordEnd <= spaceIdx + 1) break;
    let bodyEnd = recordEnd;
    if (buf[bodyEnd - 1] === 0x0a) {
      bodyEnd -= 1;
    }
    const body = buf.subarray(spaceIdx + 1, bodyEnd).toString("utf8");
    const eqIdx = body.indexOf("=");
    if (eqIdx > 0) {
      out[body.slice(0, eqIdx)] = body.slice(eqIdx + 1);
    }
    pos = recordEnd;
  }
  return out;
}

function sanitizeTarRelPath(rawPath: string, stripLeadingComponents: number): string | null {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error(`Invalid tar entry path: "${rawPath}"`);
  }
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (/^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Tar entry contains forbidden Windows drive prefix: "${rawPath}"`);
  }
  const rawSegments = normalized.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  for (const seg of rawSegments) {
    if (seg === "..") {
      throw new Error(`Tar entry attempts directory traversal: "${rawPath}"`);
    }
  }
  const stripped = rawSegments.slice(stripLeadingComponents);
  if (stripped.length === 0) {
    return null;
  }
  return stripped.join("/");
}

function assertWithinRoot(rootDir: string, targetPath: string): void {
  const root = resolve(rootDir);
  const target = resolve(targetPath);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Tar entry escapes destination directory: "${targetPath}"`);
  }
}

/**
 * Pure-Node POSIX/USTAR/PAX/GNU tar extractor with strict path traversal and decompression-bomb defenses.
 */
export async function extractTarBuffer(
  tarBytes: Uint8Array,
  destDir: string,
  options: { stripComponents?: number; maxTotalBytes?: number } = {},
): Promise<void> {
  const strip = options.stripComponents ?? 1;
  const maxBytes = options.maxTotalBytes ?? MAX_UNPACKED_BYTES;
  const root = resolve(destDir);
  await mkdir(root, { recursive: true });

  let offset = 0;
  let totalBytes = 0;
  let entryCount = 0;
  let gnuLongName: string | null = null;
  let gnuLongLink: string | null = null;
  let paxHeaders: Record<string, string> = {};
  let globalPaxHeaders: Record<string, string> = {};

  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(header, 0, 100);
    const mode = readTarOctalOrBase256(header, 100, 8);
    let size = readTarOctalOrBase256(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const rawLinkName = readTarString(header, 157, 100);
    const ustarPrefix = readTarString(header, 345, 155);

    const effectivePax = { ...globalPaxHeaders, ...paxHeaders };
    if (effectivePax["size"]) {
      const paxSize = Number.parseInt(effectivePax["size"], 10);
      if (Number.isFinite(paxSize) && paxSize >= 0) {
        size = paxSize;
      }
    }

    offset += 512;
    if (offset + size > tarBytes.length) {
      throw new Error("Truncated tar archive.");
    }
    const content = tarBytes.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    if (typeFlag === "L") {
      gnuLongName = Buffer.from(content).toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "K") {
      gnuLongLink = Buffer.from(content).toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "x") {
      paxHeaders = { ...paxHeaders, ...parsePaxRecords(content) };
      continue;
    }
    if (typeFlag === "g") {
      globalPaxHeaders = { ...globalPaxHeaders, ...parsePaxRecords(content) };
      continue;
    }

    const combinedName =
      effectivePax["path"] ??
      gnuLongName ??
      (ustarPrefix ? `${ustarPrefix}/${rawName}` : rawName);
    const combinedLink = effectivePax["linkpath"] ?? gnuLongLink ?? rawLinkName;
    gnuLongName = null;
    gnuLongLink = null;
    paxHeaders = {};

    entryCount += 1;
    if (entryCount > MAX_TAR_ENTRIES) {
      throw new Error("Archive contains too many entries.");
    }

    const relPath = sanitizeTarRelPath(combinedName, strip);
    if (!relPath) {
      continue;
    }

    const fullPath = resolve(root, ...relPath.split("/"));
    assertWithinRoot(root, fullPath);

    if (typeFlag === "5") {
      await mkdir(fullPath, { recursive: true });
      continue;
    }
    if (typeFlag === "2") {
      // Symlink: validate resolved target stays strictly within destination root.
      if (!combinedLink || isAbsolute(combinedLink)) {
        throw new Error(`Tar symlink target is unsafe: "${combinedLink}"`);
      }
      const linkTargetResolved = resolve(dirname(fullPath), combinedLink);
      assertWithinRoot(root, linkTargetResolved);
      await mkdir(dirname(fullPath), { recursive: true });
      await rm(fullPath, { force: true });
      await symlink(combinedLink, fullPath).catch(() => undefined);
      continue;
    }
    if (typeFlag === "0" || typeFlag === "\0" || typeFlag === "") {
      totalBytes += content.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error("Extracted package exceeds maximum allowed size.");
      }
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
      if (process.platform !== "win32" && (mode & 0o111) !== 0) {
        await chmod(fullPath, (mode & 0o777) || 0o755).catch(() => undefined);
      }
    }
  }
}

interface NpmRegistryVersionDoc {
  name?: string;
  version?: string;
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  dist?: {
    tarball?: string;
    integrity?: string;
    shasum?: string;
  };
}

interface NpmPackumentDoc {
  "dist-tags"?: Record<string, string>;
  versions?: Record<string, NpmRegistryVersionDoc>;
}

export function resolveSimpleSemver(versionSpec: string, availableVersions: string[], distTags?: Record<string, string>): string | null {
  const trimmed = versionSpec.trim();
  if (!trimmed || trimmed === "latest" || trimmed === "*") {
    return distTags?.["latest"] ?? availableVersions[availableVersions.length - 1] ?? null;
  }
  if (availableVersions.includes(trimmed)) {
    return trimmed;
  }
  if (distTags?.[trimmed] && availableVersions.includes(distTags[trimmed]!)) {
    return distTags[trimmed]!;
  }
  if (/^[=v]/.test(trimmed)) {
    const exact = trimmed.replace(/^[=v]+/, "");
    if (availableVersions.includes(exact)) {
      return exact;
    }
  }
  const m = /^(\^|~|>=)?\s*(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/.exec(trimmed);
  if (!m) {
    return distTags?.["latest"] ?? availableVersions[availableVersions.length - 1] ?? null;
  }
  const op = m[1] ?? "";
  const reqMajor = Number(m[2]);
  const minorWild = !m[3] || m[3] === "x" || m[3] === "*";
  const patchWild = !m[4] || m[4] === "x" || m[4] === "*";
  const reqMinor = minorWild ? 0 : Number(m[3]);
  const reqPatch = patchWild ? 0 : Number(m[4]);

  const parsed = availableVersions
    .map((v) => {
      const vm = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
      return vm ? { raw: v, major: Number(vm[1]), minor: Number(vm[2]), patch: Number(vm[3]) } : null;
    })
    .filter((x): x is { raw: string; major: number; minor: number; patch: number } => x !== null)
    .filter((v) => {
      if (v.major < reqMajor) return false;
      if (v.major === reqMajor && v.minor < reqMinor) return false;
      if (v.major === reqMajor && v.minor === reqMinor && v.patch < reqPatch) return false;
      if (op === ">=") {
        return true;
      }
      if (op === "^") {
        if (reqMajor > 0) return v.major === reqMajor;
        if (reqMinor > 0) return v.major === 0 && v.minor === reqMinor;
        return v.major === 0 && v.minor === 0 && v.patch === reqPatch;
      }
      if (op === "~") {
        return v.major === reqMajor && v.minor === reqMinor;
      }
      if (minorWild) return v.major === reqMajor;
      if (patchWild) return v.major === reqMajor && v.minor === reqMinor;
      return v.major === reqMajor && v.minor === reqMinor && v.patch === reqPatch;
    })
    .sort((a, b) => (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch));

  return parsed[parsed.length - 1]?.raw ?? distTags?.["latest"] ?? null;
}

function findHostNpm(nodeExecPath: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = [];
  const nodeDir = dirname(nodeExecPath);
  const npmNames = platform === "win32" ? ["npm.cmd", "npm.exe"] : ["npm"];
  for (const name of npmNames) {
    candidates.push(join(nodeDir, name));
  }
  const pathRaw = env["PATH"] ?? env["Path"] ?? "";
  for (const dir of pathRaw.split(delimiter).map((d) => d.trim()).filter(Boolean)) {
    for (const name of npmNames) {
      candidates.push(join(dir, name));
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isNodeScriptFile(filePath: string): boolean {
  if (/\.(?:m|c)?js$/i.test(filePath)) {
    return true;
  }
  try {
    const head = readFileSync(filePath, { encoding: "utf8" }).slice(0, 128);
    return /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?node|\/\S*\/node)\b/.test(head);
  } catch {
    return false;
  }
}

export function antigravityPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  isMusl = false,
): string {
  if (platform === "win32") {
    if (arch === "arm64") return "windows_arm64";
    if (arch === "x64") return "windows_amd64";
  } else if (platform === "darwin") {
    if (arch === "arm64") return "darwin_arm64";
    if (arch === "x64") return "darwin_amd64";
  } else if (platform === "linux") {
    if (arch === "arm64") return isMusl ? "linux_arm64_musl" : "linux_arm64";
    if (arch === "x64") return isMusl ? "linux_amd64_musl" : "linux_amd64";
  }
  throw new Error(`Unsupported platform for automatic Antigravity CLI setup: ${platform}/${arch}`);
}

export function validateAntigravityInstallerUrl(urlStr: string, enforceHost = true): void {
  const parsed = new URL(urlStr);
  if (enforceHost) {
    if (parsed.protocol !== "https:" || !ANTIGRAVITY_ALLOWED_HOSTS.has(parsed.hostname)) {
      throw new Error(`Refusing untrusted Antigravity installer URL: ${urlStr}`);
    }
  } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
}

export interface ProviderCliInstallerOptions {
  managedCliRoot: string | null;
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  nodeExecPath?: string;
  registryUrl?: string;
  fetch?: typeof fetch;
  enforceRegistryHost?: boolean;
  enforceAntigravityHost?: boolean;
  maxTarballBytes?: number;
  maxUnpackedBytes?: number;
  timeoutMs?: number;
  /** Optional npm execution override (primarily for tests). Set `null` to force pure-Node registry installation. */
  npmRunner?: ((args: { npmPath: string; stagingDir: string; packageName: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => Promise<void>) | null;
  /** Optional node script runner override for official package postinstall scripts. */
  nodeScriptRunner?: (args: { scriptPath: string; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => Promise<void>;
}

interface ActiveInstall {
  promise: Promise<ManagedProviderCliInfo>;
  abort: AbortController;
  waiters: number;
  progressListeners: Set<(message: string) => void>;
  lastProgress?: string;
}

/**
 * Provisions official vendor CLIs automatically into Ancilla's isolated `<dataDir>/provider-clis/<providerId>`
 * directory so users only ever need to sign in or authorize — never manually install CLIs or open GitHub.
 */
export class ProviderCliInstaller {
  private readonly managedCliRoot: string | null;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly isMusl: boolean;
  private readonly nodeExecPath: string;
  private readonly registryUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly enforceRegistryHost: boolean;
  private readonly enforceAntigravityHost: boolean;
  private readonly maxTarballBytes: number;
  private readonly maxUnpackedBytes: number;
  private readonly timeoutMs: number;
  private readonly active = new Map<ProviderId, ActiveInstall>();
  private disposed = false;

  constructor(private readonly options: ProviderCliInstallerOptions) {
    const trimmed = options.managedCliRoot?.trim() || null;
    this.managedCliRoot = trimmed && trimmed !== ":memory:" ? resolve(trimmed) : null;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.isMusl = options.isMusl ?? detectLinuxMusl();
    this.nodeExecPath = options.nodeExecPath ?? process.execPath;
    this.registryUrl = (options.registryUrl ?? DEFAULT_REGISTRY_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.enforceRegistryHost = options.enforceRegistryHost ?? (!options.fetch && !options.registryUrl);
    this.enforceAntigravityHost = options.enforceAntigravityHost ?? options.enforceRegistryHost ?? true;
    this.maxTarballBytes = options.maxTarballBytes ?? MAX_TARBALL_BYTES;
    this.maxUnpackedBytes = options.maxUnpackedBytes ?? MAX_UNPACKED_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
  }

  rootDir(): string | null {
    return this.managedCliRoot;
  }

  canInstall(providerId: ProviderId): boolean {
    if (!this.managedCliRoot || this.disposed) {
      return false;
    }
    const descriptor = descriptorForProvider(providerId);
    return Boolean(
      (typeof descriptor.npmPackage === "string" && descriptor.npmPackage.trim().length > 0) ||
      descriptor.binaryInstaller,
    );
  }

  resolveInstalled(providerId: ProviderId): ManagedProviderCliInfo | null {
    return resolveManagedProviderCli(this.managedCliRoot, providerId);
  }

  async ensureInstalled(
    providerId: ProviderId,
    opts: { signal?: AbortSignal; onProgress?: (message: string) => void } = {},
  ): Promise<ManagedProviderCliInfo> {
    if (this.disposed) {
      throw new Error("Ancilla is shutting down.");
    }
    if (!this.managedCliRoot) {
      throw new Error("Automatic provider setup requires persistent Ancilla storage.");
    }
    const descriptor = descriptorForProvider(providerId);
    if (!descriptor.npmPackage && !descriptor.binaryInstaller) {
      throw new Error(`${descriptor.displayName} does not support automatic setup.`);
    }

    const existing = this.resolveInstalled(providerId);
    if (existing) {
      return existing;
    }

    opts.signal?.throwIfAborted();

    let current = this.active.get(providerId);
    if (!current) {
      const abort = new AbortController();
      const progressListeners = new Set<(message: string) => void>();
      const entry: ActiveInstall = {
        abort,
        waiters: 0,
        progressListeners,
        promise: null as unknown as Promise<ManagedProviderCliInfo>,
      };
      const emitProgress = (msg: string) => {
        entry.lastProgress = msg;
        for (const listener of entry.progressListeners) {
          try {
            listener(msg);
          } catch {
            /* ignore listener error */
          }
        }
      };
      entry.promise = this.runInstall(
        providerId,
        descriptor.npmPackage,
        descriptor.binaryInstaller ?? null,
        descriptor.binaryName ?? providerId,
        abort.signal,
        emitProgress,
      )
        .finally(() => {
          if (this.active.get(providerId) === entry) {
            this.active.delete(providerId);
          }
        });
      this.active.set(providerId, entry);
      current = entry;
    }

    if (opts.onProgress) {
      current.progressListeners.add(opts.onProgress);
      if (current.lastProgress) {
        try {
          opts.onProgress(current.lastProgress);
        } catch {
          /* ignore */
        }
      }
    }

    current.waiters += 1;
    let rejectOnAbort: ((reason: unknown) => void) | null = null;
    const callerAbortPromise = opts.signal
      ? new Promise<never>((_resolve, reject) => {
          rejectOnAbort = reject;
        })
      : null;
    const onCallerAbort = () => {
      if (opts.onProgress) {
        current.progressListeners.delete(opts.onProgress);
      }
      current.waiters = Math.max(0, current.waiters - 1);
      const reason = opts.signal?.reason ?? new Error("Setup cancelled.");
      if (current.waiters === 0) {
        current.abort.abort(reason);
      }
      rejectOnAbort?.(reason);
    };
    opts.signal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      return callerAbortPromise
        ? await Promise.race([current.promise, callerAbortPromise])
        : await current.promise;
    } finally {
      opts.signal?.removeEventListener("abort", onCallerAbort);
      if (opts.onProgress) {
        current.progressListeners.delete(opts.onProgress);
      }
      if (!opts.signal?.aborted) {
        current.waiters = Math.max(0, current.waiters - 1);
      }
    }
  }

  async close(): Promise<void> {
    this.disposed = true;
    const inflight = [...this.active.values()];
    for (const item of inflight) {
      item.abort.abort(new Error("Ancilla is shutting down."));
    }
    await Promise.allSettled(inflight.map((item) => item.promise));
  }

  private async runInstall(
    providerId: ProviderId,
    npmPackage: string | null,
    binaryInstaller: ProviderBinaryInstaller | null,
    binaryName: string,
    signal: AbortSignal,
    onProgress?: (message: string) => void,
  ): Promise<ManagedProviderCliInfo> {
    const root = this.managedCliRoot!;
    await mkdir(root, { recursive: true });
    const stagingDir = join(root, `.staging-${providerId}-${randomUUID()}`);
    const finalDir = join(root, providerId);
    const backupDir = join(root, `.backup-${providerId}-${randomUUID()}`);

    const timeoutAbort = new AbortController();
    const timer = setTimeout(() => timeoutAbort.abort(new Error("Automatic setup timed out.")), this.timeoutMs);
    timer.unref?.();
    const combinedSignal = AbortSignal.any([signal, timeoutAbort.signal]);

    const descriptor = descriptorForProvider(providerId);
    try {
      await mkdir(stagingDir, { recursive: true });
      onProgress?.(`Downloading official ${descriptor.displayName}…`);

      let manifest: Record<string, unknown>;
      if (binaryInstaller?.kind === "antigravity-manifest") {
        const installed = await this.installAntigravityBinary(
          stagingDir,
          binaryInstaller,
          binaryName,
          combinedSignal,
          onProgress,
        );
        manifest = {
          providerId,
          packageName: "antigravity-cli",
          version: installed.version,
          binaryName,
          entryKind: "native-binary",
          entryPath: installed.relBinPath,
          binPath: installed.relBinPath,
          installedAt: new Date().toISOString(),
        };
      } else {
        const packageName = npmPackage!;
        const useDirectPureNode = PURE_NODE_DIRECT_PACKAGES.has(packageName) || this.options.npmRunner === null || Boolean(this.options.fetch);
        let installedViaNpm = false;

        if (!useDirectPureNode) {
          const npmPath = findHostNpm(this.nodeExecPath, this.platform, process.env);
          if (npmPath) {
            try {
              await this.installWithNpm(npmPath, stagingDir, packageName, combinedSignal);
              installedViaNpm = true;
            } catch (err) {
              if (combinedSignal.aborted) throw err;
              // Clean partial staging dir and seamlessly fall back to pure-Node registry installation.
              await rm(stagingDir, { recursive: true, force: true });
              await mkdir(stagingDir, { recursive: true });
            }
          }
        }

        if (!installedViaNpm) {
          await this.installPureNodePackage(stagingDir, packageName, combinedSignal, onProgress);
        }

        combinedSignal.throwIfAborted();
        onProgress?.(`Finalizing ${descriptor.displayName}…`);

        const pkgDir = join(stagingDir, "node_modules", ...packageName.split("/"));
        const pkgJsonPath = join(pkgDir, "package.json");
        const pkgJson = JSON.parse(await readFile(pkgJsonPath, "utf8")) as NpmRegistryVersionDoc;
        const version = typeof pkgJson.version === "string" && pkgJson.version.trim() ? pkgJson.version.trim() : null;

        const binRel = this.resolveBinRelativePath(pkgJson, binaryName);
        if (!binRel) {
          throw new Error(`Official package "${packageName}" did not declare a "${binaryName}" executable.`);
        }
        const absEntry = resolve(pkgDir, binRel);
        const entryRelFromRoot = relative(stagingDir, absEntry);
        if (
          entryRelFromRoot.startsWith("..") ||
          isAbsolute(entryRelFromRoot) ||
          !(await stat(absEntry).then((s) => s.isFile()).catch(() => false))
        ) {
          throw new Error(`Installed executable for "${packageName}" was not found after extraction.`);
        }

        const entryIsNodeScript = isNodeScriptFile(absEntry);
        if (this.platform !== "win32") {
          await chmod(absEntry, 0o755).catch(() => undefined);
        }

        // Write a portable launcher in `<installDir>/bin/` alongside direct Node execution metadata.
        const binDir = join(stagingDir, "bin");
        await mkdir(binDir, { recursive: true });
        const binFileName = this.platform === "win32" ? `${binaryName}.cmd` : binaryName;
        const absBinPath = join(binDir, binFileName);
        const binRelFromRoot = relative(stagingDir, absBinPath);

        if (this.platform === "win32") {
          const winEntryRel = entryRelFromRoot.replace(/\//g, "\\");
          const cmdBody = entryIsNodeScript
            ? `@echo off\r\nsetlocal\r\nset "ANCILLA_ROOT=%~dp0.."\r\nif defined ANCILLA_NODE (\r\n  "%ANCILLA_NODE%" "%ANCILLA_ROOT%\\${winEntryRel}" %*\r\n) else (\r\n  node "%ANCILLA_ROOT%\\${winEntryRel}" %*\r\n)\r\n`
            : `@echo off\r\nsetlocal\r\nset "ANCILLA_ROOT=%~dp0.."\r\n"%ANCILLA_ROOT%\\${winEntryRel}" %*\r\n`;
          await writeFile(absBinPath, cmdBody, "utf8");
        } else {
          const posixEntryRel = entryRelFromRoot.replace(/\\/g, "/");
          const dirPreamble =
            'SCRIPT_DIR="${0%/*}"\n[ "$SCRIPT_DIR" = "$0" ] && SCRIPT_DIR="."\nDIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"\n';
          const shBody = entryIsNodeScript
            ? `#!/bin/sh\n${dirPreamble}exec "\${ANCILLA_NODE:-node}" "$DIR/${posixEntryRel}" "$@"\n`
            : `#!/bin/sh\n${dirPreamble}exec "$DIR/${posixEntryRel}" "$@"\n`;
          await writeFile(absBinPath, shBody, { mode: 0o755 });
          await chmod(absBinPath, 0o755).catch(() => undefined);
        }

        manifest = {
          providerId,
          packageName,
          version,
          binaryName,
          entryKind: entryIsNodeScript ? "node-script" : "native-binary",
          entryPath: entryRelFromRoot.replace(/\\/g, "/"),
          binPath: binRelFromRoot.replace(/\\/g, "/"),
          installedAt: new Date().toISOString(),
        };
      }
      await writeFile(join(stagingDir, MANAGED_CLI_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

      combinedSignal.throwIfAborted();

      let backedUp = false;
      if (existsSync(finalDir)) {
        await rename(finalDir, backupDir);
        backedUp = true;
      }
      try {
        await rename(stagingDir, finalDir);
      } catch (swapErr) {
        if (backedUp && existsSync(backupDir) && !existsSync(finalDir)) {
          await rename(backupDir, finalDir).catch(() => undefined);
        }
        throw swapErr;
      }
      if (backedUp) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
      }

      const resolved = this.resolveInstalled(providerId);
      if (!resolved) {
        throw new Error(`Could not verify ${descriptor.displayName} after installation.`);
      }
      return resolved;
    } catch (err) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private resolveBinRelativePath(pkgJson: NpmRegistryVersionDoc, binaryName: string): string | null {
    if (typeof pkgJson.bin === "string" && pkgJson.bin.trim()) {
      return pkgJson.bin.trim();
    }
    if (pkgJson.bin && typeof pkgJson.bin === "object") {
      const exact = pkgJson.bin[binaryName];
      if (typeof exact === "string" && exact.trim()) {
        return exact.trim();
      }
      const first = Object.values(pkgJson.bin).find((v) => typeof v === "string" && v.trim().length > 0);
      return first?.trim() ?? null;
    }
    return null;
  }

  private async installWithNpm(
    npmPath: string,
    stagingDir: string,
    packageName: string,
    signal: AbortSignal,
  ): Promise<void> {
    // Isolate stagingDir so npm never walks up into an ancestor package.json.
    await writeFile(join(stagingDir, "package.json"), '{"private":true}\n', "utf8");
    const nodeDir = dirname(this.nodeExecPath);
    const currentPath = process.env["PATH"] ?? process.env["Path"] ?? "";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: currentPath ? `${nodeDir}${delimiter}${currentPath}` : nodeDir,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
      npm_config_ignore_scripts: "false",
      npm_config_offline: "false",
    };
    if (this.options.npmRunner) {
      await this.options.npmRunner({ npmPath, stagingDir, packageName, env, signal });
      return;
    }
    await new Promise<void>((resolvePromise, reject) => {
      const args = [
        "install",
        "--prefix",
        stagingDir,
        "--no-audit",
        "--no-fund",
        "--omit=dev",
        "--no-save",
        "--ignore-scripts=false",
        `${packageName}@latest`,
      ];
      // On Windows, prefer invoking npm-cli.js directly via Node to avoid cmd.exe quoting/space bugs
      // when npm.cmd lives in `C:\Program Files\nodejs` or stagingDir contains spaces.
      const npmCliJs =
        this.platform === "win32" && /\.(cmd|bat)$/i.test(npmPath)
          ? join(dirname(npmPath), "node_modules", "npm", "bin", "npm-cli.js")
          : null;
      const directNpmJs = npmCliJs && existsSync(npmCliJs) ? npmCliJs : null;
      if (this.platform === "win32" && /\.(cmd|bat)$/i.test(npmPath) && !directNpmJs) {
        reject(new Error("Windows npm-cli.js not found alongside npm.cmd; falling back to direct registry install."));
        return;
      }
      const child = spawn(
        directNpmJs ? this.nodeExecPath : npmPath,
        directNpmJs ? [directNpmJs, ...args] : args,
        {
          cwd: stagingDir,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-8192);
      });
      const onAbort = () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(signal.reason ?? new Error("Setup cancelled."));
          return;
        }
        if (code !== 0) {
          reject(new Error(`npm install exited with code ${code}: ${stderr.trim() || "unknown error"}`));
          return;
        }
        resolvePromise();
      });
    });
  }

  private async installAntigravityBinary(
    stagingDir: string,
    installer: ProviderBinaryInstaller,
    binaryName: string,
    signal: AbortSignal,
    onProgress?: (message: string) => void,
  ): Promise<{ version: string | null; relBinPath: string }> {
    const platformKey = antigravityPlatformKey(this.platform, this.arch, this.isMusl);
    const manifestUrl = `${installer.manifestBaseUrl.replace(/\/+$/, "")}/${platformKey}.json`;
    validateAntigravityInstallerUrl(manifestUrl, this.enforceAntigravityHost);

    const manifestRes = await this.fetchImpl(manifestUrl, {
      headers: { accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]),
    });
    if (manifestRes.url) {
      try {
        validateAntigravityInstallerUrl(manifestRes.url, this.enforceAntigravityHost);
      } catch (err) {
        await manifestRes.body?.cancel().catch(() => undefined);
        throw err;
      }
    }
    if (!manifestRes.ok) {
      throw new Error(`Antigravity manifest returned HTTP ${manifestRes.status} for ${manifestUrl}`);
    }
    const manifest = (await manifestRes.json()) as { version?: unknown; url?: unknown; sha512?: unknown };
    const version = typeof manifest.version === "string" && manifest.version.trim() ? manifest.version.trim() : null;
    const downloadUrl = typeof manifest.url === "string" && manifest.url.trim() ? manifest.url.trim() : "";
    const expectedSha512 = typeof manifest.sha512 === "string" && manifest.sha512.trim() ? manifest.sha512.trim().toLowerCase() : "";
    if (!downloadUrl) {
      throw new Error(`Antigravity manifest for "${platformKey}" did not include a download URL.`);
    }
    if (!/^[0-9a-f]{128}$/.test(expectedSha512)) {
      throw new Error(`Antigravity manifest for "${platformKey}" is missing a valid SHA-512 checksum.`);
    }

    const isExeDownload =
      this.platform === "win32" ||
      (/\.exe(?:[?#].*)?$/i.test(downloadUrl) && !/\.tar\.gz(?:[?#].*)?$|\.tgz(?:[?#].*)?$/i.test(downloadUrl));
    validateAntigravityInstallerUrl(downloadUrl, this.enforceAntigravityHost);
    const payloadBytes = await this.fetchBytesWithValidator(
      downloadUrl,
      signal,
      (u) => validateAntigravityInstallerUrl(u, this.enforceAntigravityHost),
      isExeDownload ? this.maxUnpackedBytes : this.maxTarballBytes,
    );
    signal.throwIfAborted();

    const actualSha512 = createHash("sha512").update(payloadBytes).digest("hex");
    if (actualSha512 !== expectedSha512) {
      throw new Error("Downloaded package failed sha512 integrity verification.");
    }

    onProgress?.("Finalizing Google Antigravity CLI…");
    const binDir = join(stagingDir, "bin");
    await mkdir(binDir, { recursive: true });
    const binFileName = this.platform === "win32" ? `${binaryName}.exe` : binaryName;
    const absBinPath = join(binDir, binFileName);

    if (isExeDownload) {
      await writeFile(absBinPath, payloadBytes);
      if (this.platform !== "win32") {
        await chmod(absBinPath, 0o755).catch(() => undefined);
      }
    } else {
      const tarBytes = await gunzipAsync(payloadBytes, { maxOutputLength: this.maxUnpackedBytes });
      signal.throwIfAborted();
      const unpackDir = join(stagingDir, ".unpack");
      await extractTarBuffer(tarBytes, unpackDir, { stripComponents: 0, maxTotalBytes: this.maxUnpackedBytes });
      const isRegularFile = (p: string): boolean => {
        try {
          return statSync(p).isFile();
        } catch {
          return false;
        }
      };
      const candidates = [
        join(unpackDir, "antigravity"),
        join(unpackDir, binaryName),
        join(unpackDir, "bin", "antigravity"),
        join(unpackDir, "bin", binaryName),
        join(unpackDir, "antigravity", "antigravity"),
        join(unpackDir, "antigravity", binaryName),
        join(unpackDir, "antigravity", "bin", "antigravity"),
        join(unpackDir, "antigravity", "bin", binaryName),
      ];
      let extracted = candidates.find((p) => isRegularFile(p));
      if (!extracted) {
        for (const entry of readdirSync(unpackDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const sub = join(unpackDir, entry.name);
          const nested = [
            join(sub, "antigravity"),
            join(sub, binaryName),
            join(sub, "bin", "antigravity"),
            join(sub, "bin", binaryName),
          ].find((p) => isRegularFile(p));
          if (nested) {
            extracted = nested;
            break;
          }
        }
      }
      if (!extracted) {
        throw new Error(`Antigravity archive for "${platformKey}" did not contain an executable binary.`);
      }
      await copyFile(extracted, absBinPath);
      await chmod(absBinPath, 0o755).catch(() => undefined);
      await rm(unpackDir, { recursive: true, force: true }).catch(() => undefined);
    }

    return {
      version,
      relBinPath: relative(stagingDir, absBinPath).replace(/\\/g, "/"),
    };
  }

  private async fetchJson<T>(urlStr: string, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    this.validateRegistryUrl(urlStr);
    const res = await this.fetchImpl(urlStr, {
      headers: { accept: "application/vnd.npm.install-v1+json, application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]),
    });
    if (!res.ok) {
      throw new Error(`Registry returned HTTP ${res.status} for ${urlStr}`);
    }
    return (await res.json()) as T;
  }

  private async fetchBytes(urlStr: string, signal: AbortSignal): Promise<Uint8Array> {
    return this.fetchBytesWithValidator(urlStr, signal, (u) => this.validateRegistryUrl(u));
  }

  private async fetchBytesWithValidator(
    urlStr: string,
    signal: AbortSignal,
    validateUrl: (urlStr: string) => void,
    maxBytes: number = this.maxTarballBytes,
  ): Promise<Uint8Array> {
    signal.throwIfAborted();
    validateUrl(urlStr);
    const res = await this.fetchImpl(urlStr, { signal });
    if (res.url) {
      try {
        validateUrl(res.url);
      } catch (err) {
        await res.body?.cancel().catch(() => undefined);
        throw err;
      }
    }
    if (!res.ok || !res.body) {
      throw new Error(`Could not download official package archive (HTTP ${res.status}).`);
    }
    const contentLengthHeader = res.headers?.get?.("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        await res.body.cancel().catch(() => undefined);
        throw new Error("Official package archive exceeded maximum allowed download size.");
      }
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > maxBytes) {
          throw new Error("Official package archive exceeded maximum allowed download size.");
        }
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks);
  }

  private validateRegistryUrl(urlStr: string): void {
    const parsed = new URL(urlStr);
    if (this.enforceRegistryHost) {
      if (parsed.protocol !== "https:" || parsed.hostname !== "registry.npmjs.org") {
        throw new Error(`Refusing untrusted package URL: ${urlStr}`);
      }
    } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
    }
  }

  private async fetchVersionDoc(pkgName: string, versionSpec: string, signal: AbortSignal): Promise<NpmRegistryVersionDoc> {
    const encoded = encodeURIComponent(pkgName);
    const trimmed = versionSpec.trim();
    if (!trimmed || trimmed === "latest" || /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(trimmed)) {
      const target = trimmed || "latest";
      try {
        return await this.fetchJson<NpmRegistryVersionDoc>(`${this.registryUrl}/${encoded}/${encodeURIComponent(target)}`, signal);
      } catch (err) {
        if (signal.aborted) throw err;
        // Fall through to packument lookup for registries that only serve full packuments.
      }
    }
    const packument = await this.fetchJson<NpmPackumentDoc>(`${this.registryUrl}/${encoded}`, signal);
    const versions = Object.keys(packument.versions ?? {});
    const chosen = resolveSimpleSemver(trimmed || "latest", versions, packument["dist-tags"]);
    if (!chosen || !packument.versions?.[chosen]) {
      throw new Error(`Could not resolve version "${versionSpec}" for package "${pkgName}".`);
    }
    return packument.versions[chosen]!;
  }

  private async installPureNodePackage(
    stagingDir: string,
    rootPackageName: string,
    signal: AbortSignal,
    onProgress?: (message: string) => void,
  ): Promise<void> {
    const visited = new Set<string>();
    const nodeModulesDir = join(stagingDir, "node_modules");
    await mkdir(nodeModulesDir, { recursive: true });

    const installOne = async (installName: string, fetchPkg: string, versionSpec: string, isRoot: boolean): Promise<NpmRegistryVersionDoc> => {
      const visitKey = `${installName}::${fetchPkg}@${versionSpec}`;
      if (visited.has(visitKey)) {
        return {};
      }
      visited.add(visitKey);

      const meta = await this.fetchVersionDoc(fetchPkg, versionSpec, signal);
      const tarballUrl = meta.dist?.tarball;
      if (!tarballUrl) {
        throw new Error(`Registry metadata for "${fetchPkg}" did not include a tarball URL.`);
      }
      const compressed = await this.fetchBytes(tarballUrl, signal);
      signal.throwIfAborted();
      verifyIntegrity(compressed, meta.dist?.integrity, meta.dist?.shasum);

      const tarBytes = await gunzipAsync(compressed, { maxOutputLength: this.maxUnpackedBytes });
      signal.throwIfAborted();
      const targetDir = join(nodeModulesDir, ...installName.split("/"));
      await extractTarBuffer(tarBytes, targetDir, { stripComponents: 1, maxTotalBytes: this.maxUnpackedBytes });

      // Install required runtime dependencies.
      for (const [depName, depSpec] of Object.entries(meta.dependencies ?? {})) {
        const parsed = parseNpmAliasSpec(depName, depSpec);
        await installOne(parsed.installName, parsed.fetchPkg, parsed.versionSpec, false);
      }

      // For packages that ship platform-specific native binaries in optionalDependencies, install the matching platform package.
      if (isRoot && !PURE_NODE_DIRECT_PACKAGES.has(rootPackageName)) {
        const platformDeps = selectPlatformOptionalDeps(meta.optionalDependencies, this.platform, this.arch, this.isMusl);
        for (const [optName, optSpec] of platformDeps) {
          const parsed = parseNpmAliasSpec(optName, optSpec);
          onProgress?.(`Downloading platform runtime for ${rootPackageName}…`);
          await installOne(parsed.installName, parsed.fetchPkg, parsed.versionSpec, false);
        }
      }

      return meta;
    };

    const rootMeta = await installOne(rootPackageName, rootPackageName, "latest", true);

    // Run official JS postinstall hook (used by native-binary wrapper packages like claude-code / opencode-ai).
    const postinstall = rootMeta.scripts?.["postinstall"]?.trim();
    if (postinstall && !PURE_NODE_DIRECT_PACKAGES.has(rootPackageName)) {
      const m = /^node\s+([^\s;|&<>`"$()]+)$/.exec(postinstall);
      if (m?.[1]) {
        const pkgDir = join(nodeModulesDir, ...rootPackageName.split("/"));
        const scriptPath = resolve(pkgDir, m[1]);
        const rel = relative(pkgDir, scriptPath);
        if (!rel.startsWith("..") && !isAbsolute(rel) && existsSync(scriptPath)) {
          const nodeDir = dirname(this.nodeExecPath);
          const currentPath = process.env["PATH"] ?? process.env["Path"] ?? "";
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            PATH: currentPath ? `${nodeDir}${delimiter}${currentPath}` : nodeDir,
          };
          if (this.options.nodeScriptRunner) {
            await this.options.nodeScriptRunner({ scriptPath, cwd: pkgDir, env, signal });
          } else {
            await this.runNodeScript(scriptPath, pkgDir, env, signal);
          }
        }
      }
    }
  }

  private async runNodeScript(
    scriptPath: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
  ): Promise<void> {
    await new Promise<void>((resolvePromise, reject) => {
      const child = spawn(this.nodeExecPath, [scriptPath], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4096);
      });
      const onAbort = () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(signal.reason ?? new Error("Setup cancelled."));
          return;
        }
        if (code !== 0) {
          reject(new Error(`Package setup script exited with code ${code}: ${stderr.trim() || "unknown error"}`));
          return;
        }
        resolvePromise();
      });
    });
  }
}

export function managedCliRootForDataDir(dataDir: string | null | undefined): string | null {
  const trimmed = dataDir?.trim();
  if (!trimmed || trimmed === ":memory:") {
    return null;
  }
  return join(resolve(trimmed), "provider-clis");
}

export function joinPosixRelative(...parts: string[]): string {
  return posix.join(...parts);
}
