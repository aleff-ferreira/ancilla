import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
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

function temp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ancilla-versions-${name}-`));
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

type Edit = (root: string) => void;

async function versionBy(txn: NodeWorkspaceTxnManager, run: TxnRunHandle, slot: string, edit: Edit): Promise<CandidatePatchBundle> {
  const lease = await txn.acquireWorktree(run, slot);
  edit(lease.worktreePath);
  const candidate = await txn.extractCandidatePatch(run, lease);
  await txn.releaseWorktree(lease);
  return candidate;
}

const read = (root: string, ...path: string[]): string => readFileSync(join(root, ...path), "utf8");
/** Git as the user runs it, with the project's own settings. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=User", "-c", "user.email=user@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
const posix = process.platform !== "win32";

/** One agent makes a change in its copy; the user does something in the project meanwhile; the change is applied. */
async function apply(repo: string, edit: Edit, user: { before?: Edit; after?: Edit } = {}) {
  const txn = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir: temp("stage") });
  const run = await txn.beginRun({ runId: `run-${made.length}`, repoRoot: repo });
  try {
    user.before?.(repo);
    const candidate = await versionBy(txn, run, "one", edit);
    user.after?.(repo);
    const result = await txn.promoteCandidate(run, candidate, { stripBaselineTests: false });
    return { candidate, result, kept: result.promoted ? null : await txn.keepResult(run, candidate) };
  } finally {
    await txn.endRun(run);
    assert.deepEqual(readdirSync(repo).filter((name) => name.startsWith(".ancilla")), [], "nothing of ours stays in the project");
  }
}

describe("capturing an agent's changes", () => {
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
    git(repo, "tag", "v1");
    git(repo, "branch", "other");
    git(repo, "remote", "add", "origin", "https://example.invalid/project.git");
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

  it("hands over ignored files only when the agent insists, and packages only when they are committed", async () => {
    const repo = project("git");
    mkdirSync(join(repo, "node_modules", "patched"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "patched", "index.js"), "1;\n");
    git(repo, "add", "-A");
    writeFileSync(join(repo, ".gitignore"), "node_modules\nout/\n*.env\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "packages");
    const { candidate, result } = await apply(repo, (root) => {
      writeFileSync(join(root, "node_modules", "patched", "index.js"), "2;\n");
      mkdirSync(join(root, "node_modules", "added"));
      writeFileSync(join(root, "node_modules", "added", "index.js"), "3;\n");
      mkdirSync(join(root, "out"));
      writeFileSync(join(root, "out", "wanted.js"), "4;\n");
      writeFileSync(join(root, "out", "other.js"), "5;\n");
      writeFileSync(join(root, "local.env"), "KEY=1\n");
      git(root, "add", "--force", "out/wanted.js");
    });
    assert.deepEqual(candidate.filesModified, ["node_modules/patched/index.js", "out/wanted.js"]);
    assert.ok(candidate.leftOut?.includes("local.env"));
    assert.equal(result.promoted, true, result.reason);
    assert.equal(read(repo, "node_modules", "patched", "index.js"), "2;\n");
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
