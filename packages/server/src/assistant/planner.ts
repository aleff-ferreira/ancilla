import { isIP } from "node:net";
import { isRestrictedAssistantUrl } from "../browser/sites.js";
import { validateCheckCommand } from "./brain-step.js";
import { isForbiddenEmbeddingIp } from "./embed.js";
import { matchProceduralSkill } from "./innerThoughts.js";
import type { MemoryStore } from "./store.js";
import { ValidationError } from "./store.js";
import { parseVerifier, type Effect, type Verifier } from "./tasks.js";
import { GLOBAL, type Scope } from "./types.js";

/**
 * Privileged `CaMeL` Multi-Resource DAG Planner (`arXiv:2503.18813`).
 *
 * Operates exclusively on trusted user intent, profile policy, explicit/observed memories, and replay-verified
 * `procedural_skills` — never raw untrusted email/web/PR bodies.
 */

export type DagStepKind =
  | "provider_turn"
  | "connector_read"
  | "connector_write"
  | "browser_extract"
  | "browser_act"
  | "deep_research"
  | "verify_command";

export const DAG_STEP_KINDS: readonly DagStepKind[] = [
  "provider_turn",
  "connector_read",
  "connector_write",
  "browser_extract",
  "browser_act",
  "deep_research",
  "verify_command",
];

export interface DagStepPlan {
  title: string;
  stepKind: DagStepKind;
  prompt: string | null;
  effect: Effect;
  dependsOn: number[];
  capabilitySpec: Record<string, unknown> | null;
  outputSchema: Record<string, unknown> | null;
  fallbackOnFail: string | null;
  maxRetries: number;
  verifier: Verifier | null;
}

export function validateDagTopology(steps: ReadonlyArray<{ dependsOn: readonly number[] }>): number[] {
  const n = steps.length;
  const inDegree = new Int32Array(n);
  const dependents: number[][] = Array.from({ length: n }, () => []);

  for (let i = 0; i < n; i++) {
    const deps = steps[i]?.dependsOn ?? [];
    const seen = new Set<number>();
    for (const d of deps) {
      if (!Number.isInteger(d) || d < 0 || d >= n || d === i) {
        throw new ValidationError(`steps[${i}].dependsOn`, `dependsOn index ${d} must reference a distinct step between 0 and ${n - 1}`);
      }
      if (seen.has(d)) continue;
      seen.add(d);
      inDegree[i] = (inDegree[i] ?? 0) + 1;
      dependents[d]!.push(i);
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < n; i++) {
    if ((inDegree[i] ?? 0) === 0) queue.push(i);
  }

  const order: number[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    order.push(u);
    for (const v of dependents[u]!) {
      inDegree[v] = (inDegree[v] ?? 0) - 1;
      if (inDegree[v] === 0) queue.push(v);
    }
  }

  if (order.length !== n) {
    throw new ValidationError("steps", "steps.dependsOn contains a dependency cycle; task plans must form a DAG");
  }
  return order;
}

const SHELL_CHAIN_RE = /[;&|`\r\n]|\$\(/;
const INTERNAL_BROWSE_SUFFIXES = [".localhost", ".local", ".internal", ".arpa", ".ts.net", ".lan"];
const MAX_TASK_URL_CHARS = 2048;

export function validateAssistantBrowseUrl(rawUrl: unknown, field = "url"): string {
  if (typeof rawUrl !== "string") {
    throw new ValidationError(field, `${field} must be a URL string`);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_TASK_URL_CHARS) {
    throw new ValidationError(field, `${field} must be a non-empty http:// or https:// URL up to ${MAX_TASK_URL_CHARS} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(field, `${field} must be a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(field, `${field} must use http:// or https://`);
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError(field, `${field} must not include embedded credentials`);
  }
  if (isRestrictedAssistantUrl(trimmed)) {
    throw new ValidationError(
      field,
      "Automated assistant browsing is disabled on Meta consumer sites; open it in your own Browser tab instead.",
    );
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").trim().toLowerCase().replace(/\.+$/, "");
  const hostNoZone = host.split("%")[0] ?? "";
  if (
    !host ||
    host === "localhost" ||
    INTERNAL_BROWSE_SUFFIXES.some((suffix) => host.endsWith(suffix)) ||
    (isIP(hostNoZone) === 0 && !host.includes("."))
  ) {
    throw new ValidationError(field, `${field} must not target localhost, single-label, or internal network hosts`);
  }
  if (isIP(hostNoZone) !== 0 && isForbiddenEmbeddingIp(host, { allowLoopback: false })) {
    throw new ValidationError(field, `${field} must not target a private, loopback, link-local, or restricted IP address`);
  }
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateVerifyCommandSpec(spec: Record<string, unknown> | null): { program: string; args: string[] } {
  const program = typeof spec?.["program"] === "string" ? spec["program"] : "";
  const args = spec?.["args"] ?? [];
  const checked = validateCheckCommand(program, args);
  if (!checked.ok) {
    throw new ValidationError("capabilitySpec", checked.reason);
  }
  for (const arg of checked.args) {
    if (SHELL_CHAIN_RE.test(arg)) {
      throw new ValidationError("capabilitySpec.args", `Argument '${arg}' is not permitted in a read-only verify_command step.`);
    }
  }
  return { program: checked.program, args: checked.args };
}

/**
 * Synthesizes a multi-resource DAG plan from trusted user intent and optional `procedural_skills`.
 * External reads (`connector_read`, `browser_extract`) are isolated into tool-free Quarantined Reader nodes.
 */
export function buildPrivilegedPlan(input: {
  goal: string;
  cwd: string;
  allowWrites: boolean;
  connectors?: readonly string[];
  urls?: readonly string[];
  verifyCommand?: { program: string; args?: string[] } | null;
  store?: MemoryStore;
}): DagStepPlan[] {
  const scope: Scope = input.cwd ? { kind: "project", key: input.cwd } : GLOBAL;
  if (input.store) {
    const skill = matchProceduralSkill(input.store, input.goal, scope);
    if (skill) {
      try {
        const parsed = JSON.parse(skill.stepsJson) as unknown;
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.length <= 16) {
          const replayed: DagStepPlan[] = parsed.map((raw, idx) => {
            if (!isPlainObject(raw)) {
              throw new ValidationError(`skill.steps[${idx}]`, "replayed skill step must be an object");
            }
            const stepKindRaw = raw["stepKind"] ?? "provider_turn";
            if (typeof stepKindRaw !== "string" || !DAG_STEP_KINDS.includes(stepKindRaw as DagStepKind)) {
              throw new ValidationError(`skill.steps[${idx}].stepKind`, "invalid stepKind in replayed skill");
            }
            const stepKind = stepKindRaw as DagStepKind;
            const rawEffect = raw["effect"];
            if (rawEffect !== undefined && rawEffect !== "read" && rawEffect !== "write") {
              throw new ValidationError(`skill.steps[${idx}].effect`, "invalid effect in replayed skill");
            }
            const effect: Effect =
              stepKind === "connector_write" || stepKind === "browser_act"
                ? "write"
                : stepKind === "connector_read" || stepKind === "browser_extract" || stepKind === "verify_command"
                  ? "read"
                  : rawEffect === "write"
                    ? "write"
                    : "read";
            if (effect === "write" && !input.allowWrites) {
              throw new ValidationError(`skill.steps[${idx}].effect`, "replayed skill requires writes when allowWrites is false");
            }
            const rawDeps = raw["dependsOn"];
            let dependsOn: number[];
            if (rawDeps === undefined) {
              dependsOn = idx > 0 ? [idx - 1] : [];
            } else {
              if (!Array.isArray(rawDeps) || rawDeps.some((n) => typeof n !== "number" || !Number.isInteger(n))) {
                throw new ValidationError(`skill.steps[${idx}].dependsOn`, "invalid dependsOn in replayed skill");
              }
              dependsOn = [...(rawDeps as number[])];
            }
            const rawCap = raw["capabilitySpec"];
            if (rawCap !== undefined && rawCap !== null && !isPlainObject(rawCap)) {
              throw new ValidationError(`skill.steps[${idx}].capabilitySpec`, "capabilitySpec must be an object or null");
            }
            let capabilitySpec: Record<string, unknown> | null = rawCap ? { ...rawCap } : null;
            if (stepKind === "verify_command") {
              capabilitySpec = validateVerifyCommandSpec(capabilitySpec);
            } else if (stepKind === "browser_extract" || stepKind === "browser_act") {
              const validUrl = validateAssistantBrowseUrl(
                capabilitySpec?.["url"],
                `skill.steps[${idx}].capabilitySpec.url`,
              );
              capabilitySpec = { ...(capabilitySpec ?? {}), url: validUrl };
            }
            const rawSchema = raw["outputSchema"];
            if (rawSchema !== undefined && rawSchema !== null && !isPlainObject(rawSchema)) {
              throw new ValidationError(`skill.steps[${idx}].outputSchema`, "outputSchema must be an object or null");
            }
            const rawRetries = raw["maxRetries"];
            const maxRetries =
              typeof rawRetries === "number" && Number.isFinite(rawRetries)
                ? Math.max(0, Math.min(5, Math.floor(rawRetries)))
                : 2;
            const rawVerifier = raw["verifier"];
            const verifier =
              rawVerifier === undefined || rawVerifier === null
                ? null
                : parseVerifier(rawVerifier, `skill.steps[${idx}].verifier`);
            return {
              title: String(raw["title"] ?? `Step ${idx + 1}`).slice(0, 200),
              stepKind,
              prompt: typeof raw["prompt"] === "string" ? raw["prompt"] : null,
              effect,
              dependsOn,
              capabilitySpec,
              outputSchema: rawSchema ? { ...rawSchema } : null,
              fallbackOnFail: typeof raw["fallbackOnFail"] === "string" ? raw["fallbackOnFail"].slice(0, 200) : null,
              maxRetries,
              verifier,
            };
          });
          validateDagTopology(replayed);
          return replayed;
        }
      } catch {
        // Fall through to fresh plan synthesis.
      }
    }
  }

  const steps: DagStepPlan[] = [];
  const readerIndices: number[] = [];

  for (const conn of input.connectors ?? []) {
    readerIndices.push(steps.length);
    steps.push({
      title: `Read context from ${conn}`,
      stepKind: "connector_read",
      prompt: `Extract structured facts relevant to: ${input.goal}`,
      effect: "read",
      dependsOn: [],
      capabilitySpec: { connector: conn, readOnly: true },
      outputSchema: { allowedKeys: ["summary", "items", "identifiers"] },
      fallbackOnFail: null,
      maxRetries: 2,
      verifier: null,
    });
  }

  for (const [idx, rawUrl] of (input.urls ?? []).entries()) {
    const url = validateAssistantBrowseUrl(rawUrl, `urls[${idx}]`);
    readerIndices.push(steps.length);
    steps.push({
      title: `Extract page facts from ${url.slice(0, 80)}`,
      stepKind: "browser_extract",
      prompt: `Extract structured facts from ${url} relevant to: ${input.goal}`,
      effect: "read",
      dependsOn: [],
      capabilitySpec: { url, readOnly: true },
      outputSchema: { allowedKeys: ["summary", "title", "url"] },
      fallbackOnFail: null,
      maxRetries: 2,
      verifier: null,
    });
  }

  const mainIdx = steps.length;
  steps.push({
    title: input.goal.slice(0, 120),
    stepKind: "provider_turn",
    prompt: input.goal,
    effect: input.allowWrites ? "write" : "read",
    dependsOn: [...readerIndices],
    capabilitySpec: null,
    outputSchema: null,
    fallbackOnFail: null,
    maxRetries: 2,
    verifier: null,
  });

  if (input.verifyCommand) {
    const validCmd = validateVerifyCommandSpec(input.verifyCommand);
    steps.push({
      title: `Verify with ${validCmd.program} ${validCmd.args.join(" ")}`.trim().slice(0, 120),
      stepKind: "verify_command",
      prompt: null,
      effect: "read",
      dependsOn: [mainIdx],
      capabilitySpec: validCmd,
      outputSchema: null,
      fallbackOnFail: null,
      maxRetries: 1,
      verifier: null,
    });
  }

  validateDagTopology(steps);
  return steps;
}
