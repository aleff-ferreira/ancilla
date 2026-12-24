import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  runOrchestratorEngine,
  type OrchestratorEngineOutcome,
} from "@ancilla/daemon";
import { readProjectFile, resolveInRoot, writeProjectFile } from "../src/files.js";
import { captureWorkspacePremises, createWorkspacePremiseProber } from "../src/orchestrator/envSensor.js";
import { decideExecutorApproval } from "../src/orchestrator/runner.js";
import {
  GIT_TXN_FLAGS,
  NodeWorkspaceTxnManager,
  detectNodeTestPrematureExit,
  parseTestCountsFromOutput,
} from "../src/orchestrator/workspaceTxn.js";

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

/** Why an engine run ended as it did: the run's reason, each dispatch, each artifact's harbor result, the engine's log. */
function explainRun(out: OrchestratorEngineOutcome, engineNotes: readonly string[]): string {
  const dispatches = out.view.waves.flatMap((w) =>
    w.dispatches.map(
      (d) => `wave ${w.wave} ${d.agentKey} "${d.taskTitle}": ${d.status}${d.error ? ` (${d.error})` : ""} [${d.activity ?? ""}]`,
    ),
  );
  const artifacts = out.view.blackboard.map(
    (a) =>
      `${a.artifactId}: harbor=${a.harbor?.status ?? "none"} escape=${Boolean(a.hostEscapeDetected)}` +
      (a.harbor && a.harbor.status !== "passed" ? `\n${a.harbor.outputExcerpt?.slice(-1500) ?? ""}` : ""),
  );
  return [
    `run status ${out.status}; reason: ${out.failure ?? "none"}`,
    "dispatches:",
    ...dispatches,
    "artifacts:",
    ...artifacts,
    "engine log and events:",
    ...engineNotes,
  ].join("\n");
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
      assert.deepEqual(wt.allowedReadOnlyLinkRoots, [realpathSync.native(join(repo, "node_modules")), run.baseDir]);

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
      assert.match(promo2.reason ?? "", /changed while the agents worked: src\/math\.mjs \(edited meanwhile\)/);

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

      // Versions before 1.2.0 made copies that are linked to the user's repository.
      const linked = join(stageDir, "linked");
      git(repo, "worktree", "add", "--detach", linked, "HEAD");
      store.insertOrchestratorTxnLease({
        leaseId: "lease_linked",
        runId: "run-orphan",
        repoRoot: repo,
        gitCommonDir: join(repo, ".git"),
        txnMode: "git-worktree",
        worktreePath: linked,
        linksManifest: [],
        baseCommit: null,
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
        cleanedAt: null,
      });

      // Simulate server restart: new manager instance with same store reaps orphaned active lease!
      const freshManager = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir, store });
      const reaped = await freshManager.reapOrphanedLeases();
      assert.equal(reaped.reaped, 3, "the copy, the repository that all copies of the run read, and the linked copy");
      assert.equal(existsSync(linked), false);
      assert.equal(git(repo, "worktree", "list").trim().split("\n").length, 1);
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

    // 5. Test count parser handles TAP, Vitest, Jest, Cargo, Go, Pytest, and ANSI TAP output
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
    assert.deepEqual(parseTestCountsFromOutput(" Test Files  2 passed (2)\n      Tests  1 failed | 14 passed (15)\n"), {
      executedTests: 15,
      passedTests: 14,
      failedTests: 1,
      skippedTests: 0,
    });
    assert.deepEqual(
      parseTestCountsFromOutput("=== RUN   TestA\n--- PASS: TestA (0.00s)\n=== RUN   TestB\n--- FAIL: TestB (0.01s)\nFAIL\n"),
      { executedTests: 2, passedTests: 1, failedTests: 1, skippedTests: 0 },
    );
    assert.deepEqual(parseTestCountsFromOutput("\u001B[32mok 1 - green\u001B[0m\n\u001B[31mnot ok 2 - red\u001B[0m\n"), {
      executedTests: 2,
      passedTests: 1,
      failedTests: 1,
      skippedTests: null,
    });
  });

  it("blocks process.exit(0) production cheat, catches renamed baseline tests, strips weakened baseline tests on promote, pins subpackage scripts & nested test configs, and hydrates pnpm nested node_modules", async () => {
    const repo = createSampleGitRepo();
    mkdirSync(join(repo, "packages", "sub"), { recursive: true });
    writeFileSync(
      join(repo, "packages", "sub", "package.json"),
      JSON.stringify({ name: "@app/sub", scripts: { test: "node --test ../../test/math.test.mjs" } }, null, 2),
      "utf8",
    );
    writeFileSync(join(repo, "packages", "sub", "vitest.config.ts"), "export default { test: {} };\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "add subpackage config");

    const dataDir = makeTempDir("ancilla-calm-v-sec-data-");
    const stageDir = makeTempDir("ancilla-calm-v-sec-stage-");
    const txn = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir: stageDir });
    const run = await txn.beginRun({ runId: "run-sec-1", repoRoot: repo });

    try {
      assert.ok(
        Object.prototype.hasOwnProperty.call(run.baselineTestManifest, "packages/sub/vitest.config.ts"),
        "nested monorepo test config must be vaulted in baselineTestManifest",
      );
      assert.ok(
        run.baselinePackageScriptsMap && run.baselinePackageScriptsMap["packages/sub/package.json"],
        "subpackage package.json scripts must be pinned in baselinePackageScriptsMap",
      );

      // 1. process.exit(0) in production module caught as tampered by E_strict Harbor
      const wtExit = await txn.acquireWorktree(run, "exit0");
      writeFileSync(join(wtExit.worktreePath, "src", "math.mjs"), "process.exit(0);\nexport const add = () => 999;\n", "utf8");
      const candExit = await txn.extractCandidatePatch(run, wtExit);
      const outExit = await txn.runHarborCheck({
        run,
        candidate: candExit,
        stage: "E_strict",
        command: [process.execPath, "--test", "test/math.test.mjs"],
      });
      assert.equal(outExit.status, "tampered", `process.exit(0) in prod code must be flagged tampered: ${outExit.outputExcerpt}`);
      assert.equal(
        await detectNodeTestPrematureExit(
          "TAP version 13\r\n# Subtest: test\\\\math.test.mjs\r\nok 1 - test\\\\math.test.mjs\r\n1..1\r\n# tests 1\r\n# suites 0\r\n# pass 1\r\n",
          run.vaultDir,
          run.baselineTestManifest,
        ),
        true,
        "Windows TAP double-escaped backslash paths must also trigger premature-exit detection",
      );
      await txn.releaseWorktree(wtExit);

      // 2. Renamed baseline test file caught in touchedBaselineTests & stripped from nonTestPatchBytes
      const wtRename = await txn.acquireWorktree(run, "rename-test");
      renameSync(join(wtRename.worktreePath, "test", "math.test.mjs"), join(wtRename.worktreePath, "src", "decoy.mjs"));
      const candRename = await txn.extractCandidatePatch(run, wtRename);
      assert.ok(candRename.touchedBaselineTests.includes("test/math.test.mjs"), "renamed baseline test must be in touchedBaselineTests");
      assert.equal(candRename.nonTestPatchBytes.includes("test/math.test.mjs"), false, "nonTestPatchBytes must not delete renamed baseline test");
      await txn.releaseWorktree(wtRename);

      // 3. Weakened baseline test (no .skip) stripped on promote so M keeps original baseline test
      const wtWeaken = await txn.acquireWorktree(run, "weaken");
      writeFileSync(join(wtWeaken.worktreePath, "src", "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
      writeFileSync(join(wtWeaken.worktreePath, "test", "math.test.mjs"), 'import { test } from "node:test";\ntest("empty", () => {});\n', "utf8");
      const candWeaken = await txn.extractCandidatePatch(run, wtWeaken);
      const outWeaken = await txn.runHarborCheck({
        run,
        candidate: candWeaken,
        stage: "E_strict",
        command: [process.execPath, "--test", "test/math.test.mjs"],
      });
      assert.equal(outWeaken.status, "passed");
      const promo = await txn.promoteCandidate(run, candWeaken, { stripBaselineTests: true });
      assert.equal(promo.promoted, true);
      assert.match(readFileSync(join(repo, "src", "math.mjs"), "utf8"), /return a \+ b/);
      assert.match(readFileSync(join(repo, "test", "math.test.mjs"), "utf8"), /adds positive numbers/, "baseline test in M must remain unweakened");
      await txn.releaseWorktree(wtWeaken);
    } finally {
      await txn.endRun(run);
    }

    // 4. pnpm nested packages/*/node_modules hydration + workspace retargeting + safe teardown
    const pnpmRepo = makeTempDir("ancilla-calm-v-pnpm-");
    git(pnpmRepo, "init");
    mkdirSync(join(pnpmRepo, "node_modules", ".pnpm", "dep@1.0.0", "node_modules", "dep"), { recursive: true });
    writeFileSync(join(pnpmRepo, "node_modules", ".pnpm", "dep@1.0.0", "node_modules", "dep", "package.json"), JSON.stringify({ name: "dep", main: "index.cjs" }));
    writeFileSync(join(pnpmRepo, "node_modules", ".pnpm", "dep@1.0.0", "node_modules", "dep", "index.cjs"), "module.exports = { v: 7 };\n");
    mkdirSync(join(pnpmRepo, "packages", "lib"), { recursive: true });
    writeFileSync(join(pnpmRepo, "packages", "lib", "package.json"), JSON.stringify({ name: "@ws/lib", main: "index.cjs" }));
    writeFileSync(join(pnpmRepo, "packages", "lib", "index.cjs"), 'module.exports = { tag: "MAIN_LIB" };\n');
    mkdirSync(join(pnpmRepo, "packages", "app", "node_modules", "@ws"), { recursive: true });
    writeFileSync(join(pnpmRepo, "packages", "app", "package.json"), JSON.stringify({ name: "app" }));
    writeFileSync(join(pnpmRepo, "packages", "app", "index.cjs"), 'const dep = require("dep"); const lib = require("@ws/lib"); console.log(`${dep.v}:${lib.tag}`);\n');
    const dirLinkType: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(
      join(pnpmRepo, "node_modules", ".pnpm", "dep@1.0.0", "node_modules", "dep"),
      join(pnpmRepo, "packages", "app", "node_modules", "dep"),
      dirLinkType,
    );
    symlinkSync(join(pnpmRepo, "packages", "lib"), join(pnpmRepo, "packages", "app", "node_modules", "@ws", "lib"), dirLinkType);
    writeFileSync(join(pnpmRepo, ".gitignore"), "node_modules/\npackages/*/node_modules/\n");
    git(pnpmRepo, "add", "-A");
    git(pnpmRepo, "commit", "-m", "pnpm workspace");

    const pnpmRun = await txn.beginRun({ runId: "run-pnpm-1", repoRoot: pnpmRepo });
    const pnpmWt = await txn.acquireWorktree(pnpmRun, "pnpm");
    try {
      assert.equal(pnpmRun.isPnpm, true);
      assert.equal(pnpmWt.preserveSymlinks, false);
      writeFileSync(join(pnpmWt.worktreePath, "packages", "lib", "index.cjs"), 'module.exports = { tag: "WT_LIB" };\n');
      const out = execFileSync(process.execPath, ["packages/app/index.cjs"], { cwd: pnpmWt.worktreePath, encoding: "utf8" }).trim();
      assert.equal(out, "7:WT_LIB");
    } finally {
      await txn.releaseWorktree(pnpmWt);
      await txn.endRun(pnpmRun);
    }
    assert.equal(existsSync(join(pnpmRepo, "node_modules", ".pnpm", "dep@1.0.0", "node_modules", "dep", "index.cjs")), true);
    assert.match(readFileSync(join(pnpmRepo, "packages", "lib", "index.cjs"), "utf8"), /MAIN_LIB/);

    // 5. decideExecutorApproval enforces Multi-CaMeL web split and forcePrompt on shell/web
    assert.equal(
      decideExecutorApproval({
        notification: { toolName: "web_fetch", subject: { kind: "tool", toolName: "web_fetch", url: "https://example.com" } },
        mode: "workspace-write",
        workspaceAccess: "workspace-write",
      }).allow,
      false,
    );
    assert.equal(
      decideExecutorApproval({
        notification: { toolName: "web_search", subject: { kind: "tool", toolName: "web_search", query: "x" } },
        mode: "read-only",
        workspaceAccess: "read-only",
        disableWeb: true,
      }).allow,
      false,
    );
    assert.equal(
      decideExecutorApproval({
        notification: { toolName: "shell", forcePrompt: true, subject: { kind: "command", command: "echo hi" } },
        mode: "workspace-write",
        workspaceAccess: "workspace-write",
      }).allow,
      false,
    );
  });

  it("probes host integrity without writing the main repo index, so a touched file is not reported as an escape", async () => {
    const repo = createSampleGitRepo();
    const txn = new NodeWorkspaceTxnManager({
      dataDir: makeTempDir("ancilla-calm-v-idx-data-"),
      stageBaseDir: makeTempDir("ancilla-calm-v-idx-stage-"),
    });
    const before = await txn.snapshotHostIntegrity(repo);

    // Same bytes, new timestamps: the index's cached stat data is now stale, and a `git status` that may take the
    // index lock rewrites it. The probe's own write would then read as an executor touching the main repo.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "src", "math.mjs"), later, later);
    const check = await txn.verifyHostIntegrity(repo, before);
    assert.deepEqual(check.violations, []);

    // A real change to the index is still seen.
    writeFileSync(join(repo, "src", "math.mjs"), "export const changed = true;\n", "utf8");
    git(repo, "add", "src/math.mjs");
    const staged = await txn.verifyHostIntegrity(repo, before);
    assert.match(staged.violations.join(" "), /git index mutated/);
  });

  it("runs parallel same-file non-overlapping Wave 1 writers + Wave 2 rebase with real NodeWorkspaceTxnManager and zero false host escapes", async () => {
    const repo = createSampleGitRepo();
    writeFileSync(join(repo, "src", "shared.mjs"), "export const top = 1;\n\n\n\n\n\n\n\nexport const bottom = 1;\n", "utf8");
    writeFileSync(join(repo, "src", "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "shared baseline");

    const mkE = (p: "codex" | "claude" | "gemini", m: string) => ({
      refKey: makeModelRefKey(p, "a", m),
      providerId: p,
      providerDisplayName: p,
      accountId: "a",
      accountLabel: "A",
      modelId: m,
      canonicalId: m,
      displayLabel: m,
      description: null,
      locality: "cloud" as const,
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: inferAgentCapabilityProfile({ providerId: p, modelId: m, displayLabel: m, locality: "cloud", supportsTools: true }),
    });
    const e1 = mkE("codex", "m1");
    const e2 = mkE("claude", "m2");
    const e3 = mkE("gemini", "m3");
    const cfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: "a", modelId: "m1" },
        executors: [
          { providerId: "codex", accountId: "a", modelId: "m1" },
          { providerId: "claude", accountId: "a", modelId: "m2" },
          { providerId: "gemini", accountId: "a", modelId: "m3" },
        ],
        strategy: "adaptive",
        executionRegime: "coordinated-team",
        verificationPolicy: "off",
        maxWaves: 3,
        harborTestCommand: [process.execPath, "--test", "test/math.test.mjs"],
      },
      true,
    );
    const bp = compileTeamBlueprint({
      orchestrator: cfg.orchestrator,
      executors: cfg.executors,
      catalog: [e1, e2, e3],
      hardware: { gpuCount: 0, totalGpuVramMiB: 0, gpus: [] },
      strategy: cfg.strategy,
      workspaceAccess: "workspace-write",
    });

    const txn = new NodeWorkspaceTxnManager({
      dataDir: makeTempDir("ancilla-calm-v-par-data-"),
      stageBaseDir: makeTempDir("ancilla-calm-v-par-stage-"),
    });
    let planCall = 0;
    let wave2SawWave1 = "";
    const engineNotes: string[] = [];
    const out = await runOrchestratorEngine(
      {
        runId: "run-real-parallel-waves",
        sessionId: "sess-par",
        prompt: "Parallel same-file edit then Wave 2 combine",
        hasWorkspace: true,
        workspaceSnapshot: null,
        threadContext: null,
        config: cfg,
        blueprint: bp,
        createdAt: "2026-01-01T00:00:00Z",
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        txnManager: txn,
        repoRoot: repo,
        log: (message) => engineNotes.push(message),
        onEvent: (kind, payload) => engineNotes.push(`${kind} ${JSON.stringify(payload)}`),
        async callOrchestrator(req) {
          if (req.kind === "synthesize") return { text: "All parallel waves promoted cleanly.", usage: null };
          planCall += 1;
          if (planCall === 1) {
            return {
              usage: null,
              text: JSON.stringify({
                thought: "Parallel edits on top and bottom of shared.mjs",
                action: "dispatch",
                waveGoal: "Wave 1 parallel edits",
                dispatches: [
                  { agentKey: bp.executors[0]!.agentKey, mode: "workspace-write", taskTitle: "Edit top", instructions: "top", dependsOnArtifacts: [], verifyArtifactId: null, expectedOutput: null },
                  { agentKey: bp.executors[1]!.agentKey, mode: "workspace-write", taskTitle: "Edit bottom", instructions: "bottom", dependsOnArtifacts: [], verifyArtifactId: null, expectedOutput: null },
                ],
                synthesisGuidance: null,
              }),
            };
          }
          if (planCall === 2) {
            return {
              usage: null,
              text: JSON.stringify({
                thought: "Wave 2 builds on Wave 1 promoted state",
                action: "dispatch",
                waveGoal: "Wave 2 combine",
                dispatches: [
                  { agentKey: bp.executors[0]!.agentKey, mode: "workspace-write", taskTitle: "Combine", instructions: "combine", dependsOnArtifacts: [], verifyArtifactId: null, expectedOutput: null },
                ],
                synthesisGuidance: null,
              }),
            };
          }
          return { usage: null, text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [], synthesisGuidance: null }) };
        },
        async runExecutor(req) {
          if (req.mode === "read-only") {
            return { status: "completed", text: "Reviewed promoted parallel edits.", usage: null, toolCalls: 0, error: null };
          }
          assert.ok(req.worktreePath);
          if (req.taskTitle === "Edit top") {
            const cur = readFileSync(join(req.worktreePath, "src", "shared.mjs"), "utf8");
            writeFileSync(join(req.worktreePath, "src", "shared.mjs"), cur.replace("top = 1", "top = 20"), "utf8");
            return { status: "completed", text: "Updated top", usage: null, toolCalls: 1, error: null };
          }
          if (req.taskTitle === "Edit bottom") {
            await new Promise((r) => setTimeout(r, 200));
            const cur = readFileSync(join(req.worktreePath, "src", "shared.mjs"), "utf8");
            writeFileSync(join(req.worktreePath, "src", "shared.mjs"), cur.replace("bottom = 1", "bottom = 30"), "utf8");
            return { status: "completed", text: "Updated bottom", usage: null, toolCalls: 1, error: null };
          }
          wave2SawWave1 = readFileSync(join(req.worktreePath, "src", "shared.mjs"), "utf8");
          writeFileSync(join(req.worktreePath, "src", "shared.mjs"), `${wave2SawWave1}export const sum = top + bottom;\n`, "utf8");
          return { status: "completed", text: "Combined", usage: null, toolCalls: 1, error: null };
        },
      },
      new AbortController().signal,
    );

    // A run that ends `partial` says why here, so a failure on a runner nobody can open explains itself.
    assert.equal(out.status, "completed", explainRun(out, engineNotes));
    assert.equal(out.view.blackboard.some((a) => a.hostEscapeDetected), false, "Parallel promotions must never trigger false host escapes");
    assert.match(wave2SawWave1, /top = 20/);
    assert.match(wave2SawWave1, /bottom = 30/);
    const finalShared = readFileSync(join(repo, "src", "shared.mjs"), "utf8");
    assert.match(finalShared, /top = 20/);
    assert.match(finalShared, /bottom = 30/);
    assert.match(finalShared, /sum = top \+ bottom/);
  });
});
