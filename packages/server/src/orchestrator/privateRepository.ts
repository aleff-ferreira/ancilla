import { appendFile, copyFile, cp, lstat, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { execGit } from "./git.js";

/**
 * The agents' copies of a git project are repositories of their own. They read the user's history but cannot change
 * it: whatever an agent commits, stashes, branches or configures ends with its copy. What Ancilla itself records of a
 * run lies in one more such repository, which all copies of the run read, and goes when the run ends. That one is out
 * of a sandboxed agent's reach, and Ancilla itself goes by it alone.
 */

const FOLDERS = ["objects/info", "objects/pack", "refs/heads", "refs/tags", "info"];

/** The settings that copies get. The run's repository has its own, by which no filter of the user's runs. */
const SETTINGS_FOR_COPIES = "config-of-copies";

/** The folders of objects that copies read. */
const ALTERNATES_FOR_COPIES = "alternates-of-copies";

/** Parts of a repository, beside its history, that decide how files look in a copy. */
const PARTS = ["packed-refs", "shallow", "info/exclude", "info/attributes", "info/sparse-checkout"];

/** What only makes sense where the user's repository is, or how it is stored. */
const NOT_CARRIED = /^(?:core\.(?:worktree|bare|repositoryformatversion)|extensions\.(?:worktreeconfig|refstorage|relativeworktrees)|include\.|includeif\.)/i;

/** What an agent does stays in its copy, also what Git LFS stores for it. */
const OWN_SETTINGS = `
[lfs]
	storage = lfs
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

/** Caches that running or testing code leaves behind: never part of what an agent changed. */
export const TOOL_CACHE_DIRS = ["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"];

/** What Ancilla puts into a copy, and what tools leave there, so that it does not turn up in an agent's `git status`. */
const OWN_FILES = ["", ".ancilla-tmp/", ".ancilla-txn-links.json", "node_modules", ...TOOL_CACHE_DIRS.map((name) => `${name}/`), ""].join("\n");

export const forGit = (path: string): string => path.split(sep).join("/");

/** Where a repository keeps its objects. */
export const objectsOf = (folder: string): string => join(folder, ".git", "objects");

/** A repository's settings, each as its key, a line break and its value, or the key alone. */
async function settingsIn(cwd: string): Promise<string[]> {
  return (await execGit(cwd, ["config", "--list", "-z"])).stdout.split("\0").filter(Boolean);
}

/**
 * Settings that switch every filter off. A filter is the user's program, but git starts it in the folder it works on,
 * where a program such as Python would load what an agent has left there.
 */
function withoutFilters(settings: readonly string[]): string {
  const names = new Set(settings.flatMap((entry) => /^filter\.([\s\S]+)\.(?:clean|smudge|process|required)(?:\n|$)/i.exec(entry)?.[1] ?? []));
  return [...names]
    .map((name) => `[filter "${name.replace(/[\\"]/g, "\\$&")}"]\n\tclean =\n\tsmudge =\n\tprocess =\n\trequired = false\n`)
    .join("");
}

/**
 * Makes `folder` the repository of a run on the project at `repoRoot`. What the user has in the stash is only shown to
 * agents if `showStash`: one that stashes its own work and takes it back could otherwise take the user's. The settings
 * in `more` prevail over the user's. Returns where Git LFS keeps the user's large files, for `takeLargeFiles`, or null
 * if copies can read them there.
 */
export async function createRunRepository(repoRoot: string, folder: string, showStash = false, more = ""): Promise<string | null> {
  const names = ["objects", "config", "logs/HEAD", "shallow", "info/exclude", "info/attributes", "info/sparse-checkout"];
  const asked = await execGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir", ...names.flatMap((name) => ["--git-path", name])]);
  const [common, objects, config, headLog, shallow, exclude, attributes, sparse] = asked.stdout.split(/\r?\n/) as [string, string, string, string, string, string, string, string];
  const own = join(folder, ".git");
  for (const name of [...FOLDERS, "logs/refs"]) await mkdir(join(own, name), { recursive: true });
  await writeFile(join(own, "objects/info/alternates"), `${forGit(objects)}\n`);
  await writeFile(join(own, "HEAD"), "ref: refs/heads/none\n");
  const take = [[headLog, "logs/HEAD"], [shallow, "shallow"], [exclude, "info/exclude"], [attributes, "info/attributes"], [sparse, "info/sparse-checkout"]] as const;
  for (const [from, to] of [...take, ...(showStash ? [[join(common, "logs/refs/stash"), "logs/refs/stash"] as const] : [])]) {
    await copyFile(from, join(own, to)).catch(() => undefined);
  }
  await cp(join(common, "logs/refs/heads"), join(own, "logs/refs/heads"), { recursive: true }).catch(() => undefined);
  await appendFile(join(own, "info/exclude"), OWN_FILES);

  const branches = (await execGit(repoRoot, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)"])).stdout.split(/\r?\n/);
  const packed: string[] = [];
  for (const line of branches) {
    const [id, name, leadsTo] = line.split(" ") as [string, string | undefined, string | undefined];
    if (!name || /^refs\/(?:bisect|worktree|rewritten)\//.test(name) || (name === "refs/stash" && !showStash)) continue;
    // A branch that agents find in the folder of branches counts as one of their own.
    if (!leadsTo || /^refs\/(?:heads|tags)\//.test(name)) packed.push(`${id} ${name}\n`);
    else {
      await mkdir(join(own, dirname(name)), { recursive: true });
      await writeFile(join(own, name), `ref: ${leadsTo}\n`);
    }
  }
  await writeFile(join(own, "packed-refs"), packed.join(""));

  const settings = join(own, "config");
  await writeFile(settings, await readFile(config, "utf8").catch(() => ""));
  const change = (args: string[]): Promise<unknown> => execGit(repoRoot, ["config", "--file", settings, ...args], { allowFailure: true });
  const listed = (await execGit(repoRoot, ["config", "--file", settings, "--list", "-z", "--no-includes"], { allowFailure: true })).stdout.split("\0");
  for (const key of new Set(listed.map((entry) => entry.split("\n", 1)[0]!))) {
    if (NOT_CARRIED.test(key) && !/^core\.(?:bare|repositoryformatversion)$/i.test(key)) await change(["--unset-all", key]);
  }
  // Settings may also come from files that count only at the user's own path. Those that are missing here are added.
  const here = await settingsIn(folder);
  const users = await settingsIn(repoRoot);
  for (const entry of users) {
    const known = here.indexOf(entry);
    if (known >= 0) here.splice(known, 1);
    else {
      const [key, ...value] = entry.split("\n") as [string, ...string[]];
      if (!NOT_CARRIED.test(key)) await change(["--add", key, value.length > 0 ? value.join("\n") : "true"]);
    }
  }
  // What git finds out about the disk when it makes a repository: the user's may be on another one.
  const ignoresCase = (await lstat(join(folder, ".GIT")).catch(() => null)) !== null;
  await appendFile(settings, `${OWN_SETTINGS}[core]\n\tignorecase = ${ignoresCase}\n${more}`);
  await copyFile(settings, join(own, SETTINGS_FOR_COPIES));
  await appendFile(settings, withoutFilters(users));

  // git-lfs knows only the objects that a copy names itself, not those that these name in turn, so the user's are named,
  // too. Beside them it finds the user's large files, and it links to what it needs if it can: through that, an agent
  // could write to them. From another disk it has to copy them. On the same one, a slash at the end, which means nothing
  // to git, keeps it from looking there, and it finds the copies that the run has beside its own objects.
  const storage = users.findLast((entry) => entry.startsWith("lfs.storage\n"))?.slice("lfs.storage\n".length);
  const largeFiles = join(resolve(common, storage || "lfs"), "objects");
  const [theirs, ours] = await Promise.all([largeFiles, own].map((place) => stat(place).catch(() => null)));
  const canRead = theirs !== null && theirs.dev !== ours?.dev && largeFiles === join(dirname(objects), "lfs", "objects");
  await writeFile(join(own, ALTERNATES_FOR_COPIES), `${forGit(objectsOf(folder))}\n${forGit(objects)}${canRead ? "" : "/"}\n`);
  return canRead ? null : largeFiles;
}

/** Records in the run's repository which commit its copies stand at. */
export async function standAt(folder: string, commit: string): Promise<void> {
  await writeFile(join(folder, ".git", "HEAD"), `${commit}\n`);
}

/**
 * Makes `copy` a repository like the run's, standing at `commit`. Its files are still to be checked out, or copied. For
 * a submodule, `own` is where its repository goes: git keeps it inside that of the project.
 */
export async function createCopyRepository(runFolder: string, copy: string, commit: string, own = join(copy, ".git")): Promise<void> {
  const from = join(runFolder, ".git");
  for (const name of FOLDERS) await mkdir(join(own, name), { recursive: true });
  for (const name of ["logs", "refs"]) await cp(join(from, name), join(own, name), { recursive: true });
  await copyFile(join(from, ALTERNATES_FOR_COPIES), join(own, "objects/info/alternates"));
  for (const name of PARTS) await copyFile(join(from, name), join(own, name)).catch(() => undefined);
  await copyFile(join(from, SETTINGS_FOR_COPIES), join(own, "config"));
  await writeFile(join(own, "HEAD"), `${commit}\n`);
  if (own === join(copy, ".git")) return;
  await writeFile(join(copy, ".git"), `gitdir: ${forGit(relative(copy, own))}\n`);
  await appendFile(join(own, "config"), `[core]\n\tworktree = "${forGit(relative(own, copy)).replace(/["\\]/g, "\\$&")}"\n`);
}

/** Whether an agent has committed, switched or created a branch, or made a tag or a repository in its copy. */
export async function hasOwnHistory(copy: string, commit: string | null, own = join(copy, ".git")): Promise<boolean> {
  if (commit === null) return (await lstat(own).catch(() => null)) !== null;
  // An agent may have left anything there, even a pipe that never ends.
  if (!(await lstat(join(own, "HEAD")).catch(() => null))?.isFile()) return true;
  if ((await readFile(join(own, "HEAD"), "utf8").catch(() => "")).trim() !== commit) return true;
  const made = await Promise.all(["refs/heads", "refs/tags"].map((name) => readdir(join(own, name)).catch(() => [])));
  return made.flat().length > 0;
}
