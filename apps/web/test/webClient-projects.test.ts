import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DemoAncillaClient } from "../src/demo/client.js";

interface CapturedCall {
  method: string;
  url: string;
  body: unknown;
}

function setupMockWindowFetch(replyFor: (method: string, url: string) => unknown): CapturedCall[] {
  const calls: CapturedCall[] = [];
  const store: Record<string, string> = {};
  const g = globalThis as Record<string, unknown>;
  g["window"] = {
    localStorage: {
      getItem: (k: string) => (k in store ? store[k]! : null),
      setItem: (k: string, v: string) => {
        store[k] = v;
      },
      removeItem: (k: string) => {
        delete store[k];
      },
    },
    location: { search: "", pathname: "/", hash: "", href: "http://127.0.0.1:3127/" },
    history: { replaceState: () => {} },
  };
  g["fetch"] = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    return new Response(JSON.stringify(replyFor(method, url)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return calls;
}

describe("WebAncillaClient project, cloud folder, and session endpoints", () => {
  it("dispatches REST requests for project rename, repoint, promote, cloud sync, session move, and delete", async () => {
    const sampleProject = {
      cwd: "/work/apollo",
      displayName: "Apollo",
      customName: true,
      pinned: false,
      activityAt: "2026-10-01T00:00:00.000Z",
      defaultAccountId: null,
      folders: [{ cwd: "/work/apollo", displayName: "Apollo", customName: true }],
    };

    const calls = setupMockWindowFetch((method, url) => {
      if (url === "/api/fs/cloud-roots") {
        return { roots: [{ id: "1", kind: "onedrive", label: "OneDrive", path: "/home/u/OneDrive" }] };
      }
      if (url.startsWith("/api/projects/cloud/gdrive/folders")) {
        return { connected: true, folders: [{ id: "f1", name: "Specs", modifiedTime: null, webViewLink: null }], error: null };
      }
      if (url === "/api/projects/cloud/gdrive/sync") {
        return { cwd: "/data/cloud-folders/Specs-f1", project: sampleProject, syncedFiles: 4, warning: null };
      }
      if (url === "/api/projects/cloud/gdrive/resync") {
        return { cwd: "/data/cloud-folders/Specs-f1", syncedFiles: 5, syncedAt: "2026-10-02T00:00:00.000Z", warning: null };
      }
      if (url.startsWith("/api/projects/cloud/github/repos")) {
        return { connected: true, repos: [{ fullName: "aleff/ancilla", cloneUrl: "https://github.com/aleff/ancilla.git", private: false, description: null, updatedAt: null }] };
      }
      if (url === "/api/projects/archive-settled") {
        return { archivedCount: 2 };
      }
      if (url === "/api/projects/folder-path") {
        return { project: sampleProject, oldCwd: "/work/apollo", newCwd: "/work/apollo-v2", warning: null };
      }
      if (method === "PATCH" && url.startsWith("/api/sessions/")) {
        return { session: { sessionId: "s1", cwd: "/work/apollo-v2" } };
      }
      if (method === "DELETE" && url.startsWith("/api/sessions/")) {
        return { ok: true };
      }
      return { project: sampleProject, cwd: "/work/apollo", warning: null };
    });

    const { WebAncillaClient } = await import(`../src/webClient.js?proj=${Date.now()}`);
    const client = new WebAncillaClient();

    const roots = await client.listCloudRoots();
    assert.equal(roots.length, 1);

    const gdrive = await client.listGoogleDriveFolders({ parentId: "root", q: "Specs" });
    assert.equal(gdrive.connected, true);

    const synced = await client.syncGoogleDriveFolder({
      folderIdOrUrl: "f1",
      attachToCwd: "/work/apollo",
    });
    assert.equal(synced.syncedFiles, 4);

    const resynced = await client.resyncGoogleDriveFolder("/data/cloud-folders/Specs-f1");
    assert.equal(resynced.syncedFiles, 5);

    const gh = await client.listGitHubRepos("ancilla");
    assert.equal(gh.repos[0]?.fullName, "aleff/ancilla");

    await client.renameProject("/work/apollo", "Apollo");
    await client.repointProjectFolder("/work/apollo", "/work/apollo-v2", { create: true });
    await client.promoteProjectFolder("/work/apollo-v2", "/work/apollo-sub");
    await client.addProjectFolder("/work/apollo-v2", "/work/apollo-docs", { create: true });
    await client.cloneProject("https://github.com/aleff/ancilla.git", "/work/cloned", {
      attachToCwd: "/work/apollo-v2",
    });
    const archived = await client.archiveSettledSessions("/work/apollo-v2", ["s1", "s2"]);
    assert.equal(archived.archivedCount, 2);

    await client.updateSession("s1", { cwd: "/work/apollo-v2", create: true });
    await client.deleteSession("s1");

    assert.deepEqual(
      calls.map((c) => [c.method, c.url]),
      [
        ["GET", "/api/fs/cloud-roots"],
        ["GET", "/api/projects/cloud/gdrive/folders?parentId=root&q=Specs"],
        ["POST", "/api/projects/cloud/gdrive/sync"],
        ["POST", "/api/projects/cloud/gdrive/resync"],
        ["GET", "/api/projects/cloud/github/repos?q=ancilla"],
        ["PATCH", "/api/projects"],
        ["PATCH", "/api/projects/folder-path"],
        ["POST", "/api/projects/folders/promote"],
        ["POST", "/api/projects/folders"],
        ["POST", "/api/projects/clone"],
        ["POST", "/api/projects/archive-settled"],
        ["PATCH", "/api/sessions/s1"],
        ["DELETE", "/api/sessions/s1"],
      ],
    );
  });
});

describe("DemoAncillaClient project, cloud folder, and session operations", () => {
  it("supports project rename/reset, folder promote/repoint, cloud sync, thread move, bulk archive, and delete", async () => {
    const demo = new DemoAncillaClient();
    const initialProjects = await demo.listProjects();
    const primary = initialProjects[0]!;

    // Rename & reset
    const renamed = await demo.renameProject(primary.cwd, "Custom Demo Name");
    assert.equal(renamed.displayName, "Custom Demo Name");
    assert.equal(renamed.customName, true);

    const reset = await demo.renameProject(primary.cwd, null);
    assert.equal(reset.customName, undefined);

    // Add subfolder, promote, and repoint
    await demo.addProjectFolder(primary.cwd, "/work/demo-docs", { create: true });
    const promoted = await demo.promoteProjectFolder(primary.cwd, "/work/demo-docs");
    assert.equal(promoted.cwd, "/work/demo-docs");

    const repointed = await demo.repointProjectFolder("/work/demo-docs", "/work/demo-v2", { create: true });
    assert.equal(repointed.newCwd, "/work/demo-v2");

    // Cloud roots, Google Drive folders/sync/resync, and GitHub repos
    assert.ok((await demo.listCloudRoots()).length >= 2);
    assert.equal((await demo.listGoogleDriveFolders()).connected, true);
    assert.equal((await demo.listGitHubRepos()).connected, true);

    const synced = await demo.syncGoogleDriveFolder({ folderIdOrUrl: "demo-fld-arch" });
    assert.ok(synced.project.cloud);
    const resynced = await demo.resyncGoogleDriveFolder(synced.cwd);
    assert.ok(resynced.syncedFiles > 0);

    const attachedSync = await demo.syncGoogleDriveFolder({
      folderIdOrUrl: "demo-fld-sub",
      attachToCwd: "/work/demo-v2",
    });
    assert.ok(attachedSync.project.folders.some((f) => f.cwd === attachedSync.cwd && Boolean(f.cloud)));

    // Move session & permanently delete session
    const sessions = await demo.listSessions();
    const targetSession = sessions.find((s) => !s.live?.activeTurnId)!;
    const moved = await demo.updateSession(targetSession.sessionId, { cwd: "/work/demo-v2" });
    assert.equal(moved?.cwd, "/work/demo-v2");

    await demo.deleteSession(targetSession.sessionId);
    const afterDelete = await demo.listSessions({ archived: true });
    assert.equal(afterDelete.some((s) => s.sessionId === targetSession.sessionId), false);
  });
});
