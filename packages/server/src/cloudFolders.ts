import { existsSync, readFileSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import nodePath from "node:path";
import { AuditLog, maskArgs } from "./connectors/audit.js";
import { ConnectorError, explainError } from "./connectors/connection.js";
import type { ConnectorRegistry } from "./connectors/registry.js";

export const CLOUD_FOLDER_META_FILE = ".ancilla-cloud.json";

const MAX_CLOUD_META_BYTES = 8 * 1024;
const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const GITHUB_API_BASE = "https://api.github.com";
const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_DOC_MIME = "application/vnd.google-apps.document";
const DRIVE_SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const DRIVE_SLIDE_MIME = "application/vnd.google-apps.presentation";

export const MAX_DRIVE_SYNC_DEPTH = 5;
export const MAX_DRIVE_SYNC_FILES = 200;
export const MAX_DRIVE_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_DRIVE_TOTAL_BYTES = 100 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 45_000;

const WINDOWS_RESERVED_SEGMENT = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export interface CloudFolderMeta {
  version: 1;
  provider: "google_drive";
  folderId: string;
  folderName: string;
  webViewLink: string | null;
  syncedAt: string;
  fileCount: number;
}

export interface GoogleDriveFolderEntry {
  id: string;
  name: string;
  modifiedTime: string | null;
  webViewLink: string | null;
}

export interface GoogleDriveFolderListResult {
  connected: boolean;
  folders: GoogleDriveFolderEntry[];
  error: string | null;
}

export interface GitHubRepoEntry {
  fullName: string;
  cloneUrl: string;
  private: boolean;
  description: string | null;
  updatedAt: string | null;
}

export interface GitHubRepoListResult {
  connected: boolean;
  repos: GitHubRepoEntry[];
  error?: string | null;
}

export class CloudFolderError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CloudFolderError";
    Object.setPrototypeOf(this, CloudFolderError.prototype);
  }
}

/**
 * Reads `.ancilla-cloud.json` synchronously from a local folder when present and bounded under 8 KB.
 */
export function readCloudFolderMeta(localDir: string): CloudFolderMeta | null {
  if (!localDir) return null;
  const metaPath = nodePath.join(localDir, CLOUD_FOLDER_META_FILE);
  try {
    if (!existsSync(metaPath)) return null;
    const st = statSync(metaPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CLOUD_META_BYTES) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed["version"] !== 1 ||
      parsed["provider"] !== "google_drive" ||
      typeof parsed["folderId"] !== "string" ||
      parsed["folderId"].trim().length === 0 ||
      typeof parsed["folderName"] !== "string"
    ) {
      return null;
    }
    return {
      version: 1,
      provider: "google_drive",
      folderId: parsed["folderId"].trim(),
      folderName: parsed["folderName"],
      webViewLink: typeof parsed["webViewLink"] === "string" ? parsed["webViewLink"] : null,
      syncedAt: typeof parsed["syncedAt"] === "string" ? parsed["syncedAt"] : "",
      fileCount: typeof parsed["fileCount"] === "number" && Number.isFinite(parsed["fileCount"]) ? parsed["fileCount"] : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Extracts a Google Drive folder ID from a Drive URL (`.../drive/folders/<id>`, `.../open?id=<id>`) or raw ID token.
 */
export function parseDriveFolderInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const maybeUrl = /^drive\.google\.com\//i.test(trimmed) ? `https://${trimmed}` : trimmed;
  if (/^https?:\/\//i.test(maybeUrl)) {
    try {
      const parsedUrl = new URL(maybeUrl);
      const host = parsedUrl.hostname.toLowerCase();
      if (host !== "drive.google.com" && host !== "docs.google.com") {
        return null;
      }
      const folderMatch = /\/folders\/([A-Za-z0-9_-]{4,160})/.exec(parsedUrl.pathname);
      if (folderMatch?.[1]) {
        return folderMatch[1];
      }
      const queryId = parsedUrl.searchParams.get("id")?.trim() ?? "";
      if (/^[A-Za-z0-9_-]{4,160}$/.test(queryId)) {
        return queryId;
      }
      return null;
    } catch {
      return null;
    }
  }

  if (trimmed === "root" || /^[A-Za-z0-9_-]{6,160}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Sanitizes an untrusted cloud filename or folder segment so it can never traverse paths,
 * overwrite control files, or collide with Windows reserved device names.
 */
export function sanitizeDriveSegment(rawName: string, fallback = "item"): string {
  const cleaned = rawName
    .replace(/[\x00-\x1f\x7f/\\<>:"|?*]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/g, "")
    .trim();

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }

  let safe = cleaned;
  const lower = safe.toLowerCase();
  if (lower === CLOUD_FOLDER_META_FILE || lower === ".git" || WINDOWS_RESERVED_SEGMENT.test(safe)) {
    safe = `_${safe}`;
  }
  if (safe.length > 120) {
    const ext = nodePath.extname(safe);
    if (ext && ext.length <= 16) {
      safe = `${safe.slice(0, 120 - ext.length).replace(/\.+$/g, "")}${ext}`;
    } else {
      safe = safe.slice(0, 120).replace(/\.+$/g, "");
    }
  }
  return safe || fallback;
}

function ensureExtension(fileName: string, extWithDot: string): string {
  return fileName.toLowerCase().endsWith(extWithDot.toLowerCase()) ? fileName : `${fileName}${extWithDot}`;
}

function deduplicateSiblingName(desiredName: string, takenLower: Set<string>): string {
  const lower = desiredName.toLowerCase();
  if (!takenLower.has(lower)) {
    takenLower.add(lower);
    return desiredName;
  }
  const ext = nodePath.extname(desiredName);
  const stem = ext ? desiredName.slice(0, -ext.length) : desiredName;
  let counter = 2;
  while (takenLower.has(`${stem} (${counter})${ext}`.toLowerCase())) {
    counter += 1;
  }
  const candidate = `${stem} (${counter})${ext}`;
  takenLower.add(candidate.toLowerCase());
  return candidate;
}

function assertInsideRoot(destRoot: string, targetPath: string): void {
  const normalizedRoot = nodePath.resolve(destRoot);
  const normalizedTarget = nodePath.resolve(targetPath);
  const prefix = normalizedRoot.endsWith(nodePath.sep) ? normalizedRoot : `${normalizedRoot}${nodePath.sep}`;
  if (normalizedTarget !== normalizedRoot && !normalizedTarget.startsWith(prefix)) {
    throw new CloudFolderError(400, "Refused to write a cloud path outside the destination folder.");
  }
}

async function assertNoSymlink(localPath: string): Promise<void> {
  const st = await fs.lstat(localPath).catch(() => null);
  if (st?.isSymbolicLink()) {
    throw new CloudFolderError(400, "Refused to sync through a symbolic link inside the destination folder.");
  }
}

async function driveJson(
  fetchImpl: typeof fetch,
  token: string,
  url: string,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new CloudFolderError(502, explainError(error, token));
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) {
    throw new CloudFolderError(res.status, explainError(new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`), token));
  }
  let parsed: Record<string, unknown> | null = null;
  if (text.trim()) {
    try {
      const json = JSON.parse(text);
      if (json && typeof json === "object" && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const errObj = parsed?.["error"];
    const apiMsg =
      errObj && typeof errObj === "object" && typeof (errObj as Record<string, unknown>)["message"] === "string"
        ? String((errObj as Record<string, unknown>)["message"])
        : text.slice(0, 200) || `HTTP ${res.status}`;
    throw new CloudFolderError(res.status === 404 ? 404 : 502, `Google Drive error: ${apiMsg}`);
  }
  return parsed ?? {};
}

async function driveBytes(
  fetchImpl: typeof fetch,
  token: string,
  url: string,
): Promise<{ ok: boolean; status: number; bytes: Uint8Array }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new CloudFolderError(502, explainError(error, token));
  }
  if (res.status === 401 || res.status === 403) {
    const errText = await res.text().catch(() => "");
    throw new CloudFolderError(res.status, explainError(new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`), token));
  }
  if (!res.ok) {
    return { ok: false, status: res.status, bytes: new Uint8Array(0) };
  }
  const buf = await res.arrayBuffer();
  return { ok: true, status: res.status, bytes: new Uint8Array(buf) };
}

export async function listGoogleDriveFolders(deps: {
  registry: ConnectorRegistry;
  audit: AuditLog;
  parentId?: string | null;
  query?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<GoogleDriveFolderListResult> {
  const auth = await deps.registry.validAccessToken("google_drive");
  if (!auth.ok) {
    return {
      connected: false,
      folders: [],
      error: auth.connected ? auth.error : null,
    };
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const q = deps.query?.trim() ?? "";
  const parentId = deps.parentId?.trim() ?? "";

  const clauses = [`mimeType = '${DRIVE_FOLDER_MIME}'`, "trashed = false"];
  if (q) {
    const escapedQ = q.slice(0, 200).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    clauses.push(`name contains '${escapedQ}'`);
  } else if (parentId) {
    const safeParent = parseDriveFolderInput(parentId);
    if (!safeParent) {
      throw new CloudFolderError(400, "Invalid Google Drive parent folder ID.");
    }
    clauses.push(`'${safeParent}' in parents`);
  }

  const url = new URL(`${DRIVE_API_BASE}/files`);
  url.searchParams.set("q", clauses.join(" and "));
  url.searchParams.set("pageSize", "50");
  url.searchParams.set("orderBy", "modifiedTime desc,name");
  url.searchParams.set("fields", "files(id,name,modifiedTime,webViewLink)");
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");

  try {
    const data = await driveJson(fetchFn, auth.token, url.toString());
    const rawFiles = Array.isArray(data["files"]) ? (data["files"] as Array<Record<string, unknown>>) : [];
    const folders: GoogleDriveFolderEntry[] = rawFiles
      .filter((f) => typeof f?.["id"] === "string" && typeof f?.["name"] === "string")
      .map((f) => ({
        id: String(f["id"]),
        name: String(f["name"]),
        modifiedTime: typeof f["modifiedTime"] === "string" ? f["modifiedTime"] : null,
        webViewLink: typeof f["webViewLink"] === "string" ? f["webViewLink"] : null,
      }));

    deps.audit.add({
      at: startedAt,
      kind: "call",
      connector: "google_drive",
      tool: "browse_folders",
      args: maskArgs({ parentId: parentId || null, q: q || null }, [auth.token]),
      ok: true,
      size: folders.length,
      ms: Date.now() - startedAt,
    });

    return { connected: true, folders, error: null };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Could not list Google Drive folders.";
    deps.audit.add({
      at: startedAt,
      kind: "call",
      connector: "google_drive",
      tool: "browse_folders",
      ok: false,
      ms: Date.now() - startedAt,
      note: msg,
    });
    throw error;
  }
}

export interface SyncedDriveFolderSummary {
  folderId: string;
  folderName: string;
  webViewLink: string | null;
  syncedAt: string;
  syncedFiles: number;
  warnings: string[];
}

export async function syncGoogleDriveFolderToDisk(deps: {
  registry: ConnectorRegistry;
  audit: AuditLog;
  folderId: string;
  resolveDestinationDir: (folderMeta: { id: string; name: string; webViewLink: string | null }) => Promise<string>;
  fetchImpl?: typeof fetch;
}): Promise<{ localDir: string; meta: CloudFolderMeta; warning: string | null }> {
  const auth = await deps.registry.validAccessToken("google_drive");
  if (!auth.ok) {
    throw new CloudFolderError(
      409,
      auth.connected
        ? auth.error
        : "Google Drive is not connected. Connect Google Drive under Assistant → Connectors first.",
    );
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const metaUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(deps.folderId)}?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`;
  const folderInfo = await driveJson(fetchFn, auth.token, metaUrl);

  const mimeType = typeof folderInfo["mimeType"] === "string" ? folderInfo["mimeType"] : "";
  if (mimeType && mimeType !== DRIVE_FOLDER_MIME) {
    throw new CloudFolderError(400, "That Google Drive item is a file, not a folder.");
  }

  const resolvedId = typeof folderInfo["id"] === "string" && folderInfo["id"] ? folderInfo["id"] : deps.folderId;
  const folderName = typeof folderInfo["name"] === "string" && folderInfo["name"].trim() ? folderInfo["name"].trim() : resolvedId;
  const webViewLink = typeof folderInfo["webViewLink"] === "string" ? folderInfo["webViewLink"] : `https://drive.google.com/drive/folders/${encodeURIComponent(resolvedId)}`;

  const destLocalDir = nodePath.resolve(
    await deps.resolveDestinationDir({ id: resolvedId, name: folderName, webViewLink }),
  );
  await assertNoSymlink(destLocalDir);
  await fs.mkdir(destLocalDir, { recursive: true });

  let syncedFiles = 0;
  let totalBytes = 0;
  const warnings: string[] = [];
  const visitedFolderIds = new Set<string>([resolvedId]);

  const syncDirectoryLevel = async (driveParentId: string, currentLocalDir: string, depth: number): Promise<void> => {
    const takenNames = new Set<string>();
    let pageToken: string | null = null;

    do {
      const listUrl = new URL(`${DRIVE_API_BASE}/files`);
      const escapedParent = driveParentId.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      listUrl.searchParams.set("q", `'${escapedParent}' in parents and trashed = false`);
      listUrl.searchParams.set("pageSize", "100");
      listUrl.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,size)");
      listUrl.searchParams.set("supportsAllDrives", "true");
      listUrl.searchParams.set("includeItemsFromAllDrives", "true");
      if (pageToken) listUrl.searchParams.set("pageToken", pageToken);

      const page = await driveJson(fetchFn, auth.token, listUrl.toString());
      const items = Array.isArray(page["files"]) ? (page["files"] as Array<Record<string, unknown>>) : [];
      pageToken = typeof page["nextPageToken"] === "string" && page["nextPageToken"] ? page["nextPageToken"] : null;

      for (const item of items) {
        const itemId = typeof item["id"] === "string" ? item["id"] : "";
        const rawName = typeof item["name"] === "string" ? item["name"] : "";
        const itemMime = typeof item["mimeType"] === "string" ? item["mimeType"] : "";
        if (!itemId || !rawName) continue;

        if (itemMime === DRIVE_FOLDER_MIME) {
          if (visitedFolderIds.has(itemId)) continue;
          if (depth >= MAX_DRIVE_SYNC_DEPTH) {
            warnings.push(`Skipped deeper subfolders beyond depth ${MAX_DRIVE_SYNC_DEPTH}.`);
            continue;
          }
          visitedFolderIds.add(itemId);
          let safeSubName = deduplicateSiblingName(sanitizeDriveSegment(rawName, "folder"), takenNames);
          let subLocalPath = nodePath.join(currentLocalDir, safeSubName);
          assertInsideRoot(destLocalDir, subLocalPath);
          await assertNoSymlink(subLocalPath);
          const existingSubStat = await fs.lstat(subLocalPath).catch(() => null);
          if (existingSubStat && !existingSubStat.isDirectory()) {
            safeSubName = deduplicateSiblingName(safeSubName, takenNames);
            subLocalPath = nodePath.join(currentLocalDir, safeSubName);
            assertInsideRoot(destLocalDir, subLocalPath);
            await assertNoSymlink(subLocalPath);
          }
          await fs.mkdir(subLocalPath, { recursive: true });
          await syncDirectoryLevel(itemId, subLocalPath, depth + 1);
          continue;
        }

        if (syncedFiles >= MAX_DRIVE_SYNC_FILES) {
          warnings.push(`Synced the first ${MAX_DRIVE_SYNC_FILES} files (folder limit reached).`);
          return;
        }

        const declaredSize = typeof item["size"] === "string" || typeof item["size"] === "number" ? Number(item["size"]) : 0;
        if (Number.isFinite(declaredSize) && declaredSize > MAX_DRIVE_FILE_BYTES) {
          warnings.push(`Skipped ${rawName} (exceeds 25 MiB per-file limit).`);
          continue;
        }

        let downloaded: { ok: boolean; status: number; bytes: Uint8Array } | null = null;
        let finalBaseName = sanitizeDriveSegment(rawName, "file");

        if (itemMime === DRIVE_DOC_MIME) {
          const mdExport = await driveBytes(
            fetchFn,
            auth.token,
            `${DRIVE_API_BASE}/files/${encodeURIComponent(itemId)}/export?mimeType=text%2Fmarkdown`,
          );
          if (mdExport.ok) {
            downloaded = mdExport;
            finalBaseName = ensureExtension(finalBaseName, ".md");
          } else {
            const txtExport = await driveBytes(
              fetchFn,
              auth.token,
              `${DRIVE_API_BASE}/files/${encodeURIComponent(itemId)}/export?mimeType=text%2Fplain`,
            );
            downloaded = txtExport;
            finalBaseName = ensureExtension(finalBaseName, ".txt");
          }
        } else if (itemMime === DRIVE_SHEET_MIME) {
          downloaded = await driveBytes(
            fetchFn,
            auth.token,
            `${DRIVE_API_BASE}/files/${encodeURIComponent(itemId)}/export?mimeType=text%2Fcsv`,
          );
          finalBaseName = ensureExtension(finalBaseName, ".csv");
        } else if (itemMime === DRIVE_SLIDE_MIME) {
          downloaded = await driveBytes(
            fetchFn,
            auth.token,
            `${DRIVE_API_BASE}/files/${encodeURIComponent(itemId)}/export?mimeType=text%2Fplain`,
          );
          finalBaseName = ensureExtension(finalBaseName, ".txt");
        } else if (itemMime.startsWith("application/vnd.google-apps.")) {
          warnings.push(`Skipped ${rawName} (unsupported Google Workspace item type).`);
          continue;
        } else {
          downloaded = await driveBytes(
            fetchFn,
            auth.token,
            `${DRIVE_API_BASE}/files/${encodeURIComponent(itemId)}?alt=media&supportsAllDrives=true`,
          );
        }

        if (!downloaded || !downloaded.ok) {
          warnings.push(`Could not download ${rawName}.`);
          continue;
        }

        if (downloaded.bytes.byteLength > MAX_DRIVE_FILE_BYTES) {
          warnings.push(`Skipped ${rawName} (exceeds 25 MiB per-file limit).`);
          continue;
        }
        if (totalBytes + downloaded.bytes.byteLength > MAX_DRIVE_TOTAL_BYTES) {
          warnings.push(`Stopped syncing after reaching the 100 MiB total sync limit.`);
          return;
        }

        let uniqueFileName = deduplicateSiblingName(sanitizeDriveSegment(finalBaseName, "file"), takenNames);
        let fileLocalPath = nodePath.join(currentLocalDir, uniqueFileName);
        assertInsideRoot(destLocalDir, fileLocalPath);
        await assertNoSymlink(fileLocalPath);
        const existingFileStat = await fs.lstat(fileLocalPath).catch(() => null);
        if (existingFileStat?.isDirectory()) {
          uniqueFileName = deduplicateSiblingName(uniqueFileName, takenNames);
          fileLocalPath = nodePath.join(currentLocalDir, uniqueFileName);
          assertInsideRoot(destLocalDir, fileLocalPath);
          await assertNoSymlink(fileLocalPath);
        }
        await fs.writeFile(fileLocalPath, downloaded.bytes);

        syncedFiles += 1;
        totalBytes += downloaded.bytes.byteLength;
      }
    } while (pageToken && syncedFiles < MAX_DRIVE_SYNC_FILES && totalBytes < MAX_DRIVE_TOTAL_BYTES);
  };

  try {
    await syncDirectoryLevel(resolvedId, destLocalDir, 0);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Google Drive folder sync failed.";
    deps.audit.add({
      at: startedAt,
      kind: "call",
      connector: "google_drive",
      tool: "sync_folder",
      args: maskArgs({ folderId: resolvedId }, [auth.token]),
      ok: false,
      ms: Date.now() - startedAt,
      note: msg,
    });
    throw error;
  }

  const syncedAt = new Date().toISOString();
  const meta: CloudFolderMeta = {
    version: 1,
    provider: "google_drive",
    folderId: resolvedId,
    folderName,
    webViewLink,
    syncedAt,
    fileCount: syncedFiles,
  };

  const metaPath = nodePath.join(destLocalDir, CLOUD_FOLDER_META_FILE);
  assertInsideRoot(destLocalDir, metaPath);
  await assertNoSymlink(metaPath);
  await fs.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");

  deps.audit.add({
    at: startedAt,
    kind: "call",
    connector: "google_drive",
    tool: "sync_folder",
    args: maskArgs({ folderId: resolvedId, folderName, fileCount: syncedFiles }, [auth.token]),
    ok: true,
    size: totalBytes,
    ms: Date.now() - startedAt,
  });

  const dedupedWarnings = [...new Set(warnings)];
  return {
    localDir: destLocalDir,
    meta,
    warning: dedupedWarnings.length > 0 ? dedupedWarnings.slice(0, 3).join(" ") : null,
  };
}

export async function listConnectedGitHubRepos(deps: {
  registry: ConnectorRegistry;
  audit: AuditLog;
  query?: string | null;
  version: string;
  fetchImpl?: typeof fetch;
}): Promise<GitHubRepoListResult> {
  const auth = await deps.registry.validAccessToken("github");
  if (!auth.ok) {
    return {
      connected: false,
      repos: [],
      ...(auth.connected ? { error: auth.error } : {}),
    };
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const q = deps.query?.trim().toLowerCase() ?? "";

  let res: Response;
  try {
    res = await fetchFn(`${GITHUB_API_BASE}/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${auth.token}`,
        accept: "application/vnd.github+json",
        "user-agent": `Ancilla/${deps.version}`,
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const msg = explainError(new ConnectorError(String(error)), auth.token);
    deps.audit.add({ at: startedAt, kind: "call", connector: "github", tool: "list_repos", ok: false, note: msg });
    throw new CloudFolderError(502, msg);
  }

  const text = await res.text();
  if (!res.ok) {
    const msg = explainError(new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`), auth.token);
    deps.audit.add({ at: startedAt, kind: "call", connector: "github", tool: "list_repos", ok: false, note: msg });
    throw new CloudFolderError(res.status === 401 || res.status === 403 ? res.status : 502, msg);
  }

  let rawList: unknown[] = [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      rawList = parsed;
    } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>)["items"])) {
      rawList = (parsed as Record<string, unknown>)["items"] as unknown[];
    }
  } catch {
    rawList = [];
  }

  const mapped: GitHubRepoEntry[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const fullName = typeof obj["full_name"] === "string" ? obj["full_name"] : typeof obj["fullName"] === "string" ? obj["fullName"] : "";
    const cloneUrl =
      typeof obj["clone_url"] === "string"
        ? obj["clone_url"]
        : typeof obj["cloneUrl"] === "string"
          ? obj["cloneUrl"]
          : fullName
            ? `https://github.com/${fullName}.git`
            : "";
    if (!fullName || !cloneUrl) continue;
    const description = typeof obj["description"] === "string" ? obj["description"] : null;
    if (q && !fullName.toLowerCase().includes(q) && !(description?.toLowerCase().includes(q))) {
      continue;
    }
    mapped.push({
      fullName,
      cloneUrl,
      private: obj["private"] === true,
      description,
      updatedAt: typeof obj["updated_at"] === "string" ? obj["updated_at"] : typeof obj["updatedAt"] === "string" ? obj["updatedAt"] : null,
    });
  }

  deps.audit.add({
    at: startedAt,
    kind: "call",
    connector: "github",
    tool: "list_repos",
    args: maskArgs({ q: q || null }, [auth.token]),
    ok: true,
    size: mapped.length,
    ms: Date.now() - startedAt,
  });

  return { connected: true, repos: mapped.slice(0, 30) };
}
