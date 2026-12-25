import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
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
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  buildBwrapArgs,
  killProcessTree,
  probeBwrapAvailability,
  type AncillaStore,
  type CandidatePatchBundle,
  type ChangedFiles,
  type HarborCheckOutcome,
  type HarborCheckSpec,
  type HarborStatus,
  type HostIntegrityCheckResult,
  type EndedServer,
  type HostIntegritySnapshot,
  type MergeCompatibilityResult,
  type OrchestratorTxnLeaseRecord,
  type PromotionOptions,
  type PromotionResult,
  type ProviderIsolationTier,
  type TxnRunHandle,
  type TxnWorktreeLease,
  type WorkspaceTxnManager,
  type WorkspaceTxnMode,
} from "@ancilla/daemon";
import { APPLY_FOLDER_PREFIX, applyChanges, forAll, isOfGit, stateOf, undoUnfinished, type FileChange } from "./applyChanges.js";
import { compareFiles, copyWithLineEnding, lineEndingOf } from "./diskContent.js";
import { execGit, GIT_TXN_FLAGS, storeForPath } from "./git.js";
import { mergeLines, mergeNotebook } from "./hiddenContent.js";
import { endServersIn } from "./leftBehind.js";
import { createCopyRepository, createRunRepository, hasOwnHistory, objectsOf, standAt } from "./privateRepository.js";

export { GIT_TXN_FLAGS };

const execFileAsync = promisify(execFile);

const MAX_NONGIT_FILES = 10_000;
const MAX_NONGIT_BYTES = 256 * 1024 * 1024;
const DEFAULT_HARBOR_TIMEOUT_MS = 180_000;
/** How long output may keep arriving once a test command has exited, while something else still holds its pipes. */
const HARBOR_DRAIN_GRACE_MS = 250;
const EBUSY_RETRY_DELAYS_MS = [50, 150, 400, 1000] as const;
const PYTEST_FOUND_NO_TESTS = 5;

/** Caches that running or testing code leaves behind: never part of what an agent changed. */
const TOOL_CACHE_DIRS = ["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"];
const NOBODYS_DIRS: ReadonlySet<string> = new Set(["node_modules", ...TOOL_CACHE_DIRS]);

/**
 * What git leaves out, both of the project as a run finds it and of what an agent changes. Each pattern starts with a
 * wildcard on purpose: git refuses to add anything when a plain path to leave out is also in .gitignore, as node_modules
 * nearly always is.
 */
const NOT_PART_OF_PROJECT = [
  ":(glob,exclude)[.]ancilla-tmp/**",
  ":(glob,exclude)[.]ancilla-txn-links.json",
  `:(glob,exclude)[.]${APPLY_FOLDER_PREFIX.slice(1)}*/**`,
  ":(glob,exclude)**/node_modules",
  ":(glob,exclude)**/node_modules/**",
  ...TOOL_CACHE_DIRS.map((dir) => `:(glob,exclude)**/${dir}/**`),
];

/** A patch in git's standard form, whatever the user's own settings for diffs are. */
const PATCH_FORMAT = ["--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/"];

/** Longest patch kept as text. Patches are read by people and by checks; the files themselves are what is applied. */
const MAX_PATCH_BYTES = 8 * 1024 * 1024;

/** Most names of left-out files that a result carries along. */
const MAX_LEFT_OUT = 200;

/** Paths per git command, for the length limit of a command line. */
const PATHS_PER_COMMAND = 100;

/** Longest that git may take with an agent's copy, where a pipe that never ends may lie in place of a file. */
const COPY_TIMEOUT_MS = 15 * 60_000;
/** The same once the user has stopped the run. What the agent has done is still collected if that is quick. */
const COPY_TIMEOUT_AFTER_STOP_MS = 5_000;

/** In the folder of a copy that is Ancilla's own: where an agent lists ignored files that are to go to the user. */
const HAND_OVER_LIST = "hand-over.txt";

/** How git runs on a copy that an agent has had: see `onCopy`. */
interface OnCopyOptions {
  env: NodeJS.ProcessEnv;
  timeout: number;
  signal: AbortSignal;
}

/** Largest file whose hidden parts are put together with an agent's version of it. */
const MAX_MERGED_BYTES = 256 * 1024 * 1024;

/** Lets git treat files outside a sparse checkout like all others. Otherwise it refuses to add them. */
const NOT_SPARSE = ["-c", "core.sparseCheckout=false"];

/** Git's mode for a submodule, whose contents are not part of the project. */
const SUBMODULE_MODE = "160000";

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
  ...TOOL_CACHE_DIRS,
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

/**
 * Copies a git index along with its timestamp. An edit made within a second of the checkout, at the same file size,
 * shows only because the index is no newer than the file; a copy with a fresh timestamp would hide it.
 */
async function copyGitIndex(from: string, to: string): Promise<void> {
  const { atime, mtime } = await stat(from);
  await copyFile(from, to);
  await utimes(to, atime, mtime);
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

async function hashFileSha256(absPath: string): Promise<string> {
  const bytes = await readFile(absPath);
  return sha256Hex(bytes);
}

/** A file's content and whether it can be run, in one comparable text. */
async function fingerprint(absPath: string): Promise<string> {
  const [hash, st] = await Promise.all([hashFileSha256(absPath), stat(absPath)]);
  return `${hash}${isExecutable(st.mode) ? "+x" : ""}`;
}

/** Windows has no such permission, so there nothing counts as executable. */
function isExecutable(mode: number): boolean {
  return process.platform !== "win32" && (mode & 0o111) !== 0;
}

/** Lets git find and keep the objects of a run, which never get into the user's repository. */
function withObjects(run: Pick<TxnRunHandle, "baseDir">, env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...env, ...(run.baseDir ? { GIT_OBJECT_DIRECTORY: objectsOf(run.baseDir) } : {}) };
}

/**
 * For git on the files of an agent's copy. It goes by the run's repository, not by the one in the copy, which the
 * agent may have changed: settings of a repository can start programs, and Ancilla is not in the agent's sandbox.
 */
function onCopy(run: Pick<TxnRunHandle, "baseDir">, copy: string, index: string): NodeJS.ProcessEnv {
  return withObjects(run, { GIT_DIR: join(run.baseDir!, ".git"), GIT_WORK_TREE: copy, GIT_INDEX_FILE: index });
}

function* portions<T>(items: readonly T[], size = PATHS_PER_COMMAND): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

/** Whether Ancilla, a package manager or a tool put a file into a copy. */
function isOwnOrTools(path: string): boolean {
  return path.split("/").some((part) => part === "node_modules" || part.startsWith(".ancilla-") || TOOL_CACHE_DIRS.includes(part));
}

/** The folders that a relative path lies in. */
function foldersOf(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** Whether a path leads to a file in this folder itself: a link may lead to one that an agent cannot read. */
async function isFileIn(root: string, path: string): Promise<boolean> {
  for (const folder of foldersOf(path)) {
    if (!(await lstat(join(root, folder)).catch(() => null))?.isDirectory()) return false;
  }
  return (await lstat(join(root, path)).catch(() => null))?.isFile() === true;
}

/** Whether a new file can go to a path: nothing has its name, and no file or link stands where it needs a folder. */
async function hasRoomFor(root: string, path: string): Promise<boolean> {
  for (const folder of foldersOf(path)) {
    const there = await lstat(join(root, folder)).catch(() => null);
    if (!there?.isDirectory()) return !there;
  }
  return (await lstat(join(root, path)).catch(() => null)) === null;
}

/** The names in a folder, by how they compare on a disk that ignores case. */
type Listings = Map<string, Promise<Map<string, string[]>>>;

/**
 * A path below `root` as the disk spells it. On a disk that ignores case, a file answers to other spellings too, and
 * may only be there under the name that it had or is to get. Null if nothing of that name is there. With `listings`,
 * folders are read only once for many paths.
 */
async function spelledOnDisk(root: string, path: string, listings: Listings = new Map()): Promise<string | null> {
  const plain = (name: string): string => name.normalize("NFC");
  const fold = (name: string): string => plain(name).toLowerCase();
  let folder = "";
  for (const name of path.split("/").filter((part) => part && part !== ".")) {
    if (!listings.has(folder)) {
      const names = readdir(join(root, folder)).catch(() => [] as string[]);
      listings.set(folder, names.then((all) => {
        const byFold = new Map<string, string[]>();
        for (const each of all) byFold.set(fold(each), [...(byFold.get(fold(each)) ?? []), each]);
        return byFold;
      }));
    }
    const alike = (await listings.get(folder)!).get(fold(name));
    if (!alike) return null;
    folder = `${folder ? `${folder}/` : ""}${alike.some((other) => plain(other) === plain(name)) ? name : alike[0]!}`;
  }
  return folder;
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

/** Tells whether anything in a folder was written or removed since, without reading the files. */
async function folderState(folder: string): Promise<string> {
  // A link that somebody has put there may lead anywhere.
  if (!(await lstat(folder).catch(() => null))?.isDirectory()) return "not a folder";
  const lines: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true }).catch(() => [])) {
    const path = join(entry.parentPath, entry.name);
    lines.push(`${relative(folder, path)} ${entry.isDirectory() ? "" : await stateOf(path)}`);
  }
  return sha256Hex(lines.sort().join("\n"));
}

/** Reads differently once a file has been touched in any way, even if its time and size were put back. */
async function untouchedState(path: string): Promise<string> {
  const st = await lstat(path, { bigint: true }).catch(() => null);
  return st ? `${st.mode} ${st.size} ${st.ino} ${st.mtimeNs} ${st.ctimeNs}` : "gone";
}

async function walkEligibleFiles(
  rootDir: string,
  options: {
    skipDirs: ReadonlySet<string>;
    maxFiles?: number;
    maxBytes?: number;
    skipSecrets?: boolean;
    /** Told about secrets and folders that are passed over; folders end in a slash. */
    onSkip?: (rel: string) => void;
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
      // Be it a folder or a file: it would make git, and editors, follow settings of its own.
      if (isOfGit(entry.name)) continue;
      if (entry.isDirectory()) {
        if (!options.skipDirs.has(entry.name) && !entry.name.startsWith(APPLY_FOLDER_PREFIX)) {
          queue.push(abs);
        } else if (entry.name !== "node_modules" && !entry.name.startsWith(".ancilla") && !TOOL_CACHE_DIRS.includes(entry.name)) {
          options.onSkip?.(`${rel}/`);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (options.skipSecrets && isSecretRelPath(rel)) {
        options.onSkip?.(rel);
        continue;
      }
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

  // 6. Mocha: `12 passing (30ms)`, `1 failing`, `2 pending`, each on a line of its own
  const mocha = (word: string): number => Number(new RegExp(`^\\s*(\\d+) ${word}\\b`, "m").exec(clean)?.[1] ?? 0);
  const [passing, failing, pending] = [mocha("passing"), mocha("failing"), mocha("pending")];
  if (passing + failing + pending > 0) {
    return { executedTests: passing + failing + pending, passedTests: passing, failedTests: failing, skippedTests: pending };
  }

  // 7. Raw TAP lines `ok 1 - ...` / `not ok 2 - ...` (parsed from ANSI-stripped output)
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
    // Not for the main script as well: npm itself and most commands in node_modules/.bin are links and would not start.
    clean["NODE_PRESERVE_SYMLINKS"] = "1";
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
  /** What is going on in a project or a run's repository that must not go on there twice at the same time. */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** Build output that a copy was given, and its state then, by lease. */
  private readonly givenOutput = new Map<string, Map<string, string>>();
  /** The files of a copy that a filter of the user's applies to, and their state when it was made, by lease. */
  private readonly filteredAtStart = new Map<string, Map<string, string>>();
  /** Where it is noted that changes to a project are being made. */
  private readonly pendingDir: string;
  private tidying: Promise<void> | null = null;

  constructor(options: NodeWorkspaceTxnManagerOptions) {
    this.dataDir = resolve(options.dataDir);
    this.store = options.store ?? null;
    this.stageBaseDir = resolve(options.stageBaseDir ?? defaultStageBaseDir());
    this.log = options.log;
    this.bwrapAvailableOverride = options.bwrapAvailableOverride;
    this.pendingDir = join(this.dataDir, "txn-applying");
  }

  private async inTurn<T>(place: string, work: () => Promise<T>): Promise<T> {
    const before = this.turns.get(place);
    const mine = (async () => {
      await before?.catch(() => undefined);
      return work();
    })();
    this.turns.set(place, mine);
    try {
      return await mine;
    } finally {
      if (this.turns.get(place) === mine) this.turns.delete(place);
    }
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

  /**
   * Brings an index up to date with the files of a working copy. Edits count that the user has told git to overlook:
   * agents must build on them, not undo them. If `tolerant`, a file that git cannot take in is passed over, and what
   * git says about it is returned as `passedOver`. Also returns the submodules, whose content is not looked at.
   */
  private async indexWorkingCopy(
    cwd: string,
    options: { env: NodeJS.ProcessEnv; signal?: AbortSignal; timeout?: number },
    tolerant = false,
  ): Promise<{ passedOver: string; submodules: string[] }> {
    // Lines of "<flag> <mode> <id> <stage>", a tab and the path.
    const listed = (await execGit(cwd, [...NOT_SPARSE, "ls-files", "-v", "--stage", "-z"], options)).stdout.split("\0").flatMap((line) => {
      const [, flag, mode, path] = /^(\S) (\d+) [^\t]*\t([\s\S]+)$/.exec(line) ?? [];
      return path === undefined ? [] : [{ flag: flag!, mode: mode!, path }];
    });
    const assumed = listed.filter(({ flag }) => /[a-z]/.test(flag)).map(({ path }) => path);
    // A sparse checkout marks the files that it leaves out in the same way as "skip worktree".
    const skipped: string[] = [];
    for (const { flag, path } of listed) if (/s/i.test(flag) && (await lstat(join(cwd, path)).catch(() => null))) skipped.push(path);
    for (const [flag, paths] of [["--no-assume-unchanged", assumed], ["--no-skip-worktree", skipped]] as const) {
      if (paths.length > 0) await execGit(cwd, [...NOT_SPARSE, "update-index", flag], { ...options, paths });
    }
    // Submodules are repositories of their own, which git would look into.
    const submodules = listed.filter(({ mode }) => mode === SUBMODULE_MODE).map(({ path }) => path);
    const leftAside = [...NOT_PART_OF_PROJECT, ...submodules.map((path) => `:(literal,exclude)${path}`)];
    const added = await execGit(cwd, [...NOT_SPARSE, "add", "-A", ...(tolerant ? ["--ignore-errors"] : []), "--", ".", ...leftAside], {
      ...options,
      allowFailure: tolerant,
    });
    if (added.exitCode > 1) throw new Error(`git add failed (exit ${added.exitCode}): ${added.stderr.trim()}`);
    await this.noticeCase(cwd, listed.map(({ path }) => path), options);
    return { passedOver: added.exitCode === 0 ? "" : added.stderr.trim().slice(0, 500), submodules };
  }

  /** On a disk that ignores case, git keeps a file's old name when only its case changes. This gives it the new one. */
  private async noticeCase(cwd: string, tracked: readonly string[], options: { env: NodeJS.ProcessEnv; signal?: AbortSignal; timeout?: number }): Promise<void> {
    const ignores = await execGit(cwd, ["config", "--type=bool", "core.ignorecase"], { ...options, allowFailure: true });
    if (ignores.stdout.trim() !== "true") return;
    const known = new Set(tracked);
    const listings: Listings = new Map();
    const renamed: Array<[string, string]> = [];
    for (const path of tracked) {
      const now = await spelledOnDisk(cwd, path, listings);
      // Two names that differ in case only, from another system, share one file here: that is no renaming.
      if (now !== null && now !== path && !known.has(now)) renamed.push([path, now]);
    }
    if (renamed.length === 0) return;
    await execGit(cwd, ["update-index", "--force-remove"], { ...options, paths: renamed.map(([old]) => old) });
    await execGit(cwd, ["-c", "core.ignorecase=false", "update-index", "--add"], { ...options, paths: renamed.map(([, now]) => now) });
  }

  private async snapshotGitWorkingTree(
    runId: string,
    repoRoot: string,
    baseDir: string,
    signal?: AbortSignal,
  ): Promise<{ baseTree: string; baseCommit: string; baseIndex: string; snapshotPaths: string[] }> {
    return this.inTurn(repoRoot, () => this.recordGitWorkingTree(runId, repoRoot, baseDir, signal));
  }

  private async recordGitWorkingTree(
    runId: string,
    repoRoot: string,
    baseDir: string,
    signal?: AbortSignal,
  ): Promise<{ baseTree: string; baseCommit: string; baseIndex: string; snapshotPaths: string[] }> {
    const idxPathRes = await execGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", "index"], {
      signal,
    });
    const realIndexPath = idxPathRes.stdout.trim();
    const tmpIdxDir = join(this.dataDir, "txn-tmp");
    await mkdir(tmpIdxDir, { recursive: true });
    const tmpIdxPath = join(tmpIdxDir, `idx-${shortRunTag(runId)}-${randomBytes(4).toString("hex")}`);

    try {
      if (existsSync(realIndexPath)) {
        await copyGitIndex(realIndexPath, tmpIdxPath);
      }
      const env = withObjects({ baseDir });
      const envWithIdx = { ...env, GIT_INDEX_FILE: tmpIdxPath };
      const { passedOver } = await this.indexWorkingCopy(repoRoot, { env: envWithIdx, signal }, true);
      if (passedOver) this.log?.(`orchestrator-txn: git could not take in every file of ${repoRoot}, so agents go without: ${passedOver}`);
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
      const commitRes = await execGit(repoRoot, commitArgs, { env, signal });
      const baseCommit = commitRes.stdout.trim();
      await standAt(baseDir, baseCommit);

      const lsRes = await execGit(repoRoot, ["ls-tree", "-r", "--name-only", "-z", baseTree], { env, signal });
      const snapshotPaths = lsRes.stdout.split("\0").filter(Boolean);
      const baseIndex = join(this.dataDir, "txn-vault", runId, `index-${randomBytes(4).toString("hex")}`);
      await mkdir(dirname(baseIndex), { recursive: true });
      await copyGitIndex(tmpIdxPath, baseIndex);
      return { baseTree, baseCommit, baseIndex, snapshotPaths };
    } finally {
      await unlink(tmpIdxPath).catch(() => undefined);
    }
  }

  /** Keeps the project's own tests as the run found them. `copyOut` writes the listed files of that state to a folder. */
  private async buildBaselineVault(
    runId: string,
    fileList: readonly string[],
    copyOut: (files: string[], folder: string) => Promise<void>,
  ): Promise<{ vaultDir: string; manifest: Record<string, string> }> {
    const vaultDir = join(this.dataDir, "txn-vault", runId, "baseline");
    await mkdir(vaultDir, { recursive: true });
    const manifest: Record<string, string> = {};
    const files = fileList.filter((rel) => isBaselineTestOrConfigPath(rel) && !isSecretRelPath(rel));
    await copyOut(files, vaultDir);
    for (const rel of files) {
      const kept = join(vaultDir, rel);
      const st = await lstat(kept).catch(() => null);
      if (st?.isFile()) manifest[rel] = await hashFileSha256(kept);
    }
    return { vaultDir, manifest };
  }

  /**
   * Copies a plain folder's files aside, so that every agent starts from the same state and a file that the user moves
   * or edits meanwhile is not taken for an agent's change. Its hashes are those of the copies.
   */
  private async snapshotPlainFolder(
    runId: string,
    repoRoot: string,
  ): Promise<{ baseDir: string; hashes: Record<string, string>; tooLarge?: undefined } | { tooLarge: string }> {
    return this.inTurn(repoRoot, async () => {
      const walked = await walkEligibleFiles(repoRoot, {
        skipDirs: NONGIT_SKIP_DIRS,
        maxFiles: MAX_NONGIT_FILES,
        maxBytes: MAX_NONGIT_BYTES,
        skipSecrets: true,
      });
      if (walked.truncated) return { tooLarge: `${walked.files.length} files, ${Math.round(walked.totalBytes / (1024 * 1024))} MiB` };
      const lease = await this.openLease({ runId, repoRoot, gitCommonDir: null, txnMode: "nongit-shadow", baseCommit: null }, "base");
      const hashes: Record<string, string> = {};
      await mkdir(lease.worktreePath, { recursive: true });
      for (const { rel, abs } of walked.files) {
        const kept = join(lease.worktreePath, rel);
        // A file that is gone by now, or cannot be read, is not part of what the run found.
        const copied = await copyFileCloneOrCopy(abs, kept).then(() => true, () => false);
        if (copied) hashes[rel] = await fingerprint(kept);
      }
      this.activeLeases.set(lease.leaseId, lease);
      return { baseDir: lease.worktreePath, hashes };
    });
  }

  async beginRun(params: {
    runId: string;
    repoRoot: string;
    preferredMode?: "auto" | WorkspaceTxnMode;
    baselineTestCommand?: readonly string[];
    /** The request is about what the user has in git's stash. */
    showStash?: boolean;
    signal?: AbortSignal;
  }): Promise<TxnRunHandle> {
    await this.tidying;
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
    // Git that was cut off has not said that this is no repository. Copying the whole folder instead would hold up the end.
    if (params.signal?.aborted) throw new Error("the run has been stopped");

    if (useGitWorktree) {
      const commonDirRes = await execGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        signal: params.signal,
      });
      const gitCommonDir = await realpath(commonDirRes.stdout.trim()).catch(() => commonDirRes.stdout.trim());
      const base = await this.openLease({ runId: params.runId, repoRoot, gitCommonDir, txnMode: "git-worktree", baseCommit: null }, "base");
      const baseDir = base.worktreePath;
      this.activeLeases.set(base.leaseId, base);
      try {
        await createRunRepository(repoRoot, baseDir, params.showStash);
        const { baseTree, baseCommit, baseIndex, snapshotPaths } = await this.snapshotGitWorkingTree(params.runId, repoRoot, baseDir, params.signal);
        const { vaultDir, manifest } = await this.buildBaselineVault(params.runId, snapshotPaths, (files, folder) =>
          this.checkOutFiles({ repoRoot, baseDir }, baseTree, files, folder),
        );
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
          baseIndex,
          baseDir,
          isPnpm,
          createdAt,
        };
      } catch (error) {
        await this.removeCopy(base);
        throw error;
      }
    }

    // Non-git workspace: evaluate file/byte thresholds for nongit-shadow vs degraded-in-place.
    const plain = await this.snapshotPlainFolder(params.runId, repoRoot);
    if (plain.tooLarge !== undefined) {
      this.log?.(`orchestrator-txn: non-git workspace exceeds shadow threshold (${plain.tooLarge}); degrading to serialized in-place mode.`);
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

    const { baseDir, hashes: baselineFileHashes } = plain;
    const { vaultDir, manifest } = await this.buildBaselineVault(params.runId, Object.keys(baselineFileHashes), async (files, folder) => {
      for (const rel of files) await copyFileCloneOrCopy(join(baseDir, rel), join(folder, rel));
    });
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
      baseDir,
      isPnpm,
      createdAt,
    };
  }

  /**
   * Re-snapshots M's updated working tree after a wave's verified promotions so subsequent waves
   * branch off Wave k's promoted edits while preserving the immutable Wave-0 baseline Test Vault.
   */
  async refreshBaseSnapshot(run: TxnRunHandle, signal?: AbortSignal): Promise<TxnRunHandle> {
    if (run.txnMode === "git-worktree" && run.baseDir) {
      const { baseTree, baseCommit, baseIndex } = await this.snapshotGitWorkingTree(run.runId, run.repoRoot, run.baseDir, signal);
      return {
        ...run,
        baseTree,
        baseCommit,
        baseIndex,
      };
    }
    if (run.txnMode === "nongit-shadow") {
      const plain = await this.snapshotPlainFolder(run.runId, run.repoRoot);
      if (plain.tooLarge === undefined) {
        return {
          ...run,
          baselineFileHashes: plain.hashes,
          baseDir: plain.baseDir,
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
      // Some projects commit packages: what the copy already has stays.
      if (await lstat(linkAbs).catch(() => null)) return;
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
    if (hasRootNm && nestedWorkspaceNms.length === 0 && process.platform !== "win32" && !existsSync(wtNodeModules)) {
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

    return {
      linksManifest,
      allowedReadOnlyLinkRoots,
      preserveSymlinks: !isPnpm,
    };
  }

  /** Gives a copy what the project's packages were built into, and returns the state of each such folder. */
  private async copyWorkspaceDistArtifacts(repoRoot: string, worktreePath: string): Promise<Map<string, string>> {
    const given = new Map<string, string>();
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
          given.set(`${group}/${sub.name}/dist/`, await folderState(join(wtSub, "dist")));
        }
      }
    }
    return given;
  }

  /** Names a folder for a copy of the project and records it, so that it is cleaned up even after a crash. */
  private async openLease(
    run: Pick<TxnRunHandle, "runId" | "repoRoot" | "gitCommonDir" | "txnMode" | "baseCommit">,
    slot: string,
  ): Promise<TxnWorktreeLease> {
    const safeSlot = sanitizeSlot(slot);
    const leaseId = `lease_${shortRunTag(run.runId)}_${safeSlot}_${randomBytes(3).toString("hex")}`;
    const runDir = join(this.stageBaseDir, shortRunTag(run.runId));
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const worktreePath = join(runDir, `${safeSlot}-${randomBytes(2).toString("hex")}`);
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
    return {
      leaseId,
      runId: run.runId,
      slot: safeSlot,
      worktreePath,
      tmpDir: join(worktreePath, ".ancilla-tmp"),
      txnMode: run.txnMode,
      linksManifest: [],
      preserveSymlinks: false,
      allowedReadOnlyLinkRoots: [],
      createdAt,
    };
  }

  /** Where the index of a copy is kept as it was before an agent had it: what changed since counts, not what git was told. */
  private indexAtStart(run: Pick<TxnRunHandle, "baseDir">, leaseId: string): string {
    return join(run.baseDir!, `index-${leaseId}`);
  }

  async acquireWorktree(run: TxnRunHandle, slot: string): Promise<TxnWorktreeLease> {
    if (run.txnMode === "degraded-in-place") {
      throw new Error("Cannot acquire isolated worktree when txnMode is degraded-in-place.");
    }
    const opened = await this.openLease(run, slot);
    const { leaseId, worktreePath, tmpDir } = opened;

    try {
      if (run.txnMode === "git-worktree") {
        if (!run.baseCommit || !run.baseDir) throw new Error("Missing baseCommit for git-worktree run.");
        await createCopyRepository(run.baseDir, worktreePath, run.baseCommit);
        const index = join(worktreePath, ".git", "index");
        // By the user's repository, not the copy's: a filter may need what lies in there, such as a key.
        const gitDir = (await execGit(run.repoRoot, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
        const env = withObjects(run, { GIT_DIR: gitDir, GIT_WORK_TREE: worktreePath, GIT_INDEX_FILE: index });
        await execGit(worktreePath, ["read-tree", "--reset", "-u", "--no-recurse-submodules", run.baseCommit], { env });
        await copyGitIndex(index, this.indexAtStart(run, leaseId));
        const files = (await execGit(worktreePath, ["ls-files", "-z"])).stdout.split("\0").filter(Boolean);
        const filtered = new Map<string, string>();
        await forAll([...(await this.filteredPaths(run, files))], async (path) => void filtered.set(path, await untouchedState(join(worktreePath, path))));
        this.filteredAtStart.set(leaseId, filtered);
      } else {
        await mkdir(worktreePath, { recursive: true });
        for (const rel of Object.keys(run.baselineFileHashes ?? {})) {
          const copy = join(worktreePath, rel);
          await copyFileCloneOrCopy(join(run.baseDir ?? run.repoRoot, rel), copy);
          // What the user protects against writing, agents may still change in their copies.
          const { mode } = await stat(copy);
          if ((mode & 0o200) === 0) await chmod(copy, mode | 0o200);
        }
      }

      await mkdir(tmpDir, { recursive: true });
      const hydration = await this.hydrateMonorepoNodeModules(run.repoRoot, worktreePath, run.isPnpm);
      this.givenOutput.set(leaseId, await this.copyWorkspaceDistArtifacts(run.repoRoot, worktreePath));
      const manifestPath = join(worktreePath, ".ancilla-txn-links.json");
      await writeFile(manifestPath, JSON.stringify(hydration.linksManifest, null, 2), "utf8");
      try {
        this.store?.updateOrchestratorTxnLeaseStatus(leaseId, "active", { linksManifest: hydration.linksManifest });
      } catch {
        /* ignore */
      }

      const lease: TxnWorktreeLease = {
        ...opened,
        linksManifest: hydration.linksManifest,
        preserveSymlinks: hydration.preserveSymlinks,
        // A sandboxed agent must be able to read the history, too.
        allowedReadOnlyLinkRoots: [...hydration.allowedReadOnlyLinkRoots, ...(run.txnMode === "git-worktree" ? [run.baseDir!] : [])],
      };
      this.activeLeases.set(leaseId, lease);
      return lease;
    } catch (err) {
      this.givenOutput.delete(leaseId);
      this.filteredAtStart.delete(leaseId);
      await this.forceRemoveLeasePath(run.repoRoot, run.txnMode, worktreePath, []);
      try {
        this.store?.updateOrchestratorTxnLeaseStatus(leaseId, "cleaned");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  /** What an agent left in its copy, measured against the project as the run found it. */
  async extractCandidatePatch(run: TxnRunHandle, lease: TxnWorktreeLease, signal?: AbortSignal): Promise<CandidatePatchBundle> {
    if (run.txnMode !== "git-worktree") return this.extractFromFolder(run, lease);
    const giveUp = new AbortController();
    let waiting: NodeJS.Timeout | undefined;
    const stopped = (): void => {
      waiting ??= setTimeout(() => giveUp.abort(), COPY_TIMEOUT_AFTER_STOP_MS);
    };
    if (signal?.aborted) stopped();
    else signal?.addEventListener("abort", stopped, { once: true });
    try {
      // One at a time: agents with the same result make git write the same objects, which on Windows it cannot at once.
      return await this.inTurn(run.baseDir ?? run.repoRoot, () => this.extractFromGit(run, lease, giveUp.signal));
    } finally {
      signal?.removeEventListener("abort", stopped);
      clearTimeout(waiting);
    }
  }

  /** The files that an agent has put on the list of what is to go to the user although git ignores it. */
  private async handOverList(lease: TxnWorktreeLease): Promise<string[]> {
    const list = join(lease.tmpDir, HAND_OVER_LIST);
    const there = await lstat(list).catch(() => null);
    if (!there?.isFile() || there.size > 1_000_000) return [];
    const bytes = await readFile(list);
    // PowerShell writes UTF-16 by default.
    const text = bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "utf8").replace(/^\ufeff/, "");
    // Full paths will do, too. Where a link leads to the copy, as /tmp does on macOS, agents see the other name.
    const copy = lease.worktreePath;
    const names = [copy, await realpath(copy).catch(() => copy)].map((name) => `${name.replaceAll("\\", "/")}/`);
    return text
      .split(/\r?\n/)
      .map((line) => {
        const path = line.trim().replace(/^[-*] +/, "").replace(/^(["'`])(.+)\1$/, "$2").replaceAll("\\", "/");
        return path.slice(names.find((name) => path.startsWith(name))?.length ?? 0).replace(/^(?:\.\/)+/, "");
      })
      .filter(Boolean);
  }

  /**
   * Of these paths, the files that can go to the user. If the project has something of that name, agents have not seen
   * it, so it stays, and nothing else is put into the same ignored folder: that would mix an old build with a new one.
   */
  private async handedOver(run: TxnRunHandle, lease: TxnWorktreeLease, paths: readonly string[], ignored: readonly string[]): Promise<string[]> {
    const folderOf = (path: string): string => ignored.find((name) => name.endsWith("/") && path.startsWith(name)) ?? path;
    const found: string[] = [];
    const taken = new Set<string>();
    const listings: Listings = new Map();
    for (const path of new Set(paths)) {
      if (isAbsolute(path) || path.split("/").some((part) => part === ".." || isOfGit(part)) || isOwnOrTools(path)) continue;
      if (!(await isFileIn(lease.worktreePath, path)) || (await spelledOnDisk(lease.worktreePath, path, listings)) !== path) continue;
      if (await hasRoomFor(run.repoRoot, path)) found.push(path);
      else taken.add(folderOf(path));
    }
    return found.filter((path) => !taken.has(folderOf(path)));
  }

  /** Of what git ignores, what stays in a copy. If some files of a folder are handed over, the others are named one by one. */
  private async notHandedOver(copy: string, ignored: readonly string[], handedOver: readonly string[]): Promise<string[]> {
    const taken = new Set(handedOver);
    const left: string[] = [];
    for (const name of ignored) {
      if (!name.endsWith("/") || !handedOver.some((path) => path.startsWith(name))) left.push(name);
      else {
        const { files } = await walkEligibleFiles(join(copy, name), { skipDirs: NOBODYS_DIRS, maxFiles: MAX_LEFT_OUT + taken.size });
        left.push(...files.map(({ rel }) => `${name}${rel}`));
      }
    }
    return left.filter((name) => !taken.has(name)).slice(0, MAX_LEFT_OUT);
  }

  private async extractFromGit(run: TxnRunHandle, lease: TxnWorktreeLease, signal: AbortSignal): Promise<CandidatePatchBundle> {
    if (!run.baseTree) throw new Error("Missing baseTree for git-worktree extraction.");
    const copy = lease.worktreePath;
    const index = await this.tempPath(run.runId, "cand");
    const indexWithoutTests = await this.tempPath(run.runId, "nt");
    const options: OnCopyOptions = { env: onCopy(run, copy, index), timeout: COPY_TIMEOUT_MS, signal };
    try {
      await copyGitIndex(this.indexAtStart(run, lease.leaseId), index);
      await this.unpackNestedRepositories(lease, options);
      const { submodules } = await this.indexWorkingCopy(copy, options);
      const ignored = await this.ignoredWork(lease, options);
      const known = new Set(await this.filesInIndex(copy, options));
      const forced = await this.takenInByForce(run, copy, options);
      const listed = await this.handedOver(run, lease, [...forced, ...(await this.handOverList(lease))].filter((path) => !known.has(path)), ignored);
      const handedOver = await this.addToIndex(copy, listed, options);
      await this.passThroughFilters(run, lease, options);
      const candidateTree = (await execGit(copy, ["write-tree"], options)).stdout.trim();
      const changes = await this.treeChanges(run, run.baseTree, candidateTree);
      const filesModified = changes.map((c) => c.path);
      const touchedBaselineTests = filesModified.filter((p) => Object.hasOwn(run.baselineTestManifest, p));

      let nonTestCandidateTree = candidateTree;
      if (touchedBaselineTests.length > 0) {
        // The same result, with the project's own tests as they were.
        await copyGitIndex(index, indexWithoutTests);
        const withoutTests = { ...options, env: onCopy(run, copy, indexWithoutTests) };
        for (const paths of portions(touchedBaselineTests)) {
          await execGit(copy, ["--literal-pathspecs", "reset", "--quiet", run.baseTree, "--", ...paths], { ...withoutTests, allowFailure: true });
        }
        nonTestCandidateTree = (await execGit(copy, ["write-tree"], withoutTests)).stdout.trim();
      }
      const patchTo = async (tree: string): Promise<string> =>
        (await this.patchText(run, run.repoRoot, [...PATCH_FORMAT, run.baseTree!, tree])) ?? "[These changes are too large to be shown as a patch.]\n";
      const patchBytes = await patchTo(candidateTree);
      const nonTestPatchBytes = nonTestCandidateTree === candidateTree ? patchBytes : await patchTo(nonTestCandidateTree);

      return {
        leaseId: lease.leaseId,
        slot: lease.slot,
        filesModified,
        filesAdded: changes.filter((c) => c.status === "A").map((c) => c.path),
        filesDeleted: changes.filter((c) => c.status === "D").map((c) => c.path),
        patchBytes,
        nonTestPatchBytes,
        candidateTree,
        nonTestCandidateTree,
        touchedBaselineTests,
        suspiciousTestPatterns: detectSuspiciousTestPatterns(patchBytes, touchedBaselineTests),
        diffHash: sha256Hex(candidateTree === run.baseTree ? "EMPTY_DIFF" : candidateTree),
        leftOut: await this.notHandedOver(copy, ignored, handedOver),
        handedOver,
        notCarried: [...(await this.workInSubmodules(run, copy, submodules, options)), ...(await this.changedPackages(copy, options))],
        installed: await this.newPackages(run, copy),
        ...((await hasOwnHistory(copy, run.baseCommit)) ? { usedGit: true } : {}),
      };
    } finally {
      await unlink(index).catch(() => undefined);
      await unlink(indexWithoutTests).catch(() => undefined);
    }
  }

  /**
   * A repository that an agent created inside its copy, as project generators do, would count as a mere pointer to a
   * commit. Its files are what the user is meant to get, so its own history is moved out of the way.
   */
  private async unpackNestedRepositories(lease: TxnWorktreeLease, options: OnCopyOptions): Promise<void> {
    // An agent may have put a link to somewhere else in its place.
    const st = await lstat(lease.tmpDir).catch(() => null);
    if (st && !st.isDirectory()) await unlink(lease.tmpDir);
    await mkdir(lease.tmpDir, { recursive: true });
    for (let round = 0; round < 5; round += 1) {
      const untracked = await execGit(lease.worktreePath, ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...NOT_PART_OF_PROJECT], options);
      let found = false;
      for (const folder of untracked.stdout.split("\0").filter((name) => name.endsWith("/"))) {
        const history = join(lease.worktreePath, folder, ".git");
        if (!(await lstat(history).catch(() => null))?.isDirectory()) continue;
        await rename(history, join(lease.tmpDir, `history-${randomBytes(4).toString("hex")}`));
        found = true;
      }
      if (!found) return;
    }
  }

  /**
   * Changed files whose content the user has a filter for, such as large files or notebooks without their output, go
   * into the index as that filter hands them over. Until here they are in it as they are, because nothing of the
   * user's runs in an agent's copy.
   */
  private async passThroughFilters(run: TxnRunHandle, lease: TxnWorktreeLease, options: OnCopyOptions): Promise<void> {
    const copy = lease.worktreePath;
    const tree = (await execGit(copy, ["write-tree"], options)).stdout.trim();
    const changed = (await this.treeChanges(run, run.baseTree!, tree)).filter((c) => c.status !== "D" && /^100/.test(c.mode));
    const names = await this.filteredPaths(run, changed.map((c) => c.path));
    const filtered = changed.filter((c) => names.has(c.path));
    if (filtered.length === 0) return;
    const atStart = this.filteredAtStart.get(lease.leaseId);
    const entries = new Map<string, string>();
    const store = async ({ path, mode, old }: (typeof filtered)[number]): Promise<void> => {
      options.signal.throwIfAborted();
      // Without its filter, git takes a file that nobody has touched for a changed one, too.
      const untouched = atStart?.has(path) && atStart.get(path) === (await untouchedState(join(copy, path)));
      entries.set(path, untouched ? old : `${mode} ${await storeForPath(run.repoRoot, path, join(copy, path), { ...options, env: withObjects(run) })}`);
    };
    // Two at once with the same content can get in each other's way on Windows.
    await forAll(filtered, (file) => store(file).catch(() => undefined), 8);
    for (const file of filtered) if (!entries.has(file.path)) await store(file);
    await execGit(copy, ["update-index", "--index-info"], { ...options, records: [...entries].map(([path, entry]) => `${entry}\t${path}`) });
  }

  /** Which of these paths the project has a filter for. */
  private async filteredPaths(run: Pick<TxnRunHandle, "repoRoot">, paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    const drivers = await execGit(run.repoRoot, ["config", "--name-only", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], { allowFailure: true });
    const names = new Set(drivers.stdout.split("\0").flatMap((key) => /^filter\.([\s\S]+)\.\w+$/.exec(key)?.[1] ?? []));
    if (names.size === 0) return new Set();
    const found = new Set<string>();
    const answers = (await execGit(run.repoRoot, ["check-attr", "filter"], { paths })).stdout.split("\0");
    for (let i = 0; i + 2 < answers.length; i += 3) if (names.has(answers[i + 2]!)) found.add(answers[i]!);
    return found;
  }

  /** Submodules that an agent has worked in. Copies begin with theirs empty, and to fetch one changes nothing. */
  private async workInSubmodules(run: TxnRunHandle, copy: string, submodules: readonly string[], options: OnCopyOptions): Promise<string[]> {
    const used: string[] = [];
    for (const path of submodules) {
      if ((await readdir(join(copy, path)).catch(() => [])).length === 0) continue;
      if (!(await this.isAsFetched(run, copy, path, options).catch(() => false))) used.push(`${path}/`);
    }
    return used;
  }

  /** Whether a submodule holds what its commit does. Git goes by the run's repository, and only reads objects from there. */
  private async isAsFetched(run: TxnRunHandle, copy: string, path: string, options: OnCopyOptions): Promise<boolean> {
    const folder = join(copy, path);
    const link = join(folder, ".git");
    const st = await lstat(link).catch(() => null);
    const leadsTo = st?.isFile() ? /^gitdir: (.+)$/m.exec(await readFile(link, "utf8"))?.[1] : st?.isDirectory() ? ".git" : undefined;
    if (leadsTo === undefined) return false;
    const index = await this.tempPath(run.runId, "sub");
    const env = { ...onCopy(run, folder, index), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(resolve(folder, leadsTo), "objects") };
    try {
      const commit = (await execGit(run.repoRoot, ["rev-parse", "--verify", `${run.baseTree}:${path}`], { env: withObjects(run) })).stdout.trim();
      const git = async (...args: string[]): Promise<string> => (await execGit(folder, args, { ...options, env })).stdout.trim();
      await git("read-tree", commit);
      // It has settings of its own, by which its files may have got other line endings.
      await git("-c", "core.autocrlf=input", "add", "-A");
      return (await git("write-tree")) === (await git("rev-parse", `${commit}^{tree}`));
    } finally {
      await unlink(index).catch(() => undefined);
    }
  }

  /** Packages that the agent's version of the project asks for and that only its copy has, as it has installed them there. */
  private async newPackages(run: TxnRunHandle, copy: string): Promise<string[]> {
    const isThere = async (...way: string[]): Promise<boolean> => (await stat(join(...way)).catch(() => null))?.isDirectory() === true;
    const list = join(copy, "package.json");
    if (!(await isThere(run.repoRoot, "node_modules")) || !(await lstat(list).catch(() => null))?.isFile()) return [];
    const asked = await readFile(list, "utf8").then((text) => JSON.parse(text) as Record<string, unknown> | null).catch(() => null);
    const names = ["dependencies", "devDependencies", "optionalDependencies"].flatMap((kind) => Object.keys(Object(asked?.[kind]) as object));
    const added: string[] = [];
    for (const name of new Set(names)) {
      if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || (await isThere(run.repoRoot, "node_modules", name))) continue;
      if (await isThere(copy, "node_modules", name)) added.push(name);
    }
    return added;
  }

  /** Installed packages that are part of the repository, as in some GitHub Actions, and that an agent has changed. */
  private async changedPackages(copy: string, options: OnCopyOptions): Promise<string[]> {
    const tracked = await execGit(copy, ["ls-files", "-z", "--", ":(glob)**/node_modules/*/**"], options);
    if (!tracked.stdout) return [];
    await execGit(copy, ["update-index", "-q", "--refresh"], { ...options, allowFailure: true });
    const changed = await execGit(copy, ["diff-files", "--name-only", "-z", "--", ":(glob)**/node_modules/*/**"], options);
    // Names that start with a dot are not packages, but what tools keep there.
    const packages = changed.stdout.split("\0").flatMap((path) => /^(?:.*\/)?node_modules\/(?!\.)(?:@[^/]+\/)?[^/]+\//.exec(path)?.[0] ?? []);
    return [...new Set(packages)];
  }

  private async filesInIndex(copy: string, options: OnCopyOptions): Promise<string[]> {
    return (await execGit(copy, ["ls-files", "-z"], { ...options, allowFailure: true })).stdout.split("\0").filter(Boolean);
  }

  /** Adds files that git ignores, and returns those that it took: some names it passes over, others stop it. */
  private async addToIndex(copy: string, paths: readonly string[], options: OnCopyOptions): Promise<string[]> {
    if (paths.length === 0) return [];
    const add = async (some: readonly string[]): Promise<void> => {
      const { exitCode } = await execGit(copy, ["update-index", "--add"], { ...options, paths: some, allowFailure: true });
      const half = some.length >> 1;
      if (exitCode === 0 || half === 0) return;
      await add(some.slice(0, half));
      await add(some.slice(half));
    };
    await add(paths);
    const taken = new Set(await this.filesInIndex(copy, options));
    return paths.filter((path) => taken.has(path));
  }

  /** What an agent has told git to take in: with `git add --force`, that may be files that it ignores. */
  private async takenInByForce(run: TxnRunHandle, copy: string, options: OnCopyOptions): Promise<string[]> {
    const index = join(copy, ".git", "index");
    if (!(await lstat(index).catch(() => null))?.isFile()) return [];
    return this.filesInIndex(copy, { ...options, env: onCopy(run, copy, index) });
  }

  /** Files that an agent wrote and git ignores, apart from what tools left behind. */
  private async ignoredWork(lease: TxnWorktreeLease, options: OnCopyOptions): Promise<string[]> {
    const res = await execGit(lease.worktreePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { ...options, allowFailure: true });
    const names = res.stdout
      .split("\0")
      .filter((name) => name && !isOwnOrTools(name));
    return this.writtenByAgent(lease, names);
  }

  /** Leaves out the build output that the copy was given and that nobody has touched. */
  private async writtenByAgent(lease: TxnWorktreeLease, names: readonly string[]): Promise<string[]> {
    const given = this.givenOutput.get(lease.leaseId);
    const written: string[] = [];
    for (const name of names) {
      const before = given?.get(name);
      if (before === undefined || before !== (await folderState(join(lease.worktreePath, name)))) written.push(name);
      if (written.length === MAX_LEFT_OUT) break;
    }
    return written;
  }

  /** The paths in which two trees differ. Submodules are left aside: their contents are not the project's. */
  private async treeChanges(
    run: Pick<TxnRunHandle, "repoRoot" | "baseDir">,
    from: string,
    to: string,
  ): Promise<Array<{ path: string; status: string; mode: string; id: string; old: string }>> {
    const res = await execGit(run.repoRoot, ["diff-tree", "-r", "-z", "--no-renames", "--full-index", from, to], { env: withObjects(run) });
    const changes: Array<{ path: string; status: string; mode: string; id: string; old: string }> = [];
    // Pairs of ":<old mode> <mode> <old id> <id> <status>" and the path.
    const tokens = res.stdout.split("\0");
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const [oldMode, mode, oldId, id, status] = tokens[i]!.slice(1).split(" ");
      if (oldMode === SUBMODULE_MODE || mode === SUBMODULE_MODE) continue;
      changes.push({ path: tokens[i + 1]!, status: status!, mode: mode!, id: id!, old: `${oldMode} ${oldId}` });
    }
    return changes;
  }

  private async tempPath(runId: string, name: string): Promise<string> {
    const dir = join(this.dataDir, "txn-tmp");
    await mkdir(dir, { recursive: true });
    return join(dir, `${name}-${shortRunTag(runId)}-${randomBytes(4).toString("hex")}`);
  }

  /** The output of `git diff`, cut if it is very long. Null when git gave none, as for files of more than 2 GB. */
  private async patchText(run: TxnRunHandle, cwd: string, args: readonly string[]): Promise<string | null> {
    const file = await this.tempPath(run.runId, "diff");
    try {
      const env = run.txnMode === "git-worktree" ? withObjects(run) : process.env;
      // With --no-index, git ends with 1 when there are differences.
      const { exitCode } = await execGit(cwd, ["diff", `--output=${file}`, ...args], { env, allowFailure: true });
      const size = (await stat(file).catch(() => null))?.size;
      if (size === undefined || exitCode > 1) return null;
      if (size <= MAX_PATCH_BYTES) return await readFile(file, "utf8");
      const handle = await open(file, "r");
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_PATCH_BYTES), 0, MAX_PATCH_BYTES, 0);
        return `${buffer.toString("utf8", 0, bytesRead)}\n[The rest of this patch is left out: ${size} bytes in all.]\n`;
      } finally {
        await handle.close();
      }
    } finally {
      await unlink(file).catch(() => undefined);
    }
  }

  private async extractFromFolder(run: TxnRunHandle, lease: TxnWorktreeLease): Promise<CandidatePatchBundle> {
    const base = run.baselineFileHashes ?? {};
    const copy = lease.worktreePath;
    const skipped: string[] = [];
    const walked = await walkEligibleFiles(copy, {
      skipDirs: new Set([...NONGIT_SKIP_DIRS, ".ancilla-tmp"]),
      skipSecrets: true,
      onSkip: (rel) => skipped.push(rel),
    });
    const files = new Map(walked.files.filter((f) => f.rel !== ".ancilla-txn-links.json").map((f) => [f.rel, f.abs]));
    const handedOver = await this.handedOver(run, lease, (await this.handOverList(lease)).filter((path) => !files.has(path)), skipped);
    for (const path of handedOver) files.set(path, join(copy, path));
    const changes: NonNullable<CandidatePatchBundle["shadowChanges"]> = [];
    for (const [relPath, abs] of files) {
      const print = await fingerprint(abs);
      if (print === base[relPath]) continue;
      const contentBase64 = (await readFile(abs)).toString("base64");
      changes.push({ relPath, action: base[relPath] === undefined ? "add" : "modify", contentBase64, ...(print.endsWith("+x") ? { executable: true } : {}) });
    }
    const listings: Listings = new Map();
    for (const relPath of Object.keys(base)) {
      if (files.has(relPath)) continue;
      // Symlinks are not carried over from a plain folder, so a file that became one stays as it is.
      if ((await lstat(join(copy, relPath)).catch(() => null))?.isSymbolicLink()) continue;
      const folder = foldersOf(relPath).at(-1);
      const folderGone = folder !== undefined && (await spelledOnDisk(copy, folder, listings)) !== folder;
      changes.push({ relPath, action: "delete", contentBase64: null, ...(folderGone ? { folderGone } : {}) });
    }
    // Whatever goes makes room first: on a disk that ignores case, a renamed file has its old name's place.
    changes.sort((a, b) => Number(b.action === "delete") - Number(a.action === "delete"));

    const paths = (actions: string[]): string[] => changes.filter((c) => actions.includes(c.action)).map((c) => c.relPath);
    const patchBytes = await this.folderPatch(run, lease, changes);
    const touchedBaselineTests = paths(["modify", "delete"]).filter((p) => Object.hasOwn(run.baselineTestManifest, p));
    const touched = new Set(touchedBaselineTests);
    const nonTestPatchBytes = patchBytes
      .split(/^(?=diff --git )/m)
      .filter((section) => {
        const { oldPath, newPath } = parseDiffHeaderPaths(section.split("\n", 1)[0]!.replace(/^diff --git /, ""));
        return !touched.has(oldPath) && !touched.has(newPath);
      })
      .join("");
    return {
      leaseId: lease.leaseId,
      slot: lease.slot,
      filesModified: paths(["add", "modify", "delete"]),
      filesAdded: paths(["add"]),
      filesDeleted: paths(["delete"]),
      patchBytes,
      nonTestPatchBytes,
      candidateTree: null,
      nonTestCandidateTree: null,
      touchedBaselineTests,
      suspiciousTestPatterns: detectSuspiciousTestPatterns(patchBytes, touchedBaselineTests),
      diffHash: sha256Hex(JSON.stringify(Object.entries(await this.changedFiles(run, { shadowChanges: changes })).sort(([a], [b]) => (a < b ? -1 : 1)))),
      leftOut: await this.notHandedOver(copy, await this.writtenByAgent(lease, skipped), handedOver),
      handedOver,
      installed: await this.newPackages(run, copy),
      ...((await hasOwnHistory(copy, null)) ? { usedGit: true } : {}),
      shadowChanges: changes,
    };
  }

  /** The changes to a plain folder as a patch that git can apply too; without git, a rough one for reading. */
  private async folderPatch(run: TxnRunHandle, lease: TxnWorktreeLease, changes: NonNullable<CandidatePatchBundle["shadowChanges"]>): Promise<string> {
    if (changes.length === 0) return "";
    const sides = await this.tempPath(run.runId, "sides");
    try {
      await mkdir(join(sides, "a"), { recursive: true });
      await mkdir(join(sides, "b"), { recursive: true });
      for (const { relPath, action } of changes) {
        if (action !== "add" && run.baseDir) await copyFileCloneOrCopy(join(run.baseDir, relPath), join(sides, "a", relPath));
        if (action !== "delete") await copyFileCloneOrCopy(join(lease.worktreePath, relPath), join(sides, "b", relPath));
      }
      // Named after the two folders, the sides get the a/ and b/ that patches have.
      const patch = await this.patchText(run, sides, ["--no-index", ...PATCH_FORMAT.slice(0, -2), "--src-prefix=", "--dst-prefix=", "--", "a", "b"]);
      if (patch !== null) return patch;
    } finally {
      await rm(sides, { recursive: true, force: true }).catch(() => undefined);
    }
    return changes
      .map(({ relPath, contentBase64 }) => {
        const lines = contentBase64 === null ? "" : Buffer.from(contentBase64, "base64").toString("utf8").replace(/^/gm, "+");
        return `diff --git a/${relPath} b/${relPath}\n--- ${contentBase64 === null ? `a/${relPath}` : "/dev/null"}\n+++ ${contentBase64 === null ? "/dev/null" : `b/${relPath}`}\n${lines}\n`;
      })
      .join("");
  }

  async changedFiles(
    run: TxnRunHandle,
    candidate: Pick<CandidatePatchBundle, "shadowChanges"> & { candidateTree?: string | null },
  ): Promise<ChangedFiles> {
    if (run.txnMode !== "git-worktree") {
      return Object.fromEntries(
        (candidate.shadowChanges ?? []).map((c) => [c.relPath, c.contentBase64 === null ? null : `${sha256Hex(c.contentBase64)}${c.executable ? "+x" : ""}`]),
      );
    }
    if (!run.baseTree || !candidate.candidateTree) return {};
    const changes = await this.treeChanges(run, run.baseTree, candidate.candidateTree);
    return Object.fromEntries(changes.map((c) => [c.path, c.status === "D" ? null : `${c.mode} ${c.id}`]));
  }

  async layOutVersions(
    run: TxnRunHandle,
    lease: TxnWorktreeLease,
    start: CandidatePatchBundle | null,
    others: ReadonlyArray<{ name: string; candidate: CandidatePatchBundle | null; files: readonly string[] }>,
  ): Promise<string[]> {
    if (start) await this.applyToWorktree(run, lease, start);
    const folders: string[] = [];
    for (const { name, candidate, files } of others) {
      const folder = join(lease.tmpDir, "versions", sanitizeSlot(name));
      await mkdir(folder, { recursive: true });
      if (run.txnMode === "git-worktree") {
        await this.checkOutFiles(run, candidate?.candidateTree ?? run.baseTree!, files, folder);
      } else {
        const changes = new Map((candidate?.shadowChanges ?? []).map((c) => [c.relPath, c]));
        for (const rel of files) {
          const change = changes.get(rel);
          if (change) await this.writeChange(folder, change);
          else if (Object.hasOwn(run.baselineFileHashes ?? {}, rel)) await copyFileCloneOrCopy(join(run.baseDir ?? run.repoRoot, rel), join(folder, rel));
        }
      }
      if (candidate) await writeFile(`${folder}.patch`, candidate.patchBytes, "utf8");
      folders.push(relative(lease.worktreePath, folder).split(sep).join("/"));
    }
    return folders;
  }

  /** Applies a candidate to a fresh copy as uncommitted edits, with or without its edits to the project's own tests. */
  private async applyToWorktree(run: TxnRunHandle, lease: TxnWorktreeLease, candidate: CandidatePatchBundle, withoutTests = false): Promise<void> {
    // Whoever goes on from here hands them over, too, unless it deletes them.
    if (candidate.handedOver?.length) await writeFile(join(lease.tmpDir, HAND_OVER_LIST), `${candidate.handedOver.join("\n")}\n`);
    if (run.txnMode === "git-worktree") {
      const tree = withoutTests ? (candidate.nonTestCandidateTree ?? candidate.candidateTree) : candidate.candidateTree;
      if (!tree) return;
      const copy = lease.worktreePath;
      const changes = await this.treeChanges(run, run.baseTree!, tree);
      // What goes makes room first: a file may become a folder, or on a disk that ignores case only change its name.
      for (const { path } of changes.filter((c) => c.status === "D")) {
        await rm(join(copy, path), { force: true });
        for (let folder = dirname(path); folder !== "."; folder = dirname(folder)) {
          if (!(await rmdir(join(copy, folder)).then(() => true, () => false))) break;
        }
      }
      await this.checkOutFiles(run, tree, changes.filter((c) => c.status !== "D").map((c) => c.path), copy);
      return;
    }
    for (const change of candidate.shadowChanges ?? []) {
      if (withoutTests && Object.hasOwn(run.baselineTestManifest, change.relPath)) continue;
      await this.writeChange(lease.worktreePath, change);
    }
  }

  /** Makes one change of a plain folder below `root`, which is never the user's project itself. */
  private async writeChange(root: string, change: NonNullable<CandidatePatchBundle["shadowChanges"]>[number]): Promise<void> {
    const target = join(root, change.relPath);
    if (change.contentBase64 === null) {
      // Something new may stand there by now: a folder in place of the file, or a file in place of its folder.
      const gone = change.folderGone ? dirname(target) : target;
      const st = await lstat(gone).catch(() => null);
      if (st && st.isDirectory() === Boolean(change.folderGone)) await rm(gone, { recursive: true, force: true });
      return;
    }
    // A file may stand where the change needs a folder, or the other way round.
    for (let above = dirname(target); above.length > root.length; above = dirname(above)) {
      if ((await lstat(above).catch(() => null))?.isFile()) await unlink(above);
    }
    if ((await lstat(target).catch(() => null))?.isDirectory()) await rm(target, { recursive: true, force: true });
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from(change.contentBase64, "base64"));
    if (process.platform !== "win32") {
      const readable = (await stat(target)).mode & 0o666;
      await chmod(target, change.executable ? readable | ((readable & 0o444) >> 2) : readable);
    }
  }

  /** Writes files of a git tree under `folder`, through an index of its own. A tree that lacks a file simply gives none. */
  private async checkOutFiles(run: Pick<TxnRunHandle, "repoRoot" | "baseDir">, tree: string, files: readonly string[], folder: string): Promise<void> {
    if (files.length === 0) return;
    const index = await this.tempPath(folder, "files");
    const env = withObjects(run, { GIT_INDEX_FILE: index });
    try {
      await execGit(run.repoRoot, ["read-tree", tree], { env });
      await execGit(run.repoRoot, ["checkout-index", "--quiet", "--force", `--prefix=${folder.split(sep).join("/")}/`], { env, allowFailure: true, paths: files });
    } finally {
      await unlink(index).catch(() => undefined);
    }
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
      // A probe must not write: a plain `status` rewrites the index to refresh its stat cache, which changes the hash
      // taken below (this probe's, or a sibling writer's) and reads as an escape from the worktree.
      const statusRes = await execGit(
        absRoot,
        ["--no-optional-locks", "status", "--porcelain=v2", "--untracked-files=all"],
        { allowFailure: true },
      );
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
      const unprepared = await this.applyToWorktree(spec.run, harborLease, spec.candidate, spec.stage === "E_strict").then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      if (unprepared !== null) {
        return {
          id: harborId,
          stage: spec.stage,
          status: "error",
          isolationTier,
          exitCode: null,
          executedTests: null,
          passedTests: null,
          baselineTests: spec.run.baselineTestCount,
          tamperedPaths: [],
          suspiciousTestPatterns: spec.candidate.suspiciousTestPatterns,
          hostEscapeDetected: false,
          durationMs: Date.now() - startedAt,
          command: cmd,
          outputExcerpt: `The candidate could not be prepared for its tests: ${unprepared.slice(0, 600)}`,
          digest: sha256Hex(`error:${spec.candidate.diffHash}`),
        };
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
      const execResult = await new Promise<{ exitCode: number | null; output: string; timedOut: boolean; started: boolean }>((resolveRun) => {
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
        let started = true;
        let settled = false;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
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
          clearTimeout(drainTimer);
          spec.signal?.removeEventListener("abort", onAbort);
          // A process out of reach may still hold the pipes. What it writes now is read and dropped, because closing
          // this end would kill it on its next write. The pipes no longer keep this process alive.
          for (const stream of [child.stdout, child.stderr]) {
            stream?.off("data", append);
            stream?.on("data", () => undefined).on("error", () => undefined);
            (stream as { unref?: () => void } | null)?.unref?.();
          }
          resolveRun({ exitCode, output, timedOut, started });
        };
        const onAbort = (): void => {
          void killProcessTree(child, { detached: isPosix, graceMs: 1_000 });
        };
        const timer = setTimeout(() => {
          // A stalled event loop runs this before it has heard of an exit that already happened. An immediate runs
          // after that news is in, so a command that had ended is not reported as timed out.
          setImmediate(() => {
            if (settled || child.exitCode !== null || child.signalCode !== null) return;
            timedOut = true;
            void killProcessTree(child, { detached: isPosix, graceMs: 1_500 });
          });
        }, timeoutMs);
        timer.unref?.();
        spec.signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
          output += `\nThe test command could not be started: ${err.message}`;
          started = false;
          finish(null);
        });
        // The command's own exit decides the result. To wait for the pipes to close is to wait for all that it started.
        child.on("exit", (code) => {
          clearTimeout(timer);
          // What it left in its process group is killed now, before the copy's files are checked: it could still write
          // to them. It is not asked first, as that would let it run once more.
          if (isPosix && child.pid !== undefined) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              // Nothing was left.
            }
          }
          // The immediate lets output still in a pipe be read first, after a stall too.
          drainTimer = setTimeout(() => setImmediate(finish, code), HARBOR_DRAIN_GRACE_MS);
        });
        child.on("close", (code) => finish(code));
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
      if (tamperedPaths.length > 0) {
        status = "tampered";
      } else if (execResult.timedOut) {
        status = "error";
      } else if (!execResult.started || (execResult.exitCode === PYTEST_FOUND_NO_TESTS && cmd.some((part) => /\bpytest\b/.test(part)))) {
        // No test ran, so nothing is known: the runner is not installed, or the project has no tests.
        status = "skipped";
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
      const testStatus = status;
      if (hostEscapeDetected) status = "tampered";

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
        testStatus,
      };
    } finally {
      for (const locked of chmodLockedFiles) {
        await chmod(locked, 0o644).catch(() => undefined);
      }
      await this.removeCopy(harborLease).catch(() => undefined);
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
        ], { env: withObjects(run) });
        commitShas.push({ slot: c.slot, sha: cRes.stdout.trim() });
      }
      for (let i = 0; i < commitShas.length; i += 1) {
        for (let j = i + 1; j < commitShas.length; j += 1) {
          const a = commitShas[i]!;
          const b = commitShas[j]!;
          const mtRes = await execGit(
            run.repoRoot,
            ["merge-tree", "--write-tree", `--merge-base=${run.baseCommit}`, a.sha, b.sha],
            { env: withObjects(run), allowFailure: true },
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

  /**
   * Which of the paths a result touches are no longer as the run found them, and how: the user's version of those stays.
   * `links` are symlinks that a result has files for, as agents do not get to see links in a folder without git. `seen`
   * is what stands at each path now, so that whatever is written after this look is noticed.
   */
  private async changedMeanwhile(
    run: TxnRunHandle,
    changes: ReadonlyArray<{ path: string; status: string }>,
  ): Promise<{ conflicts: string[]; links: string[]; seen: Array<string | null> }> {
    const at = (path: string): string => join(run.repoRoot, path);
    const seen: Array<string | null> = [];
    await forAll(changes, async ({ path, status }, i) => {
      seen[i] = status === "A" ? null : await stateOf(at(path));
    });

    const edited = new Set<string>();
    /** Files that were not there at the start although they are part of the repository: a sparse checkout omits them. */
    const absent = new Set<string>();
    const known = changes.filter((c) => c.status !== "A").map((c) => c.path);
    if (run.txnMode === "git-worktree") {
      if (!run.baseIndex) return { conflicts: ["the state of the project at the start of the run is unknown"], links: [], seen };
      // Git compares, so that line endings and filters count as they do for the user.
      const index = await this.tempPath(run.runId, "now");
      const env = withObjects(run, { GIT_INDEX_FILE: index });
      try {
        await copyGitIndex(run.baseIndex, index);
        await execGit(run.repoRoot, ["update-index", "-q", "--refresh"], { env, allowFailure: true });
        if (known.length > 0) {
          const differing = await execGit(run.repoRoot, ["diff-files", "--name-only", "-z"], { env });
          for (const path of differing.stdout.split("\0")) if (path) edited.add(path);
          const flags = await execGit(run.repoRoot, [...NOT_SPARSE, "ls-files", "-v", "-z"], { env });
          for (const line of flags.stdout.split("\0")) if (/^S /i.test(line)) absent.add(line.slice(2));
        }
      } finally {
        await unlink(index).catch(() => undefined);
      }
    } else {
      for (const path of known) {
        const now = await fingerprint(at(path)).catch(() => null);
        if (now !== run.baselineFileHashes?.[path]) edited.add(path);
      }
    }
    const gone = new Set(changes.filter((c) => c.status === "D").map((c) => c.path));
    const conflicts: string[] = [];
    const links: string[] = [];
    for (const [i, { path, status }] of changes.entries()) {
      const now = await lstat(at(path)).catch(() => null);
      if (status === "A" || absent.has(path)) {
        // What is behind a link that goes, or in a file's place, is not in the way.
        if (!now || now.isDirectory() || foldersOf(path).some((folder) => gone.has(folder))) continue;
        // On a disk that ignores case, a file to be renamed from Name to name already answers to its new name.
        const spelled = await spelledOnDisk(run.repoRoot, path);
        if (spelled !== null && spelled !== path && gone.has(spelled)) continue;
        if (now.isSymbolicLink() && run.txnMode !== "git-worktree") links.push(path);
        else conflicts.push(`${path} (created meanwhile)`);
      } else if (!now) {
        if (status !== "D") conflicts.push(`${path} (deleted meanwhile)`);
      } else if (edited.has(path) || seen[i] === null) {
        conflicts.push(`${path} (edited meanwhile)`);
      }
    }
    return { conflicts, links, seen };
  }

  /**
   * Brings changes into the user's project, all or none, unless the user has changed one of those files meanwhile.
   * `writeTo` writes the new files to a folder, says why if there is one that it cannot make fit, and which of the
   * user's files hold something that is neither in git nor in the result: those are kept.
   */
  private async applyToProject(
    run: TxnRunHandle,
    changes: ReadonlyArray<{ path: string; status: string; prune: boolean }>,
    writeTo: (folder: string, paths: string[]) => Promise<{ unfit: string | null; superseded: string[] }>,
    whenApplied?: () => Promise<void>,
  ): Promise<PromotionResult> {
    const refused = (reason: string, conflicts: string[] = []): PromotionResult => ({ promoted: false, filesPromoted: [], conflicts, reason });
    const changed = (conflicts: string[]): PromotionResult => refused(`these files changed while the agents worked: ${conflicts.join(", ")}`, conflicts);
    if (changes.length === 0) return { promoted: true, filesPromoted: [], conflicts: [] };
    return this.inTurn(run.repoRoot, async () => {
      const folder = await this.tempPath(run.runId, "result");
      try {
        const { conflicts, links, seen } = await this.changedMeanwhile(run, changes);
        if (conflicts.length > 0) return changed(conflicts);
        if (links.length > 0) {
          return refused(`${links.join(", ")} ${links.length === 1 ? "is a link" : "are links"}, and agents do not get to see links in a folder without git`, links);
        }
        await mkdir(folder, { recursive: true });
        const { unfit, superseded } = await writeTo(folder, changes.filter((c) => c.status !== "D").map((c) => c.path));
        if (unfit !== null) {
          // Rather than any filter, an edit of the user's in the last moment may be what does not go together.
          const now = await Promise.all(changes.map(({ path }) => stateOf(join(run.repoRoot, path))));
          const edited = changes.filter((c, i) => c.status !== "A" && now[i] !== seen[i]).map((c) => `${c.path} (edited a moment ago)`);
          return edited.length > 0 ? changed(edited) : refused(unfit);
        }
        const files: FileChange[] = [];
        for (const [i, { path, status, prune }] of changes.entries()) {
          const source = status === "D" ? null : join(folder, path);
          if (source !== null && !(await lstat(source).catch(() => null))) return refused(`${path} could not be prepared`, [path]);
          files.push({ path, source, seen: seen[i]!, prune });
        }
        const before = superseded.length > 0 ? await this.keepAsTheyWere(run, superseded) : null;
        const result = await applyChanges(run.repoRoot, files, this.pendingDir, whenApplied && { run: run.runId, record: whenApplied });
        if (result.applied) return { promoted: true, filesPromoted: changes.map((c) => c.path), conflicts: [], ...(before ? { before } : {}) };
        if (before) await rm(before.folder, { recursive: true, force: true }).catch(() => undefined);
        if (result.path === null) return refused(`the state of the run could not be saved (${result.reason})`);
        if (result.changedMeanwhile) return changed([`${result.path} (${result.reason})`]);
        return refused(`${result.path} could not be written, as ${result.reason}`, [result.path]);
      } catch (error) {
        // Whatever went wrong here happened before the project was touched, and the result is worth keeping.
        return refused(`its files could not be prepared (${error instanceof Error ? error.message : String(error)})`);
      } finally {
        await rm(folder, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  private async promoteTree(run: TxnRunHandle, tree: string, whenApplied?: () => Promise<void>): Promise<PromotionResult> {
    const changes = await this.treeChanges(run, run.baseTree!, tree);
    return this.applyToProject(
      run,
      changes.map(({ path, status }) => ({ path, status, prune: true })),
      async (folder, paths) => {
        await this.checkOutFiles(run, tree, paths, folder);
        return this.fitToDisk(run, tree, changes, folder);
      },
      whenApplied,
    );
  }

  /**
   * The user may have a file otherwise on the disk than git shows it to the agents: with other line endings, or with
   * content that a filter hides, such as the output in notebooks. The files in `folder` get that back.
   */
  private async fitToDisk(
    run: TxnRunHandle,
    tree: string,
    changes: ReadonlyArray<{ path: string; status: string }>,
    folder: string,
  ): Promise<{ unfit: string | null; superseded: string[] }> {
    const before = await this.tempPath(run.runId, "before");
    const isFile = async (path: string): Promise<boolean> => (await lstat(path).catch(() => null))?.isFile() === true;
    const [unfit, superseded]: [string[], string[]] = [[], []];
    const statusOf = new Map(changes.map((c) => [c.path, c.status]));
    // Of what goes, only files that move, or that a filter may hide something of, have anything to give back or to keep.
    const gone = [...statusOf].filter(([, status]) => status === "D").map(([path]) => path);
    const movedTo = gone.length > 0 ? await this.renames(run, tree) : new Map<string, string>();
    const filtered = await this.filteredPaths(run, gone);
    const known = [...statusOf].filter(([path, status]) => status === "M" || movedTo.has(path) || filtered.has(path)).map(([path]) => path);
    try {
      await mkdir(before, { recursive: true });
      await this.checkOutFiles(run, run.baseTree!, known, before);
      const compared = new Map<string, "same" | "line endings" | "different">();
      await forAll(known, async (path) => {
        const [users, shown] = [join(run.repoRoot, path), join(before, path)];
        if ((await isFile(users)) && (await isFile(shown))) compared.set(path, await compareFiles(users, shown));
      }, 4);
      await forAll([...compared], async ([path, kind]) => {
        // A file that moves takes along what it holds beyond what git knows.
        const target = statusOf.get(path) === "M" ? path : movedTo.get(path);
        const [users, shown] = [join(run.repoRoot, path), join(before, path)];
        const result = target === undefined ? null : join(folder, target);
        if (kind === "same") return;
        if (result === null || !(await isFile(result))) {
          if (kind === "different") superseded.push(path);
          return;
        }
        if (kind === "line endings") {
          const ending = await lineEndingOf(users);
          if (ending) await this.rewrite(result, (from, to) => copyWithLineEnding(from, to, ending));
          return;
        }
        if ((await compareFiles(shown, result)) !== "different") {
          await this.rewrite(result, (_from, to) => copyFile(users, to));
          return;
        }
        const fits = await this.putHiddenBack(users, shown, result);
        if (fits === null) unfit.push(path);
        else if (!fits) superseded.push(path);
      }, 4);
    } finally {
      await rm(before, { recursive: true, force: true }).catch(() => undefined);
    }
    return {
      unfit: unfit.length > 0 ? `a filter of this repository hides a part of ${unfit.sort().join(", ")} from the agents, which would be lost` : null,
      superseded: superseded.sort(),
    };
  }

  /** Replaces a prepared file by what `write` makes of it. Whether it can be run stays as it is. */
  private async rewrite(file: string, write: (from: string, to: string) => Promise<void>): Promise<void> {
    const { mode } = await stat(file);
    const next = `${file}.${randomBytes(4).toString("hex")}`;
    await write(file, next);
    await chmod(next, mode);
    await rename(next, file);
  }

  /**
   * A file that agents have changed gets back what was hidden from them. Tells whether all of that has a place in it:
   * output of notebook cells whose code has changed has none. Null if nobody can tell where it belongs.
   */
  private async putHiddenBack(users: string, shown: string, result: string): Promise<boolean | null> {
    const files = [users, shown, result];
    for (const file of files) if ((await stat(file)).size > MAX_MERGED_BYTES) return null;
    const ending = await lineEndingOf(users);
    // Files may have any encoding, so lines are taken byte by byte.
    const merge = async (encoding: "utf8" | "latin1", by: typeof mergeNotebook): Promise<boolean | null> => {
      const read = async (file: string): Promise<string> => (await readFile(file, encoding)).replaceAll("\r\n", "\n");
      const merged = by(...((await Promise.all(files.map(read))) as [string, string, string]));
      if (!merged) return null;
      await this.rewrite(result, (_from, to) => writeFile(to, ending === "\r\n" ? merged.text.replaceAll("\n", "\r\n") : merged.text, encoding));
      return merged.complete;
    };
    return users.endsWith(".ipynb") ? merge("utf8", mergeNotebook) : merge("latin1", mergeLines);
  }

  /** Files that a tree has under another name than the run found them, by their old names. */
  private async renames(run: TxnRunHandle, tree: string): Promise<Map<string, string>> {
    const res = await execGit(run.repoRoot, ["diff-tree", "-r", "-z", "-M", "--diff-filter=R", run.baseTree!, tree], { env: withObjects(run) });
    const tokens = res.stdout.split("\0");
    const found = new Map<string, string>();
    for (let i = 0; i + 2 < tokens.length; i += 3) found.set(tokens[i + 1]!, tokens[i + 2]!);
    return found;
  }

  /** Keeps files of the user's as they are now, before a result takes their place. */
  private async keepAsTheyWere(run: TxnRunHandle, files: string[]): Promise<{ folder: string; files: string[] }> {
    const folder = this.keptFolder(run, "before");
    for (const path of files) await copyFileCloneOrCopy(join(run.repoRoot, path), join(folder, path));
    return { folder, files };
  }

  private keptFolder(run: TxnRunHandle, kind = ""): string {
    const when = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
    return join(this.dataDir, "kept-results", `${when}-${shortRunTag(run.runId)}${kind ? `-${kind}` : ""}`);
  }

  async promoteCandidate(
    run: TxnRunHandle,
    candidate: CandidatePatchBundle,
    options: PromotionOptions = {},
  ): Promise<PromotionResult> {
    const withoutTests = options.stripBaselineTests !== false;
    if (run.txnMode === "git-worktree") {
      const tree = withoutTests ? (candidate.nonTestCandidateTree ?? candidate.candidateTree) : candidate.candidateTree;
      if (!run.baseTree || !tree) return { promoted: false, filesPromoted: [], conflicts: [], reason: "its files are gone" };
      return this.promoteTree(run, tree, options.whenApplied);
    }
    return this.promoteFolderChanges(run, [candidate], options);
  }

  /** In a folder without git, brings in what candidates changed that have no file in common. */
  private async promoteFolderChanges(
    run: TxnRunHandle,
    candidates: readonly CandidatePatchBundle[],
    options: PromotionOptions,
  ): Promise<PromotionResult> {
    const withoutTests = options.stripBaselineTests !== false;
    const changes = candidates
      .flatMap((c) => c.shadowChanges ?? [])
      .filter((c) => !withoutTests || !Object.hasOwn(run.baselineTestManifest, c.relPath));
    const byPath = new Map(changes.map((c) => [c.relPath, c]));
    return this.applyToProject(
      run,
      changes.map((c) => ({ path: c.relPath, status: c.action === "add" ? "A" : c.action === "delete" ? "D" : "M", prune: c.folderGone === true })),
      async (folder, paths) => {
        for (const path of paths) await this.writeChange(folder, byPath.get(path)!);
        return { unfit: null, superseded: [] };
      },
      options.whenApplied,
    );
  }

  async keepResult(run: TxnRunHandle, candidate: CandidatePatchBundle): Promise<string> {
    const folder = this.keptFolder(run);
    const files = join(folder, "files");
    await mkdir(files, { recursive: true });
    if (run.txnMode === "git-worktree" && run.baseTree && candidate.candidateTree) {
      const changes = await this.treeChanges(run, run.baseTree, candidate.candidateTree);
      await this.checkOutFiles(run, candidate.candidateTree, changes.filter((c) => c.status !== "D").map((c) => c.path), files);
      const patch = ["diff", ...PATCH_FORMAT, `--output=${join(folder, "changes.patch")}`, run.baseTree, candidate.candidateTree];
      await execGit(run.repoRoot, patch, { env: withObjects(run), allowFailure: true });
    } else {
      for (const change of candidate.shadowChanges ?? []) if (change.contentBase64 !== null) await this.writeChange(files, change);
      await writeFile(join(folder, "changes.patch"), candidate.patchBytes, "utf8");
    }
    return folder;
  }

  /**
   * Atomically merges and promotes a compatible batch of parallel wave candidates (including candidates
   * modifying non-overlapping hunks of the same file) via off-tree `git merge-tree --write-tree`.
   */
  async promoteBatch(
    run: TxnRunHandle,
    candidates: readonly CandidatePatchBundle[],
    options: PromotionOptions = {},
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
      ], { env: withObjects(run) });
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
        ], { env: withObjects(run) });
        const candCommit = candCommitRes.stdout.trim();
        const mtRes = await execGit(
          run.repoRoot,
          ["merge-tree", "--write-tree", `--merge-base=${run.baseCommit}`, accCommit, candCommit],
          { env: withObjects(run), allowFailure: true },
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
        ], { env: withObjects(run) });
        accCommit = accCommitRes.stdout.trim();
      }

      return this.promoteTree(run, accTree, options.whenApplied);
    }

    return this.promoteFolderChanges(run, candidates, options);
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
    if ((await lstat(manifestPath).catch(() => null))?.isFile()) {
      try {
        const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
        if (Array.isArray(parsed)) diskLinks = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        diskLinks = [];
      }
    }

    // Step 2: Unlink deepest links first so junctions/symlinks are NEVER traversed by fs.rm or git worktree remove.
    const allLinks = [...new Set([...knownLinks, ...diskLinks])].sort((a, b) => b.length - a.length);
    const realCopy = await realpath(worktreePath).catch(() => null);
    for (const linkPath of allLinks) {
      // An agent can write to the list, and can put a link in place of a folder: into the user's own packages, say.
      const way = relative(worktreePath, dirname(linkPath));
      const folder = await realpath(dirname(linkPath)).catch(() => null);
      if (!realCopy || way.startsWith("..") || isAbsolute(way) || folder !== join(realCopy, way)) continue;
      const st = await lstat(linkPath).catch(() => null);
      if (st?.isSymbolicLink()) {
        await unlink(linkPath).catch(() => rmdir(linkPath)).catch(() => undefined);
      }
    }

    // Step 3: Remove the directory with an EBUSY retry envelope, and its registration if an earlier version left a
    // worktree that is linked to the user's repository.
    const linked = txnMode === "git-worktree" && existsSync(repoRoot) && (await lstat(join(worktreePath, ".git")).catch(() => null))?.isFile() === true;
    if (linked) {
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

    if (linked) {
      await execGit(repoRoot, ["worktree", "prune"], { allowFailure: true });
    }
    if (lastErr && existsSync(worktreePath)) {
      throw lastErr;
    }
  }

  /** Removes an agent's copy, and ends the servers that the agent has left running: the next one may need the same port. */
  async releaseWorktree(lease: TxnWorktreeLease): Promise<EndedServer[]> {
    const ended = await this.endLeftBehind(lease.worktreePath);
    await this.removeCopy(lease);
    return ended;
  }

  private async removeCopy(lease: TxnWorktreeLease): Promise<void> {
    this.activeLeases.delete(lease.leaseId);
    this.givenOutput.delete(lease.leaseId);
    this.filteredAtStart.delete(lease.leaseId);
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
        await this.removeCopy(lease);
      }
    }
    if (run.vaultDir && existsSync(run.vaultDir)) {
      await rm(dirname(run.vaultDir), { recursive: true, force: true }).catch(() => undefined);
    }
    const runStageDir = join(this.stageBaseDir, shortRunTag(run.runId));
    await this.endLeftBehind(runStageDir);
    if (existsSync(runStageDir)) {
      await rm(runStageDir, { recursive: true, force: true }).catch(() => undefined);
    }
    this.runRepos.delete(run.runId);
  }

  /** Ends servers that agents have left running in one of a run's copies, or in all. A record must not name any other folder. */
  private async endLeftBehind(folder: string): Promise<EndedServer[]> {
    const [run, ...copy] = relative(this.stageBaseDir, folder).split(sep);
    if (!/^[0-9a-f]{10}$/.test(run!) || copy.length > 1) return [];
    const ended = await endServersIn(folder);
    for (const { command, ports } of ended) this.log?.(`orchestrator-txn: ended a server that an agent had left running on port ${ports.join(", ")}: ${command.slice(0, 200)}`);
    return ended;
  }

  async reapOrphanedLeases(wasApplied: (runId: string) => boolean = () => false): Promise<{ reaped: number; failed: number }> {
    this.tidying = undoUnfinished(this.pendingDir, this.log, wasApplied).catch(() => undefined);
    await this.tidying;
    if (!this.store) return { reaped: 0, failed: 0 };
    const stale = this.store.listActiveOrchestratorTxnLeases().filter((lease) => !this.activeLeases.has(lease.leaseId));
    let reaped = 0;
    let failed = 0;
    // The agents themselves may still be at work, if Ancilla has crashed.
    for (const folder of new Set(stale.map((lease) => dirname(lease.worktreePath)))) await this.endLeftBehind(folder);
    for (const lease of stale) {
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
