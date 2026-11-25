import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AncillaStore,
  CanonicalSessionRuntime,
  DEFAULT_RESEARCH_CONFIG,
  ProjectFolderError,
  capabilitiesForProvider,
} from "../src/index.js";

describe("AncillaStore project, folder, and thread management", () => {
  describe("renameProject", () => {
    it("renames root projects and subfolders, slices at 120 chars, and resets on empty or null", () => {
      const store = new AncillaStore();
      after(() => store.close());

      store.upsertProject("/work/apollo");
      store.addProjectFolder("/work/apollo", "/work/apollo-docs");

      assert.equal(store.renameProject("/work/missing", "Ghost"), null);

      const renamedRoot = store.renameProject("/work/apollo", "  Apollo Core Platform  ");
      assert.ok(renamedRoot);
      assert.equal(renamedRoot.displayName, "Apollo Core Platform");
      assert.equal(renamedRoot.customName, true);
      assert.deepEqual(renamedRoot.folders, [
        { cwd: "/work/apollo", displayName: "Apollo Core Platform", customName: true },
        { cwd: "/work/apollo-docs", displayName: "apollo-docs" },
      ]);

      // Upsert must preserve custom display name
      const afterUpsert = store.upsertProject("/work/apollo");
      assert.equal(afterUpsert.displayName, "Apollo Core Platform");
      assert.equal(afterUpsert.customName, true);

      // Rename secondary subfolder
      const renamedSub = store.renameProject("/work/apollo-docs", "Design Specs");
      assert.ok(renamedSub);
      assert.equal(renamedSub.cwd, "/work/apollo");
      assert.equal(renamedSub.displayName, "Apollo Core Platform");
      assert.deepEqual(renamedSub.folders, [
        { cwd: "/work/apollo", displayName: "Apollo Core Platform", customName: true },
        { cwd: "/work/apollo-docs", displayName: "Design Specs", customName: true },
      ]);

      // Enforces 120-character limit
      const overlong = "X".repeat(150);
      const truncated = store.renameProject("/work/apollo-docs", overlong);
      assert.equal(truncated?.folders[1]?.displayName.length, 120);
      assert.equal(truncated?.folders[1]?.customName, true);

      // Reset subfolder with empty whitespace string
      const resetSub = store.renameProject("/work/apollo-docs", "   ");
      assert.deepEqual(resetSub?.folders[1], {
        cwd: "/work/apollo-docs",
        displayName: "apollo-docs",
      });

      // Reset root project with null
      const resetRoot = store.renameProject("/work/apollo", null);
      assert.ok(resetRoot);
      assert.equal(resetRoot.displayName, "apollo");
      assert.equal(resetRoot.customName, undefined);
      assert.deepEqual(resetRoot.folders[0], {
        cwd: "/work/apollo",
        displayName: "apollo",
      });
    });
  });

  describe("repointProjectFolder", () => {
    it("repoints root and subfolder paths while preserving sessions, settings, and custom names", () => {
      const store = new AncillaStore();
      after(() => store.close());

      const root = store.upsertProject("/work/v1");
      store.setPinned("/work/v1", true);
      store.setDefaultProvider("/work/v1", "claude", "acct-claude");
      store.addProjectFolder("/work/v1", "/work/v1-docs");
      const subProj = store.getProject("/work/v1-docs")!;

      store.recordSession({ id: "s-main", projectId: root.id, title: "Main thread" });
      store.recordSession({ id: "s-docs", projectId: subProj.id, title: "Docs thread" });

      // No-op when path is unchanged
      const noop = store.repointProjectFolder("/work/v1", "/work/v1");
      assert.equal(noop.cwd, "/work/v1");

      // Repoint root without custom name -> updates displayName to basename
      const repointedRoot = store.repointProjectFolder("/work/v1", "/work/v2");
      assert.equal(repointedRoot.cwd, "/work/v2");
      assert.equal(repointedRoot.displayName, "v2");
      assert.equal(repointedRoot.customName, undefined);
      assert.equal(repointedRoot.pinned, true);
      assert.equal(repointedRoot.defaultProviderId, "claude");
      assert.equal(repointedRoot.defaultAccountId, "acct-claude");
      assert.equal(store.findSession("s-main")?.cwd, "/work/v2");
      assert.equal(store.findSession("s-docs")?.cwd, "/work/v1-docs");

      // Custom-named subfolder preserves custom displayName across repoint
      store.renameProject("/work/v1-docs", "Architecture Docs");
      const repointedSub = store.repointProjectFolder("/work/v1-docs", "/work/v2-docs");
      assert.deepEqual(repointedSub.folders, [
        { cwd: "/work/v2", displayName: "v2" },
        { cwd: "/work/v2-docs", displayName: "Architecture Docs", customName: true },
      ]);
      assert.equal(store.findSession("s-docs")?.cwd, "/work/v2-docs");
    });

    it("merges hidden or inactive standalone target rows without UNIQUE errors and rejects conflicting hierarchies", () => {
      const store = new AncillaStore();
      after(() => store.close());

      const activeProj = store.upsertProject("/work/alpha");
      store.addProjectFolder("/work/alpha", "/work/alpha-sub");
      store.addProjectFolder("/work/alpha", "/work/alpha-peer");
      store.recordSession({ id: "s-alpha", projectId: activeProj.id, title: "Alpha active" });

      // Previously removed/hidden standalone folder with an archived session
      const oldHidden = store.upsertProject("/work/relocated");
      store.recordSession({ id: "s-old-archived", projectId: oldHidden.id, title: "Old archived" });
      store.updateSession("s-old-archived", { archived: true });
      store.setHidden("/work/relocated", true);

      // Merging into /work/relocated succeeds and adopts s-old-archived into alpha-sub
      const merged = store.repointProjectFolder("/work/alpha-sub", "/work/relocated");
      assert.deepEqual(
        merged.folders.map((f) => f.cwd),
        ["/work/alpha", "/work/relocated", "/work/alpha-peer"],
      );
      assert.equal(store.findSession("s-old-archived")?.cwd, "/work/relocated");

      // Reject unknown folder or blank path
      assert.throws(() => store.repointProjectFolder("/work/nope", "/work/anywhere"), ProjectFolderError);
      assert.throws(() => store.repointProjectFolder("/work/alpha", "   "), ProjectFolderError);

      // Reject hierarchy collisions within the same project (parent, child, sibling)
      assert.throws(
        () => store.repointProjectFolder("/work/alpha", "/work/relocated"),
        /already part of this project/,
      );
      assert.throws(
        () => store.repointProjectFolder("/work/relocated", "/work/alpha"),
        /already part of this project/,
      );
      assert.throws(
        () => store.repointProjectFolder("/work/relocated", "/work/alpha-peer"),
        /already part of this project/,
      );

      // Another visible project with active session or subfolders
      const otherRoot = store.upsertProject("/work/bravo");
      store.recordSession({ id: "s-bravo", projectId: otherRoot.id, title: "Bravo live" });
      assert.throws(
        () => store.repointProjectFolder("/work/alpha-peer", "/work/bravo"),
        /already open as another project in the sidebar/,
      );

      store.addProjectFolder("/work/bravo", "/work/bravo-sub");
      assert.throws(
        () => store.repointProjectFolder("/work/alpha-peer", "/work/bravo"),
        /folders of its own/,
      );
      assert.throws(
        () => store.repointProjectFolder("/work/alpha-peer", "/work/bravo-sub"),
        /already a folder of bravo/,
      );
    });
  });

  describe("promoteProjectFolder", () => {
    it("promotes a subfolder to main while preserving FK integrity, project settings, custom names, and session bindings", () => {
      const store = new AncillaStore();
      after(() => store.close());

      const p1 = store.upsertProject("/work/frontend");
      store.upsertProject("/work/unrelated");
      store.setProjectOrder(["/work/unrelated", "/work/frontend"]);
      store.setPinned("/work/frontend", true);
      store.setDefaultProvider("/work/frontend", "codex", "acct-codex");
      store.renameProject("/work/frontend", "Monorepo Suite");

      store.addProjectFolder("/work/frontend", "/work/backend");
      store.addProjectFolder("/work/frontend", "/work/shared");

      const backendRow = store.getProject("/work/backend")!;
      const sharedRow = store.getProject("/work/shared")!;
      store.recordSession({ id: "s-fe", projectId: p1.id, title: "FE task" });
      store.recordSession({ id: "s-be", projectId: backendRow.id, title: "BE task" });
      store.recordSession({ id: "s-sh", projectId: sharedRow.id, title: "Shared task" });

      // Promote /work/backend (no custom name) -> inherits project custom name "Monorepo Suite",
      // while /work/frontend resets to basename "frontend" as the first subfolder
      const promoted = store.promoteProjectFolder("/work/frontend", "/work/backend");
      assert.equal(promoted.cwd, "/work/backend");
      assert.equal(promoted.displayName, "Monorepo Suite");
      assert.equal(promoted.customName, true);
      assert.equal(promoted.pinned, true);
      assert.equal(promoted.defaultProviderId, "codex");
      assert.equal(promoted.defaultAccountId, "acct-codex");
      assert.deepEqual(promoted.folders, [
        { cwd: "/work/backend", displayName: "Monorepo Suite", customName: true },
        { cwd: "/work/frontend", displayName: "frontend" },
        { cwd: "/work/shared", displayName: "shared" },
      ]);

      // Every session remains bound to its exact directory
      assert.equal(store.findSession("s-fe")?.cwd, "/work/frontend");
      assert.equal(store.findSession("s-be")?.cwd, "/work/backend");
      assert.equal(store.findSession("s-sh")?.cwd, "/work/shared");

      // Only one root entry in listProjects for the monorepo
      assert.deepEqual(
        store.listProjects().map((p) => p.cwd),
        ["/work/backend", "/work/unrelated"],
      );

      // Now give /work/shared its own custom subfolder name and promote it:
      // both custom names should be preserved without clobbering each other!
      store.renameProject("/work/shared", "Shared SDK");
      const promoted2 = store.promoteProjectFolder("/work/backend", "/work/shared");
      assert.equal(promoted2.cwd, "/work/shared");
      assert.equal(promoted2.displayName, "Shared SDK");
      assert.equal(promoted2.customName, true);
      assert.deepEqual(promoted2.folders, [
        { cwd: "/work/shared", displayName: "Shared SDK", customName: true },
        { cwd: "/work/backend", displayName: "Monorepo Suite", customName: true },
        { cwd: "/work/frontend", displayName: "frontend" },
      ]);

      // Error paths
      assert.throws(() => store.promoteProjectFolder("/work/unknown", "/work/shared"), ProjectFolderError);
      assert.throws(() => store.promoteProjectFolder("/work/frontend", "/work/backend"), /itself a folder/);
      assert.throws(() => store.promoteProjectFolder("/work/shared", "/work/shared"), /already the main folder/);
      assert.throws(() => store.promoteProjectFolder("/work/shared", "/work/unrelated"), /not part of this project/);
    });
  });

  describe("moveSession, archiveSessions, and deleteSession", () => {
    it("moves sessions across projects, new folders, and hidden projects", () => {
      const store = new AncillaStore();
      after(() => store.close());

      const alpha = store.upsertProject("/work/alpha");
      const hiddenTarget = store.upsertProject("/work/dormant");
      store.addProjectFolder("/work/dormant", "/work/dormant-sub");
      store.setHidden("/work/dormant", true);

      store.recordSession({ id: "s1", projectId: alpha.id, title: "Movable thread" });

      assert.equal(store.moveSession("missing", "/work/alpha"), null);

      // Move into subfolder of a hidden project -> unhides root project
      const movedToHiddenSub = store.moveSession("s1", "/work/dormant-sub");
      assert.ok(movedToHiddenSub);
      assert.equal(movedToHiddenSub.cwd, "/work/dormant-sub");
      assert.equal(store.getProject("/work/dormant")?.hidden, false);

      // Move into brand-new folder -> auto-upserts and reveals
      const movedToFresh = store.moveSession("s1", "/work/fresh-lab");
      assert.ok(movedToFresh);
      assert.equal(movedToFresh.cwd, "/work/fresh-lab");
      assert.equal(store.getProject("/work/fresh-lab")?.hidden, false);
    });

    it("bulk-archives non-archived sessions idempotently", () => {
      const store = new AncillaStore();
      after(() => store.close());

      const proj = store.upsertProject("/work/bulk");
      store.recordSession({ id: "s1", projectId: proj.id });
      store.recordSession({ id: "s2", projectId: proj.id });
      store.recordSession({ id: "s3", projectId: proj.id });
      store.updateSession("s2", { archived: true });

      assert.equal(store.archiveSessions([]), 0);
      assert.equal(store.archiveSessions(["s1", "s2", "s3", "s1", "nonexistent"]), 2);
      assert.equal(store.getSession("s1")?.archived, true);
      assert.equal(store.getSession("s3")?.archived, true);
      assert.equal(store.archiveSessions(["s1", "s3"]), 0);
    });

    it("permanently deletes a session and all dependent records while retaining historical token usage", () => {
      const store = new AncillaStore();
      after(() => store.close());

      const proj = store.upsertProject("/work/cleanup");
      store.recordSession({ id: "s-del", projectId: proj.id, title: "Delete me", turnCount: 2 });
      store.recordSession({ id: "s-keep", projectId: proj.id, title: "Keep me", turnCount: 1 });

      store.registerTurn("t1", "s-del");
      store.finishTurn("t1", "s-del", "completed");
      store.addAttachment({
        id: "att-1",
        sessionId: "s-del",
        turnId: "t1",
        ord: 0,
        name: "diagram.png",
        mediaType: "image/png",
        kind: "image",
        bytes: new Uint8Array([1, 2, 3, 4]),
      });
      store.addShellRun({
        id: "sh-1",
        sessionId: "s-del",
        command: "ls -la",
        exitCode: 0,
        output: "total 0",
        truncated: false,
        durationMs: 12,
        at: "2026-10-01T00:00:00.000Z",
      });
      store.appendSessionEvent("s-del", "turn/completed", { turnId: "t1" }, "2026-10-01T00:00:01.000Z");
      store.setUsageCoverage("s-del", true, "2026-10-01T00:00:02.000Z");
      store.recordUsage({
        key: "u-del-1",
        sessionId: "s-del",
        turnId: "t1",
        modelId: "muse-spark-1.3",
        promptTokens: 500,
        outputTokens: 120,
        inputTokens: 500,
        cachedTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 900,
        at: "2026-10-01T00:00:01.000Z",
        atSource: "live",
      });
      store.createResearchRun({
        id: "run-del",
        sessionId: "s-del",
        commandId: "cmd-del",
        question: "Why?",
        config: DEFAULT_RESEARCH_CONFIG,
      });
      store.appendResearchEvent({
        type: "run_started",
        runId: "run-del",
        seq: 1,
        at: "2026-10-01T00:00:03.000Z",
        phase: "researching",
        round: null,
        agentId: null,
        payload: {},
      });
      store.addResearchWorker({
        runId: "run-del",
        workerSessionId: "w-1",
        round: 1,
        agentId: 1,
        status: "completed",
      });

      assert.equal(store.isSessionDeleted("s-del"), false);
      assert.equal(store.deleteSession("does-not-exist"), false);
      assert.equal(store.deleteSession("s-del"), true);
      assert.equal(store.isSessionDeleted("s-del"), true);
      assert.equal(store.deleteSession("s-del"), false);

      // Session and all child tables are cleaned up
      assert.equal(store.getSession("s-del"), null);
      assert.deepEqual(store.listTurns("s-del"), []);
      assert.deepEqual(store.listAttachments("s-del"), []);
      assert.equal(store.readAttachment("att-1"), null);
      assert.deepEqual(store.listShellRuns("s-del"), []);
      assert.deepEqual(store.listSessionEvents("s-del"), []);
      assert.equal(store.getUsageCoverage("s-del"), null);
      assert.equal(store.getResearchRun("run-del"), null);
      assert.deepEqual(store.listResearchEvents("run-del"), []);
      assert.deepEqual(store.listResearchWorkers("run-del"), []);

      // Sibling session is untouched
      assert.equal(store.getSession("s-keep")?.title, "Keep me");

      // Historical usage billing rows remain intact via LEFT JOIN
      const usageRows = store.listUsage();
      assert.equal(usageRows.length, 1);
      assert.equal(usageRows[0]?.key, "u-del-1");
      assert.equal(usageRows[0]?.promptTokens, 500);
      assert.equal(usageRows[0]?.sessionTitle, null);
      assert.equal(store.sumUsagePrompt("s-del"), 500);
    });

    it("hydrates CanonicalSessionRuntime sessions with updated workspaceRoot after session/workspaceChanged", async () => {
      const store = new AncillaStore();
      after(() => store.close());

      const journal = store.sessionJournal();
      const runtime1 = new CanonicalSessionRuntime({
        providerId: "claude",
        capabilities: capabilitiesForProvider("claude"),
        journal,
        onRunTurn: async () => {},
      });
      const started = (await runtime1.command("session/start", {
        workspaceRoot: "/work/old-dir",
        modelId: "claude-sonnet-4-5",
      })) as { session: { sessionId: string; workspaceRoot: string } };
      assert.equal(started.session.workspaceRoot, "/work/old-dir");

      store.appendSessionEvent(started.session.sessionId, "session/workspaceChanged", {
        workspaceRoot: "/work/new-dir",
      });

      const runtime2 = new CanonicalSessionRuntime({
        providerId: "claude",
        capabilities: capabilitiesForProvider("claude"),
        journal,
        onRunTurn: async () => {},
      });
      const resumed = (await runtime2.command("session/resume", {
        sessionId: started.session.sessionId,
      })) as { session: { workspaceRoot: string } };
      assert.equal(resumed.session.workspaceRoot, "/work/new-dir");
    });
  });
});
