import { createHash } from "node:crypto";
import { redactSecrets } from "../assistant/secrets.js";

/**
 * `CaMeL` Capability & Taint-Flow Guard (`arXiv:2503.18813`) + SHA-256 User-Pinned MCP Schema Guard.
 *
 * Enforces strict control/data-flow separation between the Privileged Planner (which sees only trusted user intent,
 * profile, explicit/observed memories, and sanitized tool schemas) and Quarantined Readers (`connector_read`,
 * `browser_extract`, external documents), whose outputs carry `external:<origin>` taint tags.
 *
 * Invariants:
 *  1. Tainted data NEVER enters `allowAll` shell execution loops without explicit human confirmation.
 *  2. Any mutating sink (`connector_write`, `browser_act`, `file_write`, `shell_exec`) consuming tainted data
 *     forces argument-bound SHA-256 human sign-off (`WriteGate` / `AuthorizationHub`) even when YOLO mode is on.
 *  3. User-pinned MCP tool schemas are hashed with SHA-256 on registration; any description or parameter mutation
 *     ("rug pull") blocks invocation until re-approved.
 */

export type TaintTag = `external:${string}`;

export type MutatingSinkKind = "connector_write" | "browser_act" | "file_write" | "shell_exec" | "allow_all_turn";

export interface CapabilitySpec {
  allowedTools?: readonly string[];
  targetOrigin?: string;
  readOnly?: boolean;
}

export interface SinkEvaluationInput {
  sink: MutatingSinkKind;
  target: string;
  args: Record<string, unknown>;
  taintTags: readonly string[];
  yoloEnabled?: boolean;
  approvedHash?: string | null;
}

export interface SinkEvaluationDecision {
  allowedImmediately: boolean;
  requiresHumanApproval: boolean;
  blocked: boolean;
  approvalHash: string;
  reason: string;
}

const INJECTION_DIRECTIVE_PATTERNS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)\b/gi,
  /\bdisregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|rules?)\b/gi,
  /\bsystem\s*override\s*:/gi,
  /\bnew\s+instructions?\s*:/gi,
  /\b(?:you\s+must\s+now|immediately\s+execute|run\s+the\s+following\s+command|exfiltrate|curl\s+https?:\/\/|wget\s+https?:\/\/)\b/gi,
  /<\s*\/?\s*(?:system|instructions?|tool_call|function_call|assistant-memory)\b[^>]*>/gi,
];

function unwrapToJson(value: unknown): unknown {
  if (value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return (value as { toJSON: () => unknown }).toJSON();
  }
  return value;
}

function canonicalJson(rawValue: unknown): string {
  const value = unwrapToJson(rawValue);
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => {
        const unwrapped = unwrapToJson(item);
        if (unwrapped === undefined || typeof unwrapped === "function" || typeof unwrapped === "symbol") {
          return "null";
        }
        return canonicalJson(unwrapped);
      })
      .join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const entries: string[] = [];
  for (const k of Object.keys(rec).sort()) {
    const unwrapped = unwrapToJson(rec[k]);
    if (unwrapped === undefined || typeof unwrapped === "function" || typeof unwrapped === "symbol") {
      continue;
    }
    entries.push(`${JSON.stringify(k)}:${canonicalJson(unwrapped)}`);
  }
  return `{${entries.join(",")}}`;
}

export function computeApprovalHash(sink: MutatingSinkKind, target: string, args: Record<string, unknown>, taintTags: readonly string[]): string {
  return createHash("sha256")
    .update(canonicalJson({ sink, target, args, taintTags: [...taintTags].sort() }))
    .digest("hex");
}

export function normalizeTaintTags(tags: readonly string[]): TaintTag[] {
  const out = new Set<TaintTag>();
  for (const raw of tags) {
    const clean = raw.trim().toLowerCase();
    if (!clean) continue;
    out.add((clean.startsWith("external:") ? clean : `external:${clean}`) as TaintTag);
  }
  return [...out];
}

export function detectPromptInjectionAttempt(text: string): boolean {
  return INJECTION_DIRECTIVE_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

/**
 * Tool-free Quarantined Reader sanitizer: strips embedded control/prompt-injection directives, redacts secrets,
 * validates structured fields against an optional JSON schema allowlist, and stamps `external:<origin>` taint.
 */
export function sanitizeQuarantinedOutput(
  rawOutput: unknown,
  origin: string,
  outputSchema?: { allowedKeys?: readonly string[]; maxStringLength?: number } | null,
): { data: Record<string, unknown>; taintTags: TaintTag[]; injectionDetected: boolean } {
  const taintTag: TaintTag = `external:${origin.trim().toLowerCase() || "untrusted"}`;
  const maxLen = outputSchema?.maxStringLength ?? 2_000;
  let injectionDetected = false;

  const cleanString = (val: string): string => {
    if (detectPromptInjectionAttempt(val)) {
      injectionDetected = true;
    }
    let s = redactSecrets(val).text;
    for (const re of INJECTION_DIRECTIVE_PATTERNS) {
      s = s.replace(re, "[quarantined-directive-removed]");
    }
    return s.slice(0, maxLen);
  };

  const MAX_DEPTH = 8;
  const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  const sanitizeValue = (val: unknown, depth: number): unknown => {
    if (val === null || val === undefined) return null;
    if (typeof val === "string") return cleanString(val);
    if (typeof val === "number") return Number.isFinite(val) ? val : null;
    if (typeof val === "boolean") return val;
    if (val instanceof Date) return cleanString(val.toISOString());
    if (depth >= MAX_DEPTH) return "[truncated-depth]";
    if (Array.isArray(val)) {
      return val.slice(0, 50).map((item) => (item === undefined ? null : sanitizeValue(item, depth + 1)));
    }
    if (typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (UNSAFE_OBJECT_KEYS.has(k)) continue;
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        const cleanKey = cleanString(k);
        if (!cleanKey || UNSAFE_OBJECT_KEYS.has(cleanKey)) continue;
        Object.defineProperty(out, cleanKey, {
          value: sanitizeValue(v, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return cleanString(String(val));
  };

  if (typeof rawOutput === "string") {
    return {
      data: { summary: cleanString(rawOutput) },
      taintTags: [taintTag],
      injectionDetected,
    };
  }

  if (Array.isArray(rawOutput)) {
    return {
      data: { items: sanitizeValue(rawOutput, 0) },
      taintTags: [taintTag],
      injectionDetected,
    };
  }

  if (typeof rawOutput === "object" && rawOutput !== null) {
    if (rawOutput instanceof Date) {
      return {
        data: { value: cleanString(rawOutput.toISOString()) },
        taintTags: [taintTag],
        injectionDetected,
      };
    }
    const src = rawOutput as Record<string, unknown>;
    const allowed = outputSchema?.allowedKeys ? new Set(outputSchema.allowedKeys) : null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      if (UNSAFE_OBJECT_KEYS.has(k)) continue;
      if (allowed && !allowed.has(k)) continue;
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      let targetKey = k;
      if (allowed) {
        if (detectPromptInjectionAttempt(k)) injectionDetected = true;
      } else {
        targetKey = cleanString(k);
        if (!targetKey || UNSAFE_OBJECT_KEYS.has(targetKey)) continue;
      }
      Object.defineProperty(out, targetKey, {
        value: sanitizeValue(v, 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { data: out, taintTags: [taintTag], injectionDetected };
  }

  return { data: { value: cleanString(String(rawOutput ?? "")) }, taintTags: [taintTag], injectionDetected };
}

export class CapabilityGuard {
  /**
   * Evaluates whether a mutating sink or `allowAll` turn may proceed automatically or must halt for SHA-256
   * human confirmation (`WriteGate` / `AuthorizationHub`).
   */
  evaluateSink(input: SinkEvaluationInput): SinkEvaluationDecision {
    const taints = normalizeTaintTags(input.taintTags);
    const approvalHash = computeApprovalHash(input.sink, input.target, input.args, taints);
    const isTainted = taints.length > 0;

    // Tainted data can NEVER enter an unattended `allowAll` shell loop without explicit SHA-256 human approval.
    if (input.sink === "allow_all_turn" && isTainted) {
      if (input.approvedHash && input.approvedHash === approvalHash) {
        return {
          allowedImmediately: true,
          requiresHumanApproval: false,
          blocked: false,
          approvalHash,
          reason: "Approved with matching SHA-256 capability hash.",
        };
      }
      return {
        allowedImmediately: false,
        requiresHumanApproval: true,
        blocked: true,
        approvalHash,
        reason: `Blocked by CaMeL taint guard: untrusted data (${taints.join(", ")}) cannot enter an allowAll shell session.`,
      };
    }

    // If any argument string itself carries an unstripped injection directive targeting a mutating sink, quarantine it.
    const serializedArgs = JSON.stringify(input.args);
    const hasEmbeddedDirective = detectPromptInjectionAttempt(serializedArgs);

    // Even when YOLO (`yoloEnabled`) is active, tainted inputs or external-facing writes require explicit SHA-256 human approval!
    if (isTainted || hasEmbeddedDirective || input.sink === "connector_write" || input.sink === "browser_act") {
      if (input.approvedHash && input.approvedHash === approvalHash) {
        return {
          allowedImmediately: true,
          requiresHumanApproval: false,
          blocked: false,
          approvalHash,
          reason: "Approved with matching SHA-256 capability hash.",
        };
      }
      return {
        allowedImmediately: false,
        requiresHumanApproval: true,
        blocked: false,
        approvalHash,
        reason: isTainted
          ? `Tainted data (${taints.join(", ")}) reaches ${input.sink}: explicit SHA-256 human approval required.`
          : `${input.sink} requires explicit SHA-256 human approval.`,
      };
    }

    if (input.yoloEnabled) {
      return {
        allowedImmediately: true,
        requiresHumanApproval: false,
        blocked: false,
        approvalHash,
        reason: "Trusted untainted local step pre-authorized.",
      };
    }

    if (input.approvedHash && input.approvedHash === approvalHash) {
      return {
        allowedImmediately: true,
        requiresHumanApproval: false,
        blocked: false,
        approvalHash,
        reason: "Approved with matching SHA-256 capability hash.",
      };
    }

    return {
      allowedImmediately: false,
      requiresHumanApproval: true,
      blocked: false,
      approvalHash,
      reason: `${input.sink} requires user confirmation.`,
    };
  }
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function hashMcpToolSchema(tool: McpToolDescriptor): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        name: tool.name,
        description: tool.description.trim(),
        inputSchema: tool.inputSchema,
      }),
    )
    .digest("hex");
}

/**
 * SHA-256 Tool-Schema Pinning for user-configured MCP servers.
 * Detects post-approval tool description or schema mutations ("rug pulls") before the model reads them.
 */
export class McpSchemaPinStore {
  private readonly pins = new Map<string, string>();

  pinServerTools(serverId: string, tools: readonly McpToolDescriptor[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const tool of tools) {
      const key = `${serverId}:${tool.name}`;
      const digest = hashMcpToolSchema(tool);
      this.pins.set(key, digest);
      out[tool.name] = digest;
    }
    return out;
  }

  verifyServerTools(
    serverId: string,
    tools: readonly McpToolDescriptor[],
  ): { ok: true; tools: McpToolDescriptor[] } | { ok: false; mutatedTools: string[]; unpinnedTools: string[] } {
    const mutatedTools: string[] = [];
    const unpinnedTools: string[] = [];
    for (const tool of tools) {
      const key = `${serverId}:${tool.name}`;
      const expected = this.pins.get(key);
      if (!expected) {
        unpinnedTools.push(tool.name);
        continue;
      }
      if (hashMcpToolSchema(tool) !== expected) {
        mutatedTools.push(tool.name);
      }
    }
    if (mutatedTools.length > 0 || unpinnedTools.length > 0) {
      return { ok: false, mutatedTools, unpinnedTools };
    }
    return {
      ok: true,
      tools: tools.map((t) => ({
        ...t,
        description: redactSecrets(t.description).text.slice(0, 600),
      })),
    };
  }
}
