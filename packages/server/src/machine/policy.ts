import type { ApprovalMode, SessionExecutionPolicy } from "@ancilla/daemon";
import type { AuthorizationHub } from "../assistant/launcher.js";
import { CapabilityGuard, type MutatingSinkKind } from "../security/capabilityGuard.js";
import type {
  ApprovalDecision,
  ApprovalRequest,
  MachineCallerContext,
  MachineControlTier,
  MachinePolicy,
} from "./types.js";

export function mapSessionPolicyToMachinePolicy(
  sessionPolicy?: Partial<SessionExecutionPolicy> | null,
  workspaceRoot?: string,
): MachinePolicy {
  const mode = sessionPolicy?.mode ?? "workspace-write";
  const disableWeb = sessionPolicy?.disableWeb === true;
  const disableNetwork = sessionPolicy?.disableNetwork === true;
  const resolvedRoot = sessionPolicy?.explicitWorkspaceRoot ?? workspaceRoot;
  return {
    mode,
    readOnly: mode === "read-only",
    allowShell: mode !== "pure-inference" && mode !== "read-only",
    allowGui: mode !== "pure-inference" && mode !== "read-only",
    allowProcessSignal: mode === "workspace-write",
    allowCdp: mode !== "pure-inference" && !disableWeb && !disableNetwork,
    disableWeb,
    disableNetwork,
    ...(resolvedRoot ? { workspaceRoot: resolvedRoot } : {}),
  };
}

export function mapMachineTierToSink(
  tier: MachineControlTier,
  toolName: string,
  action?: string,
): MutatingSinkKind {
  const toolLow = toolName.toLowerCase();
  const actLow = (action ?? "").toLowerCase();
  if (tier === "cdp" || toolLow.startsWith("browser_")) {
    return "browser_act";
  }
  if (toolLow === "fs_ops" || actLow.startsWith("fs_")) {
    return "file_write";
  }
  if (tier === "os" || toolLow.startsWith("terminal_") || actLow.startsWith("terminal_") || actLow === "process_signal") {
    return "shell_exec";
  }
  return "file_write";
}

export interface AssistantMachineContextOptions {
  callerId?: string;
  sessionId?: string;
  turn?: number;
  cwd?: string;
  workspaceRoot?: string;
  authorizations?: AuthorizationHub | null;
  isPreAuthorized: () => boolean;
  inFlightMuse?: boolean;
  waitForDecision?: boolean;
  policy?: MachinePolicy;
  tainted?: boolean;
  taintTags?: readonly string[];
  leaseTimeoutMs?: number;
  noWait?: boolean;
  signal?: AbortSignal;
  executeDeferred?: (req: ApprovalRequest) => Promise<{ ok: boolean; message: string }>;
}

export function createAssistantMachineContext(
  opts: AssistantMachineContextOptions,
): MachineCallerContext {
  return {
    callerType: "assistant",
    callerId: opts.callerId ?? "ancilla-assistant",
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {}),
    ...(opts.turn !== undefined ? { turn: opts.turn } : {}),
    ...(opts.policy ? { policy: opts.policy } : {}),
    ...(opts.tainted !== undefined ? { tainted: opts.tainted } : {}),
    ...(opts.taintTags ? { taintTags: opts.taintTags } : {}),
    ...(opts.leaseTimeoutMs !== undefined ? { leaseTimeoutMs: opts.leaseTimeoutMs } : {}),
    ...(opts.noWait !== undefined ? { noWait: opts.noWait } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    preAuthorized: opts.isPreAuthorized(),
    approvalMode: opts.isPreAuthorized() ? "allowAll" : "onRequest",
    authorize: async (req: ApprovalRequest): Promise<ApprovalDecision> => {
      if (opts.isPreAuthorized() && !req.forcePrompt) {
        return {
          approved: true,
          scope: "session",
          ...(req.approvalHash ? { approvedHash: req.approvalHash } : {}),
        };
      }
      if (!opts.authorizations) {
        return {
          approved: false,
          blocked: true,
          reason: req.reason || `Action "${req.title}" requires user confirmation (AuthorizationHub unavailable).`,
        };
      }

      if (opts.waitForDecision) {
        return new Promise<ApprovalDecision>((resolve) => {
          const auth = opts.authorizations!.request({
            kind: "launch",
            title: req.title,
            detail: req.detail,
            allowLabel: "Allow",
            denyLabel: "Cancel",
            createdTurn: req.turn ?? opts.turn ?? 0,
            ...(opts.inFlightMuse ? { inFlightMuse: true } : {}),
            onDecide: async (allow) => {
              if (!allow) {
                resolve({ approved: false, blocked: false, reason: `Cancelled: ${req.title}.` });
                return { ok: true, message: `Cancelled: ${req.title}.` };
              }
              resolve({
                approved: true,
                scope: "once",
                ...(req.approvalHash ? { approvedHash: req.approvalHash } : {}),
              });
              return { ok: true, message: `Approved: ${req.title}.` };
            },
          });
          if (opts.signal) {
            const onAbort = () => {
              opts.authorizations?.cancel(auth.id);
              resolve({ approved: false, blocked: false, reason: "Authorization aborted." });
            };
            if (opts.signal.aborted) {
              onAbort();
            } else {
              opts.signal.addEventListener("abort", onAbort, { once: true });
            }
          }
        });
      }

      const auth = opts.authorizations.request({
        kind: "launch",
        title: req.title,
        detail: req.detail,
        allowLabel: "Allow",
        denyLabel: "Cancel",
        createdTurn: req.turn ?? opts.turn ?? 0,
        ...(opts.inFlightMuse ? { inFlightMuse: true } : {}),
        onDecide: async (allow) => {
          if (!allow) {
            return { ok: true, message: `Cancelled: ${req.title}.` };
          }
          if (req.onExecute) {
            return req.onExecute();
          }
          if (opts.executeDeferred) {
            return opts.executeDeferred(req);
          }
          return { ok: true, message: `Approved: ${req.title}.` };
        },
      });
      return {
        approved: false,
        queued: true,
        authorizationId: auth.id,
        message: `Authorization required: "${auth.title}" is queued for user confirmation. Tell the user briefly what you queued and ask them to click ${auth.allowLabel} or say "go ahead". Do not say it ran yet.`,
        ...(req.reason ? { reason: req.reason } : {}),
      };
    },
  };
}

export interface ThreadApprovalPromptRequest {
  toolName: string;
  action: string;
  title: string;
  detail: string;
  forcePrompt: boolean;
  approvalHash: string;
  command?: string;
  targetPath?: string;
  targetElementName?: string;
  args?: Record<string, unknown>;
}

export interface ThreadMachineContextOptions {
  sessionId: string;
  turnId?: string;
  callerId?: string;
  cwd?: string;
  workspaceRoot?: string;
  approvalMode: ApprovalMode;
  sessionPolicy?: Partial<SessionExecutionPolicy> | null;
  policyOverride?: MachinePolicy;
  hasTaintedToolCalls?: boolean;
  taintTags?: readonly string[];
  approvedHashes?: ReadonlySet<string>;
  onHashApproved?: (hash: string, scope: "once" | "session") => void;
  requestApproval?: (
    spec: ThreadApprovalPromptRequest,
  ) => Promise<{ allow: boolean; scope?: "once" | "session"; feedback?: string | null }>;
  leaseTimeoutMs?: number;
  noWait?: boolean;
  signal?: AbortSignal;
}

export function createThreadMachineContext(
  opts: ThreadMachineContextOptions,
): MachineCallerContext {
  const policy = opts.policyOverride ?? mapSessionPolicyToMachinePolicy(opts.sessionPolicy, opts.workspaceRoot);
  const guard = new CapabilityGuard();
  const baseTaints = new Set<string>(opts.taintTags ?? []);
  if (opts.hasTaintedToolCalls) {
    baseTaints.add("external:session_context");
  }

  return {
    callerType: "thread",
    callerId: opts.callerId ?? opts.sessionId,
    sessionId: opts.sessionId,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {}),
    approvalMode: opts.approvalMode,
    policy,
    preAuthorized: opts.approvalMode === "allowAll",
    tainted: baseTaints.size > 0,
    ...(baseTaints.size > 0 ? { taintTags: [...baseTaints] } : {}),
    ...(opts.leaseTimeoutMs !== undefined ? { leaseTimeoutMs: opts.leaseTimeoutMs } : {}),
    ...(opts.noWait !== undefined ? { noWait: opts.noWait } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    authorize: async (req: ApprovalRequest): Promise<ApprovalDecision> => {
      if (opts.approvalMode === "denyUnmatched") {
        return {
          approved: false,
          blocked: true,
          reason: "Denied by session approval mode (denyUnmatched).",
        };
      }

      const mergedTaints = new Set<string>(baseTaints);
      for (const t of req.taintTags ?? []) {
        mergedTaints.add(t);
      }

      const sink = mapMachineTierToSink(req.tier, req.toolName, req.action);
      const args = req.args ?? {};
      const preliminaryDecision = guard.evaluateSink({
        sink,
        target: req.toolName,
        args,
        taintTags: [...mergedTaints],
        yoloEnabled: opts.approvalMode === "allowAll" && !req.forcePrompt,
      });

      const approvedHashMatch = opts.approvedHashes?.has(preliminaryDecision.approvalHash)
        ? preliminaryDecision.approvalHash
        : null;

      const decision = approvedHashMatch
        ? guard.evaluateSink({
            sink,
            target: req.toolName,
            args,
            taintTags: [...mergedTaints],
            yoloEnabled: opts.approvalMode === "allowAll" && !req.forcePrompt,
            approvedHash: approvedHashMatch,
          })
        : preliminaryDecision;

      if (decision.blocked) {
        return {
          approved: false,
          blocked: true,
          reason: decision.reason,
        };
      }

      if (decision.allowedImmediately && !req.forcePrompt) {
        return {
          approved: true,
          scope: "session",
          approvedHash: decision.approvalHash,
        };
      }

      if (!opts.requestApproval) {
        return {
          approved: false,
          blocked: true,
          reason: req.reason || decision.reason || "Action requires explicit user approval.",
        };
      }

      const forcePrompt = Boolean(req.forcePrompt || mergedTaints.size > 0 || decision.requiresHumanApproval);
      const outcome = await opts.requestApproval({
        toolName: req.toolName,
        action: req.action,
        title: req.title,
        detail: req.detail,
        forcePrompt,
        approvalHash: req.approvalHash || decision.approvalHash,
        ...(req.command ? { command: req.command } : {}),
        ...(req.targetPath ? { targetPath: req.targetPath } : {}),
        ...(req.targetElementName ? { targetElementName: req.targetElementName } : {}),
        ...(req.args ? { args: req.args } : {}),
      });

      if (!outcome.allow) {
        return {
          approved: false,
          blocked: false,
          reason: outcome.feedback ? `Denied by user: ${outcome.feedback}` : "Denied by user.",
        };
      }

      const scope = outcome.scope ?? "once";
      opts.onHashApproved?.(decision.approvalHash, scope);
      return {
        approved: true,
        scope,
        approvedHash: decision.approvalHash,
        ...(outcome.feedback ? { reason: outcome.feedback } : {}),
      };
    },
  };
}

export interface McpMachineContextOptions {
  callerId?: string;
  sessionId?: string;
  cwd?: string;
  workspaceRoot?: string;
  preAuthorized?: boolean;
  policy?: MachinePolicy;
  leaseTimeoutMs?: number;
  noWait?: boolean;
  signal?: AbortSignal;
}

export function createMcpMachineContext(
  opts: McpMachineContextOptions = {},
): MachineCallerContext {
  return {
    callerType: "mcp",
    callerId: opts.callerId ?? "mcp-client",
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {}),
    ...(opts.policy ? { policy: opts.policy } : {}),
    ...(opts.preAuthorized !== undefined ? { preAuthorized: opts.preAuthorized } : {}),
    ...(opts.leaseTimeoutMs !== undefined ? { leaseTimeoutMs: opts.leaseTimeoutMs } : {}),
    ...(opts.noWait !== undefined ? { noWait: opts.noWait } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    approvalMode: opts.preAuthorized ? "allowAll" : "onRequest",
    authorize: async (req: ApprovalRequest): Promise<ApprovalDecision> => {
      if (opts.preAuthorized && !req.forcePrompt) {
        return {
          approved: true,
          scope: "session",
          ...(req.approvalHash ? { approvedHash: req.approvalHash } : {}),
        };
      }
      return {
        approved: false,
        blocked: true,
        reason: req.reason || "Action requires interactive human confirmation",
      };
    },
  };
}
