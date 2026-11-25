import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import type { AncillaClient } from "../src/client.js";
import {
  GoogleDriveStep,
  ProjectWizardOrchestrator,
  resolveWizardTarget,
} from "../src/components/sidebar/AddProjectDialog.js";
import { ArchivedThreadsBody } from "../src/components/sidebar/ArchivedThreadsModal.js";
import { ProjectSection } from "../src/components/sidebar/Sidebar.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { emptyFold } from "../src/model/fold.js";
import { cloneUrl, driveFolderUrl, parseDriveFolderId } from "../src/model/paths.js";
import { groupByProject } from "../src/model/status.js";
import { defaultPrefs, type ThreadState } from "../src/model/store.js";
import { takeWantedTab } from "../src/model/wantedTab.js";
import type {
  CloudRootEntry,
  GitHubRepoList,
  GoogleDriveFolderList,
  ProjectView,
  SessionSummary,
} from "../src/types.js";
import { NOW, session } from "./crew-fixtures.js";

const NOW_ISO = new Date(NOW).toISOString();

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: id,
    cwd: "/work/apollo",
    title: `Thread ${id}`,
    titleSource: "user",
    turnCount: 2,
    modelId: "muse-spark-1.3",
    origin: "ancilla",
    archived: false,
    createdAt: "2026-10-01T00:00:00.000Z",
    activityAt: "2026-10-01T01:00:00.000Z",
    settled: false,
    settledAt: null,
    unsettledAt: null,
    sandboxDisabled: false,
    accountId: null,
    live: null,
    ...overrides,
  };
}

class ProjectThreadMockClient {
  projects: ProjectView[] = [
    {
      cwd: "/work/apollo",
      displayName: "apollo",
      pinned: false,
      activityAt: "2026-10-01T01:00:00.000Z",
      defaultAccountId: null,
      folders: [
        { cwd: "/work/apollo", displayName: "apollo" },
        { cwd: "/work/apollo-docs", displayName: "apollo-docs" },
      ],
    },
  ];
  sessionsList: SessionSummary[] = [
    makeSession("s1"),
    makeSession("s2", { cwd: "/work/apollo-docs", settled: true, settledAt: "2026-10-01T00:30:00.000Z" }),
    makeSession("s-arch", { archived: true, title: "Archived Spec" }),
    makeSession("s-worker", { archived: true, origin: "research-worker", title: "Worker" }),
  ];
  calls: Array<{ method: string; args: unknown[] }> = [];
  failNext: Error | null = null;

  subscribe() {
    return () => {};
  }

  async listProjects(): Promise<ProjectView[]> {
    return this.projects;
  }

  async listSessions(opts?: { archived?: boolean }): Promise<SessionSummary[]> {
    if (opts?.archived) {
      return this.sessionsList;
    }
    return this.sessionsList.filter((s) => !s.archived);
  }

  async renameProject(cwd: string, displayName: string | null): Promise<ProjectView> {
    this.calls.push({ method: "renameProject", args: [cwd, displayName] });
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    const label = displayName ?? cwd.split("/").pop()!;
    const custom = displayName !== null ? true : undefined;
    this.projects = this.projects.map((p) => ({
      ...p,
      ...(p.cwd === cwd ? { displayName: label, customName: custom } : {}),
      folders: p.folders.map((f) => (f.cwd === cwd ? { ...f, displayName: label, customName: custom } : f)),
    }));
    return this.projects[0]!;
  }

  async promoteProjectFolder(projectCwd: string, folderCwd: string): Promise<ProjectView> {
    this.calls.push({ method: "promoteProjectFolder", args: [projectCwd, folderCwd] });
    const proj = this.projects.find((p) => p.cwd === projectCwd)!;
    const nextFolders = [
      proj.folders.find((f) => f.cwd === folderCwd)!,
      ...proj.folders.filter((f) => f.cwd !== folderCwd),
    ];
    const updated: ProjectView = {
      ...proj,
      cwd: folderCwd,
      displayName: nextFolders[0]!.displayName,
      folders: nextFolders,
    };
    this.projects = [updated];
    return updated;
  }

  async repointProjectFolder(
    oldCwd: string,
    newPath: string,
    opts?: { create?: boolean },
  ): Promise<{ project: ProjectView; oldCwd: string; newCwd: string; warning: string | null }> {
    this.calls.push({ method: "repointProjectFolder", args: [oldCwd, newPath, opts] });
    const nextName = newPath.split("/").pop()!;
    this.projects = this.projects.map((p) => ({
      ...p,
      ...(p.cwd === oldCwd ? { cwd: newPath, displayName: p.customName ? p.displayName : nextName } : {}),
      folders: p.folders.map((f) =>
        f.cwd === oldCwd ? { ...f, cwd: newPath, displayName: f.customName ? f.displayName : nextName } : f,
      ),
    }));
    return { project: this.projects[0]!, oldCwd, newCwd: newPath, warning: null };
  }

  async addProjectFolder(
    cwd: string,
    path: string,
    opts?: { create?: boolean },
  ): Promise<{ project: ProjectView; warning: string | null }> {
    this.calls.push({ method: "addProjectFolder", args: [cwd, path, opts] });
    const proj = this.projects.find((p) => p.cwd === cwd)!;
    const updated: ProjectView = {
      ...proj,
      folders: [...proj.folders, { cwd: path, displayName: path.split("/").pop()! }],
    };
    this.projects = this.projects.map((p) => (p.cwd === cwd ? updated : p));
    return { project: updated, warning: null };
  }

  async cloneProject(
    url: string,
    path: string,
    opts?: { attachToCwd?: string; repointCwd?: string },
  ): Promise<{ cwd: string; project?: ProjectView; warning: string | null }> {
    this.calls.push({ method: "cloneProject", args: [url, path, opts] });
    return { cwd: path, project: this.projects[0], warning: null };
  }

  async updateSession(
    sessionId: string,
    patch: { title?: string; archived?: boolean; settled?: boolean; cwd?: string; create?: boolean },
  ): Promise<SessionSummary | null> {
    this.calls.push({ method: "updateSession", args: [sessionId, patch] });
    this.sessionsList = this.sessionsList.map((s) =>
      s.sessionId === sessionId
        ? {
            ...s,
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
            ...(patch.settled !== undefined ? { settled: patch.settled } : {}),
            ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
          }
        : s,
    );
    return this.sessionsList.find((s) => s.sessionId === sessionId) ?? null;
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.calls.push({ method: "deleteSession", args: [sessionId] });
    this.sessionsList = this.sessionsList.filter((s) => s.sessionId !== sessionId);
  }

  async forkSession(sessionId: string): Promise<SessionSummary> {
    this.calls.push({ method: "forkSession", args: [sessionId] });
    const forked = makeSession(`${sessionId}-fork`, { title: "Fork of Thread s1" });
    this.sessionsList.push(forked);
    return forked;
  }

  async archiveSettledSessions(projectCwd: string): Promise<{ archivedCount: number }> {
    this.calls.push({ method: "archiveSettledSessions", args: [projectCwd] });
    let count = 0;
    this.sessionsList = this.sessionsList.map((s) => {
      if (!s.archived && s.settled) {
        count += 1;
        return { ...s, archived: true };
      }
      return s;
    });
    return { archivedCount: count };
  }

  async listCloudRoots(): Promise<CloudRootEntry[]> {
    return [{ id: "gd-1", kind: "google_drive", label: "Google Drive", path: "/mnt/c/Users/dev/Google Drive" }];
  }

  async listGoogleDriveFolders(): Promise<GoogleDriveFolderList> {
    return { connected: false, folders: [], error: null };
  }

  async syncGoogleDriveFolder(input: {
    folderIdOrUrl: string;
    destinationPath?: string;
    attachToCwd?: string;
    repointCwd?: string;
  }): Promise<{ cwd: string; project: ProjectView; syncedFiles: number; warning: string | null }> {
    this.calls.push({ method: "syncGoogleDriveFolder", args: [input] });
    const syncedCwd = input.destinationPath ?? "/data/cloud-folders/Specs-12345678";
    const syncedProj: ProjectView = {
      cwd: syncedCwd,
      displayName: "Specs",
      pinned: false,
      activityAt: "2026-10-01T02:00:00.000Z",
      defaultAccountId: null,
      cloud: {
        version: 1,
        provider: "google_drive",
        folderId: "fld_12345678",
        folderName: "Specs",
        webViewLink: "https://drive.google.com/drive/folders/fld_12345678",
        syncedAt: "2026-10-01T02:00:00.000Z",
        fileCount: 5,
      },
      folders: [{ cwd: syncedCwd, displayName: "Specs" }],
    };
    if (!input.attachToCwd && !input.repointCwd) {
      this.projects.push(syncedProj);
    }
    return { cwd: syncedCwd, project: syncedProj, syncedFiles: 5, warning: null };
  }

  async resyncGoogleDriveFolder(cwd: string) {
    this.calls.push({ method: "resyncGoogleDriveFolder", args: [cwd] });
    return { cwd, syncedFiles: 6, syncedAt: "2026-10-01T03:00:00.000Z", warning: null };
  }

  async listGitHubRepos(): Promise<GitHubRepoList> {
    return {
      connected: true,
      repos: [
        {
          fullName: "aleff/ancilla",
          cloneUrl: "https://github.com/aleff/ancilla.git",
          private: false,
          description: "Workspace",
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
      ],
    };
  }

  async listModels() {
    return { models: [], source: "providerCatalog" };
  }
}

function makeHarness() {
  let hash = "";
  const platform: Platform = {
    loadPrefs: () => null,
    savePrefs: () => {},
    readHash: () => hash,
    writeHash: (next) => {
      hash = next;
    },
    onHashChange: () => () => {},
    now: () => NOW,
    schedule: () => ({}),
    cancel: () => {},
    focused: () => false,
  };
  const fake = new ProjectThreadMockClient();
  const proxy = new Proxy(fake, {
    get(target, prop, receiver) {
      if (prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      return async () => ({});
    },
  }) as unknown as AncillaClient;

  const ctrl = new AncillaController(proxy, platform);
  const readyThread: ThreadState = {
    load: "ready",
    error: null,
    readOnly: false,
    readOnlyReason: null,
    truncated: false,
    fold: emptyFold(),
    attachments: [],
    shellRuns: [],
    researchRuns: [],
    stalled: false,
  };
  ctrl.store.set((s) => ({
    ...s,
    boot: "ready",
    projects: fake.projects,
    sessionsLoaded: true,
    sessions: {
      s1: fake.sessionsList[0]!,
      s2: fake.sessionsList[1]!,
    },
    threads: {
      s1: readyThread,
      s2: readyThread,
    },
    prefs: {
      ...defaultPrefs(),
      lastProject: "/work/apollo",
      collapsedProjects: ["/work/apollo"],
      openShelves: ["project:/work/apollo"],
    },
  }));
  return { ctrl, fake, getHash: () => hash };
}

describe("URL & Google Drive path classifiers", () => {
  it("distinguishes Google Drive folder links from Git clone URLs", () => {
    const driveLink = "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?usp=sharing";
    assert.equal(driveFolderUrl(driveLink), "1AbCdEfGhIjKlMnOp");
    assert.equal(parseDriveFolderId(driveLink), "1AbCdEfGhIjKlMnOp");
    assert.equal(cloneUrl(driveLink), null);
    assert.equal(cloneUrl("https://docs.google.com/document/d/12345"), null);

    assert.equal(parseDriveFolderId("1RawDriveFolderToken99"), "1RawDriveFolderToken99");
    assert.equal(parseDriveFolderId("root"), "root");
    assert.equal(parseDriveFolderId("Budget"), null);
    assert.equal(parseDriveFolderId("ProductSpecs"), null);
    assert.equal(driveFolderUrl("1RawDriveFolderToken99"), null);
    assert.equal(driveFolderUrl("https://github.com/aleff/ancilla"), null);
    assert.equal(cloneUrl("aleff/ancilla"), "https://github.com/aleff/ancilla.git");
  });
});

describe("AncillaController project, cloud folder, and thread management", () => {
  it("renames, resets, promotes, repoints, creates subfolders, and clones with attach/repoint", async () => {
    const { ctrl, fake } = makeHarness();

    // Rename root project and roll back on server failure
    assert.equal(await ctrl.renameProject("/work/apollo", "Apollo Suite"), true);
    assert.equal(ctrl.store.get().projects[0]?.displayName, "Apollo Suite");
    assert.equal(ctrl.store.get().projects[0]?.customName, true);

    fake.failNext = new Error("Disk read-only");
    assert.equal(await ctrl.renameProject("/work/apollo", "Broken Rename"), false);
    assert.equal(ctrl.store.get().projects[0]?.displayName, "Apollo Suite");

    // Reset project name back to folder basename
    assert.equal(await ctrl.renameProject("/work/apollo", null), true);
    assert.equal(ctrl.store.get().projects[0]?.displayName, "apollo");
    assert.equal(ctrl.store.get().projects[0]?.customName, undefined);

    // Promote subfolder to main -> migrates lastProject, collapsedProjects, and openShelves
    assert.equal(await ctrl.promoteProjectFolder("/work/apollo", "/work/apollo-docs"), true);
    assert.equal(ctrl.store.get().projects[0]?.cwd, "/work/apollo-docs");
    assert.equal(ctrl.store.get().prefs.lastProject, "/work/apollo-docs");
    assert.deepEqual(ctrl.store.get().prefs.collapsedProjects, ["/work/apollo-docs"]);
    assert.deepEqual(ctrl.store.get().prefs.openShelves, ["project:/work/apollo-docs"]);

    // Repoint folder with create: true
    ctrl.navigate({ kind: "new", cwd: "/work/apollo-docs" });
    assert.equal(
      await ctrl.repointProjectFolder("/work/apollo-docs", "/work/apollo-v2", { create: true }),
      true,
    );
    assert.equal(ctrl.store.get().projects[0]?.cwd, "/work/apollo-v2");
    assert.equal(ctrl.store.get().prefs.lastProject, "/work/apollo-v2");
    assert.deepEqual(ctrl.store.get().route, { kind: "new", cwd: "/work/apollo-v2" });

    // Create subfolder and clone with attachToCwd
    assert.equal(await ctrl.addProjectFolder("/work/apollo-v2", "/work/apollo-cli", { create: true }), true);
    assert.equal(
      await ctrl.cloneProject("https://github.com/aleff/sdk.git", "/work/apollo-sdk", {
        attachToCwd: "/work/apollo-v2",
      }),
      true,
    );
    assert.ok(fake.calls.some((c) => c.method === "cloneProject"));
  });

  it("syncs/resyncs Google Drive folders and opens Connectors tab on demand", async () => {
    const { ctrl, fake } = makeHarness();

    assert.equal((await ctrl.listCloudRoots()).length, 1);
    assert.equal((await ctrl.listGitHubRepos()).repos.length, 1);

    ctrl.setAddProjectOpen(true);
    assert.equal(
      await ctrl.syncGoogleDriveFolder({
        folderIdOrUrl: "https://drive.google.com/drive/folders/fld_12345678",
      }),
      true,
    );
    assert.equal(ctrl.store.get().addProjectOpen, false);
    assert.deepEqual(ctrl.store.get().route, {
      kind: "new",
      cwd: "/data/cloud-folders/Specs-12345678",
    });

    assert.equal(await ctrl.resyncGoogleDriveFolder("/data/cloud-folders/Specs-12345678"), true);
    assert.ok(fake.calls.some((c) => c.method === "resyncGoogleDriveFolder"));

    // 1-click "Connect Google Drive in Connectors" navigation
    ctrl.setAddProjectOpen({ folderFor: "/work/apollo", initialSource: "gdrive" });
    ctrl.openConnectors();
    assert.equal(ctrl.store.get().addProjectOpen, false);
    assert.deepEqual(ctrl.store.get().route, { kind: "assistant" });
    assert.equal(takeWantedTab(), "connectors");
  });

  it("moves, forks, archives with Undo, bulk-archives settled threads, and manages archived threads", async () => {
    const { ctrl, fake } = makeHarness();

    // Guard moving while busy
    ctrl.store.set((s) => ({
      ...s,
      sessions: {
        ...s.sessions,
        s1: {
          ...s.sessions["s1"]!,
          live: {
            activeTurnId: "t-busy",
            turnStartedAt: NOW_ISO,
            pendingApprovals: 0,
            pendingInputs: 0,
            lastTerminal: null,
            lastError: null,
          },
        },
      },
    }));
    assert.equal(await ctrl.moveSession("s1", "/work/apollo-docs"), false);
    assert.equal(fake.calls.some((c) => c.method === "updateSession"), false);

    // Clear busy turn -> move succeeds
    ctrl.store.set((s) => ({
      ...s,
      sessions: { ...s.sessions, s1: { ...s.sessions["s1"]!, live: null } },
    }));
    assert.equal(await ctrl.moveSession("s1", "/work/apollo-docs", { create: true }), true);
    assert.equal(ctrl.store.get().sessions["s1"]?.cwd, "/work/apollo-docs");

    // Fork navigates to forked thread
    assert.equal(await ctrl.fork("s1"), true);
    assert.deepEqual(ctrl.store.get().route, { kind: "thread", sessionId: "s1-fork" });

    // Archive produces an Undo toast that restores the session via unarchive
    await ctrl.archive("s1");
    assert.equal(ctrl.store.get().sessions["s1"], undefined);
    const archiveToast = ctrl.store.get().toasts.find((t) => t.action?.label === "Undo");
    assert.ok(archiveToast?.action);
    archiveToast.action.run();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ctrl.store.get().sessions["s1"]?.archived, false);

    // Bulk archive settled threads
    const archivedSettledCount = await ctrl.archiveSettledThreads("/work/apollo");
    assert.equal(archivedSettledCount, 1);

    // Archived threads modal controller actions (filtering out research-worker)
    const archivedList = await ctrl.listArchivedSessions();
    assert.equal(archivedList.some((s) => s.origin === "research-worker"), false);
    assert.equal(archivedList.some((s) => s.sessionId === "s-arch"), true);

    const renamedArch = await ctrl.renameArchivedSession("s-arch", "Renamed Spec");
    assert.equal(renamedArch?.title, "Renamed Spec");

    assert.equal(await ctrl.deleteSessionPermanently("s-arch"), true);
    assert.ok(fake.calls.some((c) => c.method === "deleteSession" && c.args[0] === "s-arch"));

    // Move session via syncGoogleDriveFolder & cloneProject enforces busy guard and moves without resetting route
    ctrl.store.set((s) => ({
      ...s,
      route: { kind: "thread", sessionId: "s1" },
      sessions: {
        ...s.sessions,
        s1: {
          ...s.sessions["s1"]!,
          live: {
            activeTurnId: "t-busy-2",
            turnStartedAt: NOW_ISO,
            pendingApprovals: 0,
            pendingInputs: 0,
            lastTerminal: null,
            lastError: null,
          },
        },
      },
    }));
    const callsBeforeBusy = fake.calls.length;
    assert.equal(
      await ctrl.syncGoogleDriveFolder({ folderIdOrUrl: "fld_12345678", moveSessionId: "s1" }),
      false,
    );
    assert.equal(
      await ctrl.cloneProject("https://github.com/aleff/ancilla.git", "/work/cloned-move", { moveSessionId: "s1" }),
      false,
    );
    assert.equal(fake.calls.length, callsBeforeBusy);

    ctrl.store.set((s) => ({
      ...s,
      addProjectOpen: { moveSessionId: "s1" },
      sessions: { ...s.sessions, s1: { ...s.sessions["s1"]!, live: null } },
    }));
    assert.equal(
      await ctrl.syncGoogleDriveFolder({
        folderIdOrUrl: "fld_12345678",
        destinationPath: "/data/cloud-folders/MovedSpecs",
        moveSessionId: "s1",
      }),
      true,
    );
    assert.equal(ctrl.store.get().addProjectOpen, false);
    assert.equal(ctrl.store.get().sessions["s1"]?.cwd, "/data/cloud-folders/MovedSpecs");
    assert.deepEqual(ctrl.store.get().route, { kind: "thread", sessionId: "s1" });
  });
});

describe("SSR rendering for multi-mode AddProjectDialog, ArchivedThreadsModal, and Cloud Sidebar badge", () => {
  it("renders SourceSelectionStep for New Project, Add Folder, Change Folder, and Move Thread modes", () => {
    const { ctrl } = makeHarness();

    const modes = [
      { state: true as const, title: "Add a project", expectBannerTitle: false, expectedSub: null },
      {
        state: { folderFor: "/work/apollo" },
        title: "Add a folder to apollo",
        expectBannerTitle: true,
        expectedSub: "Grouped under /work/apollo",
      },
      {
        state: { repointFor: "/work/apollo-docs", projectCwd: "/work/apollo" },
        title: "Change folder for apollo-docs",
        expectBannerTitle: true,
        expectedSub: "Current path: /work/apollo-docs",
      },
      {
        state: { moveSessionId: "s1" },
        title: "Move “Thread s1” to folder",
        expectBannerTitle: true,
        expectedSub: "Currently in /work/apollo",
      },
    ];

    for (const entry of modes) {
      const target = resolveWizardTarget(entry.state);
      assert.ok(target);
      const html = renderToStaticMarkup(
        createElement(ControllerProvider, {
          controller: ctrl,
          children: createElement(ProjectWizardOrchestrator, { target, title: entry.title }),
        }),
      );
      if (entry.expectBannerTitle) {
        assert.ok(html.includes(entry.title), `Expected wizard title ${entry.title}`);
      }
      if (entry.expectedSub) {
        assert.ok(html.includes(entry.expectedSub), `Expected wizard subtitle ${entry.expectedSub}`);
      }
      assert.match(html, /Local folder/);
      assert.match(html, /Synced cloud drives &amp; WSL/);
      assert.match(html, /Google Drive folder/);
      assert.match(html, /GitHub repository/);
      assert.match(html, /Git URL/);
    }

    // Disconnected Google Drive step shows 1-click Connect button; connected shows Drive folders
    const disconnectedHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: ctrl,
        children: createElement(GoogleDriveStep, {
          title: "Add a folder to apollo",
          initialListing: { connected: false, folders: [], error: null },
          onNavigateBack: () => {},
          onSyncFolder: () => {},
        }),
      }),
    );
    assert.match(disconnectedHtml, /Connect Google Drive in Connectors/);

    const connectedHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: ctrl,
        children: createElement(GoogleDriveStep, {
          title: "Add a folder to apollo",
          initialListing: {
            connected: true,
            folders: [
              {
                id: "fld_1",
                name: "Product Specs",
                modifiedTime: NOW_ISO,
                webViewLink: "https://drive.google.com/drive/folders/fld_1",
              },
            ],
            error: null,
          },
          onNavigateBack: () => {},
          onSyncFolder: () => {},
        }),
      }),
    );
    assert.match(connectedHtml, /Product Specs/);
  });

  it("renders ArchivedThreadsBody with search, project filter pills, Restore, Open, Rename, and Delete actions", () => {
    const { ctrl, fake } = makeHarness();
    const archivedSessions = fake.sessionsList.filter((s) => s.archived && s.origin !== "research-worker");
    const html = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: ctrl,
        children: createElement(ArchivedThreadsBody, {
          initialProjectCwd: "/work/apollo",
          initialSessions: archivedSessions,
        }),
      }),
    );
    assert.match(html, /Archived threads/);
    assert.match(html, /Archived Spec/);
    assert.match(html, /Open/);
    assert.match(html, /Restore/);
    assert.match(html, /aria-label="Rename Archived Spec"/);
    assert.match(html, /aria-label="Delete Archived Spec permanently"/);
  });

  it("renders custom project name and Google Drive cloud indicator in Sidebar ProjectSection", () => {
    const { ctrl } = makeHarness();
    const cloudProject: ProjectView = {
      cwd: "/data/cloud-folders/Specs-1234",
      displayName: "Architecture Workspace",
      customName: true,
      pinned: true,
      activityAt: NOW_ISO,
      defaultAccountId: null,
      cloud: {
        version: 1,
        provider: "google_drive",
        folderId: "fld_1234",
        folderName: "Specs",
        webViewLink: "https://drive.google.com/drive/folders/fld_1234",
        syncedAt: NOW_ISO,
        fileCount: 3,
      },
      folders: [{ cwd: "/data/cloud-folders/Specs-1234", displayName: "Architecture Workspace", customName: true }],
    };
    ctrl.store.set((s) => ({ ...s, projects: [cloudProject] }));
    const group = groupByProject([cloudProject], [
      { session: session("s-cloud", "Review RFC", { cwd: cloudProject.cwd }), status: "idle" },
    ])[0]!;

    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: ctrl,
        children: createElement(TooltipProvider, {
          children: createElement(ProjectSection, {
            group,
            collapsed: false,
            activeId: null,
            now: NOW,
            dragging: null,
            over: null,
            onDragStart: noop,
            onDragOver: noop,
            onDrop: noop,
            onDragEnd: noop,
          }),
        }),
      }),
    );

    assert.match(html, /Architecture Workspace/);
    assert.match(html, /aria-label="Google Drive folder"/);
  });
});
