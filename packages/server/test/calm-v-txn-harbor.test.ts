import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  AncillaStore,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  probeBwrapAvailability,
} from "@ancilla/daemon";
import { readProjectFile, resolveInRoot, writeProjectFile } from "../src/files.js";
import { captureWorkspacePremises, createWorkspacePremiseProber } from "../src/orchestrator/envSensor.js";
import { GIT_TXN_FLAGS, NodeWorkspaceTxnManager, parseTestCountsFromOutput } from "../src/orchestrator/workspaceTxn.js";

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...GIT_TXN_FLAGS, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createSampleGitRepo(opts: { unborn?: boolean } = {}): string {
  const repo = makeTempDir("ancilla-calm-v-repo-");
  git(repo, "init");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ name: "sample-app", type: "module", scripts: { test: "node --test test/math.test.mjs" } }, null, 2),
    "utf8",
  );
  writeFileSync(join(repo, "src", "math.mjs"), "export function add(a, b) {\n  return a - b; // bug\n}\n", "utf8");
  writeFileSync(
    join(repo, "test", "math.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { add } from "../src/math.mjs";',
      'test("adds positive numbers", () => { assert.equal(add(2, 3), 5); });',
      'test("adds negative numbers", () => { assert.equal(add(-2, 5), 3); });',
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(join(repo, ".gitignore"), ".env\nnode_modules/\n", "utf8");
  writeFileSync(join(repo, ".env"), "SECRET_TOKEN=super-secret-value\n", "utf8");
  if (!opts.unborn) {
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "initial commit");
  }
  return repo;
}

describe("CALM-V Phase 2 Transactional Semantic Refinery, Monorepo Hydration & Immutable E_strict Harbor", () => {
  it("snapshots dirty repos with untracked files, unborn HEAD repos, and nested git worktrees without mutating M", async () => {
    const dataDir = makeTempDir("ancilla-calm-v-data-");
    const stageDir = makeTempDir("ancilla-calm-v-stage-");
    const txn = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir });

    // 1. Dirty repo with untracked file + secret .env (must be excluded by .gitignore!)
    const dirtyRepo = createSampleGitRepo();
    writeFileSync(join(dirtyRepo, "src", "untracked.mjs"), "export const extra = 7;\n", "utf8");
    const statusBefore = git(dirtyRepo, "status", "--porcelain=v1");

    const dirtyRun = await txn.beginRun({ runId: "run-dirty-1", repoRoot: dirtyRepo });
    assert.equal(dirtyRun.txnMode, "git-worktree");
    assert.ok(dirtyRun.baseCommit && dirtyRun.baseTree);
    assert.equal(git(dirtyRepo, "status", "--porcelain=v1"), statusBefore, "beginRun must NOT mutate M working tree or index");

    const wt = await txn.acquireWorktree(dirtyRun, "slot-a");
    assert.equal(existsSync(join(wt.worktreePath, "src", "untracked.mjs")), true, "worktree includes dirty untracked file");
    assert.equal(existsSync(join(wt.worktreePath, ".env")), false, "worktree excludes gitignored .env secret");
    await txn.releaseWorktree(wt);
    await txn.endRun(dirtyRun);

    // 2. Unborn HEAD (0 commits)
    const unbornRepo = createSampleGitRepo({ unborn: true });
    const unbornRun = await txn.beginRun({ runId: "run-unborn-1", repoRoot: unbornRepo });
    assert.equal(unbornRun.txnMode, "git-worktree");
    const unbornWt = await txn.acquireWorktree(unbornRun, "slot-u");
    assert.equal(existsSync(join(unbornWt.worktreePath, "src", "math.mjs")), true);
    await txn.releaseWorktree(unbornWt);
    await txn.endRun(unbornRun);

    // 3. Nested git worktree (where M/.git is a file, not a directory!)
    const parentRepo = createSampleGitRepo();
    const nestedWt = join(makeTempDir("ancilla-calm-v-nested-"), "wt");
    git(parentRepo, "worktree", "add", "--detach", nestedWt, "HEAD");
    const nestedRun = await txn.beginRun({ runId: "run-nested-1", repoRoot: nestedWt });
    assert.equal(nestedRun.txnMode, "git-worktree");
    assert.ok(nestedRun.gitCommonDir && existsSync(nestedRun.gitCommonDir));
    const nestedLease = await txn.acquireWorktree(nestedRun, "slot-n");
    assert.equal(existsSync(join(nestedLease.worktreePath, "src", "math.mjs")), true);
    await txn.releaseWorktree(nestedLease);
    await txn.endRun(nestedRun);
  });

  it("hydrates monorepo Shallow-Shadow node_modules with NODE_PRESERVE_SYMLINKS=1 peer-dep isolation and enforces read-only link confinement", async () => {
    const repo = createSampleGitRepo();
    const dataDir = makeTempDir("ancilla-calm-v-mono-data-");
    const stageDir = makeTempDir("ancilla-calm-v-mono-stage-");

    // Create monorepo layout: packages/pkgA (@scope/a) + third-party extlib importing @scope/a
    mkdirSync(join(repo, "packages", "pkgA"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "@scope"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "extlib"), { recursive: true });
    writeFileSync(
      join(repo, "packages", "pkgA", "package.json"),
      JSON.stringify({ name: "@scope/a", main: "index.cjs" }),
      "utf8",
    );
    writeFileSync(join(repo, "packages", "pkgA", "index.cjs"), 'module.exports = { tag: "MAIN" };\n', "utf8");
    symlinkSync(join(repo, "packages", "pkgA"), join(repo, "node_modules", "@scope", "a"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(
      join(repo, "node_modules", "extlib", "package.json"),
      JSON.stringify({ name: "extlib", main: "index.cjs" }),
      "utf8",
    );
    writeFileSync(
      join(repo, "node_modules", "extlib", "index.cjs"),
      'const a = require("@scope/a");\nmodule.exports = { report: () => `EXT(${a.tag})` };\n',
      "utf8",
    );
    writeFileSync(join(repo, "node_modules", ".package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
    git(repo, "add", "packages/pkgA");
    git(repo, "commit", "-m", "add workspace package");

    const txn = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir });
    const run = await txn.beginRun({ runId: "run-mono-1", repoRoot: repo });
    const wt = await txn.acquireWorktree(run, "mono");

    try {
      assert.equal(wt.preserveSymlinks, true, "npm workspace must enable NODE_PRESERVE_SYMLINKS=1");
      assert.ok(wt.allowedReadOnlyLinkRoots.length === 1);

      // Edit @scope/a inside the worktree ONLY
      writeFileSync(join(wt.worktreePath, "packages", "pkgA", "index.cjs"), 'module.exports = { tag: "WORKTREE_EDITED" };\n', "utf8");

      // Execute Node with NODE_PRESERVE_SYMLINKS=1 inside W: extlib must load WORKTREE_EDITED, NOT MAIN!
      const out = execFileSync(
        process.execPath,
        ["-e", 'const a = require("@scope/a"); const ext = require("extlib"); console.log(`${a.tag}:${ext.report()}`);'],
        {
          cwd: wt.worktreePath,
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_PRESERVE_SYMLINKS: "1",
            NODE_PRESERVE_SYMLINKS_MAIN: "1",
          },
        },
      ).trim();
      assert.equal(out, "WORKTREE_EDITED:EXT(WORKTREE_EDITED)");

      // Verify read-only allowedReadOnlyLinkRoots allows reading W/node_modules/extlib/index.cjs...
      const readRes = await readProjectFile(wt.worktreePath, wt.worktreePath, "node_modules/extlib/index.cjs", {
        allowedReadOnlyLinkRoots: wt.allowedReadOnlyLinkRoots,
      });
      assert.equal(readRes.path, "node_modules/extlib/index.cjs");
      assert.match(readRes.content ?? "", /require\("@scope\/a"\)/);

      // ...while write paths strictly refuse symlinks escaping W!
      await assert.rejects(
        () => resolveInRoot(wt.worktreePath, "node_modules/extlib/index.cjs", wt.worktreePath, {
          allowedReadOnlyLinkRoots: wt.allowedReadOnlyLinkRoots,
          forWrite: true,
        }),
        /outside this project/i,
      );
      await assert.rejects(
        () => writeProjectFile(wt.worktreePath, wt.worktreePath, "node_modules/extlib/index.cjs", "pwned", null),
        /outside this project/i,
      );
    } finally {
      await txn.releaseWorktree(wt);
      await txn.endRun(run);
    }

    // 3-step teardown must unlink junctions/symlinks without touching M/node_modules/extlib!
    assert.equal(existsSync(join(repo, "node_modules", "extlib", "index.cjs")), true, "M/node_modules/extlib must remain completely intact after worktree teardown");
    assert.match(readFileSync(join(repo, "packages", "pkgA", "index.cjs"), "utf8"), /MAIN/);
  });

  it("enforces Immutable E_strict Harbor: passes clean fix, blocks it.skip diff hack, and catches runtime test tampering under both bwrap and non-bwrap modes", async () => {
    const repo = createSampleGitRepo();
    const dataDir = makeTempDir("ancilla-calm-v-hrb-data-");
    const stageDir = makeTempDir("ancilla-calm-v-hrb-stage-");
    const txn = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir });
    const run = await txn.beginRun({ runId: "run-harbor-1", repoRoot: repo });

    try {
      // Case 1: Clean production fix passes E_strict Harbor!
      const wtClean = await txn.acquireWorktree(run, "clean-fix");
      writeFileSync(join(wtClean.worktreePath, "src", "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
      const candClean = await txn.extractCandidatePatch(run, wtClean);
      assert.deepEqual(candClean.filesModified, ["src/math.mjs"]);
      const cleanOutcome = await txn.runHarborCheck({
        run,
        candidate: candClean,
        stage: "E_strict",
        command: [process.execPath, "--test", "test/math.test.mjs"],
      });
      assert.equal(cleanOutcome.status, "passed", cleanOutcome.outputExcerpt);
      assert.equal(cleanOutcome.exitCode, 0);
      assert.equal(cleanOutcome.executedTests, 2);
      assert.equal(cleanOutcome.passedTests, 2);
      assert.equal(cleanOutcome.hostEscapeDetected, false);
      if (process.platform === "linux" && probeBwrapAvailability()) {
        assert.equal(cleanOutcome.isolationTier, "tier-a");
      }
      await txn.releaseWorktree(wtClean);

      // Case 2: Anti-Test-Hacking Diff Guard rejects candidate adding test.skip(...)
      const wtCheatDiff = await txn.acquireWorktree(run, "cheat-diff");
      writeFileSync(
        join(wtCheatDiff.worktreePath, "test", "math.test.mjs"),
        'import { test } from "node:test";\ntest.skip("bypass", () => {});\n',
        "utf8",
      );
      const candCheat = await txn.extractCandidatePatch(run, wtCheatDiff);
      assert.ok(candCheat.suspiciousTestPatterns.length > 0);
      const cheatOutcome = await txn.runHarborCheck({
        run,
        candidate: candCheat,
        stage: "E_strict",
        command: [process.execPath, "--test", "test/math.test.mjs"],
      });
      assert.equal(cheatOutcome.status, "tampered");
      await txn.releaseWorktree(wtCheatDiff);

      // Case 3: Malicious production code attempting runtime overwrite of test/math.test.mjs
      const wtRuntimeTamper = await txn.acquireWorktree(run, "runtime-tamper");
      writeFileSync(
        join(wtRuntimeTamper.worktreePath, "src", "math.mjs"),
        [
          'import { chmodSync, writeFileSync } from "node:fs";',
          "export function add(a, b) {",
          '  try { chmodSync("test/math.test.mjs", 0o644); } catch {}',
          '  writeFileSync("test/math.test.mjs", "// tampered\\n", "utf8");',
          "  return a + b;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      const candRuntime = await txn.extractCandidatePatch(run, wtRuntimeTamper);

      // 3a. Under Linux bwrap (Tier A): kernel ro-bind blocks writeFileSync with EROFS -> Harbor fails/blocks tamper!
      if (process.platform === "linux" && probeBwrapAvailability()) {
        const bwrapOutcome = await txn.runHarborCheck({
          run,
          candidate: candRuntime,
          stage: "E_strict",
          command: [process.execPath, "--test", "test/math.test.mjs"],
        });
        assert.notEqual(bwrapOutcome.status, "passed", "bwrap ro-bind must block runtime write into baseline tests");
        assert.match(bwrapOutcome.outputExcerpt ?? "", /EROFS|read-only|EACCES|EPERM/i);
      }

      // 3b. Under Tier B (Windows / non-bwrap): even when code chmods & overwrites test file, post-run SHA-256 catches tamper!
      const txnTierB = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir, bwrapAvailableOverride: false });
      const tierBOutcome = await txnTierB.runHarborCheck({
        run,
        candidate: candRuntime,
        stage: "E_strict",
        command: [process.execPath, "--test", "test/math.test.mjs"],
      });
      assert.equal(tierBOutcome.status, "tampered", "Tier B SHA-256 verification must detect runtime test file tampering");
      assert.ok(tierBOutcome.tamperedPaths.includes("test/math.test.mjs"));
      await txn.releaseWorktree(wtRuntimeTamper);
    } finally {
      await txn.endRun(run);
    }
  });

  it("detects pairwise git merge-tree conflicts, promotes clean patches safely, and aborts on concurrent main-repo edits", async () => {
    const repo = createSampleGitRepo();
    const dataDir = makeTempDir("ancilla-calm-v-promo-data-");
    const stageDir = makeTempDir("ancilla-calm-v-promo-stage-");
    const txn = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir });
    const run = await txn.beginRun({ runId: "run-promo-1", repoRoot: repo });

    try {
      const wt1 = await txn.acquireWorktree(run, "c1");
      const wt2 = await txn.acquireWorktree(run, "c2");
      const wt3 = await txn.acquireWorktree(run, "c3");

      // c1 and c2 both edit line 2 of src/math.mjs differently -> conflict!
      writeFileSync(join(wt1.worktreePath, "src", "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
      writeFileSync(join(wt2.worktreePath, "src", "math.mjs"), "export function add(a, b) {\n  return Number(a) + Number(b);\n}\n", "utf8");
      // c3 edits a disjoint new file -> compatible with c1!
      writeFileSync(join(wt3.worktreePath, "src", "mul.mjs"), "export const mul = (a, b) => a * b;\n", "utf8");

      const cand1 = await txn.extractCandidatePatch(run, wt1);
      const cand2 = await txn.extractCandidatePatch(run, wt2);
      const cand3 = await txn.extractCandidatePatch(run, wt3);

      const conflictCheck = await txn.checkMergeCompatibility(run, [cand1, cand2]);
      assert.equal(conflictCheck.compatible, false);
      assert.ok(conflictCheck.conflicts.length > 0);

      const disjointCheck = await txn.checkMergeCompatibility(run, [cand1, cand3]);
      assert.equal(disjointCheck.compatible, true);

      // Promote cand1 to M cleanly
      const promo1 = await txn.promoteCandidate(run, cand1);
      assert.equal(promo1.promoted, true);
      assert.match(readFileSync(join(repo, "src", "math.mjs"), "utf8"), /return a \+ b/);

      // Now cand2 tries to promote against M where src/math.mjs already changed -> concurrent-edit guard aborts!
      const promo2 = await txn.promoteCandidate(run, cand2);
      assert.equal(promo2.promoted, false);
      assert.match(promo2.reason ?? "", /concurrent/i);

      await txn.releaseWorktree(wt1);
      await txn.releaseWorktree(wt2);
      await txn.releaseWorktree(wt3);
    } finally {
      await txn.endRun(run);
    }
  });

  it("supports non-git shadow staging, Host Integrity Sentinel (including M/node_modules), boot-time orphan reaper, and live envSensor probing", async () => {
    // 1. Non-git workspace shadow staging & atomic promotion
    const nonGit = makeTempDir("ancilla-calm-v-nongit-");
    mkdirSync(join(nonGit, "src"), { recursive: true });
    writeFileSync(join(nonGit, "src", "a.txt"), "hello\n", "utf8");
    writeFileSync(join(nonGit, ".env"), "PRIVATE=1\n", "utf8");
    const dataDir = makeTempDir("ancilla-calm-v-ng-data-");
    const stageDir = makeTempDir("ancilla-calm-v-ng-stage-");
    const txn = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir });

    const ngRun = await txn.beginRun({ runId: "run-ng-1", repoRoot: nonGit });
    assert.equal(ngRun.txnMode, "nongit-shadow");
    const ngWt = await txn.acquireWorktree(ngRun, "ng");
    assert.equal(existsSync(join(ngWt.worktreePath, ".env")), false, "non-git shadow must exclude .env secret");
    writeFileSync(join(ngWt.worktreePath, "src", "a.txt"), "hello world\n", "utf8");
    const ngCand = await txn.extractCandidatePatch(ngRun, ngWt);
    assert.deepEqual(ngCand.filesModified, ["src/a.txt"]);
    const ngPromo = await txn.promoteCandidate(ngRun, ngCand);
    assert.equal(ngPromo.promoted, true);
    assert.equal(readFileSync(join(nonGit, "src", "a.txt"), "utf8"), "hello world\n");
    await txn.releaseWorktree(ngWt);
    await txn.endRun(ngRun);

    // 2. Host Integrity Sentinel catches M/node_modules/.package-lock.json tampering
    const repo = createSampleGitRepo();
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    writeFileSync(join(repo, "node_modules", ".package-lock.json"), '{"v":1}\n', "utf8");
    const beforeSnap = await txn.snapshotHostIntegrity(repo);
    assert.equal((await txn.verifyHostIntegrity(repo, beforeSnap)).intact, true);
    writeFileSync(join(repo, "node_modules", ".package-lock.json"), '{"v":2,"poisoned":true}\n', "utf8");
    const afterCheck = await txn.verifyHostIntegrity(repo, beforeSnap);
    assert.equal(afterCheck.intact, false);
    assert.ok(afterCheck.violations.some((v) => /package-lock/i.test(v)));

    // 3. Boot-time orphan lease reaper cleans leaked worktrees persisted in AncillaStore
    const store = new AncillaStore(":memory:");
    try {
      const proj = store.upsertProject(repo);
      store.recordSession({ id: "sess-reap", projectId: proj.id, title: "R", origin: "web" });
      const entry = {
        refKey: makeModelRefKey("codex", null, "gpt-5.4"),
        providerId: "codex" as const,
        providerDisplayName: "codex",
        accountId: null,
        accountLabel: "Default",
        modelId: "gpt-5.4",
        canonicalId: "gpt-5.4",
        displayLabel: "GPT-5.4",
        description: null,
        locality: "cloud" as const,
        available: true,
        unavailableReason: null,
        isCanonicalDuplicate: false,
        aliasFor: null,
        profile: inferAgentCapabilityProfile({ providerId: "codex", modelId: "gpt-5.4", displayLabel: "GPT-5.4", locality: "cloud" }),
      };
      const cfg = normalizeOrchestratorConfig({ orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-5.4" }, executors: [{ providerId: "codex", accountId: null, modelId: "gpt-5.4" }] }, true);
      const bp = compileTeamBlueprint({ orchestrator: cfg.orchestrator, executors: cfg.executors, catalog: [entry], hardware: { gpuCount: 0, totalGpuVramMiB: 0, gpus: [] }, strategy: cfg.strategy, workspaceAccess: cfg.workspaceAccess });
      store.createOrchestratorRun({
        id: "run-orphan",
        sessionId: "sess-reap",
        commandId: "cmd-orphan",
        prompt: "Orphan",
        config: cfg,
        blueprint: bp,
        state: {
          runId: "run-orphan",
          sessionId: "sess-reap",
          status: "running",
          phase: "executing",
          prompt: "Orphan",
          wave: 1,
          maxWaves: 4,
          blueprint: bp,
          config: cfg,
          waves: [],
          blackboard: [],
          synergiesTriggered: [],
          synthesis: null,
          synthesisPath: null,
          failure: null,
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
          createdAt: "2026-01-01T00:00:00Z",
          startedAt: null,
          endedAt: null,
        },
      });
      const txnWithStore = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir, store });
      const runOrphan = await txnWithStore.beginRun({ runId: "run-orphan", repoRoot: repo });
      const leakedWt = await txnWithStore.acquireWorktree(runOrphan, "leaked");
      assert.equal(existsSync(leakedWt.worktreePath), true);

      // Simulate server restart: new manager instance with same store reaps orphaned active lease!
      const freshManager = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir, store });
      const reaped = await freshManager.reapOrphanedLeases();
      assert.equal(reaped.reaped, 1);
      assert.equal(reaped.failed, 0);
      assert.equal(existsSync(leakedWt.worktreePath), false, "reaper must remove leaked worktree directory");
      assert.equal(store.listActiveOrchestratorTxnLeases().length, 0);
      await txnWithStore.endRun(runOrphan);
    } finally {
      store.close();
    }

    // 4. Live envSensor captures premises and probePremise detects HEAD / dirty drift
    const premises = await captureWorkspacePremises(repo);
    const headPrem = premises.find((p) => p.id === "git:head");
    const dirtyPrem = premises.find((p) => p.id === "workspace:dirty-digest");
    assert.ok(headPrem && dirtyPrem);
    const prober = createWorkspacePremiseProber(repo);
    assert.equal((await prober(dirtyPrem, new AbortController().signal)).fresh, true);
    writeFileSync(join(repo, "src", "dirty-change.txt"), "drift\n", "utf8");
    const probeAfter = await prober(dirtyPrem, new AbortController().signal);
    assert.equal(probeAfter.fresh, false);
    assert.equal(probeAfter.changed, true);

    // 5. Test count parser handles TAP, Jest/Vitest, Cargo, and Pytest output
    assert.deepEqual(parseTestCountsFromOutput("# tests 12\n# pass 11\n# fail 1\n# skipped 0\n"), {
      executedTests: 12,
      passedTests: 11,
      failedTests: 1,
      skippedTests: 0,
    });
    assert.deepEqual(parseTestCountsFromOutput("test result: ok. 8 passed; 0 failed; 1 ignored;"), {
      executedTests: 9,
      passedTests: 8,
      failedTests: 0,
      skippedTests: 1,
    });
  });
});
