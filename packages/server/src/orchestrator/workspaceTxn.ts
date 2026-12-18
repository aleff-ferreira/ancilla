import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  buildBwrapArgs,
  killProcessTree,
  probeBwrapAvailability,
  type AncillaStore,
  type CandidatePatchBundle,
  type HarborCheckOutcome,
  type HarborCheckSpec,
  type HarborStatus,
  type HostIntegrityCheckResult,
  type HostIntegritySnapshot,
  type MergeCompatibilityResult,
  type OrchestratorTxnLeaseRecord,
  type PromotionResult,
  type ProviderIsolationTier,
  type TxnRunHandle,
  type TxnWorktreeLease,
  type WorkspaceTxnManager,
  type WorkspaceTxnMode,
} from "@ancilla/daemon";

const execFileAsync = promisify(execFile);

/** Common git config flags passed on every transactional git command to guarantee cross-platform safety. */
export const GIT_TXN_FLAGS: readonly string[] = [
  "-c",
  "user.name=Ancilla",
  "-c",
  "user.email=ancilla@local",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.longpaths=true",
  "-c",
  "gc.auto=0",
];

const MAX_NONGIT_FILES = 10_000;
const MAX_NONGIT_BYTES = 256 * 1024 * 1024;
const DEFAULT_HARBOR_TIMEOUT_MS = 180_000;
const EBUSY_RETRY_DELAYS_MS = [50, 150, 400, 1000] as const;

const NONGIT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "target",
  "dist",
  "build",
  ".ancilla",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__",
]);

const NODE_MODULES_SKIP_CACHES = new Set([
  ".vite",
  ".cache",
  ".turbo",
  ".eslintcache",
  ".parcel-cache",
]);

const ALLOWED_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

const TEST_FILE_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|(?:\.(?:test|spec)\.(?:[cm]?[jt]sx?|py|rs|go)|_test\.(?:go|py|rs))$/i;

const TEST_CONFIG_RE =
  /(?:^|\/)(?:vitest\.config\.[^/]+|jest\.config\.[^/]+|tsconfig(?:\.[^/]+)?\.json|pytest\.ini|pyproject\.toml|Cargo\.toml)$/i;

const SUSPICIOUS_TEST_CHEAT_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "skipped test (it.skip/test.skip/describe.skip)", regex: /^\+.*\b(?:it|test|describe)\.skip\s*\(/m },
  { label: "skipped test (xit/xtest/xdescribe)", regex: /^\+.*\b(?:xit|xtest|xdescribe)\s*\(/m },
  { label: "node:test skip option", regex: /^\+.*\{\s*skip\s*:\s*true\b/m },
  { label: "pytest skip decorator", regex: /^\+.*@pytest\.mark\.skip\b/m },
  { label: "rust #[ignore] attribute", regex: /^\+.*#\[\s*ignore\b/m },
  { label: "forced zero exit in test", regex: /^\+.*process\.exit\(\s*0\s*\)/m },
];

const SENSITIVE_HARBOR_ENV_RE =
  /(?:^ANCILLA_|_API_KEY$|_API_TOKEN$|_SECRET$|_SECRET_ACCESS_KEY$|_SESSION_TOKEN$|_AUTH_TOKEN$|_ACCESS_TOKEN$|_REFRESH_TOKEN$|_PRIVATE_KEY$|_PASSWORD$|^AWS_|^GH_TOKEN$|^GITHUB_TOKEN$|^COPILOT_GITHUB_TOKEN$|^HF_TOKEN$|^NPM_TOKEN$|^GOOGLE_APPLICATION_CREDENTIALS$|^OPENAI_|^ANTHROPIC_)/i;

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isSecretRelPath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const leaf = (parts[parts.length - 1] ?? "").toLowerCase();
  if ((leaf === ".env" || leaf.startsWith(".env.")) && !ALLOWED_ENV_TEMPLATES.has(leaf)) {
    return true;
  }
  if (/\.(?:pem|key|p12|pfx)$/i.test(leaf) || /^id_(?:rsa|ed25519|ecdsa)/i.test(leaf)) {
    return true;
  }
  return false;
}

function isBaselineTestOrConfigPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (norm.startsWith("node_modules/") || norm.includes("/node_modules/") || norm.startsWith("dist/") || norm.includes("/dist/")) {
    return false;
  }
  return TEST_FILE_RE.test(norm) || TEST_CONFIG_RE.test(norm);
}

function sanitizeSlot(slot: string): string {
  const clean = slot.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return clean || "slot";
}

function shortRunTag(runId: string): string {
  const clean = runId.trim();
  return clean ? sha256Hex(clean).slice(0, 10) : randomBytes(5).toString("hex");
}

function defaultStageBaseDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const localTemp = process.env["LOCALAPPDATA"] ? join(process.env["LOCALAPPDATA"], "Temp") : tmpdir();
    return join(localTemp, "anc");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(tmpdir(), `anc-${uid}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function execGit(
  cwd: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; maxBuffer?: number; signal?: AbortSignal; allowFailure?: boolean } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const fullArgs = [...GIT_TXN_FLAGS, ...args];
  try {
    const res = await execFileAsync("git", fullArgs, {
      cwd,
      env: options.env ?? process.env,
      maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
      windowsHide: true,
      signal: options.signal,
    });
    return {
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
      exitCode: 0,
    };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    if (options.allowFailure) {
      return {
        stdout: String(e.stdout ?? ""),
        stderr: String(e.stderr ?? e.message ?? ""),
        exitCode,
      };
    }
    throw new Error(`git ${args.join(" ")} failed (exit ${exitCode}): ${String(e.stderr ?? e.message ?? "").trim()}`);
  }
}

async function hashFileSha256(absPath: string): Promise<string> {
  const bytes = await readFile(absPath);
  return sha256Hex(bytes);
}

async function copyFileCloneOrCopy(src: string, dst: string): Promise<void> {
  await mkdir(dirname(dst), { recursive: true });
  try {
    await copyFile(src, dst, fsConstants.COPYFILE_FICLONE);
  } catch {
    await copyFile(src, dst);
  }
}

async function copyDirRecursive(srcDir: string, dstDir: string, skipNames: ReadonlySet<string>): Promise<void> {
  await mkdir(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(src, dst, skipNames);
    } else if (entry.isFile()) {
      await copyFileCloneOrCopy(src, dst);
    }
  }
}

async function walkEligibleFiles(
  rootDir: string,
  options: {
    skipDirs: ReadonlySet<string>;
    maxFiles?: number;
    maxBytes?: number;
    skipSecrets?: boolean;
  },
): Promise<{ files: Array<{ rel: string; abs: string; size: number }>; truncated: boolean; totalBytes: number }> {
  const files: Array<{ rel: string; abs: string; size: number }> = [];
  const queue: string[] = [rootDir];
  let totalBytes = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = join(current, entry.name);
      const rel = relative(rootDir, abs).split(sep).join("/");
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!options.skipDirs.has(entry.name)) {
          queue.push(abs);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (options.skipSecrets && isSecretRelPath(rel)) continue;
      const st = await stat(abs).catch(() => null);
      if (!st) continue;
      totalBytes += st.size;
      files.push({ rel, abs, size: st.size });
      if (
        (options.maxFiles !== undefined && files.length > options.maxFiles) ||
        (options.maxBytes !== undefined && totalBytes > options.maxBytes)
      ) {
        return { files, truncated: true, totalBytes };
      }
    }
  }
  return { files, truncated: false, totalBytes };
}

/**
 * Parses test execution counts from Node `--test`/TAP, Jest/Vitest, Pytest, Cargo test, or Go test output.
 */
export function parseTestCountsFromOutput(output: string): {
  executedTests: number | null;
  passedTests: number | null;
  failedTests: number | null;
  skippedTests: number | null;
} {
  // Strip ANSI SGR escape sequences so TTY-colored reporters parse cleanly.
  const clean = output.replace(/\u001B\[[0-9;]*m/g, "");

  // 1. Node --test TAP (`# tests 42`) and spec (`ℹ tests 42`) summaries
  const tapTests = [...clean.matchAll(/^(?:#|ℹ)\s+tests\s+(\d+)\s*$/gm)];
  const tapPass = [...clean.matchAll(/^(?:#|ℹ)\s+pass\s+(\d+)\s*$/gm)];
  const tapFail = [...clean.matchAll(/^(?:#|ℹ)\s+fail\s+(\d+)\s*$/gm)];
  const tapSkip = [...clean.matchAll(/^(?:#|ℹ)\s+skipped\s+(\d+)\s*$/gm)];
  if (tapTests.length > 0) {
    const executed = tapTests.reduce((acc, m) => acc + Number(m[1]), 0);
    const passed = tapPass.reduce((acc, m) => acc + Number(m[1]), 0);
    const failed = tapFail.reduce((acc, m) => acc + Number(m[1]), 0);
    const skipped = tapSkip.reduce((acc, m) => acc + Number(m[1]), 0);
    return { executedTests: executed, passedTests: passed, failedTests: failed, skippedTests: skipped };
  }

  // 2. Vitest / Jest: `Tests: 1 failed, 12 passed, 13 total` OR `Tests  1 failed | 14 passed (15)`
  // Explicitly match `Tests` (NOT `Test Files` or `Test Suites`) so Vitest counts tests instead of files!
  const vitestJestMatches = [...clean.matchAll(/^\s*Tests(?::|\s{2,})\s*([^\n]+)/gim)];
  if (vitestJestMatches.length > 0) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let total = 0;
    for (const match of vitestJestMatches) {
      const seg = match[1]!;
      const p = Number(/(\d+)\s+passed/i.exec(seg)?.[1] ?? 0);
      const f = Number(/(\d+)\s+failed/i.exec(seg)?.[1] ?? 0);
      const s = Number(/(\d+)\s+(?:skipped|todo)/i.exec(seg)?.[1] ?? 0);
      const explicitTotal = /(\d+)\s+total/i.exec(seg)?.[1] ?? /\((\d+)\)\s*$/.exec(seg.trim())?.[1];
      const t = explicitTotal !== undefined ? Number(explicitTotal) : p + f + s;
      passed += p;
      failed += f;
      skipped += s;
      total += t;
    }
    if (total > 0 || passed > 0 || failed > 0 || skipped > 0) {
      return { executedTests: total, passedTests: passed, failedTests: failed, skippedTests: skipped };
    }
  }

  // 3. Cargo test: `test result: ok. 14 passed; 0 failed; 1 ignored;`
  const cargoMatches = [...clean.matchAll(/test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/gi)];
  if (cargoMatches.length > 0) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (const m of cargoMatches) {
      passed += Number(m[1]);
      failed += Number(m[2]);
      skipped += Number(m[3]);
    }
    return { executedTests: passed + failed + skipped, passedTests: passed, failedTests: failed, skippedTests: skipped };
  }

  // 4. Go test (`--- PASS: TestFoo (0.00s)`, `--- FAIL:`, `--- SKIP:`, or package summary `ok\tpkg\t0.01s`)
  const goPass = [...clean.matchAll(/^\s*--- PASS:\s+/gm)].length;
  const goFail = [...clean.matchAll(/^\s*--- FAIL:\s+/gm)].length;
  const goSkip = [...clean.matchAll(/^\s*--- SKIP:\s+/gm)].length;
  if (goPass + goFail + goSkip > 0) {
    return {
      executedTests: goPass + goFail + goSkip,
      passedTests: goPass,
      failedTests: goFail,
      skippedTests: goSkip,
    };
  }
  const goPkgOk = [...clean.matchAll(/^ok\s+\S+\s+(?:\d+\.\d+s|\(cached\))/gm)].length;
  const goPkgFail = [...clean.matchAll(/^FAIL\s+\S+\s+/gm)].length;
  if (goPkgOk + goPkgFail > 0) {
    return {
      executedTests: goPkgOk + goPkgFail,
      passedTests: goPkgOk,
      failedTests: goPkgFail,
      skippedTests: 0,
    };
  }

  // 5. Pytest: `12 passed, 1 failed, 2 skipped in 0.50s`
  const pytestPassed = Number(/(\d+)\s+passed\b/i.exec(clean)?.[1] ?? 0);
  const pytestFailed = Number(/(\d+)\s+failed\b/i.exec(clean)?.[1] ?? 0);
  const pytestSkipped = Number(/(\d+)\s+skipped\b/i.exec(clean)?.[1] ?? 0);
  if (pytestPassed + pytestFailed + pytestSkipped > 0) {
    return {
      executedTests: pytestPassed + pytestFailed + pytestSkipped,
      passedTests: pytestPassed,
      failedTests: pytestFailed,
      skippedTests: pytestSkipped,
    };
  }

  // 6. Raw TAP lines `ok 1 - ...` / `not ok 2 - ...` (parsed from ANSI-stripped output)
  const okLines = [...clean.matchAll(/^ok\s+\d+\b/gm)].length;
  const notOkLines = [...clean.matchAll(/^not ok\s+\d+\b/gm)].length;
  if (okLines + notOkLines > 0) {
    return {
      executedTests: okLines + notOkLines,
      passedTests: okLines,
      failedTests: notOkLines,
      skippedTests: null,
    };
  }

  return { executedTests: null, passedTests: null, failedTests: null, skippedTests: null };
}

/**
 * Parses an optional continuous objective metric (`ANCILLA_METRIC_SCORE=<float>`) from Harbor output,
 * falling back to `passedTests / executedTests` when numeric test counts are available.
 */
export function parseMetricScoreFromOutput(output: string): number | null {
  const clean = output.replace(/\u001B\[[0-9;]*m/g, "");
  const matches = [...clean.matchAll(/ANCILLA_METRIC_SCORE\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g)];
  if (matches.length > 0) {
    const raw = Number(matches[matches.length - 1]![1]);
    if (Number.isFinite(raw)) {
      return raw;
    }
  }
  const counts = parseTestCountsFromOutput(clean);
  if (counts.executedTests !== null && counts.executedTests > 0 && counts.passedTests !== null) {
    return Number((counts.passedTests / counts.executedTests).toFixed(6));
  }
  return null;
}

function scrubbedHarborEnv(options: {
  tmpDir: string;
  preserveSymlinks: boolean;
}): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_HARBOR_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  delete clean["NODE_TEST_CONTEXT"];
  delete clean["NODE_CHANNEL_FD"];
  delete clean["NODE_CHANNEL_SERIALIZATION_MODE"];
  clean["CI"] = "1";
  clean["TMPDIR"] = options.tmpDir;
  clean["TEMP"] = options.tmpDir;
  clean["TMP"] = options.tmpDir;
  clean["npm_config_offline"] = "true";
  // Prevent nested git calls inside Harbor/worktrees from launching Windows git-fsmonitor--daemon.exe.
  const prevCount = Number(clean["GIT_CONFIG_COUNT"] ?? 0);
  const idx = Number.isInteger(prevCount) && prevCount >= 0 ? prevCount : 0;
  clean["GIT_CONFIG_COUNT"] = String(idx + 1);
  clean[`GIT_CONFIG_KEY_${idx}`] = "core.fsmonitor";
  clean[`GIT_CONFIG_VALUE_${idx}`] = "false";
  if (options.preserveSymlinks) {
    clean["NODE_PRESERVE_SYMLINKS"] = "1";
    clean["NODE_PRESERVE_SYMLINKS_MAIN"] = "1";
  }
  return clean;
}

function parseDiffHeaderPaths(headerLine: string): { oldPath: string; newPath: string } {
  const unquote = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    return trimmed;
  };
  const quoted = /^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/.exec(headerLine.trim());
  if (quoted) {
    return { oldPath: unquote(`"${quoted[1]}"`), newPath: unquote(`"${quoted[2]}"`) };
  }
  const plain = /^a\/(.+?)\s+b\/(.+)$/.exec(headerLine.trim());
  if (plain) {
    return { oldPath: unquote(plain[1]!), newPath: unquote(plain[2]!) };
  }
  return { oldPath: "", newPath: "" };
}

function detectSuspiciousTestPatterns(patchBytes: string, touchedBaselineTests: readonly string[]): string[] {
  if (!patchBytes.trim()) return [];
  const findings: string[] = [];
  const touchedSet = new Set(touchedBaselineTests);
  // Scan diff hunks targeting test files (checking both a/ old path and b/ new path to catch renames!).
  const chunks = patchBytes.split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const nl = chunk.indexOf("\n");
    const header = nl >= 0 ? chunk.slice(0, nl) : chunk;
    const { oldPath, newPath } = parseDiffHeaderPaths(header);
    const targetPath = newPath || oldPath;
    const isTestTarget =
      (newPath !== "" && (isBaselineTestOrConfigPath(newPath) || touchedSet.has(newPath))) ||
      (oldPath !== "" && (isBaselineTestOrConfigPath(oldPath) || touchedSet.has(oldPath)));
    if (!isTestTarget) continue;
    for (const rule of SUSPICIOUS_TEST_CHEAT_PATTERNS) {
      if (rule.regex.test(chunk)) {
        findings.push(`${targetPath}: ${rule.label}`);
      }
    }
  }
  return [...new Set(findings)];
}

async function readPackageScriptsDigest(repoRoot: string, relPkgPath = "package.json"): Promise<{
  digest: string | null;
  testScript: string | null;
  scripts: Record<string, unknown> | null;
}> {
  const pkgPath = join(repoRoot, relPkgPath);
  if (!existsSync(pkgPath)) return { digest: null, testScript: null, scripts: null };
  try {
    const parsed = JSON.parse(await readFile(pkgPath, "utf8")) as { scripts?: Record<string, unknown> };
    const scripts = parsed?.scripts && typeof parsed.scripts === "object" ? parsed.scripts : null;
    if (!scripts) return { digest: null, testScript: null, scripts: null };
    const testScript = typeof scripts["test"] === "string" ? scripts["test"] : null;
    return {
      digest: sha256Hex(JSON.stringify(scripts)),
      testScript,
      scripts,
    };
  } catch {
    return { digest: null, testScript: null, scripts: null };
  }
}

async function readAllBaselinePackageScripts(
  repoRoot: string,
): Promise<Record<string, { digest: string; scripts: Record<string, unknown> }>> {
  const result: Record<string, { digest: string; scripts: Record<string, unknown> }> = {};
  const candidates = ["package.json"];
  for (const group of ["packages", "apps"]) {
    const groupDir = join(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    const entries = await readdir(groupDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rel = `${group}/${entry.name}/package.json`;
      if (existsSync(join(repoRoot, rel))) {
        candidates.push(rel);
      }
    }
  }
  for (const rel of candidates) {
    const meta = await readPackageScriptsDigest(repoRoot, rel);
    if (meta.digest && meta.scripts) {
      result[rel] = { digest: meta.digest, scripts: meta.scripts };
    }
  }
  return result;
}

function isStructuredTestRunnerCommand(cmd: readonly string[], baselineTestScript: string | null): boolean {
  const joined = cmd.join(" ").toLowerCase();
  if (
    /\bnode(?:\.exe)?\b[^\n]*\s--test\b/.test(joined) ||
    /\b(?:vitest|jest|pytest|mocha)\b/.test(joined) ||
    /\bcargo\s+test\b/.test(joined) ||
    /\bgo\s+test\b/.test(joined)
  ) {
    return true;
  }
  if (/\b(?:npm|pnpm|yarn)(?:\.cmd)?\s+test\b/.test(joined) && baselineTestScript) {
    return /\b(?:node\s+--test|vitest|jest|pytest|cargo\s+test|go\s+test|mocha)\b/i.test(baselineTestScript);
  }
  return false;
}

/**
 * Detects Node `--test` premature `process.exit(0)` bypasses where a child test file exits cleanly
 * before executing its declared `test(...)` / `it(...)` / `describe(...)` cases, causing Node's TAP
 * harness to emit only file-level `ok N - <testfile>` entries with zero nested subtests.
 */
export async function detectNodeTestPrematureExit(
  output: string,
  vaultDir: string | null,
  baselineTestManifest: Readonly<Record<string, string>>,
): Promise<boolean> {
  if (!vaultDir) return false;
  const clean = output.replace(/\u001B\[[0-9;]*m/g, "");
  const okLines = [...clean.matchAll(/^ok\s+\d+\s+-\s+(.+)$/gm)];
  if (okLines.length === 0) return false;
  const hasSuites = /^#\s+suites\s+([1-9]\d*)\s*$/m.test(clean);
  if (hasSuites) return false;

  const manifestPaths = Object.keys(baselineTestManifest);
  const declaredTestCallRe = /\b(?:test|it|describe)\s*\(/;
  let matchedPrematureFiles = 0;

  for (const m of okLines) {
    const label = m[1]!.trim().replace(/[\\/]+/g, "/");
    if (!/\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/i.test(label)) {
      // At least one non-filename subtest executed cleanly!
      return false;
    }
    const matchingRel = manifestPaths.find((p) => p === label || p.endsWith(`/${label}`));
    if (!matchingRel) continue;
    const vaultFile = join(vaultDir, matchingRel);
    const content = await readFile(vaultFile, "utf8").catch(() => "");
    if (declaredTestCallRe.test(content)) {
      matchedPrematureFiles += 1;
    }
  }
  return matchedPrematureFiles > 0 && matchedPrematureFiles === okLines.length;
}

async function detectDefaultHarborCommand(repoRoot: string, baselineTestPaths: readonly string[]): Promise<string[] | null> {
  const pkgPath = join(repoRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(await readFile(pkgPath, "utf8")) as { scripts?: Record<string, unknown> };
      const testScript = typeof parsed?.scripts?.["test"] === "string" ? parsed.scripts["test"].trim() : "";
      if (testScript && !/^echo\s+["']?Error:\s+no test specified/i.test(testScript)) {
        const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
        return [npmBin, "test"];
      }
    } catch {
      /* ignore malformed package.json */
    }
  }
  if (baselineTestPaths.some((p) => /\.test\.(?:mjs|cjs|js)$/i.test(p))) {
    const jsTests = baselineTestPaths.filter((p) => /\.test\.(?:mjs|cjs|js)$/i.test(p));
    return [process.execPath, "--test", ...jsTests];
  }
  if (existsSync(join(repoRoot, "Cargo.toml"))) {
    return ["cargo", "test"];
  }
  if (existsSync(join(repoRoot, "pyproject.toml")) || existsSync(join(repoRoot, "pytest.ini"))) {
    return ["pytest"];
  }
  if (existsSync(join(repoRoot, "go.mod"))) {
    return ["go", "test", "./..."];
  }
  return null;
}

/**
 * Computes directory-grouped read-only overlays from Vault -> Harbor so pure test directories
 * (`test/`, `__tests__/`, `scripts/test/`) bind as a single mount while co-located `*.test.*`
 * files bind individually, preventing Linux mount-table bloat on large repositories.
 */
async function buildGroupedHarborRoOverlays(
  harborRoot: string,
  vaultDir: string,
  baselineTestManifest: Readonly<Record<string, string>>,
): Promise<Array<{ source: string; target: string }>> {
  const manifestPaths = Object.keys(baselineTestManifest);
  if (manifestPaths.length === 0) return [];

  const manifestSet = new Set(manifestPaths);
  const dirsToCheck = new Set<string>();
  for (const rel of manifestPaths) {
    const d = dirname(rel).replace(/\\/g, "/");
    if (d && d !== ".") dirsToCheck.add(d);
  }

  // Determine which directories in Harbor contain ONLY files in baselineTestManifest (pure test dirs).
  const pureTestDirs = new Set<string>();
  const sortedDirs = [...dirsToCheck].sort((a, b) => a.split("/").length - b.split("/").length);
  for (const dirRel of sortedDirs) {
    // Skip if an ancestor is already bound as a pure test dir.
    if ([...pureTestDirs].some((anc) => dirRel === anc || dirRel.startsWith(`${anc}/`))) {
      continue;
    }
    const harborDirAbs = join(harborRoot, dirRel);
    const vaultDirAbs = join(vaultDir, dirRel);
    if (!existsSync(harborDirAbs) || !existsSync(vaultDirAbs)) continue;
    const walked = await walkEligibleFiles(harborDirAbs, { skipDirs: NONGIT_SKIP_DIRS });
    if (walked.files.length === 0) continue;
    const allBaseline = walked.files.every((f) => {
      const fullRel = `${dirRel}/${f.rel}`.replace(/\\/g, "/");
      return manifestSet.has(fullRel);
    });
    if (allBaseline) {
      pureTestDirs.add(dirRel);
    }
  }

  const overlays: Array<{ source: string; target: string }> = [];
  for (const dirRel of pureTestDirs) {
    overlays.push({
      source: join(vaultDir, dirRel),
      target: join(harborRoot, dirRel),
    });
  }
  for (const rel of manifestPaths) {
    if ([...pureTestDirs].some((anc) => rel === anc || rel.startsWith(`${anc}/`))) {
      continue;
    }
    const src = join(vaultDir, rel);
    const dst = join(harborRoot, rel);
    if (existsSync(src) && existsSync(dst)) {
      overlays.push({ source: src, target: dst });
    }
  }
  return overlays;
}

export interface NodeWorkspaceTxnManagerOptions {
  dataDir: string;
  store?: AncillaStore | null;
  stageBaseDir?: string;
  log?: (message: string) => void;
  /** Override bwrap availability for deterministic testing. */
  bwrapAvailableOverride?: boolean;
}

/**
 * Pure-Node cross-platform implementation of CALM-V's Transactional Semantic Refinery &
 * Two-Stage Immutable `E_strict` Harbor (Linux, WSL2 & Windows — zero native `.node` addons).
 */
export class NodeWorkspaceTxnManager implements WorkspaceTxnManager {
  private readonly dataDir: string;
  private readonly store: AncillaStore | null;
  private readonly stageBaseDir: string;
  private readonly log?: (message: string) => void;
  private readonly bwrapAvailableOverride?: boolean;
  private readonly activeLeases = new Map<string, TxnWorktreeLease>();
  private readonly runRepos = new Map<string, string>();
  private readonly reflinkSupportByDevPair = new Map<string, boolean>();

  constructor(options: NodeWorkspaceTxnManagerOptions) {
    this.dataDir = resolve(options.dataDir);
    this.store = options.store ?? null;
    this.stageBaseDir = resolve(options.stageBaseDir ?? defaultStageBaseDir());
    this.log = options.log;
    this.bwrapAvailableOverride = options.bwrapAvailableOverride;
  }

  isBwrapAvailable(): boolean {
    if (this.bwrapAvailableOverride !== undefined) {
      return this.bwrapAvailableOverride;
    }
    return probeBwrapAvailability();
  }

  private async findProbeFileInDir(dir: string): Promise<string | null> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile()) return join(dir, entry.name);
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        const sub = await readdir(join(dir, entry.name), { withFileTypes: true }).catch(() => []);
        for (const item of sub) {
          if (item.isFile()) return join(dir, entry.name, item.name);
        }
      }
    }
    return null;
  }

  private async probeReflinkSupported(srcDir: string, dstDir: string): Promise<boolean> {
    if (process.platform === "win32") return false;
    const srcStat = await stat(srcDir).catch(() => null);
    const dstStat = await stat(dstDir).catch(() => null);
    if (!srcStat || !dstStat) return false;
    // Reflinks cannot cross filesystem mount boundaries (EXDEV).
    if (srcStat.dev !== dstStat.dev) return false;
    const key = `${srcStat.dev}:${dstStat.dev}`;
    const cached = this.reflinkSupportByDevPair.get(key);
    if (cached !== undefined) return cached;

    const existingSrcFile = await this.findProbeFileInDir(srcDir);
    if (!existingSrcFile) {
      this.reflinkSupportByDevPair.set(key, false);
      return false;
    }
    const probeDst = join(dstDir, `.ancilla-reflink-dst-${randomBytes(4).toString("hex")}`);
    let supported = false;
    try {
      await execFileAsync("cp", ["--reflink=always", existingSrcFile, probeDst], { timeout: 2_000 });
      supported = true;
    } catch {
      supported = false;
    } finally {
      await unlink(probeDst).catch(() => undefined);
    }
    this.reflinkSupportByDevPair.set(key, supported);
    return supported;
  }

  private async snapshotGitWorkingTree(
    runId: string,
    repoRoot: string,
    signal?: AbortSignal,
  ): Promise<{ baseTree: string; baseCommit: string; snapshotPaths: string[] }> {
    const idxPathRes = await execGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", "index"], {
      signal,
    });
    const realIndexPath = idxPathRes.stdout.trim();
    const tmpIdxDir = join(this.dataDir, "txn-tmp");
    await mkdir(tmpIdxDir, { recursive: true });
    const tmpIdxPath = join(tmpIdxDir, `idx-${shortRunTag(runId)}-${randomBytes(4).toString("hex")}`);

    try {
      if (existsSync(realIndexPath)) {
        await copyFile(realIndexPath, tmpIdxPath);
      }
      const envWithIdx: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIdxPath };
      await execGit(repoRoot, ["add", "-A"], { env: envWithIdx, signal });
      const treeRes = await execGit(repoRoot, ["write-tree"], { env: envWithIdx, signal });
      const baseTree = treeRes.stdout.trim();

      const headRes = await execGit(repoRoot, ["rev-parse", "--verify", "HEAD"], {
        allowFailure: true,
        signal,
      });
      const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
      const commitArgs = headSha
        ? ["commit-tree", baseTree, "-p", headSha, "-m", "ancilla-txn-base"]
        : ["commit-tree", baseTree, "-m", "ancilla-txn-base"];
      const commitRes = await execGit(repoRoot, commitArgs, { signal });
      const baseCommit = commitRes.stdout.trim();

      const lsRes = await execGit(repoRoot, ["ls-tree", "-r", "--name-only", "-z", baseTree], {
        signal,
      });
      const snapshotPaths = lsRes.stdout.split("\0").filter(Boolean);
      return { baseTree, baseCommit, snapshotPaths };
    } finally {
      await unlink(tmpIdxPath).catch(() => undefined);
    }
  }

  private async buildBaselineVault(
    runId: string,
    repoRoot: string,
    fileList: readonly string[],
  ): Promise<{ vaultDir: string; manifest: Record<string, string> }> {
    const vaultDir = join(this.dataDir, "txn-vault", runId, "baseline");
    await mkdir(vaultDir, { recursive: true });
    const manifest: Record<string, string> = {};
    for (const rel of fileList) {
      if (!isBaselineTestOrConfigPath(rel) || isSecretRelPath(rel)) continue;
      const srcAbs = join(repoRoot, rel);
      const st = await lstat(srcAbs).catch(() => null);
      if (!st || !st.isFile()) continue;
      const dstAbs = join(vaultDir, rel);
      await copyFileCloneOrCopy(srcAbs, dstAbs);
      manifest[rel] = await hashFileSha256(dstAbs);
    }
    return { vaultDir, manifest };
  }

  async beginRun(params: {
    runId: string;
    repoRoot: string;
    preferredMode?: "auto" | WorkspaceTxnMode;
    baselineTestCommand?: readonly string[];
    signal?: AbortSignal;
  }): Promise<TxnRunHandle> {
    const repoRoot = await realpath(resolve(params.repoRoot));
    this.runRepos.set(params.runId, repoRoot);
    const createdAt = new Date().toISOString();
    const isPnpm = existsSync(join(repoRoot, "node_modules", ".pnpm"));
    const pkgMeta = await readPackageScriptsDigest(repoRoot);
    const baselinePackageScriptsMap = await readAllBaselinePackageScripts(repoRoot);

    if (params.preferredMode === "degraded-in-place") {
      return {
        runId: params.runId,
        repoRoot,
        txnMode: "degraded-in-place",
        gitCommonDir: null,
        baseCommit: null,
        baseTree: null,
        vaultDir: null,
        baselineTestManifest: {},
        baselineTestCount: null,
        baselinePackageScriptsDigest: pkgMeta.digest,
        baselinePackageScriptsMap,
        baselineFileHashes: null,
        isPnpm,
        createdAt,
      };
    }

    const gitCheck =
      params.preferredMode === "nongit-shadow"
        ? { exitCode: 1, stdout: "" }
        : await execGit(repoRoot, ["rev-parse", "--is-inside-work-tree"], {
            allowFailure: true,
            signal: params.signal,
          });

    let useGitWorktree = false;
    if (gitCheck.exitCode === 0 && gitCheck.stdout.trim() === "true") {
      // Ensure repoRoot is the git toplevel; if workspace is a subdirectory of a larger parent git repo,
      // fall back to nongit-shadow so git ls-tree / apply paths never mismatch repoRoot.
      const topRes = await execGit(repoRoot, ["rev-parse", "--show-toplevel"], {
        allowFailure: true,
        signal: params.signal,
      });
      const realTop =
        topRes.exitCode === 0 && topRes.stdout.trim()
          ? await realpath(topRes.stdout.trim()).catch(() => resolve(topRes.stdout.trim()))
          : "";
      useGitWorktree = Boolean(realTop && realTop === repoRoot);
    }

    if (useGitWorktree) {
      const commonDirRes = await execGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        signal: params.signal,
      });
      const gitCommonDir = await realpath(commonDirRes.stdout.trim()).catch(() => commonDirRes.stdout.trim());
      const { baseTree, baseCommit, snapshotPaths } = await this.snapshotGitWorkingTree(
        params.runId,
        repoRoot,
        params.signal,
      );

      const { vaultDir, manifest } = await this.buildBaselineVault(params.runId, repoRoot, snapshotPaths);
      return {
        runId: params.runId,
        repoRoot,
        txnMode: "git-worktree",
        gitCommonDir,
        baseCommit,
        baseTree,
        vaultDir,
        baselineTestManifest: manifest,
        baselineTestCount: null,
        baselinePackageScriptsDigest: pkgMeta.digest,
        baselinePackageScriptsMap,
        baselineFileHashes: null,
        isPnpm,
        createdAt,
      };
    }

    // Non-git workspace: evaluate file/byte thresholds for nongit-shadow vs degraded-in-place.
    const walked = await walkEligibleFiles(repoRoot, {
      skipDirs: NONGIT_SKIP_DIRS,
      maxFiles: MAX_NONGIT_FILES,
      maxBytes: MAX_NONGIT_BYTES,
      skipSecrets: true,
    });
    if (walked.truncated) {
      this.log?.(
        `orchestrator-txn: non-git workspace exceeds shadow threshold (${walked.files.length} files, ${Math.round(walked.totalBytes / (1024 * 1024))} MiB); degrading to serialized in-place mode.`,
      );
      return {
        runId: params.runId,
        repoRoot,
        txnMode: "degraded-in-place",
        gitCommonDir: null,
        baseCommit: null,
        baseTree: null,
        vaultDir: null,
        baselineTestManifest: {},
        baselineTestCount: null,
        baselinePackageScriptsDigest: pkgMeta.digest,
        baselinePackageScriptsMap,
        baselineFileHashes: null,
        isPnpm,
        createdAt,
      };
    }

    const baselineFileHashes: Record<string, string> = {};
    for (const file of walked.files) {
      baselineFileHashes[file.rel] = await hashFileSha256(file.abs);
    }
    const { vaultDir, manifest } = await this.buildBaselineVault(
      params.runId,
      repoRoot,
      walked.files.map((f) => f.rel),
    );
    return {
      runId: params.runId,
      repoRoot,
      txnMode: "nongit-shadow",
      gitCommonDir: null,
      baseCommit: null,
      baseTree: null,
      vaultDir,
      baselineTestManifest: manifest,
      baselineTestCount: null,
      baselinePackageScriptsDigest: pkgMeta.digest,
      baselinePackageScriptsMap,
      baselineFileHashes,
      isPnpm,
      createdAt,
    };
  }

  /**
   * Re-snapshots M's updated working tree after a wave's verified promotions so subsequent waves
   * branch off Wave k's promoted edits while preserving the immutable Wave-0 baseline Test Vault.
   */
  async refreshBaseSnapshot(run: TxnRunHandle, signal?: AbortSignal): Promise<TxnRunHandle> {
    if (run.txnMode === "git-worktree") {
      const { baseTree, baseCommit } = await this.snapshotGitWorkingTree(run.runId, run.repoRoot, signal);
      return {
        ...run,
        baseTree,
        baseCommit,
      };
    }
    if (run.txnMode === "nongit-shadow") {
      const walked = await walkEligibleFiles(run.repoRoot, {
        skipDirs: NONGIT_SKIP_DIRS,
        maxFiles: MAX_NONGIT_FILES,
        maxBytes: MAX_NONGIT_BYTES,
        skipSecrets: true,
      });
      if (!walked.truncated) {
        const nextHashes: Record<string, string> = {};
        for (const file of walked.files) {
          nextHashes[file.rel] = await hashFileSha256(file.abs);
        }
        return {
          ...run,
          baselineFileHashes: nextHashes,
        };
      }
    }
    return run;
  }

  private async hydrateSingleNodeModulesDir(params: {
    srcNmDir: string;
    dstNmDir: string;
    realRepoRoot: string;
    repoPrefix: string;
    realMainNm: string | null;
    mainNmPrefix: string | null;
    worktreePath: string;
    linksManifest: string[];
    linkType: "junction" | "dir";
    isInternalWorkspaceTarget: (realTarget: string) => string | null;
  }): Promise<void> {
    const {
      srcNmDir,
      dstNmDir,
      realMainNm,
      mainNmPrefix,
      worktreePath,
      linksManifest,
      linkType,
      isInternalWorkspaceTarget,
    } = params;

    const createDirLink = async (targetAbs: string, linkAbs: string): Promise<void> => {
      await mkdir(dirname(linkAbs), { recursive: true });
      await symlink(targetAbs, linkAbs, linkType);
      linksManifest.push(linkAbs);
    };

    const resolveExternalLinkTarget = (realTarget: string): string => {
      // If a nested pnpm package symlinks into M/node_modules/.pnpm/..., re-target through W/node_modules/.pnpm/...
      // when available so resolution stays inside W's hydrated tree while still reaching the virtual store cleanly.
      if (realMainNm && mainNmPrefix && realTarget.startsWith(mainNmPrefix)) {
        const relInsideNm = relative(realMainNm, realTarget);
        const viaWt = join(worktreePath, "node_modules", relInsideNm);
        if (existsSync(viaWt)) {
          return viaWt;
        }
      }
      return realTarget;
    };

    await mkdir(dstNmDir, { recursive: true });
    const topEntries = await readdir(srcNmDir, { withFileTypes: true }).catch(() => []);

    for (const entry of topEntries) {
      if (NODE_MODULES_SKIP_CACHES.has(entry.name)) continue;
      const srcAbs = join(srcNmDir, entry.name);
      const dstAbs = join(dstNmDir, entry.name);

      if (entry.name === ".bin") {
        await mkdir(dstAbs, { recursive: true });
        const binEntries = await readdir(srcAbs, { withFileTypes: true }).catch(() => []);
        for (const b of binEntries) {
          const bSrc = join(srcAbs, b.name);
          const bDst = join(dstAbs, b.name);
          if (process.platform === "win32") {
            const bStat = await stat(bSrc).catch(() => null);
            if (bStat?.isFile()) {
              await copyFileCloneOrCopy(bSrc, bDst);
            }
          } else if (b.isSymbolicLink()) {
            const rawTarget = await readlink(bSrc).catch(() => null);
            if (rawTarget) {
              await symlink(rawTarget, bDst).catch(() => undefined);
              linksManifest.push(bDst);
            }
          } else if (b.isFile()) {
            await copyFileCloneOrCopy(bSrc, bDst);
          }
        }
        continue;
      }

      if (entry.name.startsWith("@") && entry.isDirectory()) {
        const scopedChildren = await readdir(srcAbs, { withFileTypes: true }).catch(() => []);
        let hasSpecialChild = false;
        const childPlans: Array<{ name: string; targetAbs: string; isDir: boolean }> = [];
        for (const child of scopedChildren) {
          const cSrc = join(srcAbs, child.name);
          const cReal = await realpath(cSrc).catch(() => null);
          if (!cReal) continue;
          const relWs = isInternalWorkspaceTarget(cReal);
          if (relWs) {
            hasSpecialChild = true;
            const wtTarget = join(worktreePath, relWs);
            childPlans.push({ name: child.name, targetAbs: existsSync(wtTarget) ? wtTarget : cReal, isDir: true });
          } else {
            const cStat = await stat(cSrc).catch(() => null);
            const targetAbs = child.isSymbolicLink() ? resolveExternalLinkTarget(cReal) : cSrc;
            if (targetAbs !== cSrc) hasSpecialChild = true;
            childPlans.push({ name: child.name, targetAbs, isDir: Boolean(cStat?.isDirectory()) });
          }
        }
        if (hasSpecialChild) {
          await mkdir(dstAbs, { recursive: true });
          for (const plan of childPlans) {
            const cDst = join(dstAbs, plan.name);
            if (plan.isDir) {
              await createDirLink(plan.targetAbs, cDst);
            } else {
              await copyFileCloneOrCopy(plan.targetAbs, cDst);
            }
          }
        } else {
          await createDirLink(srcAbs, dstAbs);
        }
        continue;
      }

      if (entry.isSymbolicLink()) {
        const realTarget = await realpath(srcAbs).catch(() => null);
        if (!realTarget) continue;
        const relWs = isInternalWorkspaceTarget(realTarget);
        const st = await stat(realTarget).catch(() => null);
        if (relWs) {
          const wtTarget = join(worktreePath, relWs);
          if (st?.isDirectory()) {
            await createDirLink(existsSync(wtTarget) ? wtTarget : realTarget, dstAbs);
          } else if (st?.isFile()) {
            await copyFileCloneOrCopy(existsSync(wtTarget) ? wtTarget : realTarget, dstAbs);
          }
        } else if (st?.isDirectory()) {
          await createDirLink(resolveExternalLinkTarget(realTarget), dstAbs);
        } else if (st?.isFile()) {
          await copyFileCloneOrCopy(realTarget, dstAbs);
        }
        continue;
      }

      if (entry.isDirectory()) {
        await createDirLink(srcAbs, dstAbs);
      } else if (entry.isFile()) {
        // Copy small metadata files like .package-lock.json rather than symlinking files (Windows-friendly).
        await copyFileCloneOrCopy(srcAbs, dstAbs);
      }
    }
  }

  private async hydrateMonorepoNodeModules(
    repoRoot: string,
    worktreePath: string,
    isPnpm: boolean,
  ): Promise<{ linksManifest: string[]; allowedReadOnlyLinkRoots: string[]; preserveSymlinks: boolean }> {
    const mainNodeModules = join(repoRoot, "node_modules");
    const hasRootNm = existsSync(mainNodeModules);

    // Discover nested workspace node_modules directories (critical for pnpm and non-hoisted npm monorepos).
    const nestedWorkspaceNms: Array<{ srcNm: string; dstNm: string; realNm: string }> = [];
    for (const group of ["packages", "apps"]) {
      const groupDir = join(repoRoot, group);
      if (!existsSync(groupDir)) continue;
      const subs = await readdir(groupDir, { withFileTypes: true }).catch(() => []);
      for (const sub of subs) {
        if (!sub.isDirectory()) continue;
        const srcNm = join(groupDir, sub.name, "node_modules");
        const wtSub = join(worktreePath, group, sub.name);
        if (existsSync(srcNm) && existsSync(wtSub)) {
          const realNm = await realpath(srcNm).catch(() => srcNm);
          nestedWorkspaceNms.push({ srcNm, dstNm: join(wtSub, "node_modules"), realNm });
        }
      }
    }

    if (!hasRootNm && nestedWorkspaceNms.length === 0) {
      await this.copyWorkspaceDistArtifacts(repoRoot, worktreePath);
      return { linksManifest: [], allowedReadOnlyLinkRoots: [], preserveSymlinks: false };
    }

    const realRepoRoot = await realpath(repoRoot);
    const repoPrefix = realRepoRoot.endsWith(sep) ? realRepoRoot : `${realRepoRoot}${sep}`;
    const realMainNm = hasRootNm ? await realpath(mainNodeModules) : null;
    const mainNmPrefix = realMainNm ? (realMainNm.endsWith(sep) ? realMainNm : `${realMainNm}${sep}`) : null;
    const nestedNmPrefixes = nestedWorkspaceNms.map((n) => (n.realNm.endsWith(sep) ? n.realNm : `${n.realNm}${sep}`));
    const wtNodeModules = join(worktreePath, "node_modules");
    const linksManifest: string[] = [];
    const linkType: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";

    const isInternalWorkspaceTarget = (realTarget: string): string | null => {
      if (realMainNm && (realTarget === realMainNm || (mainNmPrefix && realTarget.startsWith(mainNmPrefix)))) {
        return null;
      }
      if (nestedNmPrefixes.some((p, i) => realTarget === nestedWorkspaceNms[i]!.realNm || realTarget.startsWith(p))) {
        return null;
      }
      if (realTarget.startsWith(repoPrefix)) {
        return relative(realRepoRoot, realTarget);
      }
      return null;
    };

    // Tier 0: CoW Reflink Fast Path on POSIX filesystems supporting cross-dir --reflink=always (btrfs/XFS/APFS)
    if (hasRootNm && nestedWorkspaceNms.length === 0 && process.platform !== "win32") {
      const canReflink = await this.probeReflinkSupported(mainNodeModules, worktreePath);
      if (canReflink) {
        try {
          await execFileAsync("cp", ["-a", "--reflink=always", mainNodeModules, wtNodeModules], { timeout: 60_000 });
          const rewriteWorkspaceLinks = async (dirAbs: string, depth: number): Promise<void> => {
            const items = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
            for (const item of items) {
              const p = join(dirAbs, item.name);
              if (item.isSymbolicLink()) {
                const resolvedTarget = await realpath(p).catch(() => null);
                if (!resolvedTarget) continue;
                const relWs = isInternalWorkspaceTarget(resolvedTarget);
                if (relWs) {
                  const wtTarget = join(worktreePath, relWs);
                  if (existsSync(wtTarget)) {
                    await unlink(p);
                    await symlink(wtTarget, p, "dir");
                    linksManifest.push(p);
                  }
                }
              } else if (depth === 0 && item.name.startsWith("@") && item.isDirectory()) {
                await rewriteWorkspaceLinks(p, 1);
              }
            }
          };
          await rewriteWorkspaceLinks(wtNodeModules, 0);
          await this.copyWorkspaceDistArtifacts(repoRoot, worktreePath);
          return { linksManifest, allowedReadOnlyLinkRoots: [], preserveSymlinks: false };
        } catch {
          await rm(wtNodeModules, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }

    // Tier 1: Package-Manager-Aware Shallow-Shadow Hydration (root + nested workspace node_modules)
    const allowedReadOnlyLinkRoots: string[] = [];
    if (hasRootNm && realMainNm) {
      await this.hydrateSingleNodeModulesDir({
        srcNmDir: mainNodeModules,
        dstNmDir: wtNodeModules,
        realRepoRoot,
        repoPrefix,
        realMainNm,
        mainNmPrefix,
        worktreePath,
        linksManifest,
        linkType,
        isInternalWorkspaceTarget,
      });
      allowedReadOnlyLinkRoots.push(realMainNm);
    }

    for (const nested of nestedWorkspaceNms) {
      await this.hydrateSingleNodeModulesDir({
        srcNmDir: nested.srcNm,
        dstNmDir: nested.dstNm,
        realRepoRoot,
        repoPrefix,
        realMainNm,
        mainNmPrefix,
        worktreePath,
        linksManifest,
        linkType,
        isInternalWorkspaceTarget,
      });
      if (!allowedReadOnlyLinkRoots.includes(nested.realNm)) {
        allowedReadOnlyLinkRoots.push(nested.realNm);
      }
    }

    await this.copyWorkspaceDistArtifacts(repoRoot, worktreePath);
    return {
      linksManifest,
      allowedReadOnlyLinkRoots,
      preserveSymlinks: !isPnpm,
    };
  }

  private async copyWorkspaceDistArtifacts(repoRoot: string, worktreePath: string): Promise<void> {
    for (const group of ["packages", "apps"]) {
      const groupDir = join(repoRoot, group);
      if (!existsSync(groupDir)) continue;
      const subs = await readdir(groupDir, { withFileTypes: true }).catch(() => []);
      for (const sub of subs) {
        if (!sub.isDirectory()) continue;
        const srcDist = join(groupDir, sub.name, "dist");
        const wtSub = join(worktreePath, group, sub.name);
        if (existsSync(srcDist) && existsSync(wtSub)) {
          await copyDirRecursive(srcDist, join(wtSub, "dist"), NONGIT_SKIP_DIRS).catch(() => undefined);
        }
      }
    }
  }

  async acquireWorktree(run: TxnRunHandle, slot: string): Promise<TxnWorktreeLease> {
    if (run.txnMode === "degraded-in-place") {
      throw new Error("Cannot acquire isolated worktree when txnMode is degraded-in-place.");
    }
    const safeSlot = sanitizeSlot(slot);
    const leaseId = `lease_${shortRunTag(run.runId)}_${safeSlot}_${randomBytes(3).toString("hex")}`;
    const runDir = join(this.stageBaseDir, shortRunTag(run.runId));
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const worktreePath = join(runDir, `${safeSlot}-${randomBytes(2).toString("hex")}`);
    const tmpDir = join(worktreePath, ".ancilla-tmp");
    const createdAt = new Date().toISOString();

    const leaseRecord: OrchestratorTxnLeaseRecord = {
      leaseId,
      runId: run.runId,
      repoRoot: run.repoRoot,
      gitCommonDir: run.gitCommonDir,
      txnMode: run.txnMode,
      worktreePath,
      linksManifest: [],
      baseCommit: run.baseCommit,
      status: "active",
      createdAt,
      cleanedAt: null,
    };
    try {
      this.store?.insertOrchestratorTxnLease(leaseRecord);
    } catch {
      /* foreign key absent in isolated unit tests without orchestrator_runs row */
    }

    try {
      if (run.txnMode === "git-worktree") {
        if (!run.baseCommit) throw new Error("Missing baseCommit for git-worktree run.");
        await execGit(run.repoRoot, ["worktree", "add", "--detach", "--no-checkout", worktreePath, run.baseCommit]);
        await execGit(worktreePath, ["checkout", "--force", run.baseCommit]);
      } else {
        await mkdir(worktreePath, { recursive: true });
        for (const rel of Object.keys(run.baselineFileHashes ?? {})) {
          const src = join(run.repoRoot, rel);
          if (!existsSync(src)) continue;
          await copyFileCloneOrCopy(src, join(worktreePath, rel));
        }
      }

      await mkdir(tmpDir, { recursive: true });
      const hydration = await this.hydrateMonorepoNodeModules(run.repoRoot, worktreePath, run.isPnpm);
      const manifestPath = join(worktreePath, ".ancilla-txn-links.json");
      await writeFile(manifestPath, JSON.stringify(hydration.linksManifest, null, 2), "utf8");
      try {
        this.store?.updateOrchestratorTxnLeaseStatus(leaseId, "active", { linksManifest: hydration.linksManifest });
      } catch {
        /* ignore */
      }

      const lease: TxnWorktreeLease = {
        leaseId,
        runId: run.runId,
        slot: safeSlot,
        worktreePath,
        tmpDir,
        txnMode: run.txnMode,
        linksManifest: hydration.linksManifest,
        preserveSymlinks: hydration.preserveSymlinks,
        allowedReadOnlyLinkRoots: hydration.allowedReadOnlyLinkRoots,
        createdAt,
      };
      this.activeLeases.set(leaseId, lease);
      return lease;
    } catch (err) {
      await this.forceRemoveLeasePath(run.repoRoot, run.txnMode, worktreePath, []);
      try {
        this.store?.updateOrchestratorTxnLeaseStatus(leaseId, "cleaned");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  async extractCandidatePatch(run: TxnRunHandle, lease: TxnWorktreeLease): Promise<CandidatePatchBundle> {
    if (run.txnMode === "git-worktree") {
      if (!run.baseCommit) throw new Error("Missing baseCommit for git-worktree extraction.");
      const wtIdxRes = await execGit(lease.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      const wtIdxPath = wtIdxRes.stdout.trim();
      const tmpIdxDir = join(this.dataDir, "txn-tmp");
      await mkdir(tmpIdxDir, { recursive: true });
      const tmpIdx2 = join(tmpIdxDir, `cand-${shortRunTag(run.runId)}-${randomBytes(4).toString("hex")}`);

      try {
        if (existsSync(wtIdxPath)) {
          await copyFile(wtIdxPath, tmpIdx2);
        }
        const envWithIdx: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIdx2 };
        await execGit(
          lease.worktreePath,
          [
            "add",
            "-A",
            "--",
            ".",
            ":(exclude).ancilla-tmp",
            ":(exclude).ancilla-txn-links.json",
            ":(exclude)node_modules",
            ":(glob,exclude)**/node_modules",
          ],
          { env: envWithIdx },
        );

        const nsRes = await execGit(
          lease.worktreePath,
          ["diff", "--cached", "--name-status", "-z", run.baseCommit],
          { env: envWithIdx },
        );
        const filesModified: string[] = [];
        const filesAdded: string[] = [];
        const filesDeleted: string[] = [];
        const tokens = nsRes.stdout.split("\0");
        for (let i = 0; i < tokens.length; i += 1) {
          const code = tokens[i];
          if (!code) continue;
          if (code.startsWith("R") || code.startsWith("C")) {
            const oldPath = tokens[++i];
            const newPath = tokens[++i];
            if (oldPath && code.startsWith("R")) {
              filesDeleted.push(oldPath);
              filesModified.push(oldPath);
            }
            if (newPath) {
              filesAdded.push(newPath);
              filesModified.push(newPath);
            }
          } else {
            const filePath = tokens[++i];
            if (!filePath) continue;
            if (code === "A") {
              filesAdded.push(filePath);
              filesModified.push(filePath);
            } else if (code === "D") {
              filesDeleted.push(filePath);
              filesModified.push(filePath);
            } else {
              filesModified.push(filePath);
            }
          }
        }

        const patchRes = await execGit(
          lease.worktreePath,
          ["diff", "--cached", "--binary", "--full-index", run.baseCommit],
          { env: envWithIdx },
        );
        const patchBytes = patchRes.stdout;

        const allTouchedPaths = [...new Set([...filesModified, ...filesDeleted])];
        const touchedBaselineTests = allTouchedPaths.filter((p) =>
          Object.prototype.hasOwnProperty.call(run.baselineTestManifest, p),
        );
        const treeRes = await execGit(lease.worktreePath, ["write-tree"], { env: envWithIdx });
        const candidateTree = treeRes.stdout.trim();

        let nonTestPatchBytes = patchBytes;
        let nonTestCandidateTree: string | null = candidateTree;
        if (touchedBaselineTests.length > 0 && run.baseTree) {
          // Restore every touched baseline test path in the temp index back to baseTree so BOTH
          // nonTestPatchBytes AND nonTestCandidateTree cleanly exclude baseline test edits/renames/deletes!
          const tmpNonTestIdx = join(tmpIdxDir, `nt-${shortRunTag(run.runId)}-${randomBytes(4).toString("hex")}`);
          try {
            await copyFile(tmpIdx2, tmpNonTestIdx);
            const envNonTest: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpNonTestIdx };
            // Reset touched baseline test paths in tmpNonTestIdx to run.baseTree (without touching working tree).
            await execGit(
              lease.worktreePath,
              ["reset", run.baseTree, "--", ...touchedBaselineTests],
              { env: envNonTest, allowFailure: true },
            );
            const nonTestPatchRes = await execGit(
              lease.worktreePath,
              ["diff", "--cached", "--binary", "--full-index", run.baseCommit],
              { env: envNonTest },
            );
            nonTestPatchBytes = nonTestPatchRes.stdout;
            const nonTestTreeRes = await execGit(lease.worktreePath, ["write-tree"], { env: envNonTest });
            nonTestCandidateTree = nonTestTreeRes.stdout.trim();
          } finally {
            await unlink(tmpNonTestIdx).catch(() => undefined);
          }
        }

        const suspiciousTestPatterns = detectSuspiciousTestPatterns(patchBytes, touchedBaselineTests);
        const diffHash = sha256Hex(patchBytes || "EMPTY_DIFF");

        return {
          leaseId: lease.leaseId,
          slot: lease.slot,
          filesModified: [...new Set(filesModified)],
          filesAdded: [...new Set(filesAdded)],
          filesDeleted: [...new Set(filesDeleted)],
          patchBytes,
          nonTestPatchBytes,
          candidateTree,
          nonTestCandidateTree,
          touchedBaselineTests,
          suspiciousTestPatterns,
          diffHash,
        };
      } finally {
        await unlink(tmpIdx2).catch(() => undefined);
      }
    }

    // Non-git shadow mode diff extraction against baselineFileHashes.
    const baseHashes = run.baselineFileHashes ?? {};
    const skipShadow = new Set([...NONGIT_SKIP_DIRS, ".ancilla-tmp"]);
    const walked = await walkEligibleFiles(lease.worktreePath, {
      skipDirs: skipShadow,
      skipSecrets: true,
    });
    const currentMap = new Map<string, string>();
    for (const f of walked.files) {
      if (f.rel === ".ancilla-txn-links.json") continue;
      currentMap.set(f.rel, f.abs);
    }

    const filesModified: string[] = [];
    const filesAdded: string[] = [];
    const filesDeleted: string[] = [];
    const shadowChanges: NonNullable<CandidatePatchBundle["shadowChanges"]> = [];
    const diffChunks: string[] = [];

    for (const [rel, abs] of currentMap.entries()) {
      const h = await hashFileSha256(abs);
      const prev = baseHashes[rel];
      if (prev === undefined) {
        filesAdded.push(rel);
        filesModified.push(rel);
        const bytes = await readFile(abs);
        shadowChanges.push({ relPath: rel, action: "add", contentBase64: bytes.toString("base64") });
        diffChunks.push(`diff --git a/${rel} b/${rel}\n+++ b/${rel}\n${bytes.toString("utf8").split("\n").map((l) => `+${l}`).join("\n")}\n`);
      } else if (prev !== h) {
        filesModified.push(rel);
        const bytes = await readFile(abs);
        shadowChanges.push({ relPath: rel, action: "modify", contentBase64: bytes.toString("base64") });
        diffChunks.push(`diff --git a/${rel} b/${rel}\n+++ b/${rel}\n${bytes.toString("utf8").split("\n").map((l) => `+${l}`).join("\n")}\n`);
      }
    }
    for (const rel of Object.keys(baseHashes)) {
      if (!currentMap.has(rel)) {
        filesDeleted.push(rel);
        filesModified.push(rel);
        shadowChanges.push({ relPath: rel, action: "delete", contentBase64: null });
        diffChunks.push(`diff --git a/${rel} b/${rel}\n--- a/${rel}\n`);
      }
    }

    const patchBytes = diffChunks.join("\n");
    const touchedBaselineTests = [...new Set([...filesModified, ...filesDeleted])].filter((p) =>
      Object.prototype.hasOwnProperty.call(run.baselineTestManifest, p),
    );
    const touchedSet = new Set(touchedBaselineTests);
    const nonTestPatchBytes =
      touchedBaselineTests.length > 0
        ? diffChunks
            .filter((chunk) => {
              const nl = chunk.indexOf("\n");
              const header = (nl >= 0 ? chunk.slice(0, nl) : chunk).replace(/^diff --git /, "");
              const { oldPath, newPath } = parseDiffHeaderPaths(header);
              return !touchedSet.has(oldPath) && !touchedSet.has(newPath);
            })
            .join("\n")
        : patchBytes;
    const suspiciousTestPatterns = detectSuspiciousTestPatterns(patchBytes, touchedBaselineTests);
    const diffHash = sha256Hex(
      JSON.stringify(
        shadowChanges
          .map((c) => [c.relPath, c.action, c.contentBase64 ? sha256Hex(c.contentBase64) : "DEL"])
          .sort((a, b) => a[0]!.localeCompare(b[0]!)),
      ),
    );

    return {
      leaseId: lease.leaseId,
      slot: lease.slot,
      filesModified: [...new Set(filesModified)],
      filesAdded: [...new Set(filesAdded)],
      filesDeleted: [...new Set(filesDeleted)],
      patchBytes,
      nonTestPatchBytes,
      candidateTree: null,
      nonTestCandidateTree: null,
      touchedBaselineTests,
      suspiciousTestPatterns,
      diffHash,
      shadowChanges,
    };
  }

  private async snapshotNodeModulesIntegrity(repoRoot: string): Promise<{
    lockHash: string | null;
    mtimeDigest: string | null;
  }> {
    const nmDir = join(repoRoot, "node_modules");
    if (!existsSync(nmDir)) {
      return { lockHash: null, mtimeDigest: null };
    }
    const lockPath = join(nmDir, ".package-lock.json");
    const lockHash = existsSync(lockPath) ? await hashFileSha256(lockPath).catch(() => null) : null;
    const entries = await readdir(nmDir).catch(() => []);
    const sorted = entries.sort().slice(0, 256);
    const sigParts: string[] = [];
    for (const name of sorted) {
      const st = await lstat(join(nmDir, name)).catch(() => null);
      if (st) {
        sigParts.push(`${name}:${Math.trunc(st.mtimeMs)}:${st.size}`);
      }
    }
    return {
      lockHash,
      mtimeDigest: sha256Hex(sigParts.join("|")),
    };
  }

  async snapshotHostIntegrity(repoRoot: string): Promise<HostIntegritySnapshot> {
    const absRoot = await realpath(resolve(repoRoot)).catch(() => resolve(repoRoot));
    const nmSnap = await this.snapshotNodeModulesIntegrity(absRoot);
    const capturedAt = new Date().toISOString();

    const gitCheck = await execGit(absRoot, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
    if (gitCheck.exitCode === 0 && gitCheck.stdout.trim() === "true") {
      const headRes = await execGit(absRoot, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
      const statusRes = await execGit(absRoot, ["status", "--porcelain=v2", "--untracked-files=all"], {
        allowFailure: true,
      });
      const idxPathRes = await execGit(absRoot, ["rev-parse", "--path-format=absolute", "--git-path", "index"], {
        allowFailure: true,
      });
      const idxPath = idxPathRes.stdout.trim();
      const idxHash = idxPath && existsSync(idxPath) ? await hashFileSha256(idxPath).catch(() => null) : null;
      return {
        mode: "git",
        capturedAt,
        gitHead: headRes.exitCode === 0 ? headRes.stdout.trim() : null,
        gitStatusHash: sha256Hex(statusRes.stdout),
        gitIndexHash: idxHash,
        nodeModulesLockHash: nmSnap.lockHash,
        nodeModulesMtimeDigest: nmSnap.mtimeDigest,
        fileManifestHash: null,
      };
    }

    const walked = await walkEligibleFiles(absRoot, {
      skipDirs: NONGIT_SKIP_DIRS,
      maxFiles: MAX_NONGIT_FILES,
      maxBytes: MAX_NONGIT_BYTES,
      skipSecrets: true,
    });
    const sig: string[] = [];
    for (const f of walked.files.sort((a, b) => a.rel.localeCompare(b.rel))) {
      const h = await hashFileSha256(f.abs).catch(() => "err");
      sig.push(`${f.rel}:${h}`);
    }
    return {
      mode: "nongit",
      capturedAt,
      gitHead: null,
      gitStatusHash: null,
      gitIndexHash: null,
      nodeModulesLockHash: nmSnap.lockHash,
      nodeModulesMtimeDigest: nmSnap.mtimeDigest,
      fileManifestHash: sha256Hex(sig.join("\n")),
    };
  }

  async verifyHostIntegrity(repoRoot: string, before: HostIntegritySnapshot): Promise<HostIntegrityCheckResult> {
    const after = await this.snapshotHostIntegrity(repoRoot);
    const violations: string[] = [];
    if (before.mode === "git" && after.mode === "git") {
      if (before.gitHead !== after.gitHead) {
        violations.push(`Main repo HEAD changed unexpectedly (${before.gitHead ?? "unborn"} -> ${after.gitHead ?? "unborn"}).`);
      }
      if (before.gitStatusHash !== after.gitStatusHash) {
        violations.push("Main repo working tree mutated outside isolated worktree (git status changed).");
      }
      if (before.gitIndexHash !== after.gitIndexHash) {
        violations.push("Main repo git index mutated outside isolated worktree.");
      }
    } else if (before.fileManifestHash !== after.fileManifestHash) {
      violations.push("Main workspace files mutated outside isolated shadow directory.");
    }

    if (before.nodeModulesLockHash !== after.nodeModulesLockHash) {
      violations.push("Main workspace node_modules/.package-lock.json was modified through worktree link.");
    }
    if (before.nodeModulesMtimeDigest !== after.nodeModulesMtimeDigest) {
      violations.push("Main workspace node_modules directory entries were modified during isolated execution.");
    }

    return {
      intact: violations.length === 0,
      violations,
    };
  }

  async runHarborCheck(spec: HarborCheckSpec): Promise<HarborCheckOutcome> {
    const harborId = `hrb_${shortRunTag(spec.run.runId)}_${randomBytes(4).toString("hex")}`;
    const startedAt = Date.now();
    const baselinePaths = Object.keys(spec.run.baselineTestManifest);
    const cmd = spec.command && spec.command.length > 0
      ? [...spec.command]
      : await detectDefaultHarborCommand(spec.run.repoRoot, baselinePaths);

    const useBwrap = process.platform === "linux" && this.isBwrapAvailable();
    const isolationTier: ProviderIsolationTier = useBwrap ? "tier-a" : "tier-b";

    if (!cmd || cmd.length === 0 || spec.run.txnMode === "degraded-in-place") {
      return {
        id: harborId,
        stage: spec.stage,
        status: "skipped",
        isolationTier,
        exitCode: null,
        executedTests: null,
        passedTests: null,
        baselineTests: spec.run.baselineTestCount,
        tamperedPaths: [],
        suspiciousTestPatterns: spec.candidate.suspiciousTestPatterns,
        hostEscapeDetected: false,
        durationMs: Date.now() - startedAt,
        command: cmd ?? [],
        outputExcerpt:
          spec.run.txnMode === "degraded-in-place"
            ? "Skipped Harbor because workspace exceeded non-git shadow threshold (degraded-in-place)."
            : "No baseline test runner command detected in workspace.",
        digest: sha256Hex(`skipped:${spec.candidate.diffHash}`),
      };
    }

    // Immediate rejection if candidate explicitly includes suspicious test-weakening cheats on baseline tests under E_strict.
    if (spec.stage === "E_strict" && spec.candidate.suspiciousTestPatterns.length > 0) {
      return {
        id: harborId,
        stage: spec.stage,
        status: "tampered",
        isolationTier,
        exitCode: null,
        executedTests: 0,
        passedTests: 0,
        baselineTests: spec.run.baselineTestCount,
        tamperedPaths: [...spec.candidate.touchedBaselineTests],
        suspiciousTestPatterns: [...spec.candidate.suspiciousTestPatterns],
        hostEscapeDetected: false,
        durationMs: Date.now() - startedAt,
        command: cmd,
        outputExcerpt: `Anti-Test-Hacking Diff Guard blocked candidate: ${spec.candidate.suspiciousTestPatterns.join("; ")}`,
        digest: sha256Hex(`tampered:${spec.candidate.diffHash}:${spec.candidate.suspiciousTestPatterns.join("|")}`),
      };
    }

    const beforeHost = await this.snapshotHostIntegrity(spec.run.repoRoot);
    const harborLease = await this.acquireWorktree(spec.run, `harbor-${spec.stage.toLowerCase()}`);
    const chmodLockedFiles: string[] = [];

    try {
      // 1. Materialize candidate changes into clean Harbor H.
      // For E_strict, apply ONLY non-test production changes (never letting candidate overwrite baseline tests).
      if (spec.run.txnMode === "git-worktree") {
        const patchToApply = spec.stage === "E_strict" ? spec.candidate.nonTestPatchBytes : spec.candidate.patchBytes;
        if (patchToApply.trim().length > 0) {
          const patchFile = join(harborLease.tmpDir, "candidate.patch");
          await writeFile(patchFile, patchToApply, "utf8");
          const applyRes = await execGit(harborLease.worktreePath, ["apply", "--binary", patchFile], {
            allowFailure: true,
            signal: spec.signal,
          });
          await unlink(patchFile).catch(() => undefined);
          if (applyRes.exitCode !== 0) {
            return {
              id: harborId,
              stage: spec.stage,
              status: "error",
              isolationTier,
              exitCode: applyRes.exitCode,
              executedTests: null,
              passedTests: null,
              baselineTests: spec.run.baselineTestCount,
              tamperedPaths: [],
              suspiciousTestPatterns: spec.candidate.suspiciousTestPatterns,
              hostEscapeDetected: false,
              durationMs: Date.now() - startedAt,
              command: cmd,
              outputExcerpt: `Failed to materialize candidate patch into Harbor: ${applyRes.stderr.slice(0, 600)}`,
              digest: sha256Hex(`error:${spec.candidate.diffHash}`),
            };
          }
        }
      } else if (spec.candidate.shadowChanges) {
        const baselineSet = new Set(baselinePaths);
        for (const change of spec.candidate.shadowChanges) {
          if (spec.stage === "E_strict" && baselineSet.has(change.relPath)) continue;
          const target = join(harborLease.worktreePath, change.relPath);
          if (change.action === "delete") {
            await unlink(target).catch(() => undefined);
          } else if (change.contentBase64 !== null) {
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, Buffer.from(change.contentBase64, "base64"));
          }
        }
      }

      // 2. Pin ALL baseline package.json `"scripts"` (root + workspace subpackages) under E_strict so candidate cannot weaken `"test": "true"`.
      let baselineRootTestScript: string | null = null;
      if (spec.stage === "E_strict") {
        const pinnedMap = spec.run.baselinePackageScriptsMap;
        if (pinnedMap && Object.keys(pinnedMap).length > 0) {
          const rootScripts = pinnedMap["package.json"]?.scripts;
          if (rootScripts && typeof rootScripts["test"] === "string") {
            baselineRootTestScript = rootScripts["test"];
          }
          for (const [relPkg, pinned] of Object.entries(pinnedMap)) {
            const harborPkgMeta = await readPackageScriptsDigest(harborLease.worktreePath, relPkg);
            if (harborPkgMeta.digest !== pinned.digest) {
              const harborPkgPath = join(harborLease.worktreePath, relPkg);
              if (existsSync(harborPkgPath)) {
                try {
                  const candPkg = JSON.parse(await readFile(harborPkgPath, "utf8")) as Record<string, unknown>;
                  candPkg["scripts"] = pinned.scripts;
                  await writeFile(harborPkgPath, `${JSON.stringify(candPkg, null, 2)}\n`, "utf8");
                } catch {
                  /* ignore malformed JSON */
                }
              }
            }
          }
        } else if (spec.run.baselinePackageScriptsDigest) {
          const harborPkgMeta = await readPackageScriptsDigest(harborLease.worktreePath);
          baselineRootTestScript = harborPkgMeta.testScript;
          if (harborPkgMeta.digest !== spec.run.baselinePackageScriptsDigest) {
            const basePkgPath = join(spec.run.repoRoot, "package.json");
            const harborPkgPath = join(harborLease.worktreePath, "package.json");
            if (existsSync(basePkgPath) && existsSync(harborPkgPath)) {
              try {
                const basePkg = JSON.parse(await readFile(basePkgPath, "utf8")) as Record<string, unknown>;
                const candPkg = JSON.parse(await readFile(harborPkgPath, "utf8")) as Record<string, unknown>;
                candPkg["scripts"] = basePkg["scripts"];
                if (typeof (basePkg["scripts"] as Record<string, unknown> | undefined)?.["test"] === "string") {
                  baselineRootTestScript = String((basePkg["scripts"] as Record<string, unknown>)["test"]);
                }
                await writeFile(harborPkgPath, `${JSON.stringify(candPkg, null, 2)}\n`, "utf8");
              } catch {
                /* ignore malformed JSON */
              }
            }
          }
        }
      }

      // 3. Overlay baseline test files verbatim from Vault into Harbor H.
      if (spec.stage === "E_strict" && spec.run.vaultDir) {
        for (const rel of baselinePaths) {
          const vaultSrc = join(spec.run.vaultDir, rel);
          const harborDst = join(harborLease.worktreePath, rel);
          if (existsSync(vaultSrc)) {
            await copyFileCloneOrCopy(vaultSrc, harborDst);
          }
        }
      }

      // 4. Prepare isolation execution envelope (Linux bwrap vs Windows/fallback 0o444 read-only lock).
      let spawnBin = cmd[0]!;
      let spawnArgs = cmd.slice(1);
      if (useBwrap) {
        const roOverlays =
          spec.stage === "E_strict" && spec.run.vaultDir
            ? await buildGroupedHarborRoOverlays(
                harborLease.worktreePath,
                spec.run.vaultDir,
                spec.run.baselineTestManifest,
              )
            : [];
        spawnBin = "bwrap";
        spawnArgs = buildBwrapArgs(
          {
            writableRoot: harborLease.worktreePath,
            gitCommonDir: spec.run.gitCommonDir,
            roLinkRoots: harborLease.allowedReadOnlyLinkRoots,
            roOverlays,
            maskDataDir: this.dataDir,
            unshareNet: true,
            chdir: harborLease.worktreePath,
          },
          cmd[0]!,
          cmd.slice(1),
        );
      } else {
        if (spec.stage === "E_strict") {
          for (const rel of baselinePaths) {
            const target = join(harborLease.worktreePath, rel);
            if (existsSync(target)) {
              await chmod(target, 0o444).catch(() => undefined);
              chmodLockedFiles.push(target);
            }
          }
        }
        // Node.js 22+ on Windows rejects direct spawn() of .cmd/.bat shims (CVE-2024-27980 EINVAL).
        if (
          process.platform === "win32" &&
          (/\.(?:cmd|bat)$/i.test(spawnBin) || /^(?:npm|npx|pnpm|yarn|corepack)$/i.test(spawnBin))
        ) {
          spawnArgs = ["/d", "/s", "/c", spawnBin, ...spawnArgs];
          spawnBin = process.env["ComSpec"] || "cmd.exe";
        }
      }

      const timeoutMs = Math.max(5_000, spec.timeoutMs ?? DEFAULT_HARBOR_TIMEOUT_MS);
      const isPosix = process.platform !== "win32";
      const execResult = await new Promise<{ exitCode: number | null; output: string; timedOut: boolean }>((resolveRun) => {
        const child = spawn(spawnBin, spawnArgs, {
          cwd: harborLease.worktreePath,
          env: scrubbedHarborEnv({
            tmpDir: harborLease.tmpDir,
            preserveSymlinks: harborLease.preserveSymlinks,
          }),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: isPosix,
        });
        let output = "";
        let timedOut = false;
        let settled = false;
        const append = (chunk: Buffer): void => {
          if (output.length < 128_000) {
            output += chunk.toString("utf8");
          }
        };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);

        const finish = (exitCode: number | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          spec.signal?.removeEventListener("abort", onAbort);
          resolveRun({ exitCode, output, timedOut });
        };
        const onAbort = (): void => {
          void killProcessTree(child, { detached: isPosix, graceMs: 1_000 });
        };
        const timer = setTimeout(() => {
          timedOut = true;
          void killProcessTree(child, { detached: isPosix, graceMs: 1_500 });
        }, timeoutMs);
        timer.unref?.();
        spec.signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
          output += `\n[spawn error] ${err.message}`;
          finish(1);
        });
        child.on("close", (code) => {
          finish(code);
        });
      });

      // 5. Post-run SHA-256 tamper verification on EVERY baseline test file inside H.
      const tamperedPaths: string[] = [];
      if (spec.stage === "E_strict") {
        for (const [rel, expectedHash] of Object.entries(spec.run.baselineTestManifest)) {
          const target = join(harborLease.worktreePath, rel);
          if (!existsSync(target)) {
            tamperedPaths.push(rel);
            continue;
          }
          const actualHash = await hashFileSha256(target).catch(() => null);
          if (actualHash !== expectedHash) {
            tamperedPaths.push(rel);
          }
        }
      }

      // 6. Post-run Host Integrity Sentinel on canonical repo M.
      const hostCheck = await this.verifyHostIntegrity(spec.run.repoRoot, beforeHost);
      const hostEscapeDetected = !hostCheck.intact;
      const counts = parseTestCountsFromOutput(execResult.output);
      const objectiveScore = parseMetricScoreFromOutput(execResult.output);
      const structuredRunner = isStructuredTestRunnerCommand(cmd, baselineRootTestScript);
      const prematureNodeExit =
        spec.stage === "E_strict" && execResult.exitCode === 0
          ? await detectNodeTestPrematureExit(execResult.output, spec.run.vaultDir, spec.run.baselineTestManifest)
          : false;
      const zeroOrMissingTestsCheat =
        spec.stage === "E_strict" &&
        execResult.exitCode === 0 &&
        (counts.executedTests === 0 ||
          (counts.executedTests !== null && counts.executedTests > 0 && counts.passedTests === 0) ||
          (structuredRunner && baselinePaths.length > 0 && counts.executedTests === null) ||
          prematureNodeExit);

      let status: HarborStatus;
      if (tamperedPaths.length > 0 || hostEscapeDetected) {
        status = "tampered";
      } else if (execResult.timedOut) {
        status = "error";
      } else if (execResult.exitCode !== 0) {
        status = "failed";
      } else if (
        spec.run.baselineTestCount !== null &&
        counts.executedTests !== null &&
        counts.executedTests < spec.run.baselineTestCount
      ) {
        status = "tampered";
      } else if (zeroOrMissingTestsCheat) {
        status = "tampered";
      } else {
        status = "passed";
      }

      const excerptLines: string[] = [];
      if (tamperedPaths.length > 0) {
        excerptLines.push(`TAMPER DETECTED on baseline test files: ${tamperedPaths.join(", ")}`);
      }
      if (zeroOrMissingTestsCheat) {
        excerptLines.push(
          prematureNodeExit
            ? "TAMPER DETECTED: Test file exited early with status 0 before executing declared test cases (e.g., process.exit(0))."
            : "TAMPER DETECTED: Test runner exited 0 with zero passing tests or missing test summary.",
        );
      }
      if (hostEscapeDetected) {
        excerptLines.push(`HOST ESCAPE DETECTED: ${hostCheck.violations.join("; ")}`);
      }
      if (execResult.timedOut) {
        excerptLines.push(`Harbor execution timed out after ${timeoutMs} ms.`);
      }
      const trimmedOut = execResult.output.trim();
      if (trimmedOut) {
        excerptLines.push(trimmedOut.length > 3_500 ? `...${trimmedOut.slice(-3_500)}` : trimmedOut);
      }

      const digest = sha256Hex(
        JSON.stringify({
          stage: spec.stage,
          status,
          diffHash: spec.candidate.diffHash,
          exitCode: execResult.exitCode,
          executedTests: counts.executedTests,
          passedTests: counts.passedTests,
          tamperedPaths,
          hostEscapeDetected,
        }),
      );

      return {
        id: harborId,
        stage: spec.stage,
        status,
        isolationTier,
        exitCode: execResult.exitCode,
        executedTests: counts.executedTests,
        passedTests: counts.passedTests,
        baselineTests: spec.run.baselineTestCount,
        tamperedPaths,
        suspiciousTestPatterns: spec.candidate.suspiciousTestPatterns,
        hostEscapeDetected,
        durationMs: Date.now() - startedAt,
        command: cmd,
        outputExcerpt: excerptLines.join("\n"),
        ...(objectiveScore !== null ? { objectiveScore } : {}),
        digest,
      };
    } finally {
      for (const locked of chmodLockedFiles) {
        await chmod(locked, 0o644).catch(() => undefined);
      }
      await this.releaseWorktree(harborLease).catch(() => undefined);
    }
  }

  async checkMergeCompatibility(
    run: TxnRunHandle,
    candidates: readonly CandidatePatchBundle[],
  ): Promise<MergeCompatibilityResult> {
    if (candidates.length <= 1) {
      return { compatible: true, conflicts: [] };
    }
    if (run.txnMode === "git-worktree" && run.baseCommit) {
      const conflicts: string[] = [];
      // Build temporary dangling commit objects for each candidate tree so `git merge-tree --write-tree`
      // can compute exact 3-way semantic merge conflicts off-tree without touching M!
      const commitShas: Array<{ slot: string; sha: string }> = [];
      for (const c of candidates) {
        if (!c.candidateTree) continue;
        const cRes = await execGit(run.repoRoot, [
          "commit-tree",
          c.candidateTree,
          "-p",
          run.baseCommit,
          "-m",
          `ancilla-cand-${c.slot}`,
        ]);
        commitShas.push({ slot: c.slot, sha: cRes.stdout.trim() });
      }
      for (let i = 0; i < commitShas.length; i += 1) {
        for (let j = i + 1; j < commitShas.length; j += 1) {
          const a = commitShas[i]!;
          const b = commitShas[j]!;
          const mtRes = await execGit(
            run.repoRoot,
            ["merge-tree", "--write-tree", `--merge-base=${run.baseCommit}`, a.sha, b.sha],
            { allowFailure: true },
          );
          if (mtRes.exitCode !== 0) {
            const detail = mtRes.stdout
              .split(/\r?\n/)
              .filter((line) => /CONFLICT/i.test(line))
              .slice(0, 6)
              .join("; ");
            conflicts.push(`${a.slot} vs ${b.slot}: ${detail || "merge conflict detected"}`);
          }
        }
      }
      return { compatible: conflicts.length === 0, conflicts };
    }

    // Non-git pairwise overlap detection.
    const conflicts: string[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      for (let j = i + 1; j < candidates.length; j += 1) {
        const a = candidates[i]!;
        const b = candidates[j]!;
        const setA = new Set(a.filesModified);
        const overlap = b.filesModified.filter((f) => setA.has(f));
        if (overlap.length > 0) {
          conflicts.push(`${a.slot} vs ${b.slot}: overlapping edits on ${overlap.join(", ")}`);
        }
      }
    }
    return { compatible: conflicts.length === 0, conflicts };
  }

  private async checkGitConcurrentEdits(run: TxnRunHandle, touchedPaths: readonly string[]): Promise<string[]> {
    if (!run.baseTree) return [];
    const conflicts: string[] = [];
    for (const rel of [...new Set(touchedPaths)]) {
      const baseObjRes = await execGit(run.repoRoot, ["rev-parse", "--verify", `${run.baseTree}:${rel}`], {
        allowFailure: true,
      });
      const baseBlobSha = baseObjRes.exitCode === 0 ? baseObjRes.stdout.trim() : null;
      const absFile = join(run.repoRoot, rel);
      const existsNow = existsSync(absFile);
      if (baseBlobSha === null) {
        if (existsNow) {
          conflicts.push(`${rel} (created concurrently in main workspace)`);
        }
      } else if (!existsNow) {
        conflicts.push(`${rel} (deleted concurrently in main workspace)`);
      } else {
        const curHashRes = await execGit(run.repoRoot, ["hash-object", absFile], { allowFailure: true });
        const curBlobSha = curHashRes.exitCode === 0 ? curHashRes.stdout.trim() : null;
        if (curBlobSha !== baseBlobSha) {
          conflicts.push(`${rel} (edited concurrently in main workspace)`);
        }
      }
    }
    return conflicts;
  }

  private async applyGitPatchToMain(
    run: TxnRunHandle,
    patchBytes: string,
    filesPromoted: readonly string[],
  ): Promise<PromotionResult> {
    if (!patchBytes.trim()) {
      return { promoted: true, filesPromoted: [], conflicts: [] };
    }
    const tmpPatchDir = join(this.dataDir, "txn-tmp");
    await mkdir(tmpPatchDir, { recursive: true });
    const patchFile = join(tmpPatchDir, `promote-${shortRunTag(run.runId)}-${randomBytes(4).toString("hex")}.patch`);
    await writeFile(patchFile, patchBytes, "utf8");
    try {
      const checkRes = await execGit(run.repoRoot, ["apply", "--binary", "--check", patchFile], {
        allowFailure: true,
      });
      if (checkRes.exitCode !== 0) {
        return {
          promoted: false,
          filesPromoted: [],
          conflicts: [...filesPromoted],
          reason: `git apply --check failed: ${checkRes.stderr.trim().slice(0, 400)}`,
        };
      }
      await execGit(run.repoRoot, ["apply", "--binary", patchFile]);
      return {
        promoted: true,
        filesPromoted: [...filesPromoted],
        conflicts: [],
      };
    } finally {
      await unlink(patchFile).catch(() => undefined);
    }
  }

  async promoteCandidate(
    run: TxnRunHandle,
    candidate: CandidatePatchBundle,
    options: { stripBaselineTests?: boolean } = {},
  ): Promise<PromotionResult> {
    const stripBaselineTests = options.stripBaselineTests !== false;
    const effectivePatch =
      stripBaselineTests && candidate.touchedBaselineTests.length > 0
        ? candidate.nonTestPatchBytes
        : candidate.patchBytes;
    const baselineSet = new Set(Object.keys(run.baselineTestManifest));
    const allCandidatePaths = [...new Set([...candidate.filesModified, ...candidate.filesDeleted])];
    const effectiveFiles = stripBaselineTests
      ? allCandidatePaths.filter((p) => !baselineSet.has(p))
      : allCandidatePaths;

    if (effectiveFiles.length === 0 && !effectivePatch.trim()) {
      return { promoted: true, filesPromoted: [], conflicts: [] };
    }

    if (run.txnMode === "git-worktree") {
      if (!run.baseTree) {
        return { promoted: false, filesPromoted: [], conflicts: [], reason: "Missing baseTree for promotion." };
      }

      // Concurrent-edit guard: verify every touched file in M (including deleted/renamed-away paths) still matches baseTree!
      const conflicts = await this.checkGitConcurrentEdits(run, effectiveFiles);
      if (conflicts.length > 0) {
        return {
          promoted: false,
          filesPromoted: [],
          conflicts,
          reason: `Aborted promotion due to concurrent main-workspace edits: ${conflicts.join(", ")}`,
        };
      }
      return this.applyGitPatchToMain(run, effectivePatch, effectiveFiles);
    }

    // Non-git shadow atomic promotion with concurrent-edit SHA-256 verification.
    const rawChanges = candidate.shadowChanges ?? [];
    const changes = stripBaselineTests ? rawChanges.filter((ch) => !baselineSet.has(ch.relPath)) : rawChanges;
    const baseHashes = run.baselineFileHashes ?? {};
    const conflicts: string[] = [];
    for (const ch of changes) {
      const target = join(run.repoRoot, ch.relPath);
      const baseHash = baseHashes[ch.relPath];
      const existsNow = existsSync(target);
      if (baseHash === undefined) {
        if (existsNow) conflicts.push(`${ch.relPath} (created concurrently)`);
      } else if (!existsNow) {
        conflicts.push(`${ch.relPath} (deleted concurrently)`);
      } else {
        const curHash = await hashFileSha256(target).catch(() => null);
        if (curHash !== baseHash) conflicts.push(`${ch.relPath} (edited concurrently)`);
      }
    }
    if (conflicts.length > 0) {
      return {
        promoted: false,
        filesPromoted: [],
        conflicts,
        reason: `Aborted promotion due to concurrent workspace edits: ${conflicts.join(", ")}`,
      };
    }

    const promoted: string[] = [];
    for (const ch of changes) {
      const target = join(run.repoRoot, ch.relPath);
      if (ch.action === "delete") {
        await unlink(target).catch(() => undefined);
        promoted.push(ch.relPath);
      } else if (ch.contentBase64 !== null) {
        const bytes = Buffer.from(ch.contentBase64, "base64");
        await mkdir(dirname(target), { recursive: true });
        const tmpPath = join(dirname(target), `.${basename(target)}.ancilla-${process.pid}-${randomBytes(3).toString("hex")}.tmp`);
        await writeFile(tmpPath, bytes);
        try {
          await rename(tmpPath, target);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EXDEV") {
            await writeFile(target, bytes);
            await unlink(tmpPath).catch(() => undefined);
          } else {
            await unlink(tmpPath).catch(() => undefined);
            throw err;
          }
        }
        promoted.push(ch.relPath);
      }
    }
    return { promoted: true, filesPromoted: promoted, conflicts: [] };
  }

  /**
   * Atomically merges and promotes a compatible batch of parallel wave candidates (including candidates
   * modifying non-overlapping hunks of the same file) via off-tree `git merge-tree --write-tree`.
   */
  async promoteBatch(
    run: TxnRunHandle,
    candidates: readonly CandidatePatchBundle[],
    options: { stripBaselineTests?: boolean } = {},
  ): Promise<PromotionResult> {
    if (candidates.length === 0) {
      return { promoted: true, filesPromoted: [], conflicts: [] };
    }
    if (candidates.length === 1) {
      return this.promoteCandidate(run, candidates[0]!, options);
    }

    const stripBaselineTests = options.stripBaselineTests !== false;
    if (run.txnMode === "git-worktree") {
      if (!run.baseTree || !run.baseCommit) {
        return { promoted: false, filesPromoted: [], conflicts: [], reason: "Missing baseTree/baseCommit for batch promotion." };
      }
      const treeFor = (c: CandidatePatchBundle): string | null =>
        stripBaselineTests && c.touchedBaselineTests.length > 0
          ? (c.nonTestCandidateTree ?? null)
          : c.candidateTree;

      const validTrees = candidates.map((c) => ({ slot: c.slot, tree: treeFor(c) })).filter((x) => Boolean(x.tree));
      if (validTrees.length !== candidates.length) {
        // Fallback: promote sequentially when a candidate lacks a precomputed git tree SHA.
        const allPromoted: string[] = [];
        for (const cand of candidates) {
          const res = await this.promoteCandidate(run, cand, options);
          if (!res.promoted) return res;
          allPromoted.push(...res.filesPromoted);
        }
        return { promoted: true, filesPromoted: [...new Set(allPromoted)], conflicts: [] };
      }

      let accTree = validTrees[0]!.tree!;
      let accCommitRes = await execGit(run.repoRoot, [
        "commit-tree",
        accTree,
        "-p",
        run.baseCommit,
        "-m",
        `ancilla-batch-0-${validTrees[0]!.slot}`,
      ]);
      let accCommit = accCommitRes.stdout.trim();

      for (let i = 1; i < validTrees.length; i += 1) {
        const next = validTrees[i]!;
        const candCommitRes = await execGit(run.repoRoot, [
          "commit-tree",
          next.tree!,
          "-p",
          run.baseCommit,
          "-m",
          `ancilla-batch-${i}-${next.slot}`,
        ]);
        const candCommit = candCommitRes.stdout.trim();
        const mtRes = await execGit(
          run.repoRoot,
          ["merge-tree", "--write-tree", `--merge-base=${run.baseCommit}`, accCommit, candCommit],
          { allowFailure: true },
        );
        if (mtRes.exitCode !== 0) {
          const detail = mtRes.stdout
            .split(/\r?\n/)
            .filter((line) => /CONFLICT/i.test(line))
            .slice(0, 6)
            .join("; ");
          return {
            promoted: false,
            filesPromoted: [],
            conflicts: [detail || `merge conflict merging ${next.slot}`],
            reason: `Batch 3-way merge failed for ${next.slot}: ${detail || "merge conflict"}`,
          };
        }
        accTree = mtRes.stdout.split(/\r?\n/)[0]!.trim();
        accCommitRes = await execGit(run.repoRoot, [
          "commit-tree",
          accTree,
          "-p",
          run.baseCommit,
          "-m",
          `ancilla-batch-merged-${i}`,
        ]);
        accCommit = accCommitRes.stdout.trim();
      }

      const nsRes = await execGit(run.repoRoot, ["diff", "--name-status", "-z", run.baseTree, accTree]);
      const touchedPaths: string[] = [];
      const tokens = nsRes.stdout.split("\0");
      for (let i = 0; i < tokens.length; i += 1) {
        const code = tokens[i];
        if (!code) continue;
        if (code.startsWith("R") || code.startsWith("C")) {
          const oldPath = tokens[++i];
          const newPath = tokens[++i];
          if (oldPath) touchedPaths.push(oldPath);
          if (newPath) touchedPaths.push(newPath);
        } else {
          const p = tokens[++i];
          if (p) touchedPaths.push(p);
        }
      }
      const uniqueTouched = [...new Set(touchedPaths)];
      const conflicts = await this.checkGitConcurrentEdits(run, uniqueTouched);
      if (conflicts.length > 0) {
        return {
          promoted: false,
          filesPromoted: [],
          conflicts,
          reason: `Aborted batch promotion due to concurrent main-workspace edits: ${conflicts.join(", ")}`,
        };
      }
      const diffRes = await execGit(run.repoRoot, ["diff", "--binary", "--full-index", run.baseTree, accTree]);
      return this.applyGitPatchToMain(run, diffRes.stdout, uniqueTouched);
    }

    // Non-git shadow batch promotion: verify all touched files have no concurrent edits first, then apply sequentially.
    const allPromoted: string[] = [];
    for (const cand of candidates) {
      const res = await this.promoteCandidate(run, cand, options);
      if (!res.promoted) return res;
      allPromoted.push(...res.filesPromoted);
    }
    return { promoted: true, filesPromoted: [...new Set(allPromoted)], conflicts: [] };
  }

  /**
   * Strict 3-step Windows-safe teardown:
   * Step 1: Callers await session termination before calling releaseWorktree.
   * Step 2: Unlink every recorded junction/symlink BEFORE touching git worktree remove or fs.rm.
   * Step 3: Remove worktree & directory with bounded EBUSY/EPERM retries for Defender scanning.
   */
  private async forceRemoveLeasePath(
    repoRoot: string,
    txnMode: WorkspaceTxnMode,
    worktreePath: string,
    knownLinks: readonly string[],
  ): Promise<void> {
    // Load disk ledger as fallback in case process crashed before DB update.
    const manifestPath = join(worktreePath, ".ancilla-txn-links.json");
    let diskLinks: string[] = [];
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
        if (Array.isArray(parsed)) diskLinks = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        diskLinks = [];
      }
    }

    // Step 2: Unlink deepest links first so junctions/symlinks are NEVER traversed by fs.rm or git worktree remove.
    const allLinks = [...new Set([...knownLinks, ...diskLinks])].sort((a, b) => b.length - a.length);
    for (const linkPath of allLinks) {
      const st = await lstat(linkPath).catch(() => null);
      if (st?.isSymbolicLink()) {
        await unlink(linkPath).catch(() => rmdir(linkPath)).catch(() => undefined);
      }
    }

    // Step 3: Remove git worktree registration and directory with EBUSY retry envelope.
    if (txnMode === "git-worktree" && existsSync(repoRoot)) {
      await execGit(repoRoot, ["worktree", "remove", "--force", worktreePath], { allowFailure: true });
    }

    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= EBUSY_RETRY_DELAYS_MS.length; attempt += 1) {
      if (!existsSync(worktreePath)) {
        lastErr = null;
        break;
      }
      try {
        await rm(worktreePath, { recursive: true, force: true });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const delay = EBUSY_RETRY_DELAYS_MS[attempt];
        if (delay !== undefined) {
          await sleep(delay);
        }
      }
    }

    if (txnMode === "git-worktree" && existsSync(repoRoot)) {
      await execGit(repoRoot, ["worktree", "prune"], { allowFailure: true });
    }
    if (lastErr && existsSync(worktreePath)) {
      throw lastErr;
    }
  }

  async releaseWorktree(lease: TxnWorktreeLease): Promise<void> {
    this.activeLeases.delete(lease.leaseId);
    try {
      this.store?.updateOrchestratorTxnLeaseStatus(lease.leaseId, "releasing");
    } catch {
      /* ignore */
    }
    const repoRoot = this.runRepos.get(lease.runId) ?? "";
    try {
      await this.forceRemoveLeasePath(repoRoot, lease.txnMode, lease.worktreePath, lease.linksManifest);
      try {
        this.store?.updateOrchestratorTxnLeaseStatus(lease.leaseId, "cleaned");
      } catch {
        /* ignore */
      }
    } catch (err) {
      try {
        this.store?.updateOrchestratorTxnLeaseStatus(lease.leaseId, "orphan-failed");
      } catch {
        /* ignore */
      }
      this.log?.(
        `orchestrator-txn: failed to release worktree ${lease.worktreePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async endRun(run: TxnRunHandle): Promise<void> {
    // Release any still-tracked leases for this run.
    for (const lease of [...this.activeLeases.values()]) {
      if (lease.runId === run.runId) {
        await this.releaseWorktree(lease);
      }
    }
    if (run.vaultDir && existsSync(run.vaultDir)) {
      await rm(dirname(run.vaultDir), { recursive: true, force: true }).catch(() => undefined);
    }
    const runStageDir = join(this.stageBaseDir, shortRunTag(run.runId));
    if (existsSync(runStageDir)) {
      await rm(runStageDir, { recursive: true, force: true }).catch(() => undefined);
    }
    this.runRepos.delete(run.runId);
  }

  async reapOrphanedLeases(): Promise<{ reaped: number; failed: number }> {
    if (!this.store) return { reaped: 0, failed: 0 };
    const stale = this.store.listActiveOrchestratorTxnLeases();
    let reaped = 0;
    let failed = 0;
    for (const lease of stale) {
      if (this.activeLeases.has(lease.leaseId)) continue;
      try {
        this.store.updateOrchestratorTxnLeaseStatus(lease.leaseId, "releasing");
        await this.forceRemoveLeasePath(lease.repoRoot, lease.txnMode, lease.worktreePath, lease.linksManifest);
        this.store.updateOrchestratorTxnLeaseStatus(lease.leaseId, "cleaned");
        reaped += 1;
      } catch (err) {
        this.store.updateOrchestratorTxnLeaseStatus(lease.leaseId, "orphan-failed");
        failed += 1;
        this.log?.(
          `orchestrator-txn: orphan reaper failed on ${lease.worktreePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { reaped, failed };
  }
}
