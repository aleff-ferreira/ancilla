import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { isLoopbackBind } from "../admission.js";

/**
 * Security policy helpers for Ancilla Cloud mode and least-privilege paired device authorization.
 *
 * Design invariants:
 * - Paired companion device tokens (`anc_dev_...`) are strictly scoped to continuity sync,
 *   voice calls, event streams, and explicit approval decisions — never terminal-equivalent
 *   session execution, host filesystem access, connector credential mutation, or admin routes.
 * - Cloud mode fails closed if started without an admin token or bound directly to a non-loopback
 *   interface without an explicit override.
 * - Optional workspace roots enforce canonical path containment (following symlinks when present)
 *   so remote/cloud sessions and file APIs cannot escape designated workspace directories.
 */

export interface CloudModeConfig {
  enabled: boolean;
  requireMasterKey: boolean;
  allowNonLoopback: boolean;
  workspaceRoots: string[];
}

export interface CloudStartupValidationInput {
  cloudMode: boolean;
  requireMasterKey: boolean;
  allowNonLoopbackCloud: boolean;
  host: string;
  token: string | null;
  hasMasterKey: boolean;
  tunnel?: string;
}

/**
 * Validates that cloud-hardened startup preconditions are satisfied.
 * Returns a human-readable refusal message when a guardrail fails, or null when safe to start.
 */
export function validateCloudStartup(input: CloudStartupValidationInput): string | null {
  if (input.requireMasterKey && !input.hasMasterKey) {
    return "Refusing to start: --require-master-key is enabled, so a 32-byte AES-256-GCM master key must be supplied via --master-key-fd or --master-key-file.";
  }
  if (!input.cloudMode) {
    return null;
  }
  if (!input.token || input.token.trim().length < 16) {
    return "Refusing to start in --cloud-mode without a strong bearer token (>= 16 characters via --token, --token-file, or ANCILLA_SERVER_TOKEN).";
  }
  if (!input.allowNonLoopbackCloud && !isLoopbackBind(input.host)) {
    return `Refusing to bind ${JSON.stringify(input.host)} directly in --cloud-mode: bind 127.0.0.1 behind a private authenticated proxy (such as Tailscale Serve), or pass --allow-non-loopback-cloud explicitly for a private interface.`;
  }
  if (input.tunnel === "cloudflared") {
    return "Refusing to start an unauthenticated trycloudflare quick tunnel in --cloud-mode: use Tailscale private networking or an authenticated external HTTPS reverse proxy.";
  }
  return null;
}

const COMPANION_PREFIX = "/api/companion";
const MESH_PREFIX = "/api/mesh";
const TASK_APPROVAL_PATH = /^\/api\/assistant\/tasks\/[A-Za-z0-9_-]{1,80}\/(?:approve|cancel)$/;
const CONNECTOR_QUESTION_PATH = /^\/api\/assistant\/connectors\/question\/[A-Za-z0-9_-]{1,64}$/;
const CONNECTOR_PROPOSAL_PATH = /^\/api\/assistant\/connectors\/proposals(?:\/[A-Za-z0-9_-]{1,64})?$/;
const MESH_MEDIA_PATH = /^\/api\/mesh\/media\/[a-f0-9-]+\.(?:png|jpe?g|webp)$/i;

/**
 * Strict least-privilege HTTP/WebSocket route allowlist for paired companion device tokens (`anc_dev_...`).
 * Any endpoint outside this allowlist returns 403 (`device_scope_forbidden`).
 *
 * Admin-only subroutes under `/api/companion/*` (such as `/pair/start`, `/devices`, and
 * `/connectivity/tunnel`) are additionally enforced inside `handleCompanion` via `isServerAuthorized`.
 */
export function isDeviceTokenPathAllowed(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (path === "/api/health" && m === "GET") return true;
  if (path === "/api/events" && m === "GET") return true;
  if (path === "/api/voice/ws" && m === "GET") return true;
  if (path === COMPANION_PREFIX || path.startsWith(`${COMPANION_PREFIX}/`)) return true;
  if (path === `${MESH_PREFIX}/info` && m === "GET") return true;
  if (path === `${MESH_PREFIX}/v1/models` && m === "GET") return true;
  if (path === `${MESH_PREFIX}/v1/props` && m === "GET") return true;
  if (path === `${MESH_PREFIX}/v1/slots` && m === "GET") return true;
  if (m === "GET" && MESH_MEDIA_PATH.test(path)) return true;
  if (
    m === "POST" &&
    (path === `${MESH_PREFIX}/v1/chat/completions` ||
      path === `${MESH_PREFIX}/v1/chat/count_tokens` ||
      path === `${MESH_PREFIX}/v1/messages/count_tokens` ||
      path === `${MESH_PREFIX}/v1/tokenize` ||
      path === `${MESH_PREFIX}/v1/responses` ||
      path === `${MESH_PREFIX}/v1/completions` ||
      path === `${MESH_PREFIX}/v1/embeddings` ||
      path === `${MESH_PREFIX}/v1/images/generations` ||
      path === `${MESH_PREFIX}/v1/images/edits`)
  ) {
    return true;
  }
  if (path === "/api/approvals/decide" && m === "POST") return true;
  if (m === "POST" && TASK_APPROVAL_PATH.test(path)) return true;
  if ((m === "GET" || m === "POST") && CONNECTOR_QUESTION_PATH.test(path)) return true;
  if (m === "GET" && path === "/api/assistant/connectors/proposals") return true;
  if (m === "POST" && CONNECTOR_PROPOSAL_PATH.test(path) && path !== "/api/assistant/connectors/proposals") return true;
  return false;
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolves a path to its canonical real path when it exists on disk; otherwise resolves symlinks
 * (including dangling symlinks whose target does not yet exist) and the nearest existing ancestor's
 * real path joined with the remaining segments so symlink escapes on not-yet-created targets are caught.
 */
export function canonicalizePath(targetPath: string, depth = 0): string {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new Error(`Too many levels of symbolic links while resolving "${targetPath}".`);
  }
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    // Walk upward until an existing path (or dangling symlink) is encountered.
    const parts: string[] = [];
    let cursor = abs;
    while (true) {
      let st;
      try {
        st = lstatSync(cursor);
      } catch {
        const parent = dirname(cursor);
        if (parent === cursor) return abs;
        parts.unshift(relative(parent, cursor));
        cursor = parent;
        continue;
      }
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(cursor);
        const realParent = realpathSync(dirname(cursor));
        const resolvedLink = resolve(realParent, linkTarget, ...parts);
        return canonicalizePath(resolvedLink, depth + 1);
      }
      const realAncestor = realpathSync(cursor);
      return resolve(realAncestor, ...parts);
    }
  }
}

/**
 * Normalizes a list of configured workspace root directories into deduplicated absolute paths.
 */
export function normalizeWorkspaceRoots(rawRoots: readonly string[] | undefined): string[] {
  if (!rawRoots || rawRoots.length === 0) return [];
  const out: string[] = [];
  for (const raw of rawRoots) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    const normalized = canonicalizePath(trimmed);
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * Checks whether `candidatePath` lies within at least one allowed workspace root.
 * When `allowedRoots` is empty, no restriction is active and every path is allowed.
 */
export function isWorkspacePathAllowed(candidatePath: string, allowedRoots: readonly string[]): boolean {
  if (allowedRoots.length === 0) return true;
  const trimmed = candidatePath.trim();
  if (!trimmed) return false;
  let target: string;
  try {
    target = canonicalizePath(trimmed);
  } catch {
    // Fail closed on symlink loops or unreadable symlink targets.
    return false;
  }
  for (const root of allowedRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = canonicalizePath(root);
    } catch {
      continue;
    }
    const rel = relative(canonicalRoot, target);
    const escapes = rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
    if (rel === "" || !escapes) {
      return true;
    }
  }
  return false;
}
