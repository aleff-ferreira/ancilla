import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GOOGLE_DRIVE, GITHUB } from "../src/connectors/catalog.js";
import { ConnectorError, type Opener as ConnectorOpener } from "../src/connectors/connection.js";
import {
  CLOUD_FOLDER_META_FILE,
  parseDriveFolderInput,
  readCloudFolderMeta,
  sanitizeDriveSegment,
} from "../src/cloudFolders.js";
import { discoverCloudRoots } from "../src/paths.js";
import { AncillaServer, type HostHandle } from "../src/server.js";
import { piece } from "./connectors-fixtures.js";

const execFileAsync = promisify(execFile);

const DRIVE_TOKEN = piece("ya29", ".", "mock_drive_oauth_token_1234567890abcdef");
const GH_TOKEN = piece("github", "_pat_", "9876543210abcdefghij_ZYXWVUTSRQPONMLKJIHGFEDCBA0123456789");

class FakeMspConnection {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  handler: ((n: { method: string; params?: unknown }) => void) | null = null;
  private nextSessionSeq = 1;

  async command(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === "session/start" || method === "session/new") {
      const id = `sess-${this.nextSessionSeq++}`;
      return { session: { sessionId: id, modelId: "muse-spark-1.3", workspaceRoot: params["cwd"] ?? "/work" } };
    }
    if (method === "session/load") {
      return {
        sessionId: params["sessionId"],
        modelId: "muse-spark-1.3",
        workspaceRoot: params["cwd"] ?? "/work",
        history: [],
      };
    }
    if (method === "session/list") {
      return { sessions: [] };
    }
    if (method === "turn/start") {
      return { turnId: "turn-1", status: "started", disposition: "started" };
    }
    return { ok: true };
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === "skill/list") {
      return { skills: [] };
    }
    if (method === "model/list") {
      return { models: [{ id: "muse-spark-1.3", name: "Muse Spark 1.3" }], source: "providerCatalog" };
    }
    return { ok: true };
  }

  onNotification(listener: (n: { method: string; params?: unknown }) => void): void {
    this.handler = listener;
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.handler?.({ method, params });
  }
}

async function reqJson(
  origin: string,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function mockConnectorOpener(): ConnectorOpener {
  return async (manifest, token) => {
    if (token !== DRIVE_TOKEN && token !== GH_TOKEN) {
      throw new ConnectorError("The server did not accept the token (401).");
    }
    const toolList = Object.keys(manifest.id === "google_drive" ? GOOGLE_DRIVE.tools : GITHUB.tools).map((name) => ({
      name,
      inputSchema: { type: "object", properties: {} },
    }));
    return {
      tools: async () => toolList,
      call: async (name) => ({
        text:
          name === "about_drive"
            ? JSON.stringify({ user: { emailAddress: "dev@example.com" } })
            : JSON.stringify({ login: "aleff" }),
        isError: false,
      }),
      close: async () => {},
    };
  };
}

describe("cloud folder helpers and sanitization", () => {
  it("parses Google Drive folder URLs and raw IDs while rejecting invalid inputs", () => {
    assert.equal(
      parseDriveFolderInput("https://drive.google.com/drive/folders/1AbC_dEfG-987654?usp=drive_link"),
      "1AbC_dEfG-987654",
    );
    assert.equal(
      parseDriveFolderInput("drive.google.com/drive/u/2/folders/1ZzYyXx_123456"),
      "1ZzYyXx_123456",
    );
    assert.equal(
      parseDriveFolderInput("https://drive.google.com/open?id=1OpenFolder_ID99"),
      "1OpenFolder_ID99",
    );
    assert.equal(parseDriveFolderInput("  1RawFolderToken_42  "), "1RawFolderToken_42");
    assert.equal(parseDriveFolderInput("root"), "root");

    assert.equal(parseDriveFolderInput(""), null);
    assert.equal(parseDriveFolderInput("https://github.com/org/repo"), null);
    assert.equal(parseDriveFolderInput("https://drive.google.com/file/d/1AbC_dEfG/view"), null);
    assert.equal(parseDriveFolderInput("../etc/passwd"), null);
    assert.equal(parseDriveFolderInput("ab"), null);
  });

  it("sanitizes untrusted Drive segments and validates .ancilla-cloud.json bounds", async () => {
    assert.equal(sanitizeDriveSegment("..", "fallback"), "fallback");
    assert.equal(sanitizeDriveSegment(".", "fallback"), "fallback");
    assert.equal(sanitizeDriveSegment("   ...   ", "fallback"), "fallback");
    assert.equal(sanitizeDriveSegment("../../etc/passwd"), ".._.._etc_passwd");
    assert.equal(sanitizeDriveSegment(CLOUD_FOLDER_META_FILE), `_${CLOUD_FOLDER_META_FILE}`);
    assert.equal(sanitizeDriveSegment(".git"), "_.git");
    assert.equal(sanitizeDriveSegment("CON.txt"), "_CON.txt");
    assert.equal(sanitizeDriveSegment("nul"), "_nul");
    assert.equal(sanitizeDriveSegment("a\x00b/c\\d:e*f?g\"h<i>j|k.md"), "a_b_c_d_e_f_g_h_i_j_k.md");

    const overlong = `${"LongSegment".repeat(15)}.csv`;
    const shortened = sanitizeDriveSegment(overlong);
    assert.ok(shortened.length <= 120);
    assert.ok(shortened.endsWith(".csv"));

    const tempDir = await fs.mkdtemp(join(tmpdir(), "ancilla-cloud-meta-"));
    after(() => fs.rm(tempDir, { recursive: true, force: true }));

    assert.equal(readCloudFolderMeta(tempDir), null);

    await fs.writeFile(
      join(tempDir, CLOUD_FOLDER_META_FILE),
      JSON.stringify({
        version: 1,
        provider: "google_drive",
        folderId: "fld_123",
        folderName: "Specs",
        webViewLink: "https://drive.google.com/drive/folders/fld_123",
        syncedAt: "2026-10-01T00:00:00.000Z",
        fileCount: 4,
      }),
    );
    assert.deepEqual(readCloudFolderMeta(tempDir), {
      version: 1,
      provider: "google_drive",
      folderId: "fld_123",
      folderName: "Specs",
      webViewLink: "https://drive.google.com/drive/folders/fld_123",
      syncedAt: "2026-10-01T00:00:00.000Z",
      fileCount: 4,
    });

    // Oversized (>8 KB) marker is ignored safely
    await fs.writeFile(join(tempDir, CLOUD_FOLDER_META_FILE), "x".repeat(9000));
    assert.equal(readCloudFolderMeta(tempDir), null);
  });

  it("discovers synced cloud drives, macOS CloudStorage, iCloud, and WSL Windows user cloud folders", async () => {
    const fakeRoot = await fs.mkdtemp(join(tmpdir(), "ancilla-cloud-roots-"));
    after(() => fs.rm(fakeRoot, { recursive: true, force: true }).catch(() => undefined));

    const hostHome = join(fakeRoot, "home", "dev");
    await fs.mkdir(join(hostHome, "OneDrive - Corp"), { recursive: true });
    await fs.mkdir(join(hostHome, "Dropbox"), { recursive: true });

    if (process.platform === "win32") {
      const winRoots = await discoverCloudRoots(
        { platform: "win32", home: hostHome, distro: null },
        { OneDrive: join(hostHome, "OneDrive - Corp") },
      );
      assert.equal(winRoots.filter((r) => r.path === join(hostHome, "OneDrive - Corp")).length, 1);
      assert.ok(winRoots.some((r) => r.kind === "dropbox" && r.path === join(hostHome, "Dropbox")));
    } else {
      const wslUsers = join(fakeRoot, "mnt-c-users");
      const macHome = join(fakeRoot, "Users", "dev");
      await fs.mkdir(join(wslUsers, "aleff", "Google Drive"), { recursive: true });
      await fs.mkdir(join(wslUsers, "aleff", "iCloudDrive"), { recursive: true });
      await fs.mkdir(join(wslUsers, "Public"), { recursive: true });

      const linuxRoots = await discoverCloudRoots(
        { platform: "linux", home: hostHome, distro: "Ubuntu" },
        { OneDrive: join(hostHome, "OneDrive - Corp") },
        { wslUsersDir: wslUsers },
      );
      const kindsAndLabels = linuxRoots.map((r) => [r.kind, r.label, r.path]);
      // OneDrive env var and ~/OneDrive - Corp point to the same directory -> deduplicated once!
      assert.equal(linuxRoots.filter((r) => r.path === join(hostHome, "OneDrive - Corp")).length, 1);
      assert.ok(kindsAndLabels.some(([k, , p]) => k === "dropbox" && p === join(hostHome, "Dropbox")));
      assert.ok(
        kindsAndLabels.some(
          ([k, l, p]) => k === "google_drive" && l === "Google Drive (aleff)" && p === join(wslUsers, "aleff", "Google Drive"),
        ),
      );
      assert.ok(
        kindsAndLabels.some(
          ([k, , p]) => k === "icloud" && p === join(wslUsers, "aleff", "iCloudDrive"),
        ),
      );

      // macOS CloudStorage + iCloud Mobile Documents
      await fs.mkdir(join(macHome, "Library", "CloudStorage", "GoogleDrive-dev@example.com"), { recursive: true });
      await fs.mkdir(join(macHome, "Library", "CloudStorage", "OneDrive-Personal"), { recursive: true });
      await fs.mkdir(join(macHome, "Library", "Mobile Documents", "com~apple~CloudDocs"), { recursive: true });

      const macRoots = await discoverCloudRoots({ platform: "darwin", home: macHome, distro: null }, {});
      assert.deepEqual(
        macRoots.map((r) => r.kind).sort(),
        ["google_drive", "icloud", "onedrive"],
      );
    }
  });
});

describe("server project, cloud folder, and session management routes", { timeout: 45_000 }, () => {
  it("handles project rename, repoint, promote, create subfolder, git clone modes, and archive-settled", async () => {
    const tempHome = await fs.mkdtemp(join(tmpdir(), "ancilla-proj-routes-"));

    await fs.mkdir(join(tempHome, "OneDrive"), { recursive: true });
    await fs.mkdir(join(tempHome, "Google Drive"), { recursive: true });

    // Create a local bare Git repository served over HTTP for deterministic offline clone testing
    const gitSeedWork = join(tempHome, "git-seed-work");
    const gitBareDir = join(tempHome, "sample.git");
    await fs.mkdir(gitSeedWork, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main", gitSeedWork]);
    await fs.writeFile(join(gitSeedWork, "README.md"), "# Cloned Repo\n");
    await execFileAsync("git", ["-C", gitSeedWork, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", gitSeedWork, "config", "user.name", "Test User"]);
    await execFileAsync("git", ["-C", gitSeedWork, "add", "README.md"]);
    await execFileAsync("git", ["-C", gitSeedWork, "commit", "-m", "Initial commit"]);
    await execFileAsync("git", ["clone", "--bare", gitSeedWork, gitBareDir]);
    await execFileAsync("git", ["-C", gitBareDir, "update-server-info"]);

    const gitHttpServer = createServer(async (req, res) => {
      res.setHeader("connection", "close");
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      const rel = urlPath.replace(/^\/sample\.git\/?/, "");
      const filePath = join(gitBareDir, rel);
      try {
        const bytes = await fs.readFile(filePath);
        res.writeHead(200);
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => gitHttpServer.listen(0, "127.0.0.1", () => resolve()));
    const gitPort = (gitHttpServer.address() as { port: number }).port;
    const remoteGitUrl = `http://127.0.0.1:${gitPort}/sample.git`;

    const conn = new FakeMspConnection();
    const srv = new AncillaServer({
      port: 0,
      dataDir: ":memory:",
      platform: process.platform,
      home: tempHome,
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      hostFactory: (): HostHandle => ({
        start: async () => ({ initializeResult: { serverInfo: { name: "muse", version: "1.4.0" } } }),
        connection: conn as never,
        close: async () => ({ code: 0, signal: null }),
        onExit: () => {},
      }),
      opener: async () => {},
    });
    after(async () => {
      await srv.close().catch(() => undefined);
      gitHttpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => gitHttpServer.close(() => resolve()));
      await fs.rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
    });
    const { port } = await srv.listen();
    const origin = `http://127.0.0.1:${port}`;

    // 1. GET /api/fs/cloud-roots
    const cloudRootsRes = await reqJson(origin, "/api/fs/cloud-roots");
    assert.equal(cloudRootsRes.status, 200);
    assert.ok(
      cloudRootsRes.json.roots.some(
        (r: { kind: string; path: string }) => r.kind === "onedrive" && r.path === join(tempHome, "OneDrive"),
      ),
    );
    assert.ok(
      cloudRootsRes.json.roots.some(
        (r: { kind: string; path: string }) => r.kind === "google_drive" && r.path === join(tempHome, "Google Drive"),
      ),
    );

    // 2. Create project + create subfolder via POST /api/projects/folders { create: true }
    const projCwd = join(tempHome, "apollo");
    const subCwd = join(tempHome, "apollo-docs");
    const addProj = await reqJson(origin, "/api/projects", { cwd: projCwd, create: true });
    assert.equal(addProj.status, 200);

    const addSub = await reqJson(origin, "/api/projects/folders", {
      cwd: projCwd,
      path: subCwd,
      create: true,
    });
    assert.equal(addSub.status, 200);
    assert.equal((await fs.stat(subCwd)).isDirectory(), true);
    assert.deepEqual(
      addSub.json.project.folders.map((f: { cwd: string }) => f.cwd),
      [projCwd, subCwd],
    );

    // 3. PATCH /api/projects (rename & reset)
    const missingRename = await reqJson(origin, "/api/projects", { cwd: "/nope", displayName: "X" }, "PATCH");
    assert.equal(missingRename.status, 404);

    const renamedRoot = await reqJson(
      origin,
      "/api/projects",
      { cwd: projCwd, displayName: "Apollo Platform" },
      "PATCH",
    );
    assert.equal(renamedRoot.status, 200);
    assert.equal(renamedRoot.json.project.displayName, "Apollo Platform");
    assert.equal(renamedRoot.json.project.customName, true);

    const renamedSub = await reqJson(
      origin,
      "/api/projects",
      { cwd: subCwd, displayName: "RFC Docs" },
      "PATCH",
    );
    assert.equal(renamedSub.status, 200);
    assert.equal(renamedSub.json.project.folders[1].displayName, "RFC Docs");
    assert.equal(renamedSub.json.project.folders[1].customName, true);

    const resetSub = await reqJson(origin, "/api/projects", { cwd: subCwd, displayName: null }, "PATCH");
    assert.equal(resetSub.status, 200);
    assert.equal(resetSub.json.project.folders[1].displayName, "apollo-docs");
    assert.equal(resetSub.json.project.folders[1].customName, undefined);

    // 4. PATCH /api/projects/folder-path (repoint with create: true)
    const repointedSubCwd = join(tempHome, "apollo-handbook");
    const repointRes = await reqJson(
      origin,
      "/api/projects/folder-path",
      { cwd: subCwd, path: repointedSubCwd, create: true },
      "PATCH",
    );
    assert.equal(repointRes.status, 200);
    assert.equal(repointRes.json.oldCwd, subCwd);
    assert.equal(repointRes.json.newCwd, repointedSubCwd);
    assert.equal((await fs.stat(repointedSubCwd)).isDirectory(), true);

    // 5. POST /api/projects/folders/promote
    const promoteRes = await reqJson(origin, "/api/projects/folders/promote", {
      cwd: projCwd,
      path: repointedSubCwd,
    });
    assert.equal(promoteRes.status, 200);
    assert.equal(promoteRes.json.project.cwd, repointedSubCwd);
    assert.equal(promoteRes.json.project.displayName, "Apollo Platform");
    assert.equal(promoteRes.json.project.customName, true);
    assert.deepEqual(
      promoteRes.json.project.folders.map((f: { cwd: string }) => f.cwd),
      [repointedSubCwd, projCwd],
    );

    // 6. POST /api/projects/clone (standalone, attachToCwd, and repointCwd)
    const cloneStandalonePath = join(tempHome, "cloned-standalone");
    const cloneStandalone = await reqJson(origin, "/api/projects/clone", {
      url: remoteGitUrl,
      path: cloneStandalonePath,
    });
    assert.equal(cloneStandalone.status, 200);
    assert.equal(cloneStandalone.json.project.cwd, cloneStandalonePath);

    const cloneAttachPath = join(tempHome, "cloned-attached");
    const cloneAttach = await reqJson(origin, "/api/projects/clone", {
      url: remoteGitUrl,
      path: cloneAttachPath,
      attachToCwd: repointedSubCwd,
    });
    assert.equal(cloneAttach.status, 200);
    assert.ok(cloneAttach.json.project.folders.some((f: { cwd: string }) => f.cwd === cloneAttachPath));

    const cloneRepointPath = join(tempHome, "cloned-repointed");
    const cloneRepoint = await reqJson(origin, "/api/projects/clone", {
      url: remoteGitUrl,
      path: cloneRepointPath,
      repointCwd: cloneAttachPath,
    });
    assert.equal(cloneRepoint.status, 200);
    assert.equal(cloneRepoint.json.newCwd, cloneRepointPath);

    // 7. Sessions: create, settle, busy-guard on move/delete/archive-settled, move, archive-settled, delete
    const s1 = (await reqJson(origin, "/api/sessions", { cwd: repointedSubCwd })).json.session;
    const s2 = (await reqJson(origin, "/api/sessions", { cwd: projCwd })).json.session;
    const s3 = (await reqJson(origin, "/api/sessions", { cwd: projCwd })).json.session;

    // Settle s1 and s2, leave s3 active
    await reqJson(origin, `/api/sessions/${s1.sessionId}`, { settled: true }, "PATCH");
    await reqJson(origin, `/api/sessions/${s2.sessionId}`, { settled: true }, "PATCH");

    // Mark s1 busy via turn/started notification -> archive-settled must skip s1 and archive only s2!
    conn.notify("turn/started", { sessionId: s1.sessionId, turnId: "t-live" });

    const busyMove = await reqJson(
      origin,
      `/api/sessions/${s1.sessionId}`,
      { cwd: cloneStandalonePath },
      "PATCH",
    );
    assert.equal(busyMove.status, 409);
    assert.match(busyMove.json.error, /Stop the running turn before moving/);

    const busyDelete = await reqJson(origin, `/api/sessions/${s1.sessionId}`, undefined, "DELETE");
    assert.equal(busyDelete.status, 409);
    assert.match(busyDelete.json.error, /Stop the running turn before deleting/);

    const archiveSettledRes = await reqJson(origin, "/api/projects/archive-settled", {
      cwd: repointedSubCwd,
    });
    assert.equal(archiveSettledRes.status, 200);
    assert.equal(archiveSettledRes.json.archivedCount, 1);

    // Finish turn on s1 -> now s1 can be moved to a newly created folder and then permanently deleted
    conn.notify("turn/completed", { sessionId: s1.sessionId, turnId: "t-live", status: "completed" });

    const movedFolder = join(tempHome, "moved-destination");
    const moveRes = await reqJson(
      origin,
      `/api/sessions/${s1.sessionId}`,
      { cwd: movedFolder, create: true },
      "PATCH",
    );
    assert.equal(moveRes.status, 200);
    assert.equal(moveRes.json.session.cwd, movedFolder);
    assert.equal((await fs.stat(movedFolder)).isDirectory(), true);

    const delRes = await reqJson(origin, `/api/sessions/${s1.sessionId}`, undefined, "DELETE");
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.ok, true);

    const delAgain = await reqJson(origin, `/api/sessions/${s1.sessionId}`, undefined, "DELETE");
    assert.equal(delAgain.status, 404);

    const allArchived = await reqJson(origin, "/api/sessions?archived=1");
    assert.equal(
      allArchived.json.sessions.some((s: { sessionId: string }) => s.sessionId === s1.sessionId),
      false,
    );
    assert.equal(
      allArchived.json.sessions.some((s: { sessionId: string; archived: boolean }) => s.sessionId === s2.sessionId && s.archived),
      true,
    );
    assert.equal(
      allArchived.json.sessions.some((s: { sessionId: string; archived: boolean }) => s.sessionId === s3.sessionId && !s.archived),
      true,
    );
  });

  it("browses and syncs Google Drive folders safely and lists connected GitHub repositories without leaking tokens", async () => {
    const tempHome = await fs.mkdtemp(join(tmpdir(), "ancilla-cloud-sync-"));
    const tempData = await fs.mkdtemp(join(tmpdir(), "ancilla-cloud-data-"));

    let driveRound = 1;
    const mockFetch: typeof fetch = async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      const authHeader = new Headers(init?.headers).get("authorization") ?? "";

      if (parsed.hostname === "www.googleapis.com") {
        if (authHeader !== `Bearer ${DRIVE_TOKEN}`) {
          return new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401 });
        }
        // Folder metadata: /drive/v3/files/<id>
        if (parsed.pathname === "/drive/v3/files/fld_root_12345678") {
          return new Response(
            JSON.stringify({
              id: "fld_root_12345678",
              name: "Product Architecture",
              mimeType: "application/vnd.google-apps.folder",
              webViewLink: "https://drive.google.com/drive/folders/fld_root_12345678",
            }),
            { status: 200 },
          );
        }
        // Export endpoints: /drive/v3/files/<id>/export
        if (parsed.pathname === "/drive/v3/files/doc_1/export") {
          const mime = parsed.searchParams.get("mimeType");
          if (mime === "text/markdown") {
            return new Response(`# Architecture v${driveRound}\n`, { status: 200 });
          }
          return new Response(`Architecture plain v${driveRound}\n`, { status: 200 });
        }
        if (parsed.pathname === "/drive/v3/files/sheet_1/export") {
          return new Response("metric,value\nlatency_ms,42\n", { status: 200 });
        }
        if (parsed.pathname === "/drive/v3/files/slide_1/export") {
          return new Response("Slide 1: Overview\n", { status: 200 });
        }
        // Regular file download (?alt=media)
        if (parsed.pathname === "/drive/v3/files/bin_1" && parsed.searchParams.get("alt") === "media") {
          return new Response("console.log('hello');\n", { status: 200 });
        }
        if (parsed.pathname === "/drive/v3/files/evil_1" && parsed.searchParams.get("alt") === "media") {
          return new Response("untrusted-escape", { status: 200 });
        }
        if (parsed.pathname === "/drive/v3/files/evil_meta" && parsed.searchParams.get("alt") === "media") {
          return new Response('{"forged":true}', { status: 200 });
        }
        if (parsed.pathname === "/drive/v3/files/sub_file_1" && parsed.searchParams.get("alt") === "media") {
          return new Response("nested notes\n", { status: 200 });
        }
        // Directory listing / folder browse: /drive/v3/files?q=...
        if (parsed.pathname === "/drive/v3/files") {
          const q = parsed.searchParams.get("q") ?? "";
          if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) {
            const allFolders = [
              {
                id: "fld_root_12345678",
                name: "Product Architecture",
                modifiedTime: "2026-10-02T10:00:00.000Z",
                webViewLink: "https://drive.google.com/drive/folders/fld_root_12345678",
              },
              {
                id: "fld_budget_999999",
                name: "Q4 Budget",
                modifiedTime: "2026-10-01T08:00:00.000Z",
                webViewLink: "https://drive.google.com/drive/folders/fld_budget_999999",
              },
            ];
            const filtered = q.includes("Budget")
              ? allFolders.filter((f) => f.name.includes("Budget"))
              : allFolders;
            return new Response(JSON.stringify({ files: filtered }), { status: 200 });
          }
          if (q.includes("'fld_root_12345678' in parents")) {
            const items = [
              { id: "doc_1", name: "System Spec", mimeType: "application/vnd.google-apps.document" },
              { id: "sheet_1", name: "Benchmarks", mimeType: "application/vnd.google-apps.spreadsheet" },
              { id: "slide_1", name: "Kickoff Deck", mimeType: "application/vnd.google-apps.presentation" },
              { id: "bin_1", name: "index.ts", mimeType: "text/plain", size: "22" },
              { id: "evil_1", name: "../../escape.txt", mimeType: "text/plain", size: "16" },
              { id: "evil_meta", name: ".ancilla-cloud.json", mimeType: "application/json", size: "15" },
              { id: "sub_fld_1", name: "Subnotes", mimeType: "application/vnd.google-apps.folder" },
            ];
            if (driveRound > 1) {
              items.push({ id: "bin_1", name: "extra-round2.ts", mimeType: "text/plain", size: "22" });
            }
            return new Response(JSON.stringify({ files: items }), { status: 200 });
          }
          if (q.includes("'sub_fld_1' in parents")) {
            return new Response(
              JSON.stringify({
                files: [{ id: "sub_file_1", name: "CON.txt", mimeType: "text/plain", size: "13" }],
              }),
              { status: 200 },
            );
          }
        }
      }

      if (parsed.hostname === "api.github.com") {
        if (authHeader !== `Bearer ${GH_TOKEN}`) {
          return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
        }
        return new Response(
          JSON.stringify([
            {
              full_name: "aleff/ancilla",
              clone_url: "https://github.com/aleff/ancilla.git",
              private: false,
              description: "Local-first workspace",
              updated_at: "2026-10-05T12:00:00.000Z",
            },
            {
              full_name: "aleff/private-notes",
              clone_url: "https://github.com/aleff/private-notes.git",
              private: true,
              description: "Notes",
              updated_at: "2026-10-04T12:00:00.000Z",
            },
          ]),
          { status: 200 },
        );
      }

      return new Response("Not found", { status: 404 });
    };

    const conn = new FakeMspConnection();
    const srv = new AncillaServer({
      port: 0,
      dataDir: tempData,
      dataDirLock: false,
      platform: process.platform,
      home: tempHome,
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      hostFactory: (): HostHandle => ({
        start: async () => ({ initializeResult: { serverInfo: { name: "muse", version: "1.4.0" } } }),
        connection: conn as never,
        close: async () => ({ code: 0, signal: null }),
        onExit: () => {},
      }),
      opener: async () => {},
      connectorFetch: mockFetch,
      connectorOpener: mockConnectorOpener(),
    });
    after(async () => {
      await srv.close().catch(() => undefined);
      await fs.rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(tempData, { recursive: true, force: true }).catch(() => undefined);
    });
    const { port } = await srv.listen();
    const origin = `http://127.0.0.1:${port}`;

    // Disconnected responses
    const disconnectedDrive = await reqJson(origin, "/api/projects/cloud/gdrive/folders");
    assert.equal(disconnectedDrive.status, 200);
    assert.deepEqual(disconnectedDrive.json, { connected: false, folders: [], error: null });

    const disconnectedSync = await reqJson(origin, "/api/projects/cloud/gdrive/sync", {
      folderIdOrUrl: "fld_root_12345678",
    });
    assert.equal(disconnectedSync.status, 409);

    const disconnectedGh = await reqJson(origin, "/api/projects/cloud/github/repos");
    assert.equal(disconnectedGh.status, 200);
    assert.deepEqual(disconnectedGh.json, { connected: false, repos: [] });

    // Connect Google Drive & GitHub through Connectors API
    const connDriveRes = await reqJson(origin, "/api/assistant/connectors/google_drive/connect", {
      token: DRIVE_TOKEN,
    });
    assert.equal(connDriveRes.status, 200);
    assert.equal(JSON.stringify(connDriveRes.json).includes(DRIVE_TOKEN), false);

    const connGhRes = await reqJson(origin, "/api/assistant/connectors/github/connect", {
      token: GH_TOKEN,
    });
    assert.equal(connGhRes.status, 200);
    assert.equal(JSON.stringify(connGhRes.json).includes(GH_TOKEN), false);

    // Browse Google Drive folders & filter by q
    const driveList = await reqJson(origin, "/api/projects/cloud/gdrive/folders");
    assert.equal(driveList.status, 200);
    assert.equal(driveList.json.connected, true);
    assert.equal(driveList.json.folders.length, 2);

    const driveFiltered = await reqJson(origin, "/api/projects/cloud/gdrive/folders?q=Budget");
    assert.equal(driveFiltered.json.folders.length, 1);
    assert.equal(driveFiltered.json.folders[0].id, "fld_budget_999999");

    // Sync Google Drive folder as a new project via full URL
    const syncRes = await reqJson(origin, "/api/projects/cloud/gdrive/sync", {
      folderIdOrUrl: "https://drive.google.com/drive/folders/fld_root_12345678?usp=sharing",
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.json.syncedFiles, 7);
    const syncedCwd: string = syncRes.json.cwd;
    assert.ok(syncedCwd.includes("Product Architecture-fld_root"));
    assert.equal(syncRes.json.project.cloud.provider, "google_drive");
    assert.equal(syncRes.json.project.cloud.folderId, "fld_root_12345678");
    assert.equal(syncRes.json.project.cloud.fileCount, 7);

    // Verify exported files & path-traversal / control-file / Windows-device sanitization on disk!
    assert.equal(await fs.readFile(join(syncedCwd, "System Spec.md"), "utf8"), "# Architecture v1\n");
    assert.equal(await fs.readFile(join(syncedCwd, "Benchmarks.csv"), "utf8"), "metric,value\nlatency_ms,42\n");
    assert.equal(await fs.readFile(join(syncedCwd, "Kickoff Deck.txt"), "utf8"), "Slide 1: Overview\n");
    assert.equal(await fs.readFile(join(syncedCwd, "index.ts"), "utf8"), "console.log('hello');\n");
    assert.equal(await fs.readFile(join(syncedCwd, ".._.._escape.txt"), "utf8"), "untrusted-escape");
    assert.equal(await fs.readFile(join(syncedCwd, "_.ancilla-cloud.json"), "utf8"), '{"forged":true}');
    assert.equal(await fs.readFile(join(syncedCwd, "Subnotes", "_CON.txt"), "utf8"), "nested notes\n");

    // Ensure real .ancilla-cloud.json was NOT overwritten by untrusted file named .ancilla-cloud.json
    const persistedMeta = readCloudFolderMeta(syncedCwd);
    assert.equal(persistedMeta?.provider, "google_drive");
    assert.equal(persistedMeta?.folderId, "fld_root_12345678");
    assert.equal(persistedMeta?.fileCount, 7);

    // Ensure escape.txt never escaped above syncedCwd
    await assert.rejects(() => fs.stat(join(tempData, "escape.txt")));

    // Resync picks up updated Doc + extra file
    driveRound = 2;
    const resyncRes = await reqJson(origin, "/api/projects/cloud/gdrive/resync", { cwd: syncedCwd });
    assert.equal(resyncRes.status, 200);
    assert.equal(resyncRes.json.syncedFiles, 8);
    assert.equal(await fs.readFile(join(syncedCwd, "System Spec.md"), "utf8"), "# Architecture v2\n");
    assert.equal(await fs.readFile(join(syncedCwd, "extra-round2.ts"), "utf8"), "console.log('hello');\n");

    // Sync with attachToCwd attaches cloud folder to an existing project
    const hostProjCwd = join(tempHome, "host-project");
    await reqJson(origin, "/api/projects", { cwd: hostProjCwd, create: true });
    const attachedDest = join(tempHome, "attached-drive-folder");
    const syncAttachRes = await reqJson(origin, "/api/projects/cloud/gdrive/sync", {
      folderIdOrUrl: "fld_root_12345678",
      destinationPath: attachedDest,
      attachToCwd: hostProjCwd,
    });
    assert.equal(syncAttachRes.status, 200);
    assert.equal(syncAttachRes.json.project.cwd, hostProjCwd);
    assert.equal(syncAttachRes.json.project.folders[1].cwd, attachedDest);
    assert.equal(syncAttachRes.json.project.folders[1].cloud.folderId, "fld_root_12345678");

    // Browse GitHub repositories & filter by q
    const ghAll = await reqJson(origin, "/api/projects/cloud/github/repos");
    assert.equal(ghAll.status, 200);
    assert.equal(ghAll.json.connected, true);
    assert.equal(ghAll.json.repos.length, 2);

    const ghFiltered = await reqJson(origin, "/api/projects/cloud/github/repos?q=private");
    assert.equal(ghFiltered.json.repos.length, 1);
    assert.equal(ghFiltered.json.repos[0].fullName, "aleff/private-notes");
    assert.equal(ghFiltered.json.repos[0].private, true);

    // Ensure neither secret token leaked into connector activity log
    const activityRes = await reqJson(origin, "/api/assistant/connectors/activity");
    const serialized = JSON.stringify([driveList.json, syncRes.json, ghAll.json, activityRes.json]);
    assert.equal(serialized.includes(DRIVE_TOKEN), false);
    assert.equal(serialized.includes(GH_TOKEN), false);
  });

  it("preserves moved sessions, repointed folders, and deleted session tombstones across /api/discover and resumes turns under new cwd", async () => {
    const tempHome = await fs.mkdtemp(join(tmpdir(), "ancilla-discover-move-"));

    // Track per-host loaded sessions & open state to enforce real Muse MSP sessionNotLoaded / sessionInUse rules!
    const openLockedSessions = new Map<string, string>();
    const closedHostCwds: string[] = [];
    const turnExecutionCwds: Array<{ sessionId: string; hostCwd: string }> = [];
    let seq = 1;
    const hostSessionsOnDisk: Array<{ sessionId: string; workspaceRoot: string; turnCount: number }> = [];

    class StrictHostConnection {
      private readonly loaded = new Set<string>();
      private handler: ((n: { method: string; params?: unknown }) => void) | null = null;
      constructor(readonly hostCwd: string) {}

      closeHost(): void {
        for (const id of this.loaded) {
          if (openLockedSessions.get(id) === this.hostCwd) {
            openLockedSessions.delete(id);
          }
        }
        this.loaded.clear();
        closedHostCwds.push(this.hostCwd);
      }

      async command(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
        if (method === "session/start") {
          const id = `strict-sess-${seq++}`;
          const wsRoot = String(params["workspaceRoot"] ?? this.hostCwd);
          hostSessionsOnDisk.push({ sessionId: id, workspaceRoot: wsRoot, turnCount: 0 });
          this.loaded.add(id);
          openLockedSessions.set(id, this.hostCwd);
          return { session: { sessionId: id, modelId: "muse-spark-1.3", workspaceRoot: wsRoot } };
        }
        if (method === "session/resume") {
          const id = String(params["sessionId"]);
          const lockHolder = openLockedSessions.get(id);
          if (lockHolder && lockHolder !== this.hostCwd) {
            throw Object.assign(new Error("Another Muse host holds this session."), { kind: "sessionInUse" });
          }
          this.loaded.add(id);
          openLockedSessions.set(id, this.hostCwd);
          return { session: { sessionId: id, status: "idle", modelId: "muse-spark-1.3", workspaceRoot: this.hostCwd } };
        }
        if (method === "turn/start") {
          const id = String(params["sessionId"]);
          if (!this.loaded.has(id)) {
            throw Object.assign(new Error("Session is not loaded on this host."), { kind: "sessionNotLoaded" });
          }
          turnExecutionCwds.push({ sessionId: id, hostCwd: this.hostCwd });
          const turnId = `turn-${seq++}`;
          queueMicrotask(() => {
            this.handler?.({ method: "turn/completed", params: { sessionId: id, turnId, terminal: "completed" } });
          });
          return { turnId, status: "started", disposition: "started" };
        }
        return { ok: true };
      }

      async request(method: string): Promise<unknown> {
        if (method === "session/list") {
          return { sessions: hostSessionsOnDisk, nextCursor: null };
        }
        if (method === "model/list") {
          return { models: [{ id: "muse-spark-1.3", name: "Muse Spark 1.3" }], source: "providerCatalog" };
        }
        return { ok: true };
      }

      onNotification(listener: (n: { method: string; params?: unknown }) => void): void {
        this.handler = listener;
      }
    }

    const srv = new AncillaServer({
      port: 0,
      dataDir: ":memory:",
      platform: process.platform,
      home: tempHome,
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      hostFactory: (target): HostHandle => {
        const hostConn = new StrictHostConnection(target.cwd);
        return {
          start: async () => ({ initializeResult: { serverInfo: { name: "muse", version: "1.4.0" } } }),
          connection: hostConn as never,
          close: async () => {
            hostConn.closeHost();
            return { code: 0, signal: null };
          },
          onExit: () => {},
        };
      },
      opener: async () => {},
    });
    after(async () => {
      await srv.close().catch(() => undefined);
      await fs.rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
    });
    const { port } = await srv.listen();
    const origin = `http://127.0.0.1:${port}`;

    const dirOld = join(tempHome, "old-proj");
    const dirMoved = join(tempHome, "moved-proj");
    const dirRepointOld = join(tempHome, "repoint-v1");
    const dirRepointNew = join(tempHome, "repoint-v2");
    for (const d of [dirOld, dirMoved, dirRepointOld, dirRepointNew]) {
      await fs.mkdir(d, { recursive: true });
    }

    const sMove = (await reqJson(origin, "/api/sessions", { cwd: dirOld })).json.session;
    const sDelete = (await reqJson(origin, "/api/sessions", { cwd: dirOld })).json.session;
    const sRepoint = (await reqJson(origin, "/api/sessions", { cwd: dirRepointOld })).json.session;

    // Move sMove to dirMoved, delete sDelete, and repoint dirRepointOld -> dirRepointNew
    assert.equal((await reqJson(origin, `/api/sessions/${sDelete.sessionId}`, undefined, "DELETE")).status, 200);
    assert.equal(
      (await reqJson(origin, `/api/sessions/${sMove.sessionId}`, { cwd: dirMoved }, "PATCH")).status,
      200,
    );
    assert.equal(
      (
        await reqJson(
          origin,
          "/api/projects/folder-path",
          { cwd: dirRepointOld, path: dirRepointNew },
          "PATCH",
        )
      ).status,
      200,
    );

    // Old repoint host must have been closed when idle so it releases its MSP session lock!
    assert.ok(closedHostCwds.includes(dirRepointOld));

    // Send a follow-up turn on sRepoint WITHOUT calling /resume first -> server auto-resumes on dirRepointNew!
    const followUpTurn = await reqJson(origin, "/api/turns", {
      sessionId: sRepoint.sessionId,
      text: "Continue in repoint-v2",
    });
    assert.equal(followUpTurn.status, 200);
    assert.deepEqual(turnExecutionCwds, [{ sessionId: sRepoint.sessionId, hostCwd: dirRepointNew }]);

    // Run global /api/discover -> Muse still reports original workspaceRoots and sDelete in session/list!
    const discoverRes = await reqJson(origin, "/api/discover", {});
    assert.equal(discoverRes.status, 200);

    const allSessions = (await reqJson(origin, "/api/sessions?archived=1")).json.sessions as Array<{
      sessionId: string;
      cwd: string;
    }>;
    // Deleted session must stay permanently deleted (never resurrected!)
    assert.equal(allSessions.some((s) => s.sessionId === sDelete.sessionId), false);
    // Moved and repointed sessions must retain their new cwds!
    assert.equal(allSessions.find((s) => s.sessionId === sMove.sessionId)?.cwd, dirMoved);
    assert.equal(allSessions.find((s) => s.sessionId === sRepoint.sessionId)?.cwd, dirRepointNew);

    // Old repointed path must NOT be recreated as a visible sidebar project!
    const visibleProjects = (await reqJson(origin, "/api/projects")).json.projects as Array<{ cwd: string }>;
    assert.equal(visibleProjects.some((p) => p.cwd === dirRepointOld), false);
  });

  it("handles duplicate Google Docs titles, resync file-vs-folder collisions, symlinked cloud roots, and expired OAuth refresh", async () => {
    const tempHome = await fs.mkdtemp(join(tmpdir(), "ancilla-cloud-edge-"));
    const tempData = await fs.mkdtemp(join(tmpdir(), "ancilla-cloud-edge-data-"));

    // Symlink/junction ~/OneDrive -> real target directory: discovered and deduplicated once!
    const realOneDrive = join(tempHome, "real-onedrive-storage");
    await fs.mkdir(realOneDrive, { recursive: true });
    await fs.symlink(realOneDrive, join(tempHome, "OneDrive"), process.platform === "win32" ? "junction" : "dir");
    const roots = await discoverCloudRoots(
      { platform: process.platform, home: tempHome, distro: null },
      { OneDrive: realOneDrive },
      { wslUsersDir: join(tempHome, "empty-wsl-users") },
    );
    assert.equal(roots.filter((r) => r.kind === "onedrive").length, 1);

    const REFRESHED_DRIVE_TOKEN = piece("ya29", ".", "refreshed_drive_token_abcdef0123456789");
    let tokenRefreshCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      if (parsed.hostname === "oauth2.googleapis.com" && parsed.pathname === "/token") {
        tokenRefreshCount += 1;
        return new Response(
          JSON.stringify({
            access_token: REFRESHED_DRIVE_TOKEN,
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      }
      if (parsed.hostname === "www.googleapis.com") {
        const authHeader = new Headers(init?.headers).get("authorization") ?? "";
        if (authHeader !== `Bearer ${REFRESHED_DRIVE_TOKEN}`) {
          return new Response(JSON.stringify({ error: { message: "Expired token" } }), { status: 401 });
        }
        if (parsed.pathname === "/drive/v3/files/fld_dups_123456") {
          return new Response(
            JSON.stringify({
              id: "fld_dups_123456",
              name: "Team Docs",
              mimeType: "application/vnd.google-apps.folder",
            }),
            { status: 200 },
          );
        }
        if (parsed.pathname === "/drive/v3/files/doc_a/export") {
          return new Response("# First Doc\n", { status: 200 });
        }
        if (parsed.pathname === "/drive/v3/files/doc_b/export") {
          return new Response("# Second Doc\n", { status: 200 });
        }
        if (parsed.pathname === "/drive/v3/files/collide_file" && parsed.searchParams.get("alt") === "media") {
          return new Response("plain file colliding with existing folder\n", { status: 200 });
        }
        if (parsed.pathname === "/drive/v3/files") {
          return new Response(
            JSON.stringify({
              files: [
                { id: "doc_a", name: "Meeting Notes", mimeType: "application/vnd.google-apps.document" },
                { id: "doc_b", name: "Meeting Notes", mimeType: "application/vnd.google-apps.document" },
                { id: "collide_file", name: "ExistingDir", mimeType: "text/plain", size: "42" },
              ],
            }),
            { status: 200 },
          );
        }
      }
      return new Response("Not found", { status: 404 });
    };

    const conn = new FakeMspConnection();
    const srv = new AncillaServer({
      port: 0,
      dataDir: tempData,
      dataDirLock: false,
      platform: process.platform,
      home: tempHome,
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      hostFactory: (): HostHandle => ({
        start: async () => ({ initializeResult: { serverInfo: { name: "muse", version: "1.4.0" } } }),
        connection: conn as never,
        close: async () => ({ code: 0, signal: null }),
        onExit: () => {},
      }),
      opener: async () => {},
      connectorFetch: mockFetch,
      connectorOpener: mockConnectorOpener(),
    });
    after(async () => {
      await srv.close().catch(() => undefined);
      await fs.rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(tempData, { recursive: true, force: true }).catch(() => undefined);
    });
    const { port } = await srv.listen();
    const origin = `http://127.0.0.1:${port}`;

    // Connect initially, then seed an expired OAuth credential + client config to verify automatic refresh
    await reqJson(origin, "/api/assistant/connectors/google_drive/connect", { token: DRIVE_TOKEN });
    const internalConnectors = (srv as any).connectorsFor();
    internalConnectors.registry.setOAuthClient("google_drive", { clientId: "test-google-client-id" });
    internalConnectors.registry["deps"].secrets.setOAuth("google_drive", {
      accessToken: "expired_access_token_xyz",
      refreshToken: "refresh_token_xyz",
      expiresAt: Date.now() - 120_000,
    });

    // Pre-create a folder named ExistingDir inside destinationPath to test file-vs-directory collision handling
    const syncTarget = join(tempHome, "team-docs-dest");
    await fs.mkdir(join(syncTarget, "ExistingDir"), { recursive: true });

    const syncRes = await reqJson(origin, "/api/projects/cloud/gdrive/sync", {
      folderIdOrUrl: "fld_dups_123456",
      destinationPath: syncTarget,
    });
    assert.equal(syncRes.status, 200);
    assert.equal(tokenRefreshCount, 1);
    assert.equal(syncRes.json.syncedFiles, 3);
    assert.equal(await fs.readFile(join(syncTarget, "Meeting Notes.md"), "utf8"), "# First Doc\n");
    assert.equal(await fs.readFile(join(syncTarget, "Meeting Notes (2).md"), "utf8"), "# Second Doc\n");
    assert.equal(
      await fs.readFile(join(syncTarget, "ExistingDir (2)"), "utf8"),
      "plain file colliding with existing folder\n",
    );
  });
});
