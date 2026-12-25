import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, open, readFile, rename, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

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
  // An index in two parts could not be copied as one file.
  "-c",
  "core.splitIndex=false",
  "-c",
  "core.safecrlf=false",
  "-c",
  "core.longpaths=true",
  // Hooks are for what the user does, not for making copies: a failing post-checkout hook would stop every agent. Git LFS
  // makes the folder that this names and puts hooks of its own there. On Windows, it even took /dev/null for a folder of
  // the project. This one cannot be made anywhere, as it would have to lie in a file.
  "-c",
  `core.hooksPath=${process.execPath}/none`,
  "-c",
  "gc.auto=0",
];

/** Lets git treat files outside a sparse checkout like all others. Otherwise it refuses to add them. */
export const NOT_SPARSE = ["-c", "core.sparseCheckout=false"];

/** Git's mode for a submodule, whose contents are not part of the project. */
export const SUBMODULE_MODE = "160000";

export interface GitOptions {
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  signal?: AbortSignal;
  timeout?: number;
  allowFailure?: boolean;
  paths?: readonly string[];
  records?: readonly string[];
  ids?: readonly string[];
}

/**
 * Runs git. `paths`, or `records` in the form that the command takes, are given to it on its standard input, which
 * takes any number of them. So are `ids`, one in a line, for commands such as `cat-file`.
 */
export async function execGit(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const fullArgs = [...GIT_TXN_FLAGS, ...args, ...(options.paths ? ["-z", "--stdin"] : [])];
  if (options.records) fullArgs.splice(fullArgs.length - 1, 0, "-z");
  try {
    const running = execFileAsync("git", fullArgs, {
      cwd,
      env: options.env ?? process.env,
      // Lists of every file in a very large repository can be long. Patches, which can be longer, go through files.
      maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
      windowsHide: true,
      signal: options.signal,
      ...(options.timeout ? { timeout: options.timeout, killSignal: "SIGKILL" } : {}),
    });
    const input = options.ids ?? options.records ?? options.paths;
    if (input) {
      // Git may end before it has read them all, and says why itself.
      running.child.stdin?.on("error", () => undefined);
      running.child.stdin?.end(input.map((entry) => `${entry}${options.ids ? "\n" : "\0"}`).join(""));
    }
    const res = await running;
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

/**
 * Stores a file's content as the user's filters and settings hand it to git for `path`, and returns its id. Git runs
 * in the project, not where the file is, so that a filter does not find anything of an agent's there. Only a plain
 * file is read, never what a link leads to.
 */
export async function storeForPath(
  repoRoot: string,
  path: string,
  file: string,
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; timeout: number },
): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${path} is not a file`);
    const git = spawn("git", [...GIT_TXN_FLAGS, "hash-object", "-w", "--stdin", `--path=${path}`], {
      ...options,
      cwd: repoRoot,
      windowsHide: true,
      killSignal: "SIGKILL",
    });
    let [out, errors] = ["", ""];
    git.stdout.on("data", (part: Buffer) => (out += part.toString("latin1")));
    git.stderr.on("data", (part: Buffer) => (errors += part.toString("utf8")));
    const ended = new Promise<number | null>((resolve, reject) => {
      git.on("error", reject);
      git.on("close", resolve);
      // If it is ended from outside, a filter that hangs goes on holding the pipes.
      git.on("exit", (_code, signal) => signal && resolve(null));
    });
    const sent = pipeline(handle.createReadStream({ autoClose: false }), git.stdin).then(() => null, (error: unknown) => error);
    const [code, cutOff] = await Promise.all([ended, sent]);
    if (code !== 0 || cutOff) throw new Error(`git could not take in ${path}: ${errors.trim() || (cutOff instanceof Error ? cutOff.message : `exit ${code}`)}`);
    return out.trim();
  } finally {
    await handle.close();
  }
}

/**
 * Copies a git index along with its timestamp. An edit made within a second of the checkout, at the same file size,
 * shows only because the index is no newer than the file; a copy with a fresh timestamp would hide it.
 */
export async function copyGitIndex(from: string, to: string): Promise<void> {
  const { atime, mtime } = await stat(from);
  await copyFile(from, to);
  await utimes(to, atime, mtime);
}

/**
 * Makes an index newer than `files`, which git has just checked out by it and which have filters. Those that were
 * written in the same second git would read again, as an edit in that second may not show, and start a filter for each.
 * So this waits until the second is over: a file that is changed from then on has a later time.
 */
export async function outlastCheckout(index: string, files: readonly string[]): Promise<void> {
  const second = Math.floor((await stat(index)).mtimeMs / 1_000);
  const times = await Promise.all(files.map((file) => lstat(file).then(({ mtimeMs }) => mtimeMs, () => 0)));
  const wait = (second + 1) * 1_000 - Date.now();
  if (wait > 1_000 || times.every((time) => time < second * 1_000)) return;
  // The times of files lag behind the clock by up to 16 ms.
  await new Promise((resolve) => setTimeout(resolve, Math.max(wait, 0) + 20));
  // The disk dates it. If that has a clock of its own, on another machine, git still sees that the second is not over.
  const newer = `${index}.newer`;
  await writeFile(newer, await readFile(index));
  // With the old one, git only takes longer.
  await rename(newer, index).catch(() => undefined);
}

/** What an index has at a path. The flag is a letter as in `git ls-files -v`. */
export interface IndexEntry {
  flag: string;
  mode: string;
  id: string;
  path: string;
}

export async function indexEntries(cwd: string, options: GitOptions): Promise<IndexEntry[]> {
  // Lines of "<flag> <mode> <id> <stage>", a tab and the path.
  return (await execGit(cwd, [...NOT_SPARSE, "ls-files", "-v", "--stage", "-z"], options)).stdout.split("\0").flatMap((line) => {
    const [, flag, mode, id, path] = /^(\S) (\d+) (\S+) [^\t]*\t([\s\S]+)$/.exec(line) ?? [];
    return path === undefined ? [] : [{ flag: flag!, mode: mode!, id: id!, path }];
  });
}

/**
 * What makes `git add` leave out a path. It has a wildcard in the first name on purpose: git refuses to add anything
 * when a plain path to leave out is in .gitignore, or in a folder that is.
 */
export function leavingOut(path: string): string {
  const plain = path.replace(/[*?[\\]/g, (special) => (special === "\\" ? "[\\\\]" : `[${special}]`));
  return `:(glob,exclude)${/^[^/]*\[/.test(plain) ? plain : plain.replace(/[\w.-]/, "[$&]")}`;
}

/** The submodules among the entries of an index, and the commit that each is to stand at. */
export const submodulesAmong = (entries: readonly IndexEntry[]): Map<string, string> =>
  new Map(entries.filter(({ mode }) => mode === SUBMODULE_MODE).map(({ path, id }) => [path, id]));

/** Makes edits count that the user has told git to overlook: agents must build on them, not undo them. */
export async function overlookNothing(cwd: string, entries: readonly IndexEntry[], options: GitOptions): Promise<void> {
  const assumed = entries.filter(({ flag }) => /[a-z]/.test(flag)).map(({ path }) => path);
  // A sparse checkout marks the files that it leaves out in the same way as "skip worktree".
  const skipped: string[] = [];
  for (const { flag, path } of entries) if (/s/i.test(flag) && (await lstat(join(cwd, path)).catch(() => null))) skipped.push(path);
  for (const [flag, paths] of [["--no-assume-unchanged", assumed], ["--no-skip-worktree", skipped]] as const) {
    if (paths.length > 0) await execGit(cwd, [...NOT_SPARSE, "update-index", flag], { ...options, paths });
  }
}

/** Takes files into an index as they are. Those that git refuses are passed over: some names stop it. */
export async function addToIndex(cwd: string, paths: readonly string[], options: GitOptions, how: readonly string[] = ["--add"]): Promise<void> {
  options.signal?.throwIfAborted();
  if (paths.length === 0) return;
  const { exitCode } = await execGit(cwd, ["update-index", ...how], { ...options, paths, allowFailure: true });
  const half = paths.length >> 1;
  if (exitCode === 0 || half === 0) return;
  await addToIndex(cwd, paths.slice(0, half), options, how);
  await addToIndex(cwd, paths.slice(half), options, how);
}

/** Which of these paths a repository has a filter for. */
export async function filteredPaths(cwd: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const drivers = await execGit(cwd, ["config", "--name-only", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], { allowFailure: true });
  const names = new Set(drivers.stdout.split("\0").flatMap((key) => /^filter\.([\s\S]+)\.\w+$/.exec(key)?.[1] ?? []));
  if (names.size === 0) return new Set();
  const found = new Set<string>();
  const answers = (await execGit(cwd, ["check-attr", "filter"], { paths })).stdout.split("\0");
  for (let i = 0; i + 2 < answers.length; i += 3) if (names.has(answers[i + 2]!)) found.add(answers[i]!);
  return found;
}
