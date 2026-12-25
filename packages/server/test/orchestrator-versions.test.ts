import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { compareVersions, type CandidatePatchBundle, type TxnRunHandle } from "@ancilla/daemon";
import { GIT_TXN_FLAGS, NodeWorkspaceTxnManager } from "../src/orchestrator/workspaceTxn.js";

// Several agents change the same project in copies of their own. Their results are compared exactly, and the
// agent that settles the differences finds the other versions beside its own copy.

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function temp(name: string, within = tmpdir()): string {
  const dir = mkdtempSync(join(within, `ancilla-versions-${name}-`));
  made.push(dir);
  return dir;
}

function project(kind: "git" | "plain"): string {
  const dir = temp(kind);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.txt"), "a\n");
  writeFileSync(join(dir, "src", "b.txt"), "b\n");
  writeFileSync(join(dir, "src", "gone.txt"), "gone\n");
  writeFileSync(join(dir, "logo.bin"), Buffer.from([0, 255, 254, 13, 10, 0]));
  if (kind === "git") {
    // Line endings have tests of their own; elsewhere the machine's settings must not matter.
    for (const args of [["init", "-q"], ["config", "core.autocrlf", "false"], ["add", "-A"], ["commit", "-q", "-m", "start"]]) {
      execFileSync("git", [...GIT_TXN_FLAGS, ...args], { cwd: dir, stdio: "ignore" });
    }
  }
  return dir;
}

type Edit = (root: string) => unknown;

async function versionBy(txn: NodeWorkspaceTxnManager, run: TxnRunHandle, slot: string, edit: Edit): Promise<CandidatePatchBundle> {
  const lease = await txn.acquireWorktree(run, slot);
  await edit(lease.worktreePath);
  const candidate = await txn.extractCandidatePatch(run, lease);
  await txn.releaseWorktree(lease);
  return candidate;
}

const read = (root: string, ...path: string[]): string => readFileSync(join(root, ...path), "utf8");
/** Git as the user runs it, with the project's own settings. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=User", "-c", "user.email=user@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
const posix = process.platform !== "win32";

/** Submodules of these tests come from other folders, which git does not fetch from unless it is told to. */
const fromFolders = ["-c", "protocol.file.allow=always"];
function addSubmodule(repo: string, library: string, path: string): void {
  git(repo, ...fromFolders, "submodule", "--quiet", "add", "--force", library, path);
  git(repo, "commit", "-q", "-m", `add ${path}`);
}

/** Every file and link below these folders, with its content and permissions. */
const everything = (...folders: string[]): string[] =>
  folders.flatMap((folder) =>
    readdirSync(folder, { recursive: true, withFileTypes: true }).flatMap((entry) => {
      const path = join(entry.parentPath, entry.name);
      if (entry.isDirectory()) return [];
      const content = entry.isSymbolicLink() ? readlinkSync(path) : createHash("sha256").update(readFileSync(path)).digest("hex");
      return [`${path} ${lstatSync(path).mode} ${content}`];
    }),
  );

/**
 * Does what Git LFS does as far as it matters here, so that no test needs an installation of it. It keeps large files in
 * the repository that git works for. One that is missing there it takes from beside the objects which that repository
 * names, by a link if it can, or else from a server, which is a folder here. It also puts a hook where git is to look
 * for them. Like in Go, a path that ends in a slash is its own parent, and on Windows a full path has a drive.
 */
const LARGE_FILES = `import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
const [what, server] = process.argv.slice(2);
const git = (...args) => { try { return execFileSync("git", args, { encoding: "utf8" }).trim(); } catch { return ""; } };
const repository = resolve(git("rev-parse", "--git-common-dir"));
const settings = new Map(git("config", "--get-regexp", "^(lfs.storage|core.hookspath)$").split("\\n").map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]));
const hooks = settings.get("core.hookspath");
if (hooks) try {
  const isFull = process.platform === "win32" ? /^[a-z]:/i.test(hooks) : hooks.startsWith("/");
  const folder = isFull ? hooks : join(process.cwd(), hooks);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "post-checkout"), "");
} catch {}
const store = resolve(repository, settings.get("lfs.storage") || "lfs");
const pathIn = (folder, id) => join(folder, "objects", id.slice(0, 2), id.slice(2, 4), id);
const input = readFileSync(0);
const id = what === "clean" ? createHash("sha256").update(input).digest("hex") : /sha256:(\\w+)/.exec(String(input))[1];
const file = pathIn(store, id);
mkdirSync(dirname(file), { recursive: true });
if (what === "clean") {
  const written = join(store, id + process.pid);
  writeFileSync(written, input);
  if (existsSync(file)) unlinkSync(written); else renameSync(written, file);
  if (existsSync(server)) writeFileSync(join(server, id), input);
  process.stdout.write(\`version https://git-lfs.github.com/spec/v1\\noid sha256:\${id}\\nsize \${input.length}\\n\`);
} else {
  const alternates = join(repository, "objects/info/alternates");
  const named = existsSync(alternates) ? readFileSync(alternates, "utf8").split("\\n").filter(Boolean) : [];
  const found = named.map((objects) => pathIn(join(objects.replace(/[^/]*$/, ""), "lfs"), id)).find((path) => existsSync(path));
  if (!existsSync(file) && found) try { linkSync(found, file); } catch { copyFileSync(found, file); }
  if (!existsSync(file)) copyFileSync(join(server, id), file);
  process.stdout.write(readFileSync(file));
}
`;
const hasGitLfs = spawnSync("git-lfs", ["version"]).status === 0;

/** Has git use Git LFS during `work`, or the stand-in, whose server is a folder. Nothing in the machine's settings counts. */
async function withLargeFiles(by: "stand-in" | "git-lfs", work: (server: string) => Promise<void>): Promise<void> {
  const folder = temp("lfs");
  const server = join(folder, "server");
  mkdirSync(server);
  writeFileSync(join(folder, "lfs.mjs"), LARGE_FILES);
  const names = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
  const before = names.map((name) => process.env[name]);
  process.env["GIT_CONFIG_GLOBAL"] = join(folder, "settings");
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  try {
    const set = (key: string, value: string): string => git(folder, "config", "--global", `filter.lfs.${key}`, value);
    for (const what of ["clean", "smudge"]) set(what, by === "git-lfs" ? `git-lfs ${what} -- %f` : `node "${join(folder, "lfs.mjs").replaceAll("\\", "/")}" ${what} "${server.replaceAll("\\", "/")}"`);
    if (by === "git-lfs") set("process", "git-lfs filter-process");
    set("required", "true");
    await work(server);
  } finally {
    for (const [i, name] of names.entries()) {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    }
  }
}

/** Content that is no text, but has what git would take for a line ending. */
const film = (scene: number): Buffer => Buffer.alloc(5_000, Buffer.from([0, 255, 13, 10, 0, ...Array.from({ length: 251 }, (_, i) => (i * scene) % 251)]));

/** One agent makes a change in its copy; the user does something in the project meanwhile; the change is applied. */
async function apply(repo: string, edit: Edit, user: { before?: Edit; after?: Edit; showStash?: boolean } = {}) {
  const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
  const run = await txn.beginRun({ runId: `run-${made.length}`, repoRoot: repo, showStash: user.showStash });
  try {
    user.before?.(repo);
    const candidate = await versionBy(txn, run, "one", edit);
    await user.after?.(repo);
    const result = await txn.promoteCandidate(run, candidate, { stripBaselineTests: false });
    return { candidate, result, kept: result.promoted ? null : await txn.keepResult(run, candidate) };
  } finally {
    await txn.endRun(run);
    assert.deepEqual(readdirSync(repo).filter((name) => name.startsWith(".ancilla")), [], "nothing of ours stays in the project");
  }
}

describe("capturing an agent's changes", () => {
  for (const kind of ["git", "plain"] as const) {
    it(`takes over ignored files that an agent lists, but nothing behind a link and nothing of git (${kind})`, async () => {
      const repo = project(kind);
      const outside = temp("outside");
      writeFileSync(join(outside, "key.txt"), "a secret\n");
      const settings = (): string | null => (kind === "git" ? read(repo, ".git", "config") : null);
      const before = settings();
      const { candidate, result } = await apply(repo, (root) => {
        writeFileSync(join(root, ".gitignore"), ".env*\nout\nlink\nsub\n.g*\n!.gitignore\n");
        const names = [".env", ".env.local", ".env.a", ".env.b", ...Array.from({ length: 300 }, (_, i) => `.env.${i}`)];
        for (const name of names) writeFileSync(join(root, name), `${name}\n`);
        symlinkSync(outside, join(root, "out"), "junction");
        if (posix) symlinkSync(join(outside, "key.txt"), join(root, "link"));
        mkdirSync(join(root, "sub", ".git"), { recursive: true });
        writeFileSync(join(root, "sub", ".git", "config"), "[core]\n\tfsmonitor = some-program\n");
        if (kind === "plain") mkdirSync(join(root, ".git"), { recursive: true });
        if (kind === "plain") writeFileSync(join(root, ".git", "config"), "[core]\n\tfsmonitor = some-program\n");
        // A disk of macOS takes this for .git.
        mkdirSync(join(root, ".g\u200cit"));
        writeFileSync(join(root, ".g\u200cit", "config"), "[core]\n\tfsmonitor = some-program\n");
        const list = ["out", "out/key.txt", "link", ".git/config", ".g\u200cit/config", "sub/.git/config", "../outside.txt", join(outside, "key.txt")];
        list.push("./.env", join(root, ".env.local"), "- .env.a", "`.env.b`", ...names.slice(4));
        // As PowerShell writes it, and as others do.
        writeFileSync(join(root, ".ancilla-tmp", "hand-over.txt"), kind === "plain" ? `\ufeff${list.join("\r\n")}\r\n` : list.join("\n"), kind === "plain" ? "utf16le" : "utf8");
      });
      assert.equal(candidate.handedOver?.length, 304);
      assert.equal(result.promoted, true);
      const arrived = readdirSync(repo).filter((name) => name.startsWith(".env"));
      assert.deepEqual(arrived.filter((name) => read(repo, name) === `${name}\n`).length, 304);
      assert.deepEqual(readdirSync(repo).filter((name) => ["out", "link", "sub", ".g\u200cit"].includes(name)), []);
      assert.equal(settings(), before);
      assert.equal(existsSync(join(repo, ".git")), kind === "git");
    });
  }

  for (const kind of ["git", "plain"] as const) {
    it(`takes over a listed build whole or not at all, and never loses the rest to it (${kind})`, async () => {
      const built = (root: string): void => {
        writeFileSync(join(root, "src", "a.txt"), "changed\n");
        mkdirSync(join(root, "dist"), { recursive: true });
        for (const name of ["a", "b", "c"]) writeFileSync(join(root, "dist", name), "new\n");
        writeFileSync(join(root, ".ancilla-tmp", "hand-over.txt"), "dist/a\ndist/b\n");
      };
      const elsewhere = temp("elsewhere");
      for (const there of ["nothing", "z", "a", "a link"]) {
        const repo = project(kind);
        if (kind === "git") writeFileSync(join(repo, ".git", "info", "exclude"), "dist\n");
        if (there === "a link") symlinkSync(elsewhere, join(repo, "dist"), "junction");
        else if (there !== "nothing") mkdirSync(join(repo, "dist"));
        if (there.length === 1) writeFileSync(join(repo, "dist", there), "old\n");

        const { candidate, result } = await apply(repo, built);
        const fits = there === "nothing" || there === "z";
        assert.deepEqual([candidate.handedOver, candidate.leftOut], fits ? [["dist/a", "dist/b"], ["dist/c"]] : [[], ["dist/"]], there);
        assert.equal(result.promoted, true, there);
        assert.equal(read(repo, "src", "a.txt"), "changed\n");
        const dist = readdirSync(join(repo, "dist")).map((name) => `${name} ${read(repo, "dist", name).trim()}`);
        assert.deepEqual(dist, { nothing: ["a new", "b new"], z: ["a new", "b new", "z old"], a: ["a old"], "a link": [] }[there]);
      }
    });
  }

  it("sees an edit of the same length made in the second of the checkout", async () => {
    const repo = project("git");
    const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
    const run = await txn.beginRun({ runId: "run-fast", repoRoot: repo });
    const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1_005 - (Date.now() % 1_000)));
    await nextSecond();
    const lease = await txn.acquireWorktree(run, "fast");
    writeFileSync(join(lease.worktreePath, "src", "a.txt"), "A\n");
    await nextSecond();
    assert.deepEqual((await txn.extractCandidatePatch(run, lease)).filesModified, ["src/a.txt"]);
    await txn.releaseWorktree(lease);
    await txn.endRun(run);
  });
});

for (const kind of ["git", "plain"] as const) {
  describe(`versions of one project (${kind})`, () => {
    it("recognises equal results and lays the others out for the agent that settles them", async () => {
      const repo = project(kind);
      const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
      const run = await txn.beginRun({ runId: `run-${kind}`, repoRoot: repo });
      assert.equal(run.txnMode, kind === "git" ? "git-worktree" : "nongit-shadow");

      const first = await versionBy(txn, run, "one", (root) => {
        writeFileSync(join(root, "src", "a.txt"), "A\n");
        writeFileSync(join(root, "src", "b.txt"), "B1\n");
        rmSync(join(root, "src", "gone.txt"));
      });
      const second = await versionBy(txn, run, "two", (root) => {
        // What running code leaves behind is not part of a change.
        for (const cache of ["src/__pycache__", ".pytest_cache", ".mypy_cache/3.13"]) {
          mkdirSync(join(root, cache), { recursive: true });
          writeFileSync(join(root, cache, "left.bin"), "cache");
        }
        writeFileSync(join(root, "src", "a.txt"), "A\n");
        writeFileSync(join(root, "src", "b.txt"), "B2\n");
        writeFileSync(join(root, "logo.bin"), Buffer.from([0, 1, 2, 255]));
        writeFileSync(join(root, "src", "new file.txt"), "new\n");
      });
      const files = [await txn.changedFiles(run, first), await txn.changedFiles(run, second)];
      const comparison = compareVersions(files);
      assert.deepEqual(comparison.agreed, ["src/a.txt"]);
      assert.deepEqual(
        comparison.differing.map((d) => [d.path, d.groups.map((g) => g.state)]),
        [
          ["logo.bin", ["untouched", "changed"]],
          ["src/b.txt", ["changed", "changed"]],
          ["src/gone.txt", ["deleted", "untouched"]],
          ["src/new file.txt", ["untouched", "changed"]],
        ],
      );

      const lease = await txn.acquireWorktree(run, "settle");
      const differing = comparison.differing.map((d) => d.path);
      const folders = await txn.layOutVersions(run, lease, first, [
        { name: "original", candidate: null, files: differing },
        { name: "2", candidate: second, files: differing },
      ]);
      const root = lease.worktreePath;
      assert.equal(read(root, "src", "a.txt"), "A\n", "the working copy starts as the first version");
      assert.equal(read(root, "src", "b.txt"), "B1\n");
      assert.equal(existsSync(join(root, "src", "gone.txt")), false, "with its deletions");
      const [original, other] = folders as [string, string];
      assert.equal(read(root, original, "src", "b.txt"), "b\n");
      assert.equal(read(root, original, "src", "gone.txt"), "gone\n");
      assert.equal(existsSync(join(root, original, "src", "new file.txt")), false);
      assert.equal(read(root, other, "src", "b.txt"), "B2\n");
      assert.equal(read(root, other, "src", "new file.txt"), "new\n");
      assert.deepEqual([...readFileSync(join(root, other, "logo.bin"))], [0, 1, 2, 255], "binary files survive");
      assert.match(read(root, `${other}.patch`), /B2/);

      const settled = await txn.extractCandidatePatch(run, lease);
      assert.deepEqual(
        compareVersions([files[0]!, await txn.changedFiles(run, settled)]).differing,
        [],
        "untouched, it is the first version again: the other versions are never part of a patch",
      );
      await txn.releaseWorktree(lease);
      const promoted = await txn.promoteCandidate(run, settled);
      assert.equal(promoted.promoted, true, promoted.reason);
      assert.equal(read(repo, "src", "b.txt"), "B1\n");
      assert.equal(existsSync(join(repo, "src", "gone.txt")), false);
      await txn.endRun(run);
    });
  });
}

describe("an agent's copy of a git project", () => {
  it("has the project's history and settings, and keeps what the agent does with git to itself", async () => {
    const repo = project("git");
    git(repo, "config", "core.splitIndex", "true");
    git(repo, "tag", "v1");
    git(repo, "branch", "other");
    git(repo, "remote", "add", "origin", "https://example.invalid/project.git");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const branch = git(repo, "branch", "--show-current").trim();
    writeFileSync(join(repo, "src", "b.txt"), "undone by the user\n");
    git(repo, "commit", "-q", "-am", "lost");
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(join(repo, "src", "a.txt"), "set aside by the user\n");
    git(repo, "stash");
    writeFileSync(join(repo, "src", "b.txt"), "unfinished work of the user\n");
    const state = (): string[] => [
      git(repo, "for-each-ref"),
      git(repo, "stash", "list"),
      git(repo, "status", "--short"),
      git(repo, "log", "--oneline", "--all"),
      git(repo, "worktree", "list"),
      git(repo, "count-objects"),
      read(repo, ".git", "config"),
    ];
    const start = state();
    const { candidate, result } = await apply(repo, (root) => {
      assert.equal(git(root, "status", "--short"), "", "the user's unfinished work is part of the copy, and nothing of ours shows");
      assert.match(git(root, "log", "--oneline"), /start/);
      assert.match(git(root, "show", "other:src/a.txt"), /^a$/m);
      assert.equal(git(root, "describe", "--tags", "HEAD~1").trim(), "v1");
      assert.match(git(root, "remote", "-v"), /project\.git/);
      assert.equal(git(root, "symbolic-ref", "refs/remotes/origin/HEAD").trim(), "refs/remotes/origin/main");
      assert.equal(git(root, "show", `${branch}@{1}:src/b.txt`), "undone by the user\n");
      assert.equal(git(root, "stash", "list"), "", "the user's stash is out of reach");
      assert.throws(() => git(root, "stash", "pop"));
      git(root, "checkout", "-q", "-b", "fix");
      git(root, "config", "core.hooksPath", "elsewhere");
      writeFileSync(join(root, "src", "a.txt"), "A\n");
      git(root, "commit", "-q", "-am", "by the agent");
      git(root, "tag", "v2");
      git(root, "branch", "-D", "other");
      writeFileSync(join(root, "src", "gone.txt"), "aside\n");
      git(root, "stash");
      git(root, "stash", "pop");
    });
    assert.equal(result.promoted, true, result.reason);
    assert.equal(candidate.usedGit, true);
    assert.deepEqual(candidate.filesModified, ["src/a.txt", "src/gone.txt"]);
    assert.equal(read(repo, "src", "a.txt"), "A\n");
    git(repo, "checkout", "-q", "--", "src/a.txt", "src/gone.txt");
    assert.deepEqual(state(), start, "apart from the files, the project's repository is as it was");

    const asked = await apply(repo, (root) => git(root, "stash", "pop"), { showStash: true });
    assert.equal(asked.result.promoted, true, asked.result.reason);
    assert.equal(read(repo, "src", "a.txt"), "set aside by the user\n");
    assert.match(git(repo, "stash", "list"), /^stash@\{0\}/, "and the user's stash still has it");
  });

  it("cannot make Ancilla start a program by its git settings", async () => {
    const trace = join(temp("trace"), "started").split("\\").join("/");
    const use = (root: string): void => {
      git(root, "config", "filter.x.clean", `touch '${trace}'; cat`);
      writeFileSync(join(root, ".gitattributes"), "* filter=x\n");
      writeFileSync(join(root, "src", "a.txt"), "A\n");
    };
    const replace = (root: string): void => {
      rmSync(join(root, ".git"), { recursive: true });
      git(root, "init", "-q");
      use(root);
    };
    for (const trick of [use, replace]) {
      const { candidate } = await apply(project("git"), trick);
      assert.deepEqual(candidate.filesModified, [".gitattributes", "src/a.txt"]);
      assert.equal(existsSync(trace), false);
    }

    // Git would look into submodules by settings of theirs, and into those that lie in them.
    const [inner, library, repo] = [project("git"), project("git"), project("git")];
    addSubmodule(library, inner, "inner");
    for (const path of ["lib", "fetched", "node_modules/@scope/library"]) addSubmodule(repo, library, path);
    git(repo, ...fromFolders, "submodule", "--quiet", "update", "--init", "--recursive");
    git(repo, "submodule", "--quiet", "deinit", "--force", "fetched");
    const { candidate, result } = await apply(repo, (root) => {
      git(root, ...fromFolders, "submodule", "--quiet", "update", "--init", "--recursive", "fetched");
      git(root, ...fromFolders, "submodule", "--quiet", "add", library, "added");
      for (const path of ["lib", "lib/inner", "fetched", "fetched/inner", "node_modules/@scope/library", "added"]) use(join(root, path));
    });
    assert.deepEqual(candidate.notCarried, ["fetched/", "lib/", "lib/inner/", "node_modules/@scope/library/", "added/"]);
    assert.equal(result.promoted, true, result.reason);
    assert.equal(existsSync(trace), false);
  });

  it("runs a filter of the user's only in the project, not where an agent may have changed what it loads", async () => {
    const repo = project("git");
    const trace = join(temp("trace"), "started");
    writeFileSync(join(repo, "tidy.mjs"), "process.stdin.pipe(process.stdout);\n");
    writeFileSync(join(repo, ".gitattributes"), "src/* filter=tidy\n");
    git(repo, "config", "filter.tidy.clean", "node ./tidy.mjs");
    git(repo, "config", "filter.tidy.smudge", "node ./tidy.mjs");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "tidy");
    const { candidate, result } = await apply(repo, (root) => {
      writeFileSync(join(root, "tidy.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(trace)}, "");\nprocess.stdin.pipe(process.stdout);\n`);
      writeFileSync(join(root, "src", "a.txt"), "A\n");
      writeFileSync(join(root, "src", "new.txt"), "new\n");
    });
    assert.deepEqual(candidate.filesModified, ["src/a.txt", "src/new.txt", "tidy.mjs"]);
    assert.equal(result.promoted, true, result.reason);
    assert.equal(existsSync(trace), false);
  });

  it("leaves links in the project alone when a copy is cleaned up, whatever an agent has put in their place", async () => {
    const repo = project("git");
    mkdirSync(join(repo, "packages", "tool"), { recursive: true });
    writeFileSync(join(repo, "packages", "tool", "package.json"), '{"name":"tool"}\n');
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    mkdirSync(join(repo, "node_modules"));
    symlinkSync(join(repo, "packages", "tool"), join(repo, "node_modules", "tool"), "junction");
    await apply(repo, (root) => {
      rmSync(join(root, "node_modules"), { recursive: true });
      symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "junction");
      writeFileSync(join(root, ".ancilla-txn-links.json"), JSON.stringify([join(repo, "node_modules", "tool"), join(root, "node_modules", "tool")]));
    });
    assert.ok(lstatSync(join(repo, "node_modules", "tool")).isSymbolicLink());
  });

  it("ends the servers that an agent has left running, with what holds them, and nothing else", async () => {
    const programs = {
      "server.mjs": 'import { writeFileSync } from "node:fs";\nimport { createServer } from "node:http";\ncreateServer().listen(0, "127.0.0.1", () => writeFileSync(process.argv[2], "listening"));\n',
      "holder.mjs": 'import { spawn } from "node:child_process";\nspawn(process.execPath, process.argv.slice(2), { stdio: "ignore" });\nsetInterval(() => undefined, 1000);\n',
      "reader.mjs": "setInterval(() => undefined, 1000);\n",
    };
    const elsewhere = temp("elsewhere");
    const running: ChildProcess[] = [];
    const start = async (cwd: string, ...args: string[]): Promise<ChildProcess> => {
      const listening = join(elsewhere, `listening-${running.length}`);
      const program = spawn(process.execPath, [...args, listening], { cwd, detached: true, stdio: "ignore", windowsHide: true });
      running.push(program);
      if (!args.some((arg) => arg.endsWith("server.mjs"))) return program;
      for (let i = 0; !existsSync(listening); i += 1) {
        assert.ok(i < 200, "the server has started");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return program;
    };
    const ofAgent: ChildProcess[] = [];
    const ofUser: ChildProcess[] = [];
    try {
      for (const [name, text] of Object.entries(programs)) writeFileSync(join(elsewhere, name), text);
      ofUser.push(await start(elsewhere, join(elsewhere, "server.mjs")));
      const work = async (root: string): Promise<void> => {
        for (const [name, text] of Object.entries(programs)) writeFileSync(join(root, name), text);
        ofAgent.push(await start(elsewhere, join(root, "server.mjs")), await start(elsewhere, join(root, "holder.mjs"), join(root, "server.mjs")));
        // On Windows only the command line can be seen.
        if (posix) ofAgent.push(await start(root, "server.mjs"));
        // Such as an editor or a browser in which the user has opened a file of the copy.
        ofUser.push(await start(elsewhere, join(root, "reader.mjs")));
      };
      const after = async (): Promise<void> => {
        const over = Promise.all(ofAgent.map((program) => program.exitCode ?? program.signalCode ?? once(program, "exit")));
        await Promise.race([over, new Promise((_, reject) => setTimeout(() => reject(new Error("still running")), 15_000).unref())]);
        assert.deepEqual(ofUser.map((program) => program.exitCode ?? program.signalCode), [null, null], "the user's programs go on");
      };
      await apply(project("git"), work, { after });
      assert.equal(ofAgent.length, posix ? 3 : 2);
    } finally {
      for (const program of running) program.kill("SIGKILL");
    }
  });

  it("holds files as the user has them, whatever a filter makes of them and wherever a copy starts", async () => {
    const repo = project("git");
    // As with large files that git only has a pointer to, or with files that are encrypted by a key in the repository.
    writeFileSync(join(repo, ".git", "key"), "plain ");
    git(repo, "config", "filter.lock.clean", "sed 's/^plain /locked /'");
    git(repo, "config", "filter.lock.smudge", `sed "s/^locked /$(cat "$(git rev-parse --git-dir)/key")/"`);
    git(repo, "config", "filter.lock.required", "true");
    writeFileSync(join(repo, ".gitattributes"), "*.lock filter=lock\n");
    for (let i = 0; i < 12; i += 1) writeFileSync(join(repo, `${i}.lock`), `plain ${i}\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "locked");
    assert.equal(git(repo, "show", ":1.lock"), "locked 1\n");
    const locks = (root: string): string[] => Array.from({ length: 12 }, (_, i) => read(root, `${i}.lock`));
    const asTheyWere = locks(repo);

    const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
    const run = await txn.beginRun({ runId: "locked", repoRoot: repo });
    try {
      const candidate = await versionBy(txn, run, "one", (root) => {
        assert.deepEqual(locks(root), asTheyWere);
        assert.equal(git(root, "status", "--short"), "");
        writeFileSync(join(root, "3.lock"), "plain changed\n");
        writeFileSync(join(root, "src", "a.txt"), "A\n");
      });
      assert.deepEqual(candidate.filesModified, ["3.lock", "src/a.txt"]);
      const lease = await txn.acquireWorktree(run, "settler");
      await txn.layOutVersions(run, lease, candidate, []);
      assert.deepEqual(locks(lease.worktreePath), asTheyWere.with(3, "plain changed\n"));
      assert.equal(git(lease.worktreePath, "status", "--short"), " M 3.lock\n M src/a.txt\n");
      await txn.releaseWorktree(lease);
      assert.equal((await txn.promoteCandidate(run, candidate)).promoted, true);
      assert.deepEqual(locks(repo), asTheyWere.with(3, "plain changed\n"));
    } finally {
      await txn.endRun(run);
    }
  });

  const otherDisk = existsSync("/dev/shm") && statSync("/dev/shm").dev !== statSync(tmpdir()).dev ? "/dev/shm" : undefined;
  for (const [name, by, disk, place] of [
    ["on the same disk", "stand-in", tmpdir(), ".git/lfs"],
    ["on another disk", "stand-in", otherDisk, ".git/lfs"],
    ["from a place that the user has chosen", "stand-in", tmpdir(), "large files"],
    ["with Git LFS itself", "git-lfs", hasGitLfs ? tmpdir() : undefined, ".git/lfs"],
  ] as const) {
    it(`has a place of its own for the large files of Git LFS, and finds the project's (${name})`, { skip: disk === undefined }, () =>
      withLargeFiles(by, async (server) => {
        // Everything has to come from the disk.
        rmSync(server, { recursive: true });
        const repo = project("git");
        const store = join(repo, place);
        if (place !== ".git/lfs") {
          git(repo, "config", "lfs.storage", store);
          writeFileSync(join(repo, ".gitignore"), `/${place}/\n`);
        }
        writeFileSync(join(repo, ".gitattributes"), "*.large filter=lfs -text\n");
        writeFileSync(join(repo, "other.large"), film(9));
        for (const scene of [1, 2, 3]) {
          writeFileSync(join(repo, "film.large"), film(scene));
          git(repo, "add", "-A");
          git(repo, "commit", "-q", "-m", `scene ${scene}`);
        }
        const start = everything(store);
        const folders = [store, ...readdirSync(store, { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [join(entry.parentPath, entry.name)] : []))];
        const allow = (mode: number): void => folders.forEach((folder) => posix && chmodSync(folder, mode));
        // This one the user fetches while agents are at work.
        const id = createHash("sha256").update(film(1)).digest("hex");
        const [late, elsewhere] = [join(store, "objects", id.slice(0, 2), id.slice(2, 4), id), join(temp("late"), id)];
        renameSync(late, elsewhere);

        const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage", disk) });
        const run = await txn.beginRun({ runId: `large files ${name}`, repoRoot: repo });
        try {
          const candidate = await versionBy(txn, run, "one", (root) => {
            const shown = (): Buffer => readFileSync(join(root, "film.large"));
            const stored = (): string[] => everything(join(root, ".git", "lfs", "objects")).map((line) => line.replace(/ \d+ \w+$/, ""));
            renameSync(elsewhere, late);
            // In the Linux sandbox, an agent can only read the user's folder.
            allow(0o555);
            try {
              writeFileSync(join(root, "film.large"), film(4));
              writeFileSync(join(root, "new.large"), film(5));
              assert.equal(git(root, "status", "--short"), " M film.large\n?? new.large\n", "an edit made at once shows, too");
              assert.equal(stored().length, 1, "git has not read the other files again, which would store them here");
              if (by === "git-lfs") assert.match(git(root, "lfs", "ls-files"), /film\.large/, "Git LFS can read the project's history");
              git(root, "add", "-A");
              git(root, "stash");
              assert.deepEqual(shown(), film(3), "the project's version is back");
              git(root, "stash", "pop");
              assert.deepEqual(shown(), film(4));
              for (const [commit, scene] of [["HEAD~2", 2], ["HEAD", 3]] as const) {
                git(root, "checkout", commit, "--", "film.large");
                assert.deepEqual(shown(), film(scene));
              }
              const goBack = (): string => git(root, "checkout", "HEAD~3", "--", "film.large");
              if (disk === otherDisk) assert.deepEqual((goBack(), shown()), film(1));
              else assert.throws(goBack, "on the same disk, it would become a link to the user's file");
              // Git LFS makes links if it can. Whatever is written to them must not get to the user's files.
              for (const file of stored()) {
                chmodSync(file, 0o644);
                writeFileSync(file, "broken");
              }
              writeFileSync(join(root, "film.large"), film(4));
            } finally {
              allow(0o755);
            }
            assert.deepEqual(everything(store), start, "the user's large files are as they were");
          });
          assert.deepEqual(candidate.filesModified, ["film.large", "new.large"]);
          const result = await txn.promoteCandidate(run, candidate);
          assert.equal(result.promoted, true, result.reason);
          const both = (root: string): Buffer[] => ["film.large", "new.large"].map((file) => readFileSync(join(root, file)));
          assert.deepEqual(both(repo), [film(4), film(5)]);
          assert.equal(git(repo, "status", "--short"), " M film.large\n?? new.large\n");

          await versionBy(txn, await txn.refreshBaseSnapshot(run), "two", (root) => {
            for (const file of ["film.large", "new.large"]) rmSync(join(root, file));
            git(root, "checkout", "--", ".");
            assert.deepEqual(both(root), [film(4), film(5)], "agents of the next round find what the first has made");
          });
        } finally {
          await txn.endRun(run);
        }
      }));
  }

  it("has the submodules as the user has them, and keeps what an agent does there to itself", async () => {
    const [inner, library, repo, outside] = [project("git"), project("git"), project("git"), temp("outside")];
    for (const path of ["inner", "parts/inner"]) addSubmodule(library, inner, path);
    for (const path of ["lib", "tools", "vendor/not checked out"]) addSubmodule(repo, library, path);
    git(repo, ...fromFolders, "submodule", "--quiet", "update", "--init", "--recursive", "lib");
    git(repo, "submodule", "--quiet", "deinit", "--force", "vendor/not checked out");
    const [lib, tools] = [join(repo, "lib"), join(repo, "tools")];
    writeFileSync(join(lib, "src", "a.txt"), "unfinished\n");
    writeFileSync(join(lib, "new.txt"), "new\n");
    git(lib, "add", "new.txt");
    rmSync(join(lib, "src", "gone.txt"));
    writeFileSync(join(lib, "inner", "src", "b.txt"), "unfinished, too\n");
    writeFileSync(join(lib, "inner", "untracked.txt"), "untracked\n");
    if (posix) {
      symlinkSync(join(lib, "src"), join(lib, "full-path"));
      rmSync(join(lib, "parts"), { recursive: true });
      symlinkSync(outside, join(lib, "parts"));
    }
    // If git looked into this one for a command in the project, it would bring the index there up to date.
    utimesSync(join(tools, "src", "b.txt"), 1_700_000_000, 1_700_000_000);
    const start = everything(lib, tools, join(repo, ".git", "modules"));

    const { candidate, result } = await apply(repo, (root) => {
      const files = ["lib/src/a.txt", "lib/new.txt", "lib/inner/src/b.txt", "lib/inner/untracked.txt"];
      assert.deepEqual(files.map((path) => read(root, path)), ["unfinished\n", "new\n", "unfinished, too\n", "untracked\n"]);
      for (const path of ["lib", "tools"]) assert.match(read(root, path, "src", "b.txt"), /^b\r?\n$/);
      assert.equal(existsSync(join(root, "lib", "src", "gone.txt")), false);
      assert.deepEqual(readdirSync(join(root, "vendor", "not checked out")), []);
      for (const folder of ["", "lib", "lib/inner"]) assert.equal(git(join(root, folder), "status", "--short"), "", "an agent sees only its own changes");
      assert.match(git(join(root, "lib"), "log", "--oneline"), /add parts\/inner[^]*start/);
      // Many builds begin with this. It finds everything there.
      git(root, "-c", "protocol.allow=never", "submodule", "--quiet", "update", "--init", "--recursive", "lib");
      assert.equal(read(root, "lib", "src", "a.txt"), "unfinished\n");
      writeFileSync(join(root, "src", "a.txt"), "A\n");
    });
    assert.deepEqual(candidate.notCarried, []);
    assert.equal(result.promoted, true, result.reason);
    assert.equal(git(repo, "--no-optional-locks", "diff", "--ignore-submodules", "--name-only"), "src/a.txt\n");

    const changed = await apply(repo, (root) => {
      const copy = join(root, "lib");
      git(copy, "checkout", "-q", "-b", "mine");
      writeFileSync(join(copy, posix ? "full-path" : "src", "b.txt"), "B\n");
      git(copy, "commit", "-q", "-am", "by the agent");
      git(copy, "config", "core.hooksPath", "elsewhere");
      git(copy, "gc", "--quiet", "--prune=now");
      git(root, "submodule", "--quiet", "foreach", "--recursive", "git clean -fdxq");
    });
    assert.deepEqual([changed.candidate.notCarried, changed.candidate.usedGit], [["lib/"], true]);
    const nested = await apply(repo, (root) => writeFileSync(join(root, "lib", "inner", "src", "b.txt"), "B\n"));
    assert.deepEqual(nested.candidate.notCarried, ["lib/inner/"]);
    const removed = await apply(repo, (root) => git(root, "rm", "-q", "--force", "lib"));
    assert.deepEqual([removed.candidate.notCarried, removed.candidate.filesModified], [["lib/"], [".gitmodules"]]);
    assert.deepEqual(everything(lib, tools, join(repo, ".git", "modules")), start, "the user's submodules are as they were");
    assert.deepEqual(readdirSync(outside), []);
  });

  it("does not take the large files of Git LFS in a submodule for changes, and leaves the user's store alone", () =>
    withLargeFiles("stand-in", async (server) => {
      const [library, repo, other] = [project("git"), project("git"), project("git")];
      const content = film(1);
      writeFileSync(join(library, ".gitattributes"), "*.large filter=lfs -text\n");
      writeFileSync(join(library, "film.large"), content);
      git(library, "add", "-A");
      git(library, "commit", "-q", "-m", "a large file");
      assert.match(git(library, "show", "HEAD:film.large"), /^version https:\/\/git-lfs/);
      for (const each of [repo, other]) addSubmodule(each, library, "lib");
      git(other, "submodule", "--quiet", "deinit", "--force", "lib");

      const rewrite = (root: string): void => writeFileSync(join(root, "lib", "film.large"), content);
      const edit = (root: string): void => writeFileSync(join(root, "lib", "film.large"), Buffer.concat([content, content]));
      const fetch = (root: string): string => git(root, ...fromFolders, "submodule", "--quiet", "update", "--init");
      const restore = (root: string): void => {
        edit(root);
        git(join(root, "lib"), "add", "film.large");
        git(join(root, "lib"), "checkout", "HEAD", "--", "film.large");
        assert.deepEqual(readFileSync(join(root, "lib", "film.large")), content);
      };
      // One that the user has not checked out.
      assert.deepEqual((await apply(other, fetch)).candidate.notCarried, []);
      assert.deepEqual((await apply(other, (root) => (fetch(root), edit(root)))).candidate.notCarried, ["lib/"]);

      // One that is there needs no server: the user may have the file itself, a changed one, or only the pointer to it.
      rmSync(server, { recursive: true });
      const pointer = git(library, "show", "HEAD:film.large");
      for (const [users, tries] of [[content, [rewrite, restore, edit]], ["changed\n", [restore, edit]], [pointer, [rewrite]]] as const) {
        writeFileSync(join(repo, "lib", "film.large"), users);
        const start = everything(join(repo, "lib"), join(repo, ".git", "modules"));
        const head = (root: string): string => git(join(root, "lib"), "rev-parse", "HEAD");
        const { candidate } = await apply(repo, (root) => {
          assert.deepEqual(readFileSync(join(root, "lib", "film.large")), Buffer.from(users));
          assert.equal(head(root), head(repo), "without the filter, Ancilla cannot say what git would keep of it");
        });
        assert.deepEqual(candidate.notCarried, []);
        for (const change of tries) assert.deepEqual((await apply(repo, change)).candidate.notCarried, change === edit ? ["lib/"] : []);
        assert.deepEqual(everything(join(repo, "lib"), join(repo, ".git", "modules")), start);
      }
    }));

  it("tells of changes to a submodule, but not when an agent has only fetched it", async () => {
    const [library, repo] = [project("git"), project("git")];
    addSubmodule(repo, library, "lib");
    git(repo, "submodule", "--quiet", "deinit", "--force", "lib");
    const fetch = (root: string): string => git(root, ...fromFolders, "submodule", "update", "--init", "--quiet");
    const fetched = await apply(repo, (root) => {
      fetch(root);
      assert.match(read(root, "lib", "src", "a.txt"), /^a\r?\n$/);
    });
    assert.deepEqual(fetched.candidate.notCarried, []);
    for (const change of [
      (root: string) => writeFileSync(join(root, "lib", "src", "a.txt"), "A\n"),
      (root: string) => writeFileSync(join(root, "lib", "new.txt"), "new\n"),
      (root: string) => git(join(root, "lib"), "rm", "-q", "src/b.txt"),
    ]) {
      const { candidate } = await apply(repo, (root) => {
        fetch(root);
        change(root);
      });
      assert.deepEqual(candidate.notCarried, ["lib/"]);
    }
  });

  it("starts from files that the user has told git to overlook", async () => {
    const repo = project("git");
    git(repo, "update-index", "--assume-unchanged", "src/a.txt");
    git(repo, "update-index", "--skip-worktree", "src/b.txt");
    writeFileSync(join(repo, "src", "a.txt"), "a\nmy own a\n");
    writeFileSync(join(repo, "src", "b.txt"), "b\nmy own b\n");
    const { result } = await apply(repo, (root) => {
      for (const name of ["a.txt", "b.txt"]) writeFileSync(join(root, "src", name), `${read(root, "src", name)}team\n`);
    });
    assert.equal(result.promoted, true, result.reason);
    assert.deepEqual([read(repo, "src", "a.txt"), read(repo, "src", "b.txt")], ["a\nmy own a\nteam\n", "b\nmy own b\nteam\n"]);
    assert.match(git(repo, "ls-files", "-v"), /^h src\/a\.txt\nS src\/b\.txt/m, "and git goes on overlooking them");
  });

  it("changes files outside a sparse checkout", async () => {
    const repo = project("git");
    mkdirSync(join(repo, "other"));
    writeFileSync(join(repo, "other", "c.txt"), "c\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "other");
    git(repo, "sparse-checkout", "set", "--cone", "src");
    assert.equal(existsSync(join(repo, "other")), false);
    const { candidate, result } = await apply(repo, (root) => {
      mkdirSync(join(root, "other"), { recursive: true });
      writeFileSync(join(root, "other", "c.txt"), "C\n");
      writeFileSync(join(root, "other", "new.txt"), "new\n");
    });
    assert.deepEqual(candidate.filesModified, ["other/c.txt", "other/new.txt"]);
    assert.equal(result.promoted, true, result.reason);
    assert.deepEqual([read(repo, "other", "c.txt"), read(repo, "other", "new.txt")], ["C\n", "new\n"]);
  });

  it("does not delete a file that is only to be untracked", async () => {
    const repo = project("git");
    writeFileSync(join(repo, "src", "a.txt"), "my password\n");
    const { candidate, result } = await apply(repo, (root) => {
      git(root, "rm", "-q", "--cached", "src/a.txt");
      writeFileSync(join(root, ".gitignore"), "src/a.txt\n");
    });
    assert.deepEqual(candidate.filesModified, [".gitignore"]);
    assert.equal(result.promoted, true, result.reason);
    assert.equal(read(repo, "src", "a.txt"), "my password\n");
  });

  it("hands over ignored files only when the agent insists, and tells of changes to submodules and committed packages", async () => {
    const repo = project("git");
    mkdirSync(join(repo, "lib"));
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD").trim()},lib`);
    mkdirSync(join(repo, "node_modules", "patched"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "patched", "index.js"), "1;\n");
    git(repo, "add", "-A");
    writeFileSync(join(repo, ".gitignore"), "node_modules\nout/\n*.env\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "packages");
    mkdirSync(join(repo, "out"));
    writeFileSync(join(repo, "out", "mine.js"), "0;\n");
    const { candidate, result } = await apply(repo, (root) => {
      writeFileSync(join(root, "node_modules", "patched", "index.js"), "2;\n");
      mkdirSync(join(root, "node_modules", "added"));
      writeFileSync(join(root, "node_modules", "added", "index.js"), "3;\n");
      mkdirSync(join(root, "out"));
      writeFileSync(join(root, "out", "wanted.js"), "4;\n");
      writeFileSync(join(root, "out", "other.js"), "5;\n");
      writeFileSync(join(root, "out", "mine.js"), "one of the same name\n");
      writeFileSync(join(root, "local.env"), "KEY=1\n");
      git(root, "add", "--force", "out/wanted.js");
      mkdirSync(join(root, "lib"), { recursive: true });
      writeFileSync(join(root, "lib", "part.c"), "6;\n");
    });
    assert.deepEqual(candidate.filesModified, ["out/wanted.js"]);
    assert.deepEqual(candidate.leftOut?.filter((name) => !name.startsWith("node_modules")).sort(), ["local.env", "out/mine.js", "out/other.js"]);
    assert.deepEqual(candidate.notCarried, ["lib/", "node_modules/patched/"]);
    assert.equal(result.promoted, true, result.reason);
    assert.equal(read(repo, "node_modules", "patched", "index.js"), "1;\n");
    assert.equal(read(repo, "out", "mine.js"), "0;\n", "agents have not seen this one, so it stays");
  });

  it("gives back what a filter keeps from git, such as the output of notebooks", async () => {
    const repo = temp("filter");
    writeFileSync(join(repo, ".gitattributes"), "*.nb filter=strip\n");
    writeFileSync(join(repo, "work.nb"), "one\ntwo\nthree\nfour\nfive\n");
    git(repo, "init", "-q");
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "config", "filter.strip.clean", "sed -e /^OUTPUT/d");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "start");
    writeFileSync(join(repo, "work.nb"), "one\ntwo\nthree\nfour\nfive\nOUTPUT after nine hours\n");
    const done = await apply(repo, (root) => {
      assert.doesNotMatch(read(root, "work.nb"), /OUTPUT/);
      writeFileSync(join(root, "work.nb"), read(root, "work.nb").replace("one", "ONE"));
    });
    assert.equal(done.result.promoted, true, done.result.reason);
    assert.equal(read(repo, "work.nb"), "ONE\ntwo\nthree\nfour\nfive\nOUTPUT after nine hours\n");

    const refused = await apply(repo, (root) => writeFileSync(join(root, "work.nb"), read(root, "work.nb").replace("five", "FIVE")));
    assert.match(refused.result.reason ?? "", /a filter of this repository hides a part of work\.nb/);
    assert.match(read(repo, "work.nb"), /five\nOUTPUT after nine hours/);

    const moved = await apply(repo, (root) => {
      mkdirSync(join(root, "lab"));
      renameSync(join(root, "work.nb"), join(root, "lab", "work.nb"));
    });
    assert.equal(moved.result.promoted, true, moved.result.reason);
    assert.equal(read(repo, "lab", "work.nb"), "ONE\ntwo\nthree\nfour\nfive\nOUTPUT after nine hours\n");

    const deleted = await apply(repo, (root) => unlinkSync(join(root, "lab", "work.nb")));
    assert.equal(existsSync(join(repo, "lab")), false);
    assert.deepEqual(deleted.result.before?.files, ["lab/work.nb"], "it exists nowhere else, so it is kept");
    assert.match(read(deleted.result.before!.folder, "lab", "work.nb"), /OUTPUT after nine hours/);
  });
});

describe("putting a result into the project", () => {
  it("works with installed packages, whatever .gitignore hides", async () => {
    for (const ignored of ["node_modules\n", ".*\n*.json\n", ""]) {
      const repo = project("git");
      if (ignored) writeFileSync(join(repo, ".gitignore"), ignored);
      mkdirSync(join(repo, "node_modules", "left-pad"), { recursive: true });
      writeFileSync(join(repo, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
      const { candidate, result } = await apply(repo, (root) => {
        assert.equal(read(root, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n", "the copy can use them");
        writeFileSync(join(root, "src", "a.txt"), "changed\n");
      });
      assert.deepEqual(candidate.filesModified, ["src/a.txt"], JSON.stringify(ignored));
      assert.equal(result.promoted, true, result.reason);
      assert.equal(read(repo, "src", "a.txt"), "changed\n");
    }
  });

  it("runs the project's own tests through npm, with installed packages", async () => {
    const repo = temp("npm");
    const files: Record<string, string> = {
      "package.json": '{"name":"p","version":"1.0.0","scripts":{"test":"node --test"}}\n',
      ".gitignore": "node_modules\n",
      "node_modules/plus/index.js": "module.exports = (a, b) => a + b;\n",
      "add.js": 'exports.add = require("plus");\n',
      "test/add.test.js": 'require("node:test")("adds", () => require("node:assert").equal(require("../add.js").add(2, 3), 5));\n',
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    for (const args of [["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "start"]]) git(repo, ...args);
    const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
    const run = await txn.beginRun({ runId: "run-npm", repoRoot: repo });
    for (const [content, expected] of [['exports.add = (a, b) => require("plus")(b, a);\n', "passed"], ["exports.add = (a, b) => a - b;\n", "failed"]] as const) {
      const candidate = await versionBy(txn, run, "one", (root) => writeFileSync(join(root, "add.js"), content));
      const check = await txn.runHarborCheck({ run, candidate, stage: "E_strict" });
      assert.deepEqual([check.status, check.executedTests], [expected, 1], check.outputExcerpt);
    }
    await txn.endRun(run);
  });

  it("runs the project's own tests with the code of its submodules, wherever these are", async () => {
    const repository = (files: Record<string, string>): string => {
      const folder = temp("part");
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(folder, path, ".."), { recursive: true });
        writeFileSync(join(folder, path), content);
      }
      for (const args of [["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "start"]]) git(folder, ...args);
      return folder;
    };
    const repo = repository({
      "package.json": '{"name":"p","version":"1.0.0","scripts":{"test":"node --test"}}\n',
      ".gitignore": "vendor/\n",
      "total.js": 'exports.total = require("./vendor/sum/sum.js");\n',
      "test/total.test.js": 'require("node:test")("adds", () => require("node:assert").equal(require("../total.js").total(require("./data/build/numbers.json")), 6));\n',
    });
    addSubmodule(repo, repository({ "sum.js": "module.exports = (all) => all.reduce((a, b) => a + b, 0);\n" }), "vendor/sum");
    addSubmodule(repo, repository({ "build/numbers.json": "[1, 2, 3]\n" }), "test/data");
    const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
    const run = await txn.beginRun({ runId: "run-parts", repoRoot: repo });
    for (const [content, expected] of [['const sum = require("./vendor/sum/sum.js");\nexports.total = (all) => sum(all);\n', "passed"], ["exports.total = () => 0;\n", "failed"]] as const) {
      const candidate = await versionBy(txn, run, "one", (root) => writeFileSync(join(root, "total.js"), content));
      assert.deepEqual([candidate.filesModified, candidate.notCarried], [["total.js"], []]);
      const check = await txn.runHarborCheck({ run, candidate, stage: "E_strict" });
      assert.deepEqual([check.status, check.executedTests], [expected, 1], check.outputExcerpt);
    }
    await txn.endRun(run);
  });

  it("leaves every file the line endings it has, whatever git converts", async () => {
    for (const autocrlf of ["true", "input", "false"]) {
      const repo = temp("eol");
      const earlier = new Date(Date.now() - 3_600_000);
      for (const [name, content] of [["windows.txt", "one\r\ntwo\r\n"], ["unix.txt", "one\ntwo\n"], ["mixed.txt", "one\r\ntwo\n"]] as const) {
        writeFileSync(join(repo, name), content);
        utimesSync(join(repo, name), earlier, earlier);
      }
      git(repo, "init", "-q");
      // Git for Windows sets "true" up.
      git(repo, "config", "core.autocrlf", autocrlf);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "start");
      const { candidate, result } = await apply(repo, (root) => {
        for (const name of ["windows.txt", "unix.txt"]) writeFileSync(join(root, name), read(root, name).replace("two", "TWO"));
      });
      assert.equal(result.promoted, true, result.reason);
      assert.deepEqual(candidate.filesModified, ["unix.txt", "windows.txt"]);
      assert.deepEqual(["windows.txt", "unix.txt", "mixed.txt"].map((name) => read(repo, name)), ["one\r\nTWO\r\n", "one\nTWO\n", "one\r\ntwo\n"], autocrlf);
    }
  });

  it("changes line endings when that is the change", async () => {
    const repo = temp("eol-change");
    writeFileSync(join(repo, "a.txt"), "one\r\ntwo\r\n");
    git(repo, "init", "-q");
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "start");
    const { result } = await apply(repo, (root) => writeFileSync(join(root, "a.txt"), "one\ntwo\n"));
    assert.equal(result.promoted, true, result.reason);
    assert.equal(read(repo, "a.txt"), "one\ntwo\n");
  });

  it("hands over files as they are, whatever the user's git settings and the files' names, types and encodings", async () => {
    const repo = project("git");
    writeFileSync(join(repo, "[id] ü.txt"), "x\n");
    writeFileSync(join(repo, "config"), "a=1\n");
    if (posix) symlinkSync("logo.bin", join(repo, "link"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "more");
    git(repo, "config", "diff.noprefix", "true");
    const latin1 = Buffer.from("M\xfcller\n", "latin1");
    const { result } = await apply(repo, (root) => {
      writeFileSync(join(root, "umlaut.csv"), latin1);
      writeFileSync(join(root, "[id] ü.txt"), "y\n");
      writeFileSync(join(root, "src", "new.sh"), "#!/bin/sh\n");
      rmSync(join(root, "config"));
      mkdirSync(join(root, "config"));
      writeFileSync(join(root, "config", "a"), "1\n");
      if (posix) {
        chmodSync(join(root, "src", "new.sh"), 0o755);
        unlinkSync(join(root, "link"));
      }
      // Project generators may create a repository of their own.
      mkdirSync(join(root, "app"));
      writeFileSync(join(root, "app", "index.js"), "1;\n");
      git(join(root, "app"), "init", "-q");
      git(join(root, "app"), "add", "-A");
      git(join(root, "app"), "commit", "-q", "-m", "scaffold");
    });
    assert.equal(result.promoted, true, result.reason);
    assert.deepEqual(readFileSync(join(repo, "umlaut.csv")), latin1);
    assert.equal(read(repo, "[id] ü.txt"), "y\n");
    assert.equal(read(repo, "config", "a"), "1\n");
    assert.equal(read(repo, "app", "index.js"), "1;\n");
    if (posix) {
      assert.equal(lstatSync(join(repo, "src", "new.sh")).mode & 0o111, 0o111);
      assert.equal(existsSync(join(repo, "link")), false);
      assert.equal(existsSync(join(repo, "logo.bin")), true);
    }
  });

  it("never makes a repository of a plain folder, or writes where an agent's links lead", async () => {
    const repo = project("plain");
    const elsewhere = temp("elsewhere");
    const { candidate, result } = await apply(repo, (root) => {
      writeFileSync(join(root, "src", "a.txt"), "A\n");
      writeFileSync(join(root, ".git"), "gitdir: ./settings\n");
      mkdirSync(join(root, "docs", ".GIT"), { recursive: true });
      writeFileSync(join(root, "docs", ".GIT", "config"), "[core]\n");
      if (posix) {
        rmSync(join(root, ".ancilla-tmp"), { recursive: true, force: true });
        symlinkSync(elsewhere, join(root, ".ancilla-tmp"));
        symlinkSync(elsewhere, join(root, "out"));
      }
    });
    assert.deepEqual(candidate.filesModified, ["src/a.txt"]);
    assert.equal(result.promoted, true, result.reason);
    assert.deepEqual(readdirSync(repo).sort(), ["logo.bin", "src"]);
    assert.deepEqual(readdirSync(elsewhere), []);
  });

  for (const kind of ["git", "plain"] as const) {
    it(`applies what several agents changed together or not at all, and records it once (${kind})`, async () => {
      const repo = project(kind);
      const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
      const run = await txn.beginRun({ runId: `batch-${kind}`, repoRoot: repo });
      const both = [
        await versionBy(txn, run, "one", (root) => writeFileSync(join(root, "src/a.txt"), "one\n")),
        await versionBy(txn, run, "two", (root) => {
          writeFileSync(join(root, "src/b.txt"), "two\n");
          writeFileSync(join(root, "src/new.txt"), "new\n");
        }),
      ];
      const holds = (): string[] => ["a.txt", "b.txt", "new.txt"].map((name) => (existsSync(join(repo, "src", name)) ? read(repo, "src", name) : ""));

      writeFileSync(join(repo, "src/b.txt"), "mine\n");
      const refused = await txn.promoteBatch(run, both);
      assert.deepEqual([refused.promoted, holds()], [false, ["a\n", "mine\n", ""]]);

      writeFileSync(join(repo, "src/b.txt"), "b\n");
      const recorded: string[][] = [];
      const applied = await txn.promoteBatch(run, both, { whenApplied: async () => void recorded.push(holds()) });
      assert.deepEqual([applied.promoted, applied.filesPromoted.sort()], [true, ["src/a.txt", "src/b.txt", "src/new.txt"]]);
      assert.deepEqual(recorded, [["one\n", "two\n", "new\n"]], "once, when all of it is in place");
      await txn.endRun(run);
    });
  }

  it("does not take what the user does in a plain folder meanwhile for an agent's change", async () => {
    const repo = project("plain");
    if (posix) chmodSync(join(repo, "src", "a.txt"), 0o600);
    const aside = join(temp("aside"), "b.txt");
    const { candidate, result } = await apply(repo, (root) => writeFileSync(join(root, "src", "a.txt"), "changed\n"), {
      before: () => {
        renameSync(join(repo, "src", "b.txt"), aside);
        writeFileSync(join(repo, "src", "gone.txt"), "edited by the user\n");
      },
      after: () => renameSync(aside, join(repo, "src", "b.txt")),
    });
    assert.deepEqual(candidate.filesModified, ["src/a.txt"]);
    assert.equal(result.promoted, true, result.reason);
    assert.deepEqual(["a.txt", "b.txt", "gone.txt"].map((name) => read(repo, "src", name)), ["changed\n", "b\n", "edited by the user\n"]);
    if (posix) assert.equal(lstatSync(join(repo, "src", "a.txt")).mode & 0o777, 0o600, "a private file stays private");
  });

  for (const kind of ["git", "plain"] as const) {
    it(`renames files whose name changes in case only (${kind})`, async () => {
      const repo = project(kind);
      writeFileSync(join(repo, "src", "a.txt"), "with unfinished work of the user\n");
      const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
      const run = await txn.beginRun({ runId: `run-case-${kind}`, repoRoot: repo });
      const version = await versionBy(txn, run, "one", (root) => {
        renameSync(join(root, "src", "a.txt"), join(root, "src", "A.txt"));
        renameSync(join(root, "src"), join(root, "Src"));
      });
      // An agent goes on from that version.
      const lease = await txn.acquireWorktree(run, "settle");
      await txn.layOutVersions(run, lease, version, []);
      assert.deepEqual(readdirSync(join(lease.worktreePath, "Src")).sort(), ["A.txt", "b.txt", "gone.txt"]);
      writeFileSync(join(lease.worktreePath, "Src", "b.txt"), "B\n");
      const settled = await txn.extractCandidatePatch(run, lease);
      await txn.releaseWorktree(lease);
      const result = await txn.promoteCandidate(run, settled, { stripBaselineTests: false });
      await txn.endRun(run);
      assert.equal(result.promoted, true, result.reason);
      assert.deepEqual(readdirSync(repo).filter((name) => /src/i.test(name)), ["Src"]);
      assert.deepEqual(readdirSync(join(repo, "Src")).sort(), ["A.txt", "b.txt", "gone.txt"]);
      assert.deepEqual([read(repo, "Src", "A.txt"), read(repo, "Src", "b.txt")], ["with unfinished work of the user\n", "B\n"]);
    });

    it(`lets only one of two runs change the same file (${kind})`, async () => {
      const repo = project(kind);
      const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
      const runs = await Promise.all(["one", "two"].map((name) => txn.beginRun({ runId: `run-${kind}-${name}`, repoRoot: repo })));
      const versions = await Promise.all(runs.map((run, i) => versionBy(txn, run, "agent", (root) => writeFileSync(join(root, "src", "a.txt"), `by run ${i}\n`))));
      const results = await Promise.all(runs.map((run, i) => txn.promoteCandidate(run, versions[i]!, { stripBaselineTests: false })));
      await Promise.all(runs.map((run) => txn.endRun(run)));
      assert.deepEqual(results.map((r) => r.promoted).sort(), [false, true]);
      assert.equal(read(repo, "src", "a.txt"), `by run ${results.findIndex((r) => r.promoted)}\n`);
      assert.match(results.find((r) => !r.promoted)!.reason ?? "", /src\/a\.txt \(edited meanwhile\)/);
    });

    it(`applies all of a result or nothing, and keeps what it could not apply (${kind})`, async () => {
      const repo = project(kind);
      const all = (): Record<string, string> => Object.fromEntries(["a.txt", "b.txt", "gone.txt"].map((name) => [name, read(repo, "src", name)]));
      const start = all();
      const edit: Edit = (root) => {
        writeFileSync(join(root, "src", "a.txt"), "A\n");
        rmSync(join(root, "src", "gone.txt"));
        writeFileSync(join(root, "src", "notes"), "a file\n");
        writeFileSync(join(root, "z.txt"), "last\n");
      };
      // Where the result has a file, there is a folder with something in it by now.
      const blocked = await apply(repo, edit, {
        after: () => {
          mkdirSync(join(repo, "src", "notes"));
          writeFileSync(join(repo, "src", "notes", "mine.txt"), "mine\n");
        },
      });
      assert.equal(blocked.result.promoted, false);
      assert.match(blocked.result.reason ?? "", /src\/notes could not be written, as the folder of that name is not empty/);
      assert.deepEqual(all(), start);
      assert.equal(existsSync(join(repo, "z.txt")), false);
      assert.equal(read(repo, "src", "notes", "mine.txt"), "mine\n");

      assert.equal(read(blocked.kept!, "files", "src", "a.txt"), "A\n");
      const again = project(kind);
      if (kind === "plain") git(again, "init", "-q");
      git(again, "config", "core.autocrlf", "false");
      git(again, "apply", join(blocked.kept!, "changes.patch"));
      assert.deepEqual([read(again, "src", "a.txt"), read(again, "z.txt"), existsSync(join(again, "src", "gone.txt"))], ["A\n", "last\n", false]);

      const edited = await apply(project(kind), edit, { after: (root) => writeFileSync(join(root, "src", "a.txt"), "mine\n") });
      assert.deepEqual(edited.result.conflicts, ["src/a.txt (edited meanwhile)"]);
    });
  }
});
