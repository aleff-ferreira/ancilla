import { validateCheckCommand } from "./brain-step.js";
import { matchProceduralSkill } from "./innerThoughts.js";
import type { MemoryStore } from "./store.js";
import { ValidationError } from "./store.js";
import type { Effect, Verifier } from "./tasks.js";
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

const DANGEROUS_VERIFY_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "exec", "dlx"]);
const SHELL_CHAIN_RE = /[;&|`\r\n]|\$\(/;

export function validateVerifyCommandSpec(spec: Record<string, unknown> | null): { program: string; args: string[] } {
  const program = typeof spec?.["program"] === "string" ? spec["program"] : "";
  const args = spec?.["args"] ?? [];
  const checked = validateCheckCommand(program, args);
  if (!checked.ok) {
    throw new ValidationError("capabilitySpec", checked.reason);
  }
  for (const arg of checked.args) {
    if (DANGEROUS_VERIFY_FLAGS.has(arg.trim()) || SHELL_CHAIN_RE.test(arg)) {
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
        const parsed = JSON.parse(skill.stepsJson) as Array<Partial<DagStepPlan>>;
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((st, idx) => ({
            title: String(st.title ?? `Step ${idx + 1}`).slice(0, 200),
            stepKind: DAG_STEP_KINDS.includes(st.stepKind as DagStepKind) ? (st.stepKind as DagStepKind) : "provider_turn",
            prompt: typeof st.prompt === "string" ? st.prompt : null,
            effect: st.effect === "write" && input.allowWrites ? "write" : "read",
            dependsOn: Array.isArray(st.dependsOn) ? st.dependsOn.filter((n): n is number => typeof n === "number") : idx > 0 ? [idx - 1] : [],
            capabilitySpec: st.capabilitySpec ?? null,
            outputSchema: st.outputSchema ?? null,
            fallbackOnFail: typeof st.fallbackOnFail === "string" ? st.fallbackOnFail : null,
            maxRetries: typeof st.maxRetries === "number" ? st.maxRetries : 2,
            verifier: st.verifier ?? null,
          }));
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

  for (const url of input.urls ?? []) {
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
