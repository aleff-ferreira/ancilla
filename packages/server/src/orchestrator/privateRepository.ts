import { appendFile, copyFile, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { execGit } from "./git.js";

/**
 * The agents' copies of a git project are repositories of their own. They read the user's history but cannot change
 * it: whatever an agent commits, stashes, branches or configures ends with its copy. What Ancilla itself records of a
 * run lies in one more such repository, which all copies of the run read, and goes when the run ends. That one is out
 * of a sandboxed agent's reach, and Ancilla itself goes by it alone.
 */

const FOLDERS = ["objects/info", "objects/pack", "refs/heads", "refs/tags", "info"];

/** Parts of a repository, beside its history, that decide how files look in a copy. */
const PARTS = ["config", "packed-refs", "shallow", "info/exclude", "info/attributes", "info/sparse-checkout"];

/** What only makes sense where the user's repository is, or how it is stored. */
const NOT_CARRIED = /^(?:core\.(?:worktree|bare|repositoryformatversion)|extensions\.(?:worktreeconfig|refstorage|relativeworktrees)|include\.|includeif\.)/i;

const OWN_SETTINGS = `
[core]
	bare = false
	fsmonitor = false
	untrackedCache = false
[commit]
	gpgSign = false
[tag]
	gpgSign = false
[gc]
	auto = 0
[maintenance]
	auto = false
`;

/** What Ancilla puts into a copy, so that it does not turn up in an agent's `git status`. */
const OWN_FILES = "\n.ancilla-tmp/\n.ancilla-txn-links.json\nnode_modules\n";

const forGit = (path: string): string => path.split(sep).join("/");

/** Where a repository keeps its objects. */
export const objectsOf = (folder: string): string => join(folder, ".git", "objects");

async function settingsIn(cwd: string): Promise<string[]> {
  return (await execGit(cwd, ["config", "--list", "-z"])).stdout.split("\0").filter(Boolean);
}

/** Makes `folder` the repository of a run on the project at `repoRoot`. */
export async function createRunRepository(repoRoot: string, folder: string): Promise<void> {
  const names = ["objects", "config", "shallow", "info/exclude", "info/attributes", "info/sparse-checkout"];
  const asked = await execGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir", ...names.flatMap((name) => ["--git-path", name])]);
  const [common, objects, config, shallow, exclude, attributes, sparse] = asked.stdout.split(/\r?\n/) as [string, string, string, string, string, string, string];
  const own = join(folder, ".git");
  for (const name of FOLDERS) await mkdir(join(own, name), { recursive: true });
  await writeFile(join(own, "objects/info/alternates"), `${forGit(objects)}\n`);
  await writeFile(join(own, "HEAD"), "ref: refs/heads/none\n");
  for (const [from, to] of [[shallow, "shallow"], [exclude, "info/exclude"], [attributes, "info/attributes"], [sparse, "info/sparse-checkout"]] as const) {
    await copyFile(from, join(own, to)).catch(() => undefined);
  }
  await appendFile(join(own, "info/exclude"), OWN_FILES);

  const branches = (await execGit(repoRoot, ["for-each-ref", "--format=%(objectname) %(refname)"])).stdout.split(/\r?\n/);
  const shown = branches.filter((line) => line && !/ refs\/(?:stash|bisect|worktree|rewritten)(?:\/|$)/.test(line));
  await writeFile(join(own, "packed-refs"), shown.map((line) => `${line}\n`).join(""));

  const settings = join(own, "config");
  await writeFile(settings, await readFile(config, "utf8").catch(() => ""));
  const change = (args: string[]): Promise<unknown> => execGit(repoRoot, ["config", "--file", settings, ...args], { allowFailure: true });
  const listed = (await execGit(repoRoot, ["config", "--file", settings, "--list", "-z", "--no-includes"], { allowFailure: true })).stdout.split("\0");
  for (const key of new Set(listed.map((entry) => entry.split("\n", 1)[0]!))) {
    if (NOT_CARRIED.test(key) && !/^core\.(?:bare|repositoryformatversion)$/i.test(key)) await change(["--unset-all", key]);
  }
  // Settings may also come from files that count only at the user's own path. Those that are missing here are added.
  const here = await settingsIn(folder);
  for (const entry of await settingsIn(repoRoot)) {
    const known = here.indexOf(entry);
    if (known >= 0) here.splice(known, 1);
    else {
      const [key, ...value] = entry.split("\n") as [string, ...string[]];
      if (!NOT_CARRIED.test(key)) await change(["--add", key, value.length > 0 ? value.join("\n") : "true"]);
    }
  }
  const largeFiles = join(common, "lfs");
  if ((await lstat(largeFiles).catch(() => null))?.isDirectory()) await change(["lfs.storage", forGit(largeFiles)]);
  // What git finds out about the disk when it makes a repository: the user's may be on another one.
  const ignoresCase = (await lstat(join(folder, ".GIT")).catch(() => null)) !== null;
  await appendFile(settings, `${OWN_SETTINGS}[core]\n\tignorecase = ${ignoresCase}\n`);
}

/** Makes `copy` a repository like the run's, standing at `commit`. Its files are still to be checked out. */
export async function createCopyRepository(runFolder: string, copy: string, commit: string): Promise<void> {
  const own = join(copy, ".git");
  for (const name of FOLDERS) await mkdir(join(own, name), { recursive: true });
  await writeFile(join(own, "objects/info/alternates"), `${forGit(objectsOf(runFolder))}\n`);
  for (const name of PARTS) await copyFile(join(runFolder, ".git", name), join(own, name)).catch(() => undefined);
  await writeFile(join(own, "HEAD"), `${commit}\n`);
}

/** Whether an agent has committed, switched or created a branch, or made a tag or a repository in its copy. */
export async function hasOwnHistory(copy: string, commit: string | null): Promise<boolean> {
  const own = join(copy, ".git");
  if (commit === null) return (await lstat(own).catch(() => null)) !== null;
  if ((await readFile(join(own, "HEAD"), "utf8").catch(() => "")).trim() !== commit) return true;
  const made = await Promise.all(["refs/heads", "refs/tags"].map((name) => readdir(join(own, name)).catch(() => [])));
  return made.flat().length > 0;
}
