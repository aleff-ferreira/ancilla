import { constants, existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { forAll } from "./applyChanges.js";
import { roomForCopies } from "./diskContent.js";
import { execGit, filteredPaths, type IndexEntry } from "./git.js";

/**
 * With Git LFS, git has only pointers to large files. The files lie in a folder beside git's objects, and each copy of a
 * project has one of its own, so nothing that an agent adds gets into the user's. What is missing there, such as the
 * project's version of a file that the agent has changed, git-lfs takes from the run's repository. It makes a link if it
 * can, and through that an agent could write to the original. So what the run has there are copies of the user's files.
 */

/** Large files that are copied at the same time. */
const AT_ONCE = 4;

/** The most that a run copies of older versions, which only the project's history has. Agents seldom go back to them. */
const MAX_OLDER_BYTES = 256 * 1024 * 1024;

/** The most folders that a run looks for them in. Nearly every file has one of its own, and a slow disk needs its time. */
const MAX_OLDER_FOLDERS = 5_000;

export interface LargeFilesToTake {
  /** The project, or a submodule of it, as the log is to name it. */
  project: string;
  /** Where the user has them, as `createRunRepository` says. */
  users: string | null | undefined;
  /** The folder of the run's repository. */
  runFolder: string;
  /** What an index has. The large files that it points to matter most. */
  entries: readonly IndexEntry[];
  /** Where, and in what environment, git finds the objects and the attributes of these entries. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

interface LargeFile {
  name: string;
  size: number;
  time: number;
  isOlder: boolean;
}

/** Git LFS names a file by the SHA-256 of its content, and sorts files into folders by the first digits. */
const pathOf = (folder: string, name: string): string => join(folder, name.slice(0, 2), name.slice(2, 4), name);

/**
 * Copies large files of the user's to a run's repository: those that an index points to and, when the run begins, older
 * versions as well. Agents can do without them, so if that fails, the run goes on, and the log says what they miss.
 */
export async function takeLargeFiles(what: LargeFilesToTake): Promise<void> {
  const { project, users, runFolder, signal, log } = what;
  if (!users || !existsSync(users)) return;
  const own = join(runFolder, ".git", "lfs", "objects");
  const cannot = (why: string): void => log?.(`orchestrator-txn: agents cannot restore large files of ${project} with git: ${why}`);
  try {
    const found = await missingIn(own, users, await pointedTo(what));
    const taken = fitting(found, await roomForCopies(runFolder));
    let left = found.filter(({ isOlder }) => !isOlder).length;
    await forAll(taken, async ({ name, isOlder }) => {
      signal?.throwIfAborted();
      const copy = pathOf(own, name);
      await mkdir(dirname(copy), { recursive: true });
      try {
        await copyFile(pathOf(users, name), copy, constants.COPYFILE_FICLONE);
        // Several copies of the project may come to have a link to it.
        await chmod(copy, 0o444);
        if (!isOlder) left -= 1;
      } catch (error) {
        if (/^(?:ENOSPC|EDQUOT)$/.test((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }, AT_ONCE).catch(async (error: unknown) => {
      // On a full disk, agents could do nothing at all.
      await rm(own, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    });
    if (left > 0) cannot(`the disk has no room for copies of ${left} of them, or they cannot be read`);
  } catch (error) {
    signal?.throwIfAborted();
    cannot(error instanceof Error ? error.message : String(error));
  }
}

/** The names of the large files that an index points to. */
async function pointedTo({ entries, cwd, env, signal }: LargeFilesToTake): Promise<Set<string>> {
  // What a sparse checkout leaves out, git may not even have, and would ask the network for.
  const files = entries.filter(({ flag, mode }) => !/s/i.test(flag) && mode.startsWith("100"));
  const filtered = await filteredPaths(cwd, files.map(({ path }) => path));
  const ids = files.flatMap(({ path, id }) => (filtered.has(path) ? [id] : []));
  if (ids.length === 0) return new Set();
  // A pointer has a few short lines. What another filter has made of a file may be long.
  const sizes = await execGit(cwd, ["cat-file", "--batch-check=%(objectsize) %(objectname)"], { env, signal, ids });
  const short = [...sizes.stdout.matchAll(/^\d{1,3} (\w+)$/gm)].map(([, id]) => id!);
  const pointers = await execGit(cwd, ["cat-file", "--batch"], { env, signal, ids: short });
  return new Set([...pointers.stdout.matchAll(/^oid sha256:([0-9a-f]{64})$/gm)].map(([, name]) => name!));
}

/** The names of all large files that the user has, or of none if there are very many. */
async function allOf(users: string): Promise<string[]> {
  const inside = async (folders: readonly string[]): Promise<string[]> => {
    const found: string[][] = [];
    await forAll(folders, async (folder, i) => {
      found[i] = (await readdir(folder).catch(() => [])).map((name) => join(folder, name));
    });
    return found.flat();
  };
  const folders = await inside(await inside([users]));
  if (folders.length > MAX_OLDER_FOLDERS) return [];
  return (await inside(folders)).map((path) => basename(path)).filter((name) => /^[0-9a-f]{64}$/.test(name));
}

/** The user's large files that a run does not have yet: the current ones and, if it has none so far, all others. */
async function missingIn(own: string, users: string, current: ReadonlySet<string>): Promise<LargeFile[]> {
  const found: LargeFile[] = [];
  await forAll([...new Set([...current, ...(existsSync(own) ? [] : await allOf(users))])], async (name) => {
    const st = await stat(pathOf(users, name)).catch(() => null);
    if (st?.isFile() && !existsSync(pathOf(own, name))) found.push({ name, size: st.size, time: st.mtimeMs, isOlder: !current.has(name) });
  });
  return found;
}

/** Those that there is room for: the current ones first, then the older ones, beginning with the latest. */
function fitting(files: readonly LargeFile[], room: number): LargeFile[] {
  let roomForOlder = MAX_OLDER_BYTES;
  const inOrder = [...files].sort((a, b) => Number(a.isOlder) - Number(b.isOlder) || b.time - a.time);
  return inOrder.filter(({ size, isOlder }) => {
    if (size > (isOlder ? Math.min(room, roomForOlder) : room)) return false;
    room -= size;
    if (isOlder) roomForOlder -= size;
    return true;
  });
}
