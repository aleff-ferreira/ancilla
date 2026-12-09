import {
  CapabilityGuard,
  normalizeTaintTags,
  sanitizeQuarantinedOutput,
  type MutatingSinkKind,
  type TaintTag,
} from "../security/capabilityGuard.js";
import { validateVerifyCommandSpec, validateDagTopology, type DagStepKind, type DagStepPlan } from "./planner.js";

/**
 * Heterogeneous Checkpointed `DAG` Executor (`arXiv:2503.18813`).
 *
 * Executes multi-resource plans (`provider_turn`, `connector_read`, `connector_write`, `browser_extract`,
 * `browser_act`, `deep_research`, `verify_command`) in topological dependency order, propagating taint tags
 * from Quarantined Readers (`connector_read`, `browser_extract`), checkpointing `outputJson` on every node so
 * crash recovery resumes from the last completed node, and enforcing SHA-256 `CapabilityGuard` approval before
 * any mutating sink or `allowAll` turn.
 */

export interface DagRuntimeNode extends DagStepPlan {
  id: string;
  ord: number;
  status: "pending" | "running" | "done" | "failed" | "blocked_approval" | "skipped";
  outputJson: Record<string, unknown> | null;
  taintTags: TaintTag[];
  attempts: number;
  approvalHash?: string | null;
  error?: string | null;
}

export interface DagAdapterHandlers {
  providerTurn?: (node: DagRuntimeNode, upstreamOutputs: Record<number, Record<string, unknown>>) => Promise<Record<string, unknown> | string>;
  connectorRead?: (connector: string, prompt: string, spec: Record<string, unknown>) => Promise<unknown>;
  connectorWrite?: (connector: string, args: Record<string, unknown>, approvalHash: string) => Promise<Record<string, unknown>>;
  browserExtract?: (url: string, prompt: string) => Promise<unknown>;
  browserAct?: (url: string, action: Record<string, unknown>, approvalHash: string) => Promise<Record<string, unknown>>;
  deepResearch?: (question: string, resumeRunId?: string | null) => Promise<Record<string, unknown>>;
  verifyCommand?: (program: string, args: string[]) => Promise<{ exitCode: number; output: string }>;
}

export interface DagRunOutcome {
  status: "completed" | "blocked_approval" | "failed";
  nodes: DagRuntimeNode[];
  blockedNodeId: string | null;
  requiredApprovalHash: string | null;
  reason: string;
}

function stepSinkKind(kind: DagStepKind, allowAllTurn: boolean): MutatingSinkKind | null {
  switch (kind) {
    case "connector_write":
      return "connector_write";
    case "browser_act":
      return "browser_act";
    case "provider_turn":
      return allowAllTurn ? "allow_all_turn" : null;
    default:
      return null;
  }
}

export class DagHandlerUnavailableError extends Error {
  readonly nonRetryable = true;
  constructor(stepKind: DagStepKind) {
    super(`DAG handler for '${stepKind}' is not configured.`);
    this.name = "DagHandlerUnavailableError";
  }
}

export class DagExecutor {
  private readonly guard = new CapabilityGuard();

  createNodes(plans: readonly DagStepPlan[]): DagRuntimeNode[] {
    validateDagTopology(plans);
    return plans.map((p, idx) => ({
      ...p,
      id: `step_${idx}`,
      ord: idx,
      status: "pending",
      outputJson: null,
      taintTags: [],
      attempts: 0,
      approvalHash: null,
      error: null,
    }));
  }

  /**
   * Runs or resumes a checkpointed DAG from `nodes` (skipping already `done` nodes on crash recovery!),
   * propagating taint tags along `dependsOn` edges and halting for SHA-256 approval when `CapabilityGuard` demands it.
   */
  async execute(
    nodesInput: readonly DagRuntimeNode[],
    handlers: DagAdapterHandlers,
    opts: {
      yoloEnabled?: boolean;
      allowAllShell?: boolean;
      approvedHashes?: ReadonlySet<string>;
      onCheckpoint?: (nodes: readonly DagRuntimeNode[]) => void;
    } = {},
  ): Promise<DagRunOutcome> {
    const order = validateDagTopology(nodesInput);
    const nodes: DagRuntimeNode[] = nodesInput.map((n) => ({ ...n, taintTags: [...n.taintTags] }));

    for (const idx of order) {
      const node = nodes[idx]!;
      // Crash-recovery checkpointing: already-completed nodes keep their `outputJson` and `taintTags` without re-running!
      if (node.status === "done") {
        continue;
      }

      // Propagate upstream taint tags and outputs from `dependsOn`.
      const upstreamTaints: string[] = [...node.taintTags];
      const upstreamOutputs: Record<number, Record<string, unknown>> = {};
      for (const depIdx of node.dependsOn) {
        const dep = nodes[depIdx]!;
        if (dep.status !== "done" && dep.status !== "skipped") {
          return {
            status: "failed",
            nodes,
            blockedNodeId: node.id,
            requiredApprovalHash: null,
            reason: `Upstream dependency step ${depIdx} (${dep.title}) is ${dep.status}.`,
          };
        }
        if (dep.status === "done") {
          upstreamTaints.push(...dep.taintTags);
          if (dep.outputJson) upstreamOutputs[depIdx] = dep.outputJson;
        }
      }
      node.taintTags = normalizeTaintTags(upstreamTaints);

      // Enforce `CaMeL` `CapabilityGuard` before any mutating sink or `allowAll` turn!
      const sink = stepSinkKind(
        node.stepKind,
        Boolean(opts.allowAllShell || (opts.yoloEnabled && node.effect === "write")),
      );
      let verifiedApprovalHash = "";
      if (sink) {
        const candidateArgs: Record<string, unknown> = {
          ...(node.capabilitySpec ?? {}),
          ...(node.prompt ? { prompt: node.prompt } : {}),
          upstreamOutputs,
        };
        const target = String(node.capabilitySpec?.["connector"] ?? node.capabilitySpec?.["url"] ?? node.title);
        const probeDecision = this.guard.evaluateSink({
          sink,
          target,
          args: candidateArgs,
          taintTags: node.taintTags,
          yoloEnabled: opts.yoloEnabled,
          approvedHash: null,
        });
        const matchedApproved = opts.approvedHashes?.has(probeDecision.approvalHash) ? probeDecision.approvalHash : null;
        const decision = matchedApproved
          ? this.guard.evaluateSink({
              sink,
              target,
              args: candidateArgs,
              taintTags: node.taintTags,
              yoloEnabled: opts.yoloEnabled,
              approvedHash: matchedApproved,
            })
          : probeDecision;

        if (!decision.allowedImmediately) {
          node.status = "blocked_approval";
          node.approvalHash = decision.approvalHash;
          node.error = decision.reason;
          opts.onCheckpoint?.(nodes);
          return {
            status: "blocked_approval",
            nodes,
            blockedNodeId: node.id,
            requiredApprovalHash: decision.approvalHash,
            reason: decision.reason,
          };
        }
        verifiedApprovalHash = decision.approvalHash;
      }

      node.status = "running";
      const maxAttempts = Math.max(1, 1 + Math.max(0, node.maxRetries));
      let lastErrorMsg = "";
      let succeeded = false;
      let nonRetryable = false;

      while (node.attempts < maxAttempts && !succeeded) {
        node.attempts += 1;
        try {
          if (node.stepKind === "connector_read") {
            const connector = String(node.capabilitySpec?.["connector"] ?? "connector");
            if (!handlers.connectorRead) throw new DagHandlerUnavailableError("connector_read");
            const raw = await handlers.connectorRead(connector, node.prompt ?? node.title, node.capabilitySpec ?? {});
            const quarantined = sanitizeQuarantinedOutput(raw, connector, node.outputSchema as { allowedKeys?: string[] } | null);
            node.outputJson = quarantined.data;
            node.taintTags = normalizeTaintTags([...node.taintTags, ...quarantined.taintTags]);
          } else if (node.stepKind === "browser_extract") {
            const url = String(node.capabilitySpec?.["url"] ?? "");
            if (!handlers.browserExtract) throw new DagHandlerUnavailableError("browser_extract");
            const raw = await handlers.browserExtract(url, node.prompt ?? node.title);
            const quarantined = sanitizeQuarantinedOutput(raw, "web", node.outputSchema as { allowedKeys?: string[] } | null);
            node.outputJson = quarantined.data;
            node.taintTags = normalizeTaintTags([...node.taintTags, ...quarantined.taintTags]);
          } else if (node.stepKind === "connector_write") {
            const connector = String(node.capabilitySpec?.["connector"] ?? "connector");
            if (!handlers.connectorWrite) throw new DagHandlerUnavailableError("connector_write");
            const args = { ...(node.capabilitySpec ?? {}), upstreamOutputs };
            node.outputJson = await handlers.connectorWrite(connector, args, verifiedApprovalHash);
          } else if (node.stepKind === "browser_act") {
            const url = String(node.capabilitySpec?.["url"] ?? "");
            if (!handlers.browserAct) throw new DagHandlerUnavailableError("browser_act");
            const action = { ...(node.capabilitySpec ?? {}), upstreamOutputs };
            node.outputJson = await handlers.browserAct(url, action, verifiedApprovalHash);
          } else if (node.stepKind === "deep_research") {
            if (!handlers.deepResearch) throw new DagHandlerUnavailableError("deep_research");
            const resumeId = typeof node.capabilitySpec?.["resumeRunId"] === "string" ? node.capabilitySpec["resumeRunId"] : null;
            node.outputJson = await handlers.deepResearch(node.prompt ?? node.title, resumeId);
          } else if (node.stepKind === "verify_command") {
            const { program, args } = validateVerifyCommandSpec(node.capabilitySpec);
            if (!handlers.verifyCommand) {
              throw new DagHandlerUnavailableError("verify_command");
            }
            const checkRes = await handlers.verifyCommand(program, args);
            node.outputJson = { exitCode: checkRes.exitCode, output: checkRes.output.slice(0, 2_000) };
            if (checkRes.exitCode !== 0) {
              throw new Error(`${program} ${args.join(" ")} exited with code ${checkRes.exitCode}`);
            }
          } else {
            const out = handlers.providerTurn ? await handlers.providerTurn(node, upstreamOutputs) : { ok: true };
            node.outputJson = typeof out === "string" ? { text: out } : out;
          }

          succeeded = true;
          node.status = "done";
          node.error = null;
          opts.onCheckpoint?.(nodes);
        } catch (err) {
          lastErrorMsg = err instanceof Error ? err.message : String(err);
          if (err instanceof DagHandlerUnavailableError) {
            nonRetryable = true;
            break;
          }
        }
      }

      if (!succeeded) {
        if (!nonRetryable && node.fallbackOnFail && node.effect === "read") {
          node.outputJson = { summary: node.fallbackOnFail, fallbackUsed: true, error: lastErrorMsg };
          node.status = "done";
          node.error = null;
          opts.onCheckpoint?.(nodes);
          continue;
        }
        node.status = "failed";
        node.error = lastErrorMsg;
        opts.onCheckpoint?.(nodes);
        return {
          status: "failed",
          nodes,
          blockedNodeId: node.id,
          requiredApprovalHash: null,
          reason: lastErrorMsg,
        };
      }
    }

    return {
      status: "completed",
      nodes,
      blockedNodeId: null,
      requiredApprovalHash: null,
      reason: "All DAG steps completed.",
    };
  }
}
