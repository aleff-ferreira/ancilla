import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  OrchestratorChangeChannel,
  OrchestratorEngineDeps,
  OrchestratorPremise,
} from "@ancilla/daemon";
import { GIT_TXN_FLAGS } from "./workspaceTxn.js";

const execFileAsync = promisify(execFile);

const LOCKFILE_CANDIDATES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "go.sum",
] as const;

function sha256Short(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

async function runGitQuery(repoRoot: string, args: readonly string[], signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await execFileAsync("git", [...GIT_TXN_FLAGS, ...args], {
      cwd: repoRoot,
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      signal,
    });
    return String(res.stdout ?? "").trim();
  } catch {
    return null;
  }
}

async function computeLockfileDigest(repoRoot: string): Promise<{ file: string; digest: string } | null> {
  for (const name of LOCKFILE_CANDIDATES) {
    const p = join(repoRoot, name);
    if (!existsSync(p)) continue;
    try {
      const bytes = await readFile(p);
      return { file: name, digest: `${name}:${sha256Short(bytes)}` };
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function computeGitHeadDigest(repoRoot: string, signal?: AbortSignal): Promise<string | null> {
  const head = await runGitQuery(repoRoot, ["rev-parse", "--verify", "HEAD"], signal);
  if (head) return head;
  const isGit = await runGitQuery(repoRoot, ["rev-parse", "--is-inside-work-tree"], signal);
  return isGit === "true" ? "unborn-head" : null;
}

async function computeDirtyStatusDigest(repoRoot: string, signal?: AbortSignal): Promise<string | null> {
  // Runs while executors work: it must not rewrite the index the host-integrity check hashes.
  const status = await runGitQuery(repoRoot, ["--no-optional-locks", "status", "--porcelain=v1"], signal);
  if (status === null) return null;
  return status.length === 0 ? "clean" : `dirty:${sha256Short(status)}`;
}

/**
 * Captures lightweight, zero-LLM workspace premises (`git:head`, `workspace:dirty-digest`, `workspace:lockfile`)
 * at run start so ATMS truth maintenance and POrchestra canary probes are grounded in live repository state.
 */
export async function captureWorkspacePremises(
  repoRoot: string,
  nowIso = new Date().toISOString(),
  signal?: AbortSignal,
): Promise<OrchestratorPremise[]> {
  const absRoot = resolve(repoRoot);
  if (!existsSync(absRoot)) return [];

  const premises: OrchestratorPremise[] = [];
  const head = await computeGitHeadDigest(absRoot, signal);
  if (head !== null) {
    premises.push({
      id: "git:head",
      kind: "evidence",
      label: "Repository Git HEAD",
      version: 1,
      epoch: 1,
      status: "valid",
      digest: head,
      correlationGroup: "snapshot:repo",
      volatile: true,
      failurePrior: 0.1,
      updatedAt: nowIso,
    });
    const dirty = await computeDirtyStatusDigest(absRoot, signal);
    if (dirty !== null) {
      premises.push({
        id: "workspace:dirty-digest",
        kind: "evidence",
        label: "Workspace Uncommitted State",
        version: 1,
        epoch: 1,
        status: "valid",
        digest: dirty,
        correlationGroup: "snapshot:repo",
        volatile: true,
        failurePrior: 0.15,
        updatedAt: nowIso,
      });
    }
  }

  const lock = await computeLockfileDigest(absRoot);
  if (lock) {
    premises.push({
      id: "workspace:lockfile",
      kind: "evidence",
      label: `Dependency Lockfile (${lock.file})`,
      version: 1,
      epoch: 1,
      status: "valid",
      digest: lock.digest,
      correlationGroup: "snapshot:deps",
      volatile: false,
      failurePrior: 0.05,
      updatedAt: nowIso,
    });
  }

  return premises;
}

/**
 * Creates a live `probePremise` callback for `OrchestratorEngineDeps` that verifies
 * workspace premises (`git:head`, `workspace:dirty-digest`, `workspace:lockfile`) directly on disk.
 */
export function createWorkspacePremiseProber(repoRoot: string): NonNullable<OrchestratorEngineDeps["probePremise"]> {
  const absRoot = resolve(repoRoot);
  return async (premise, signal) => {
    const t0 = Date.now();
    if (premise.id === "git:head") {
      const next = await computeGitHeadDigest(absRoot, signal);
      const changed = next !== null && next !== premise.digest;
      return {
        fresh: !changed,
        ...(next !== null ? { newDigest: next } : {}),
        changed,
        costTokens: 0,
        durationMs: Math.max(0, Date.now() - t0),
      };
    }
    if (premise.id === "workspace:dirty-digest") {
      const next = await computeDirtyStatusDigest(absRoot, signal);
      const changed = next !== null && next !== premise.digest;
      return {
        fresh: !changed,
        ...(next !== null ? { newDigest: next } : {}),
        changed,
        costTokens: 0,
        durationMs: Math.max(0, Date.now() - t0),
      };
    }
    if (premise.id === "workspace:lockfile") {
      const next = await computeLockfileDigest(absRoot);
      const changed = next !== null && next.digest !== premise.digest;
      return {
        fresh: !changed,
        ...(next !== null ? { newDigest: next.digest } : {}),
        changed,
        costTokens: 0,
        durationMs: Math.max(0, Date.now() - t0),
      };
    }
    return {
      fresh: true,
      changed: false,
      supported: false,
      costTokens: 0,
      durationMs: Math.max(0, Date.now() - t0),
    };
  };
}

export interface WorkspaceWatcherHandle {
  stop(): void;
}

/**
 * Attaches lightweight, debounced filesystem watchers on repository HEAD and dependency lockfiles
 * so external branch switches or lockfile updates during a run emit real `OrchestratorChangeEvent`s.
 */
export async function attachWorkspaceChangeWatcher(
  repoRoot: string,
  channel: OrchestratorChangeChannel,
  options: {
    initialPremises?: readonly OrchestratorPremise[];
    debounceMs?: number;
    now?: () => number;
  } = {},
): Promise<WorkspaceWatcherHandle> {
  const absRoot = resolve(repoRoot);
  const debounceMs = Math.max(100, options.debounceMs ?? 350);
  const watchers: FSWatcher[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;

  const knownDigests = new Map<string, string>();
  for (const p of options.initialPremises ?? []) {
    knownDigests.set(p.id, p.digest);
  }

  let seq = 0;
  const emitIfChanged = (premiseId: string, nextDigest: string, summary: string, correlationGroup: string): void => {
    if (closed) return;
    const prev = knownDigests.get(premiseId);
    if (prev !== undefined && prev === nextDigest) return;
    knownDigests.set(premiseId, nextDigest);
    const ts = new Date(options.now ? options.now() : Date.now()).toISOString();
    channel.push({
      eventId: `env-${premiseId.replace(/[^a-z0-9]/gi, "-")}-${++seq}`,
      kind: "evidence",
      premiseId,
      action: "update",
      summary,
      newDigest: nextDigest,
      correlationGroup,
      correlationScope: "premise-only",
      timestamp: ts,
    });
  };

  const scheduleCheck = (fn: () => Promise<void>): void => {
    if (closed) return;
    const t = setTimeout(() => {
      timers.delete(t);
      if (!closed) {
        void fn().catch(() => undefined);
      }
    }, debounceMs);
    t.unref?.();
    timers.add(t);
  };

  // Watch git HEAD file if inside a git repo.
  const headPath = await runGitQuery(absRoot, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"]);
  if (headPath && existsSync(headPath)) {
    try {
      const w = watch(headPath, { persistent: false }, () => {
        scheduleCheck(async () => {
          const next = await computeGitHeadDigest(absRoot);
          if (next) {
            emitIfChanged("git:head", next, `Repository HEAD moved externally to ${next.slice(0, 12)}.`, "snapshot:repo");
          }
        });
      });
      w.on("error", () => undefined);
      watchers.push(w);
    } catch {
      /* watch unsupported on this filesystem */
    }
  }

  // Watch lockfile if present.
  for (const name of LOCKFILE_CANDIDATES) {
    const p = join(absRoot, name);
    if (!existsSync(p)) continue;
    try {
      const w = watch(p, { persistent: false }, () => {
        scheduleCheck(async () => {
          const next = await computeLockfileDigest(absRoot);
          if (next) {
            emitIfChanged(
              "workspace:lockfile",
              next.digest,
              `Dependency lockfile ${next.file} changed externally.`,
              "snapshot:deps",
            );
          }
        });
      });
      w.on("error", () => undefined);
      watchers.push(w);
    } catch {
      /* ignore */
    }
    break;
  }

  return {
    stop() {
      closed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          /* ignore */
        }
      }
      watchers.length = 0;
    },
  };
}
