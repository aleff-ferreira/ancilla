import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, lutimes, mkdir, readFile, readdir, readlink, rm, statfs, symlink, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { TxnSubmodule } from "@ancilla/daemon";
import { forAll, isOfGit } from "./applyChanges.js";
import { compareFiles, isExecutable, largeFilePointerId } from "./diskContent.js";
import { SUBMODULE_MODE, addToIndex, copyGitIndex, execGit, filteredPaths, indexEntries, overlookNothing, submodulesAmong, type GitOptions } from "./git.js";
import { createCopyRepository, createRunRepository, forGit, standAt } from "./privateRepository.js";

/**
 * Submodules are repositories of their own inside a project. Agents find them in their copies as the user has them
 * checked out, unfinished work included, to read, build and test them. A run takes the files from the disk, once: for
 * git to check them out, filters of the user's would have to run, and one such as Git LFS may ask the network for a
 * file or write into the user's repository. Each copy gets a repository for them that reads the user's and cannot
 * change it, like the one of the project. What agents change in a submodule stays in their copies and is only told.
 */

/**
 * What prevails over the user's settings. Files are copied with their times, by which git sees that they are the same
 * without reading them all, as long as it does not mind what is new in every copy. And what Git LFS stores for an agent
 * goes into its copy.
 */
const SETTINGS = `[core]
	checkStat = minimal
	trustctime = false
[lfs]
	storage = lfs
`;

/** Submodules that are recorded or looked at together. */
const AT_ONCE = 4;

/**
 * How many times the disk must have room for all submodules: once for the run and once for each agent that works at the
 * same time, with enough left for what they build. Otherwise agents do better without a submodule than on a full disk.
 */
const ROOM_FOR = 10;

type SubmoduleFile = TxnSubmodule["files"][number];

/** A file or link of the user's. Its state reads differently once it has been touched in any way. */
interface UsersFile extends SubmoduleFile {
  size: number;
  mode: number;
  state: string;
}

/** What submodules lie in: the project, or another submodule. */
interface Holder {
  /** Its path in the project, with a slash at the end, or nothing for the project itself. */
  path: string;
  folder: string;
  /** Where its repository is, and where that goes in a copy. */
  gitDir: string;
  gitDirInCopy: string;
}

/** A submodule in the user's project, as git finds it there. */
interface Found extends Holder {
  index: string;
  objects: string;
  head: string;
}

export interface Recording {
  /** The user's project, and where its repository is. */
  project: string;
  gitDir: string;
  /** Where the run's own repositories go, each into a folder of its own. */
  into: string;
  showStash: boolean;
  /** What was recorded earlier in the run. It is used again unless the user has changed something since. */
  known: readonly TxnSubmodule[];
  signal?: AbortSignal;
  /** Told of files, and of submodules as a whole, that agents have to do without. */
  leaveOut: (submodule: string, why: string, files?: readonly string[]) => void;
}

/** A recording that is going on, with the size of what it has copied so far. */
interface Work extends Recording {
  copied: { bytes: number };
}

/** For git on submodules. Where objects are missing, as in a partial clone, it would ask the network for them. */
const offline = (env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...process.env, GIT_ALLOW_PROTOCOL: "none", ...env });

/** Records submodules of a project as the user has them checked out. Those that are not are left aside. */
export function recordSubmodules(submodules: ReadonlyMap<string, string>, recording: Recording): Promise<TxnSubmodule[]> {
  return recordIn({ path: "", folder: recording.project, gitDir: recording.gitDir, gitDirInCopy: ".git" }, submodules, { ...recording, copied: { bytes: 0 } });
}

async function recordIn(holder: Holder, submodules: ReadonlyMap<string, string | null>, recording: Work): Promise<TxnSubmodule[]> {
  const found: TxnSubmodule[][] = [];
  await forAll([...submodules], async ([name, commit], i) => {
    const baseDir = join(recording.into, randomBytes(4).toString("hex"));
    found[i] = await recordSubmodule(holder, name, commit, baseDir, recording).catch(async (error: unknown) => {
      await rm(baseDir, { recursive: true, force: true }).catch(() => undefined);
      recording.signal?.throwIfAborted();
      recording.leaveOut(`${holder.path}${name}`, error instanceof Error ? error.message : String(error));
      return [];
    });
  }, AT_ONCE);
  return found.flat();
}

/** Records a submodule and those in it. `commit` is what its holder asks for; null if that does not know it yet. */
async function recordSubmodule(holder: Holder, name: string, commit: string | null, baseDir: string, recording: Work): Promise<TxnSubmodule[]> {
  const { signal, known } = recording;
  const users = await findSubmodule(holder, name, signal);
  if (!users) return [];
  const { folder, head } = users;
  await createRunRepository(folder, baseDir, recording.showStash, SETTINGS);
  await standAt(baseDir, head);
  // From here on, git goes by the run's repository, and only reads the user's folder.
  const own = join(baseDir, ".git");
  const options: GitOptions = { env: offline({ GIT_DIR: own, GIT_WORK_TREE: folder }), signal };
  await takeIndex(users, own, options);
  const entries = await indexEntries(folder, options);
  await overlookNothing(folder, entries, options);
  const others = (await execGit(folder, ["ls-files", "--others", "--exclude-standard", "-z"], options)).stdout.split("\0").filter(Boolean);

  // Git also passes over repositories that somebody has only put there, without making them submodules.
  const repositories = others.flatMap((other) => (other.endsWith("/") ? [[other.slice(0, -1), null] as const] : []));
  const asks = new Map<string, string | null>();
  // Where a link has taken the place of a folder, there is no submodule: copies would make its folder behind that link.
  for (const [at, stands] of [...submodulesAmong(entries), ...repositories]) if (await isFolderIn(folder, at)) asks.set(at, stands);
  const inner = await recordIn(users, asks, { ...recording, into: join(own, "submodules") });
  for (const submodule of inner) if (asks.has(submodule.path.slice(users.path.length))) asks.set(submodule.path.slice(users.path.length), submodule.commit);
  const submodules = new Map([...asks].flatMap(([at, stands]) => (stands === null ? [] : [[at, stands] as const])));

  const tracked = entries.filter(({ mode }) => mode !== SUBMODULE_MODE).map(({ path }) => path);
  const files = await usersFiles(folder, [...new Set([...tracked, ...others.filter((other) => !other.endsWith("/"))])], recording);
  const digest = createHash("sha256").update(head);
  for (const entry of entries) digest.update(`\0${entry.mode} ${entry.id} ${entry.path}`);
  for (const [at, stands] of submodules) digest.update(`\0${stands} ${at}`);
  for (const file of files) digest.update(`\0${file.state} ${file.path}`);
  const [path, state] = [users.path.slice(0, -1), digest.digest("hex")];
  const before = known.find((submodule) => submodule.path === path && submodule.state === state);
  if (before && inner.every((submodule) => known.includes(submodule))) {
    await rm(baseDir, { recursive: true, force: true });
    return [before, ...inner];
  }

  const copied = await takeFiles(files, users, baseDir, recording);
  return [
    {
      path,
      baseDir,
      gitDir: users.gitDirInCopy,
      objects: users.objects,
      commit: await commitUnfinished(baseDir, head, copied, submodules, signal),
      recorded: commit ?? head,
      files: copied.map(({ path: at, mtime, link }) => ({ path: at, mtime, ...(link === undefined ? {} : { link }) })),
      submodules,
      state,
    },
    ...inner,
  ];
}

/** Finds out about a submodule in the user's project; null if it is not checked out, and so an empty folder. */
async function findSubmodule(holder: Holder, name: string, signal?: AbortSignal): Promise<Found | null> {
  const [path, folder] = [`${holder.path}${name}`, join(holder.folder, name)];
  if ((await readdir(folder).catch(() => [])).every(isOfGit)) return null;
  if (!(await isFolderIn(holder.folder, name))) throw new Error("a link stands in its place");
  const asked = await execGit(folder, ["rev-parse", "--path-format=absolute", "--show-prefix", "--absolute-git-dir", "--git-path", "index", "--git-path", "objects", "HEAD"], { signal });
  const [prefix, gitDir, index, objects, head] = asked.stdout.split(/\r?\n/) as [string, string, string, string, string];
  // Git then takes it for a folder of what is around it.
  if (prefix) throw new Error("its repository is missing");
  // Git keeps the repositories of submodules inside that of the project, unless somebody has put them there otherwise.
  const kept = relative(holder.gitDir, gitDir);
  const gitDirInCopy = /^modules[\\/]/.test(kept) ? `${holder.gitDirInCopy}/${forGit(kept)}` : `${path}/.git`;
  return { path: `${path}/`, folder, gitDir, gitDirInCopy, index, objects, head };
}

/** Copies a submodule's index to the run's repository, as one file even where git keeps it in parts. */
async function takeIndex({ folder, index }: Found, own: string, options: GitOptions): Promise<void> {
  await copyGitIndex(index, join(own, "index"));
  const parts = (await readdir(dirname(index))).filter((file) => file.startsWith("sharedindex."));
  for (const part of parts) await copyFile(join(dirname(index), part), join(own, part));
  if (parts.length > 0) await execGit(folder, ["update-index", "--force-write-index"], options);
}

/** Copies a submodule's files from the user's folder. Returns those that could be read. */
async function takeFiles(files: readonly UsersFile[], users: Found, baseDir: string, { signal, copied, leaveOut }: Work): Promise<UsersFile[]> {
  const size = files.reduce((sum, file) => sum + file.size, 0);
  copied.bytes += size;
  // Some file systems do not tell what they have room for, and say that it is nothing.
  const { bavail, bsize } = await statfs(baseDir);
  if (bavail > 0 && copied.bytes * ROOM_FOR > bavail * bsize) throw new Error(`the disk has no room for copies of its ${Math.ceil(size / 2 ** 20)} MB`);
  const unread = new Set<string>();
  await copyFiles(files, users.folder, baseDir, {
    signal,
    failed: (file, error) => {
      if (/^(?:ENOSPC|EDQUOT)$/.test((error as NodeJS.ErrnoException).code ?? "")) throw error;
      unread.add(file);
    },
  });
  if (unread.size > 0) leaveOut(users.path.slice(0, -1), "they cannot be read", [...unread]);
  const taken = files.filter(({ path }) => !unread.has(path));
  // What the user protects against writing, agents may still change in their copies.
  const locked = taken.filter(({ mode, link }) => link === undefined && (mode & 0o200) === 0);
  await forAll(locked, ({ path, mode }) => chmod(join(baseDir, path), (mode & 0o777) | 0o200));
  return taken;
}

/** Which of these paths have a file or link in the folder itself: the way to one may lead through a link elsewhere. */
async function usersFiles(folder: string, paths: readonly string[], { project, signal }: Recording): Promise<UsersFile[]> {
  const folders = new Map([[".", Promise.resolve(true)]]);
  const isFolder = (path: string): Promise<boolean> => {
    if (!folders.has(path)) {
      folders.set(path, isFolder(dirname(path)).then(async (above) => above && (await lstat(join(folder, path)).catch(() => null))?.isDirectory() === true));
    }
    return folders.get(path)!;
  };
  const found: Array<UsersFile | null> = [];
  await forAll(paths, async (path, i) => {
    signal?.throwIfAborted();
    found[i] = null;
    const file = join(folder, path);
    const st = (await isFolder(dirname(path))) ? await lstat(file, { bigint: true }).catch(() => null) : null;
    if (!st || !(st.isFile() || st.isSymbolicLink())) return;
    let link = st.isSymbolicLink() ? await readlink(file) : undefined;
    // With a full path into the project, it would lead agents out of their copies, to the user's files.
    if (link !== undefined && isAbsolute(link) && isWithin(project, link)) link = relative(dirname(file), link) || ".";
    found[i] = {
      path,
      // Whole milliseconds, as a time that is rounded up may be in the next second, and git goes by seconds.
      mtime: Number(st.mtimeNs / 1_000_000n) / 1_000,
      ...(link === undefined ? {} : { link }),
      size: Number(st.size),
      mode: Number(st.mode),
      state: `${st.mode} ${st.size} ${st.ino} ${st.mtimeNs} ${st.ctimeNs}`,
    };
  });
  return found.filter((file) => file !== null);
}

/** Copies files and links with their times to a folder that has none of them. */
async function copyFiles(
  files: readonly SubmoduleFile[],
  from: string,
  to: string,
  { signal, failed }: { signal?: AbortSignal; failed?: (path: string, error: unknown) => void } = {},
): Promise<void> {
  for (const folder of new Set(files.map(({ path }) => dirname(path)))) await mkdir(join(to, folder), { recursive: true });
  const copy = async ({ path, mtime, link }: SubmoduleFile): Promise<void> => {
    signal?.throwIfAborted();
    const target = join(to, path);
    try {
      if (link === undefined) await copyFile(join(from, path), target, constants.COPYFILE_FICLONE);
      else await symlink(link, target);
    } catch (error) {
      if (!failed) throw error;
      return failed(path, error);
    }
    // Where that is not possible, git reads the file.
    await lutimes(target, mtime, mtime).catch(() => undefined);
  };
  // On Windows a link has to say whether it leads to a file or to a folder, so that has to be there first.
  await forAll(files.filter(({ link }) => link === undefined), copy);
  await forAll(files.filter(({ link }) => link !== undefined), copy);
}

/**
 * Commits in the run's repository what the user has not committed, so that an agent's `git status` shows only what it
 * has done itself. Returns the commit for copies to stand at, which is the user's own if there is nothing to add.
 */
async function commitUnfinished(
  baseDir: string,
  head: string,
  files: readonly SubmoduleFile[],
  submodules: ReadonlyMap<string, string>,
  signal?: AbortSignal,
): Promise<string> {
  const git = (args: readonly string[], options: GitOptions = {}): Promise<{ stdout: string; exitCode: number }> => execGit(baseDir, args, { env: offline(), signal, ...options });
  // Files that look touched, but are the same, need not be read again in every copy.
  await git(["update-index", "-q", "--refresh"], { allowFailure: true });
  const listed = (await git(["ls-files", "--modified", "--others", "-z"])).stdout.split("\0");
  const changed = new Set(listed.filter((path) => path && !submodules.has(path)));
  // For what a filter makes of a file, it would have to run. Git goes on showing such a file as changed.
  const filtered = await filteredPaths(baseDir, files.map(({ path }) => path).filter((path) => changed.has(path)));
  await addToIndex(baseDir, [...changed].filter((path) => !filtered.has(path)), { env: offline(), signal }, ["--add", "--remove", "--replace"]);
  if (submodules.size > 0) await git(["update-index", "--index-info"], { records: [...submodules].map(([path, commit]) => submoduleEntry(path, commit)) });
  if ((await git(["diff-index", "--cached", "--quiet", "--ignore-submodules=none", "HEAD"], { allowFailure: true })).exitCode === 0) return head;
  const tree = (await git(["write-tree"])).stdout.trim();
  const commit = (await git(["commit-tree", tree, "-p", "HEAD", "-m", "ancilla-txn-base"])).stdout.trim();
  await standAt(baseDir, commit);
  return commit;
}

/** What makes an index ask for a commit of a submodule, in the form of `git update-index --index-info`. */
export const submoduleEntry = (path: string, commit: string): string => `${SUBMODULE_MODE} ${commit}\t${path}`;

/** Puts submodules into a copy of the project, each with a repository of the copy's own. */
export async function layOutSubmodules(submodules: readonly TxnSubmodule[], copy: string): Promise<void> {
  for (const { path, baseDir, gitDir, commit, files, submodules: inner } of submodules) {
    const [folder, own] = [join(copy, path), join(copy, gitDir)];
    await mkdir(folder, { recursive: true });
    await createCopyRepository(baseDir, folder, commit, own);
    await copyFiles(files, baseDir, folder);
    for (const name of inner.keys()) await mkdir(join(folder, name), { recursive: true });
    await copyGitIndex(join(baseDir, ".git", "index"), join(own, "index"));
  }
}

/** A copy that an agent has had. */
export interface AgentsCopy {
  folder: string;
  /** The folder of the run's repository. Git goes by that one: settings that an agent has made can start programs. */
  runFolder: string;
  submodules: readonly TxnSubmodule[];
  /** Whether a folder of the copy has nothing in it but what Ancilla has put there. */
  isUntouched: (path: string) => Promise<boolean>;
  /** Gives a path for a file that is needed for a moment only. */
  tempPath: () => Promise<string>;
  timeout: number;
  signal: AbortSignal;
}

/**
 * The submodules that an agent has worked in, with a slash at the end. One that holds what the user had in it, or what
 * its commit does, whatever its line endings, does not count: to fetch or to restore one changes nothing.
 */
export async function workInSubmodules(copy: AgentsCopy, submodules: ReadonlyMap<string, string>, within = ""): Promise<string[]> {
  const found: string[][] = [];
  await forAll([...submodules], async ([name, commit], i) => {
    const path = `${within}${name}`;
    const given = copy.submodules.find((submodule) => submodule.path === path);
    found[i] = [];
    if (!given && (await copy.isUntouched(path))) return;
    const isThere = (await isFolderIn(copy.folder, path)) && (await lstat(join(copy.folder, path, ".git")).catch(() => null)) !== null;
    const inner = isThere ? await ifUnchanged(copy, path, given, given?.recorded ?? commit).catch(() => null) : null;
    if (!inner) found[i].push(`${path}/`);
    if (isThere) found[i].push(...(await workInSubmodules(copy, inner ?? given?.submodules ?? new Map(), `${path}/`)));
  }, AT_ONCE);
  return found.flat();
}

/** The submodules in one that an agent has not changed, or null if it has. */
async function ifUnchanged(copy: AgentsCopy, path: string, given: TxnSubmodule | undefined, commit: string): Promise<ReadonlyMap<string, string> | null> {
  const folder = join(copy.folder, path);
  const link = join(folder, ".git");
  const st = await lstat(link).catch(() => null);
  const leadsTo = st?.isFile() ? /^gitdir: (.+)$/m.exec(await readFile(link, "utf8"))?.[1] : st?.isDirectory() ? ".git" : undefined;
  if (leadsTo === undefined) return null;
  const index = await copy.tempPath();
  const options: GitOptions = {
    timeout: copy.timeout,
    signal: copy.signal,
    // Of the repository in the copy, only objects are read.
    env: offline({
      GIT_DIR: join(given?.baseDir ?? copy.runFolder, ".git"),
      GIT_WORK_TREE: folder,
      GIT_INDEX_FILE: index,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(resolve(folder, leadsTo), "objects"),
    }),
  };
  try {
    if (given) {
      await copyGitIndex(join(given.baseDir, ".git", "index"), index);
      if (await holdsIndex(folder, given.submodules, options, (file) => isSame(join(given.baseDir, file), join(folder, file)))) return given.submodules;
      if (given.commit === commit) return null;
    }
    await execGit(folder, ["read-tree", commit], options);
    const inner = submodulesAmong(await indexEntries(folder, options));
    return (await holdsIndex(folder, inner, options)) ? inner : null;
  } finally {
    await unlink(index).catch(() => undefined);
  }
}

/**
 * Whether a folder holds what an index asks for, or files that are the same for another reason. Submodules in it are
 * left aside: `ls-files` does not start git in there, as other commands do to see whether something has changed.
 */
async function holdsIndex(folder: string, submodules: ReadonlyMap<string, string>, options: GitOptions, isSameFile?: (path: string) => Promise<boolean>): Promise<boolean> {
  // A submodule has settings of its own, by which its files may have got other line endings.
  const listed = await execGit(folder, ["-c", "core.autocrlf=input", "ls-files", "--modified", "--others", "--exclude-standard", "-z"], options);
  const differing = [...new Set(listed.stdout.split("\0"))].filter((path) => path && !submodules.has(path.replace(/\/$/, "")));
  if (differing.length === 0) return true;
  const ids = new Map((await indexEntries(folder, options)).map(({ path, id }) => [path, id]));
  for (const path of differing) {
    options.signal?.throwIfAborted();
    if (!(await isSameFile?.(path)) && !(await isLargeFile(join(folder, path), ids.get(path)))) return false;
  }
  return true;
}

/** Whether a file is the content for which git only has a pointer, as with Git LFS. */
async function isLargeFile(file: string, id: string | undefined): Promise<boolean> {
  if (id === undefined || !(await lstat(file).catch(() => null))?.isFile()) return false;
  return (await largeFilePointerId(file, id.length === 64 ? "sha256" : "sha1")) === id;
}

/** Whether the same file or link is at two paths, whatever its line endings, or nothing at both. */
async function isSame(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((path) => lstat(path).catch(() => null)));
  if (!x || !y) return x === y;
  if (x.isSymbolicLink() && y.isSymbolicLink()) return (await readlink(a)) === (await readlink(b));
  return x.isFile() && y.isFile() && isExecutable(x.mode) === isExecutable(y.mode) && (await compareFiles(a, b)) !== "different";
}

function isWithin(folder: string, path: string): boolean {
  const way = relative(folder, path);
  return !isAbsolute(way) && !/^\.\.(?:[\\/]|$)/.test(way);
}

/** Whether a folder is there itself, not through a link in its place or on the way. */
async function isFolderIn(root: string, path: string): Promise<boolean> {
  for (let at = path; at !== "."; at = dirname(at)) if (!(await lstat(join(root, at)).catch(() => null))?.isDirectory()) return false;
  return true;
}
