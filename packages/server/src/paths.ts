// Path utilities for Ancilla host and WSL environments
import fs from "node:fs/promises";
import nodePath from "node:path";

/** Host environment context for resolving workspace and filesystem paths. */
export interface PathContext {
  platform: string;
  home: string;
  distro?: string | null;
}

/** Represents a resolved user path with local disk target and display representation. */
export interface ResolvedPath {
  local: string;
  display: string;
  flavor: "windows" | "posix";
}

/** Directory entry listing metadata for folder navigation. */
export interface DirectoryListing {
  directory: string;
  parent: string | null;
  separator: "/" | "\\";
  exists: boolean;
  entries: { name: string }[];
}

/** Error produced when a requested filesystem path is invalid or inaccessible. */
export class PathError extends Error {
  constructor(detailMessage: string) {
    super(detailMessage);
    this.name = "PathError";
    Object.setPrototypeOf(this, PathError.prototype);
  }
}

/** Strips trailing slashes from normalized posix path string while retaining root slash. */
function trimTrailingSlashes(candidate: string): string {
  return candidate === "/" ? candidate : candidate.replace(/\/+$/, "");
}

/**
 * Resolves arbitrary user-entered directory paths across Windows, WSL, and POSIX filesystems.
 */
export function resolveUserPath(rawPath: string, context: PathContext): ResolvedPath {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new PathError(`Type a folder path.`);
  }

  // Handle tilde prefix expanding to home directory
  let expanded = trimmed;
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = `${context.home}${expanded.slice(1)}`;
  }

  if (context.platform === "win32") {
    // Windows drive-prefixed path or UNC network path
    const isDriveOrUnc = /^[A-Za-z]:([\\/]|$)/.test(expanded) || expanded.startsWith("\\\\");
    if (isDriveOrUnc) {
      const formatted = /^[A-Za-z]:$/.test(expanded) ? `${expanded}\\` : expanded;
      const targetLocal = nodePath.win32.resolve(formatted);
      return { local: targetLocal, display: targetLocal, flavor: "windows" };
    }

    // POSIX path routed through WSL or Windows mount
    if (expanded.startsWith("/")) {
      const normalizedPosix = trimTrailingSlashes(nodePath.posix.normalize(expanded));
      const mntMatch = /^\/mnt\/([A-Za-z])(\/.*)?$/.exec(normalizedPosix);
      if (mntMatch) {
        const driveLetter = (mntMatch[1] as string).toUpperCase();
        const subDirectory = (mntMatch[2] ?? "").replace(/\//g, "\\");
        const mountedLocal = nodePath.win32.resolve(`${driveLetter}:\\${subDirectory}`);
        return { local: mountedLocal, display: normalizedPosix, flavor: "posix" };
      }

      if (!context.distro) {
        throw new PathError(`Linux paths need WSL. Start WSL, or use a Windows path.`);
      }

      const distroTarget = `\\\\wsl.localhost\\${context.distro}${normalizedPosix.replace(/\//g, "\\")}`;
      return { local: distroTarget, display: normalizedPosix, flavor: "posix" };
    }

    throw new PathError(`Use a full path, like D:\\Projects or ~/code.`);
  }

  // POSIX platform resolution
  if (!expanded.startsWith("/")) {
    throw new PathError(`Use a full path, like ~/code or /srv/app.`);
  }

  const resolvedLocal = nodePath.posix.resolve(expanded);
  return { local: resolvedLocal, display: resolvedLocal, flavor: "posix" };
}

/**
 * Lists subdirectories inside the designated folder for workspace folder selection.
 */
export async function listDirectory(rawPath: string, context: PathContext): Promise<DirectoryListing> {
  const resolved = resolveUserPath(rawPath, context);
  const pathEngine = resolved.flavor === "windows" ? nodePath.win32 : nodePath.posix;
  const parentPath = pathEngine.dirname(resolved.display);
  const pathSep: "/" | "\\" = resolved.flavor === "windows" ? "\\" : "/";

  const summary = {
    directory: `${resolved.display}`,
    parent: parentPath === resolved.display ? null : parentPath,
    separator: pathSep,
  };

  try {
    const dirEntries = await fs.readdir(resolved.local, { withFileTypes: true });
    const subDirs = dirEntries
      .filter((dirItem) => dirItem.isDirectory())
      .map((dirItem) => ({ name: dirItem.name }))
      .sort((first, second) => first.name.localeCompare(second.name, undefined, { sensitivity: "base", numeric: true }));

    return {
      ...summary,
      exists: true,
      entries: subDirs,
    };
  } catch (failure) {
    const errorCode = (failure as NodeJS.ErrnoException).code;
    if (errorCode === "EACCES" || errorCode === "EPERM") {
      return { ...summary, exists: true, entries: [] };
    }
    if (errorCode === "ENOENT" || errorCode === "ENOTDIR") {
      return { ...summary, exists: false, entries: [] };
    }
    throw failure;
  }
}

/**
 * Ensures creation of the requested directory hierarchy.
 */
export async function createDirectory(rawPath: string, context: PathContext): Promise<ResolvedPath> {
  const target = resolveUserPath(rawPath, context);
  await fs.mkdir(target.local, { recursive: true });
  return target;
}

export type CloudRootKind =
  | "onedrive"
  | "google_drive"
  | "dropbox"
  | "icloud"
  | "box"
  | "nextcloud"
  | "wsl"
  | "network";

export interface CloudRootEntry {
  id: string;
  kind: CloudRootKind;
  label: string;
  path: string;
}

export interface DiscoverCloudRootsOptions {
  wslUsersDir?: string;
}

const SKIP_WINDOWS_USERS = new Set(["public", "default", "default user", "all users"]);

async function isExistingDirectory(localPath: string, timeoutMs = 400): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const statPromise = fs.stat(localPath).then((st) => st.isDirectory()).catch(() => false);
    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([statPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function classifySyncedDirName(name: string): { kind: CloudRootKind; label: string } | null {
  if (/^OneDrive(?:\b|[- _])/i.test(name)) {
    return { kind: "onedrive", label: name };
  }
  if (/^Google Drive(?:\b|[- _])/i.test(name)) {
    return { kind: "google_drive", label: name };
  }
  if (/^My Drive$/i.test(name)) {
    return { kind: "google_drive", label: "Google Drive (My Drive)" };
  }
  if (/^Dropbox(?:\b|[- _])/i.test(name)) {
    return { kind: "dropbox", label: name };
  }
  if (/^iCloudDrive$/i.test(name) || /^iCloud Drive$/i.test(name)) {
    return { kind: "icloud", label: "iCloud Drive" };
  }
  if (/^Box(?: Sync)?(?:\b|[- _])/i.test(name)) {
    return { kind: "box", label: name };
  }
  if (/^Nextcloud(?:\b|[- _])/i.test(name)) {
    return { kind: "nextcloud", label: name };
  }
  return null;
}

function classifyMacCloudStorageName(name: string): { kind: CloudRootKind; label: string } | null {
  const gdrive = /^GoogleDrive(?:-(.+))?$/i.exec(name);
  if (gdrive) {
    return { kind: "google_drive", label: gdrive[1] ? `Google Drive (${gdrive[1]})` : "Google Drive" };
  }
  const onedrive = /^OneDrive(?:-(.+))?$/i.exec(name);
  if (onedrive) {
    return { kind: "onedrive", label: onedrive[1] ? `OneDrive (${onedrive[1]})` : "OneDrive" };
  }
  const dropbox = /^Dropbox(?:-(.+))?$/i.exec(name);
  if (dropbox) {
    return { kind: "dropbox", label: dropbox[1] ? `Dropbox (${dropbox[1]})` : "Dropbox" };
  }
  const box = /^Box(?:-(.+))?$/i.exec(name);
  if (box) {
    return { kind: "box", label: box[1] ? `Box (${box[1]})` : "Box" };
  }
  const nextcloud = /^Nextcloud(?:-(.+))?$/i.exec(name);
  if (nextcloud) {
    return { kind: "nextcloud", label: nextcloud[1] ? `Nextcloud (${nextcloud[1]})` : "Nextcloud" };
  }
  return null;
}

/**
 * Discovers locally synced cloud drive folders and WSL filesystem roots on the host machine.
 */
export async function discoverCloudRoots(
  context: PathContext,
  env: NodeJS.ProcessEnv = process.env,
  options: DiscoverCloudRootsOptions = {},
): Promise<CloudRootEntry[]> {
  const results: CloudRootEntry[] = [];
  const seenLocal = new Set<string>();
  const pathEngine = context.platform === "win32" ? nodePath.win32 : nodePath.posix;

  const tryAdd = async (kind: CloudRootKind, label: string, rawCandidate: string): Promise<void> => {
    const trimmed = rawCandidate.trim();
    if (!trimmed) return;
    let resolved: ResolvedPath;
    try {
      resolved = resolveUserPath(trimmed, context);
    } catch {
      return;
    }
    const realTarget = await fs.realpath(resolved.local).catch(() => resolved.local);
    const dedupeKey = context.platform === "win32" ? realTarget.toLowerCase() : realTarget;
    if (seenLocal.has(dedupeKey)) return;
    if (!(await isExistingDirectory(resolved.local))) return;
    seenLocal.add(dedupeKey);
    results.push({
      id: `${kind}:${resolved.display}`,
      kind,
      label,
      path: resolved.display,
    });
  };

  // 1. Environment variables
  const hasBothOneDrives = Boolean(env["OneDriveConsumer"]?.trim() && env["OneDriveCommercial"]?.trim());
  if (env["OneDriveConsumer"]?.trim()) {
    await tryAdd("onedrive", hasBothOneDrives ? "OneDrive (Personal)" : "OneDrive", env["OneDriveConsumer"]!);
  }
  if (env["OneDriveCommercial"]?.trim()) {
    await tryAdd("onedrive", "OneDrive (Work)", env["OneDriveCommercial"]!);
  }
  if (env["OneDrive"]?.trim()) {
    await tryAdd("onedrive", "OneDrive", env["OneDrive"]!);
  }
  if (env["GoogleDriveFS"]?.trim()) {
    await tryAdd("google_drive", "Google Drive", env["GoogleDriveFS"]!);
  }
  if (env["Dropbox"]?.trim()) {
    await tryAdd("dropbox", "Dropbox", env["Dropbox"]!);
  }

  // 2. Home-relative synced cloud directories
  if (context.home) {
    const homeEntries = await fs.readdir(context.home, { withFileTypes: true }).catch(() => []);
    const sortedHomeDirs = homeEntries
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));

    for (const dir of sortedHomeDirs) {
      const classified = classifySyncedDirName(dir.name);
      if (classified) {
        await tryAdd(classified.kind, classified.label, pathEngine.join(context.home, dir.name));
      }
    }

    // macOS ~/Library/CloudStorage/* and iCloud Drive
    const cloudStorageDir = pathEngine.join(context.home, "Library", "CloudStorage");
    const cloudStorageEntries = await fs.readdir(cloudStorageDir, { withFileTypes: true }).catch(() => []);
    for (const entry of cloudStorageEntries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const classified = classifyMacCloudStorageName(entry.name);
      if (classified) {
        const candidatePath = pathEngine.join(cloudStorageDir, entry.name);
        const myDrivePath = pathEngine.join(candidatePath, "My Drive");
        if (classified.kind === "google_drive" && (await isExistingDirectory(myDrivePath))) {
          await tryAdd(classified.kind, classified.label, myDrivePath);
        } else {
          await tryAdd(classified.kind, classified.label, candidatePath);
        }
      }
    }

    const icloudDocs = pathEngine.join(context.home, "Library", "Mobile Documents", "com~apple~CloudDocs");
    await tryAdd("icloud", "iCloud Drive", icloudDocs);
  }

  // 3. Windows Google Drive virtual drive letters (D:\My Drive .. Z:\My Drive), probed only when DriveFS is present
  if (context.platform === "win32") {
    const driveFsInstalled =
      Boolean(env["GoogleDriveFS"]?.trim()) ||
      Boolean(
        env["LOCALAPPDATA"]?.trim() &&
          (await isExistingDirectory(nodePath.win32.join(env["LOCALAPPDATA"]!.trim(), "Google", "DriveFS"), 300)),
      );
    if (driveFsInstalled) {
      const driveLetters = "DEFGHIJKLMNOPQRSTUVWXYZ".split("");
      for (const letter of driveLetters) {
        const candidate = `${letter}:\\My Drive`;
        if (await isExistingDirectory(candidate, 250)) {
          await tryAdd("google_drive", `Google Drive (${letter}:)`, candidate);
        }
      }
    }
  }

  // 4. WSL bridges
  if (context.platform === "win32" && context.distro) {
    try {
      const wslHomeRoot = resolveUserPath("/home", context);
      const wslUsers = await fs.readdir(wslHomeRoot.local, { withFileTypes: true }).catch(() => []);
      const userDirs = wslUsers.filter((d) => (d.isDirectory() || d.isSymbolicLink()) && d.name !== "lost+found");
      if (userDirs.length > 0) {
        for (const u of userDirs) {
          await tryAdd("wsl", `WSL (${context.distro}: ${u.name})`, `/home/${u.name}`);
        }
      } else {
        await tryAdd("wsl", `WSL (${context.distro})`, "/");
      }
    } catch {
      // Ignore unreachable WSL filesystem share
    }
  } else if (context.platform === "linux") {
    const wslUsersDir = options.wslUsersDir ?? "/mnt/c/Users";
    const winUserEntries = await fs.readdir(wslUsersDir, { withFileTypes: true }).catch(() => []);
    for (const winUser of winUserEntries) {
      if ((!winUser.isDirectory() && !winUser.isSymbolicLink()) || SKIP_WINDOWS_USERS.has(winUser.name.toLowerCase())) continue;
      const winHome = nodePath.posix.join(wslUsersDir, winUser.name);
      const subEntries = await fs.readdir(winHome, { withFileTypes: true }).catch(() => []);
      const sortedSubs = subEntries
        .filter((d) => d.isDirectory() || d.isSymbolicLink())
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
      for (const sub of sortedSubs) {
        const classified = classifySyncedDirName(sub.name);
        if (classified) {
          await tryAdd(
            classified.kind,
            `${classified.label} (${winUser.name})`,
            nodePath.posix.join(winHome, sub.name),
          );
        }
      }
    }
  }

  return results;
}
