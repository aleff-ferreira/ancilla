import { randomBytes } from "node:crypto";
import { chmod, chown, copyFile, link, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** One path of a project and what becomes of it. */
export interface FileChange {
  /** Relative to the project, with forward slashes. */
  path: string;
  /** The file or symlink that the path becomes a copy of; null removes it. */
  source: string | null;
  /** What `stateOf` told about the path when the change was found to fit. Whoever has written there since keeps theirs. */
  seen: string | null;
  /** Whether folders that a removal leaves empty go too. */
  prune?: boolean;
}

/** Which change could not be made, and why. There is none (null) if all could, but not be recorded. */
export type ApplyResult = { applied: true } | { applied: false; path: string | null; reason: string; changedMeanwhile: boolean };

/** Starts the name of the folder in a project that holds, while changes are made, whatever gives way to them. */
export const APPLY_FOLDER_PREFIX = ".ancilla-apply-";

/** Waits between tries on Windows, where a virus scanner or indexer may hold a file for a moment. */
const RETRY_DELAYS_MS = process.platform === "win32" ? [50, 150, 400] : [];

/** What it takes to put a project back as it was. It lies as `list.json` beside what gave way, so that it survives a crash. */
interface Ledger {
  root: string;
  /** By the number of the change: what stood there before and what is put there, in the words of `stateOf`. */
  entries: Array<{ path: string; had: string | null; placed: string | null }>;
  /** Folders that the changes create, the innermost first. */
  made: string[];
  /** Folders that give way to a file. */
  cleared: string[];
}

type Kind = "file" | "link" | "folder" | "other";

class ChangedMeanwhile extends Error {}

/** Which change it was that failed, and how. */
class Failure extends Error {
  constructor(
    readonly path: string,
    readonly reason: unknown,
  ) {
    super();
  }
}

/** Does the work for all items, several at a time. After a failure nothing new begins; it is thrown once the rest has ended. */
export async function forAll<T>(items: readonly T[], work: (item: T, i: number) => Promise<void>, atOnce = 16): Promise<void> {
  const failures: unknown[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (failures.length === 0 && next < items.length) {
      const i = next;
      next += 1;
      await work(items[i]!, i).catch((error: unknown) => failures.push(error));
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  if (failures.length > 0) throw failures[0];
}

async function kindOf(path: string): Promise<Kind | null> {
  const st = await lstat(path).catch(() => null);
  if (!st) return null;
  return st.isSymbolicLink() ? "link" : st.isDirectory() ? "folder" : st.isFile() ? "file" : "other";
}

/** What stands at a path, told so that it reads differently once somebody has written there. Null for nothing or a folder. */
export async function stateOf(path: string): Promise<string | null> {
  const st = await lstat(path, { bigint: true }).catch(() => null);
  return st && !st.isDirectory() ? `${st.isSymbolicLink() ? "link" : "file"} ${st.size} ${st.mtimeNs}` : null;
}

async function sameContent(a: string, b: string): Promise<boolean> {
  const kind = await kindOf(a);
  if (kind !== (await kindOf(b))) return false;
  if (kind === "link") return (await readlink(a)) === (await readlink(b));
  return kind === "file" && (await readFile(a)).equals(await readFile(b));
}

async function copyEntry(from: string, to: string): Promise<void> {
  if ((await kindOf(from)) === "link") await symlink(await readlink(from), to);
  else await copyFile(from, to);
}

async function renameFirmly(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !/^(?:EBUSY|EPERM|EACCES)$/.test((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/**
 * Moves a file or symlink to a place of its own or over another one. Between two disks it is copied under the name
 * `beside` first, so that whatever stands at `to` stays whole until the copy is; `arrives` is told the copy's state.
 * Returns whether it is still the same file, not a copy.
 */
async function move(from: string, to: string, beside: string, arrives?: (state: string | null) => Promise<void>): Promise<boolean> {
  try {
    await renameFirmly(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    try {
      await copyEntry(from, beside);
      await arrives?.(await stateOf(beside));
      await renameFirmly(beside, to);
    } catch (failure) {
      await rm(beside, { force: true }).catch(() => undefined);
      throw failure;
    }
    await unlink(from);
    return false;
  }
}

/** Throws if a folder that a path lies in is a link: what is written there would end up outside the project. */
async function checkWay(root: string, target: string, checked: Set<string>): Promise<void> {
  for (let folder = dirname(target); folder !== root && !checked.has(folder); folder = dirname(folder)) {
    if ((await kindOf(folder)) === "link") throw new Error(`${relative(root, folder)} is a link to another place`);
  }
  for (let folder = dirname(target); folder !== root; folder = dirname(folder)) checked.add(folder);
}

/** A folder and all the folders in it, the outermost first. */
async function foldersIn(folder: string): Promise<string[]> {
  const inner = await readdir(folder, { withFileTypes: true });
  return [folder, ...(await Promise.all(inner.filter((e) => e.isDirectory()).map((e) => foldersIn(join(folder, e.name))))).flat()];
}

/** Removes a folder that holds nothing but empty folders. */
async function removeEmptyFolder(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) throw new Error("the folder of that name is not empty");
    await removeEmptyFolder(join(folder, entry.name));
  }
  await rmdir(folder);
}

function describeFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EBUSY" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"))) return "it is in use or protected";
  if (code === "EPERM" || code === "EACCES" || code === "EROFS") return "it is protected";
  if (code === "ENOSPC") return "the disk is full";
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether git takes a name for its own: a disk may ignore case, and one of macOS also characters that nobody sees.
 * What lies there can start programs, whoever wrote it.
 */
export function isOfGit(name: string): boolean {
  return name.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "").toLowerCase() === ".git";
}

function inside(root: string, path: string): string {
  const target = resolve(root, path);
  const way = relative(root, target);
  if (way === "" || way === ".." || /^\.\.[\\/]/.test(way) || isAbsolute(way)) throw new Error("it lies outside the project");
  // Whatever collects changes leaves these out; this is the last gate.
  if (way.split(/[\\/]/).some(isOfGit)) throw new Error("it belongs to git");
  return target;
}

/** Writes a small file so that it is on the disk before anything that comes after it. */
async function writeFirmly(path: string, content: string): Promise<void> {
  const file = await open(path, "w");
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Without its list there is nothing left to put back: that goes first, in case this is cut off too. */
async function discard(stage: string): Promise<void> {
  await rm(join(stage, "list.json"), { force: true });
  await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/**
 * Puts back what gave way and takes away what was put in its place. Where somebody else has written since, theirs
 * stays. Returns whether the project is as it was. Safe to repeat, also after it was itself cut off.
 */
async function putBack(stage: string, { root, entries, made, cleared }: Ledger): Promise<boolean> {
  let complete = true;
  const eachBackwards = async (work: (place: { i: number; target: string; kept: string; gaveWay: boolean }) => Promise<void>): Promise<void> => {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const kept = join(stage, `old-${i}`);
      try {
        const target = inside(root, entries[i]!.path);
        await rm(join(dirname(target), `${basename(stage)}-${i}`), { force: true }).catch(() => undefined);
        await work({ i, target, kept, gaveWay: (await kindOf(kept)) !== null });
      } catch {
        complete = false;
      }
    }
  };
  const isNew = async (i: number, now: string | null): Promise<boolean> =>
    now !== null && now === (await readFile(join(stage, `placed-${i}`), "utf8").catch(() => entries[i]!.placed));

  // What is new goes first: it may stand in a folder that was a file.
  await eachBackwards(async ({ i, target, gaveWay }) => {
    if (!gaveWay && entries[i]!.had === null && (await isNew(i, await stateOf(target)))) await unlink(target);
  });
  for (const folder of made) if ((await kindOf(folder)) === "folder") await rmdir(folder).catch(() => undefined);
  for (const folder of cleared) await mkdir(folder, { recursive: true }).catch(() => undefined);
  await eachBackwards(async ({ i, target, kept, gaveWay }) => {
    if (!gaveWay) return;
    const now = await stateOf(target);
    if (!(await isNew(i, now))) {
      // Not replaced yet, or back already: `kept` is another name for it, or a copy.
      if (now !== null && (now === entries[i]!.had || (await sameContent(target, kept)))) return;
      if ((await kindOf(target)) !== null) throw new Error("somebody has written there since");
    }
    const back = (): Promise<boolean> => move(kept, target, join(dirname(target), `${basename(stage)}-${i}`));
    await mkdir(dirname(target), { recursive: true });
    await back().catch(async () => {
      // A full disk may have no room for both.
      await unlink(target);
      await back();
    });
  });
  return complete;
}

/**
 * Makes changes to a project in one step: all of them, or none. The new files are first written beside the project's
 * own, whatever gives way is kept until the end, and if one file cannot be replaced, or somebody has written to it in
 * the meantime, everything goes back. In `pending` it is noted while this is going on, for `undoUnfinished`.
 *
 * Whoever keeps a record of what was applied passes `recording`: `record` is called once everything is in place, and
 * makes it all go back if it fails. From then on the record counts, also for `undoUnfinished`.
 */
export async function applyChanges(
  projectRoot: string,
  changes: readonly FileChange[],
  pending: string,
  recording?: { run: string; record: () => Promise<void> },
): Promise<ApplyResult> {
  const root = resolve(projectRoot);
  const stage = join(root, `${APPLY_FOLDER_PREFIX}${randomBytes(4).toString("hex")}`);
  const note = join(pending, `${basename(stage)}.json`);
  const ledger: Ledger = { root, entries: [], made: [], cleared: [] };
  let begun = false;
  let complete = false;
  let restored = true;
  const forChanges = (work: (change: FileChange, place: { i: number; target: string; next: string; kept: string }) => Promise<void>): Promise<void> =>
    forAll(changes, async (change, i) => {
      try {
        await work(change, { i, target: inside(root, change.path), next: join(stage, `new-${i}`), kept: join(stage, `old-${i}`) });
      } catch (error) {
        throw new Failure(change.path, error);
      }
    });
  const beside = (target: string, i: number): string => join(dirname(target), `${basename(stage)}-${i}`);
  try {
    await mkdir(pending, { recursive: true });
    await writeFirmly(note, JSON.stringify({ stage, ...(recording ? { run: recording.run } : {}) }));
    await mkdir(stage);
    // On a disk that ignores case, a file or link and a folder may be the same name, and so lead somewhere else.
    if ((await kindOf(join(root, basename(stage).toUpperCase()))) !== null) {
      const fold = (path: string): string => path.normalize("NFC").toLowerCase();
      const files = new Map(changes.flatMap(({ path, source }) => (source === null ? [] : [[fold(path), path] as const])));
      for (const { path, source } of changes) {
        for (let above = fold(path); source !== null && above.includes("/"); ) {
          above = above.slice(0, above.lastIndexOf("/"));
          if (files.has(above)) throw new Failure(path, new Error(`${files.get(above)} has the same name as its folder on this disk`));
        }
      }
    }
    const kinds: Array<Kind | null> = [];
    /** The folders that new files go to, with all that they lie in. */
    const needed = new Set<string>();
    await forChanges(async ({ path, source, seen }, { i, target, next }) => {
      kinds[i] = source === null ? null : await kindOf(source);
      if (source !== null) {
        await copyEntry(source, next);
        const now = await lstat(target).catch(() => null);
        if (now?.isFile() && kinds[i] === "file") {
          // A file that is replaced keeps its owner and permissions; only whether it can be run comes from the new one.
          const { mode, uid, gid } = await lstat(next);
          if (uid !== now.uid || gid !== now.gid) await chown(next, now.uid, now.gid).catch(() => undefined);
          const readable = now.mode & 0o666;
          await chmod(next, (mode & 0o111) !== 0 ? readable | ((readable & 0o444) >> 2) : readable);
        }
        for (let above = dirname(target); above !== root && !needed.has(above); above = dirname(above)) needed.add(above);
        if (now?.isDirectory()) ledger.cleared.push(...(await foldersIn(target)));
      }
      ledger.entries[i] = { path, had: seen, placed: source === null ? null : await stateOf(next) };
    });
    for (const folder of needed) if ((await kindOf(folder)) !== "folder") ledger.made.push(folder);
    ledger.made.sort((a, b) => b.length - a.length);
    await writeFirmly(join(stage, "list.json"), JSON.stringify(ledger));
    begun = true;

    const changed = (): Error => new ChangedMeanwhile("edited a moment ago");
    /** What gave way without becoming a copy, by its number. An editor that had it open may still write to it. */
    const watched = new Set<number>();
    const [wayOut, wayIn] = [new Set<string>(), new Set<string>()];
    // What goes away, or stands where something of another kind will be, makes room first: a file may become a folder.
    await forChanges(async ({ source, seen }, { i, target, kept }) => {
      if (seen === null) return;
      const now = await kindOf(target);
      if ((now === "file" && kinds[i] === "file") || (now === null && source === null)) return;
      await checkWay(root, target, wayOut);
      if ((await stateOf(target)) !== seen) throw changed();
      if (await move(target, kept, beside(kept, i))) watched.add(i);
    });
    // Folders go before new ones come: on a disk that ignores case, one of the two may be the other's new name.
    for (const { path, source, prune } of changes) {
      if (source !== null || !prune) continue;
      for (let folder = dirname(inside(root, path)); folder !== root && !needed.has(folder); folder = dirname(folder)) {
        if (!(await rmdir(folder).then(() => true, () => false))) break;
      }
    }
    await forChanges(async ({ source, seen }, { i, target, next, kept }) => {
      if (source === null) return;
      await checkWay(root, target, wayIn);
      if (seen !== null && (await kindOf(kept)) === null) {
        // One file replaces another in a single step, so that there is always one of the two.
        if ((await stateOf(target)) !== seen) throw changed();
        await link(target, kept).then(
          () => void watched.add(i),
          () => copyFile(target, kept),
        );
        if ((await stateOf(target)) !== seen) throw changed();
      } else {
        await mkdir(dirname(target), { recursive: true });
        const now = await kindOf(target);
        if (now === "folder") await removeEmptyFolder(target);
        else if (now !== null) throw changed();
      }
      await move(next, target, beside(target, i), (state) => writeFile(join(stage, `placed-${i}`), state ?? ""));
    });
    await forChanges(async ({ seen }, { i, kept }) => {
      if (watched.has(i) && (await stateOf(kept)) !== seen) throw changed();
    });
    complete = true;
    await recording?.record();
    return { applied: true };
  } catch (error) {
    if (begun) restored = await putBack(stage, ledger);
    const why = error instanceof Failure ? error.reason : error;
    const reason = describeFailure(why);
    return {
      applied: false,
      path: error instanceof Failure ? error.path : complete ? null : (changes[0]?.path ?? null),
      reason: restored ? reason : `${reason}; what could not be put back is in ${stage}, listed in list.json`,
      changedMeanwhile: why instanceof ChangedMeanwhile,
    };
  } finally {
    if (restored) await discard(stage).catch(() => undefined);
    await rm(note, { force: true }).catch(() => undefined);
  }
}

/**
 * Puts projects back as they were in which making changes was cut off, by a crash or a power cut. What `isRecorded`
 * knows as applied by a run stays: only tidying up was left to do.
 */
export async function undoUnfinished(
  pending: string,
  log?: (message: string) => void,
  isRecorded: (run: string) => boolean = () => false,
): Promise<void> {
  for (const name of await readdir(pending).catch(() => [])) {
    const note = join(pending, name);
    // One that was cut off itself was written before anything else had been done.
    const noted = await readFile(note, "utf8").then((text) => JSON.parse(text) as { stage: string; run?: string }).catch(() => null);
    try {
      if (noted) {
        const { stage, run } = noted;
        // The project may be on a disk that is not connected right now.
        if ((await kindOf(dirname(stage))) === null) continue;
        const done = run !== undefined && isRecorded(run);
        const list = done ? null : await readFile(join(stage, "list.json"), "utf8").then((text) => JSON.parse(text) as Ledger).catch(() => null);
        const complete = list === null || (await putBack(stage, list));
        if (list) {
          log?.(
            complete
              ? `orchestrator-txn: changes to ${list.root} had been cut off halfway; the project is as it was before them.`
              : `orchestrator-txn: changes to ${list.root} had been cut off halfway. Files that were written to since were left alone; what they replaced is in ${stage}, listed in list.json.`,
          );
        }
        if (complete) await discard(stage);
      }
      await rm(note, { force: true });
    } catch (error) {
      log?.(`orchestrator-txn: could not tidy up after unfinished changes, so this is tried again at the next start (${error instanceof Error ? error.message : String(error)}).`);
    }
  }
}
