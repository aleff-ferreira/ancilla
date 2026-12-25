import { computeSemanticDigest, extractFileReferencesFromText } from "./resilience.js";
import { resolveModelLineage } from "./profile.js";
import type { ProviderIsolationTier } from "../providers/types.js";
import type {
  AgentFamily,
  AtomicClaim,
  ClaimJudgment,
  CompiledExecutorSpec,
  CriterionEvaluationRecord,
  EvidenceSourceRef,
  ExecutorMode,
  OrchestratorArtifact,
  OrchestratorCertaintyMetrics,
  OrchestratorHypothesis,
  OrchestratorMissionItem,
  OrchestratorWaveDecision,
  OrchestratorWorkspaceAccess,
  PlannedDispatch,
  VerdictReading,
  VerificationVerdict,
} from "./types.js";
import type { HarborVerificationSummary, TaintTag } from "./txnTypes.js";

/**
 * Strict JSON Schema for the Lead's reading of a check that did not state its verdict. The objection comes first: a
 * reader that has to name it before the verdict overlooks fewer.
 */
export const ORCHESTRATOR_VERDICT_READING_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["objection", "verdict"],
  properties: {
    objection: { type: "string" },
    verdict: { type: "string", enum: ["verified", "issues-found", "contradicted", "none"] },
  },
} as const;

/** Strict JSON Schema for the Lead's judgment of which claims agree or conflict. */
export const ORCHESTRATOR_CLAIM_JUDGMENT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["same", "conflicts"],
  properties: {
    same: { type: "array", items: { type: "array", items: { type: "string" } } },
    conflicts: { type: "array", items: { type: "array", items: { type: "string" } } },
  },
} as const;

/** Strict JSON Schema for structured independent verification verdicts (`outputSchema` / `--json-schema`). */
export const ORCHESTRATOR_VERDICT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "rationale", "keyFindings", "counterexamples", "confidence", "criterionResults"],
  properties: {
    verdict: { type: "string", enum: ["verified", "issues-found", "contradicted"] },
    rationale: { type: "string" },
    keyFindings: { type: "array", items: { type: "string" } },
    counterexamples: { type: "array", items: { type: "string" } },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    criterionResults: {
      type: ["array", "null"],
      items: {
        type: "object",
        additionalProperties: false,
        required: ["criterionId", "satisfied", "rationale", "evidenceSource"],
        properties: {
          criterionId: { type: "string" },
          satisfied: { type: "boolean" },
          rationale: { type: "string" },
          evidenceSource: { type: ["string", "null"] },
        },
      },
    },
  },
} as const;

export const ORCHESTRATOR_WAVE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "action",
    "waveGoal",
    "thought",
    "dispatches",
    "synthesisGuidance",
    "convergenceAssessment",
    "missionChecklist",
    "hypotheses",
  ],
  properties: {
    action: {
      type: "string",
      enum: ["dispatch", "verify", "refine", "debate", "repair", "hedge", "restart", "synthesize"],
    },
    waveGoal: { type: "string" },
    thought: { type: "string" },
    dispatches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "agentKey",
          "taskTitle",
          "instructions",
          "mode",
          "dependsOnArtifacts",
          "dependsOnDispatchIndices",
          "verifyArtifactId",
          "expectedOutput",
          "perspective",
          "premiseIds",
          "correlationGroup",
          "supersedesArtifactId",
          "hedgeForArtifactId",
        ],
        properties: {
          agentKey: { type: "string" },
          taskTitle: { type: "string" },
          instructions: { type: "string" },
          mode: { type: "string", enum: ["workspace-write", "read-only", "pure-inference", "visual"] },
          dependsOnArtifacts: { type: "array", items: { type: "string" } },
          dependsOnDispatchIndices: { type: ["array", "null"], items: { type: "integer" } },
          verifyArtifactId: { type: ["string", "null"] },
          expectedOutput: { type: ["string", "null"] },
          perspective: { type: ["string", "null"] },
          premiseIds: { type: "array", items: { type: "string" } },
          correlationGroup: { type: ["string", "null"] },
          supersedesArtifactId: { type: ["string", "null"] },
          hedgeForArtifactId: { type: ["string", "null"] },
        },
      },
    },
    synthesisGuidance: { type: ["string", "null"] },
    convergenceAssessment: { type: ["string", "null"] },
    missionChecklist: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "label", "checkableCriterion", "kind", "status", "evidenceArtifactIds"],
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          checkableCriterion: { type: ["string", "null"] },
          kind: { type: ["string", "null"], enum: ["constraint", "evidence", "method", "analysis", null] },
          status: { type: "string", enum: ["pending", "in-progress", "verified", "blocked"] },
          evidenceArtifactIds: { type: "array", items: { type: "string" } },
        },
      },
    },
    hypotheses: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "statement", "status", "supportingArtifacts", "challengingArtifacts"],
        properties: {
          id: { type: "string" },
          statement: { type: "string" },
          status: { type: "string", enum: ["proposed", "corroborated", "contested", "falsified"] },
          supportingArtifacts: { type: "array", items: { type: "string" } },
          challengingArtifacts: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
} as const;

export function buildOrchestratorWaveJsonSchema(
  executors: readonly Pick<CompiledExecutorSpec, "agentKey">[],
): Record<string, unknown> {
  const keys = [...new Set(executors.map((e) => e.agentKey.trim()).filter(Boolean))];
  const base = ORCHESTRATOR_WAVE_JSON_SCHEMA;
  return {
    ...base,
    required: [...base.required],
    properties: {
      ...base.properties,
      dispatches: {
        ...base.properties.dispatches,
        items: {
          ...base.properties.dispatches.items,
          required: [...base.properties.dispatches.items.required],
          properties: {
            ...base.properties.dispatches.items.properties,
            agentKey: keys.length > 0 ? { type: "string", enum: keys } : { type: "string" },
          },
        },
      },
    },
  };
}

/**
 * Shared predicate determining whether `verifierAgentKey` independently verifies an artifact
 * authored by `targetAgentKey`:
 * - When fewer than 2 non-visual executors exist on the team, preserves single-executor self-audit
 *   only when `allowSingleExecutorSelfAudit` is true (never claiming cross-model audit tags/boosts).
 * - When 2+ non-visual executors exist, ALWAYS forbids self-verification (`verifierAgentKey === targetAgentKey`).
 * - When 2+ distinct non-visual families exist and `requireCrossFamily !== false`, requires a
 *   cross-family verifier whenever a cross-family non-visual peer exists for the target.
 */
export function isIndependentVerification(params: {
  verifierAgentKey: string;
  targetAgentKey: string;
  executors?: readonly CompiledExecutorSpec[];
  allowSingleExecutorSelfAudit?: boolean;
  requireCrossFamily?: boolean;
  unavailableAgentKeys?: ReadonlySet<string>;
}): boolean {
  const executors = params.executors ?? [];
  const nonVisual = executors.filter((e) => e.profile.tier !== "visual" && e.executionMode !== "visual");
  if (executors.length > 0 && nonVisual.length < 2) {
    return params.allowSingleExecutorSelfAudit !== false;
  }
  if (params.verifierAgentKey === params.targetAgentKey) {
    return false;
  }
  if (params.requireCrossFamily !== false && nonVisual.length >= 2) {
    const verifier = nonVisual.find((e) => e.agentKey === params.verifierAgentKey);
    const target = nonVisual.find((e) => e.agentKey === params.targetAgentKey);
    if (verifier && target) {
      const lineageOf = (e: CompiledExecutorSpec): AgentFamily =>
        e.profile.modelLineage ?? resolveModelLineage(e.profile.family, e.modelId, e.canonicalId);
      const targetLineage = lineageOf(target);
      const verifierLineage = lineageOf(verifier);
      const hasCrossFamilyPeer = nonVisual.some(
        (e) =>
          e.agentKey !== target.agentKey &&
          lineageOf(e) !== targetLineage &&
          !(params.unavailableAgentKeys?.has(e.agentKey)),
      );
      if (hasCrossFamilyPeer && verifierLineage === targetLineage) {
        return false;
      }
    }
  }
  return true;
}

const PLACEHOLDER_EVIDENCE_VALUES = new Set([
  "",
  "none",
  "n/a",
  "na",
  "nil",
  "null",
  "nothing",
  "no files modified",
  "no files changed",
  "no files touched",
  "no uncertainties",
  "no open uncertainties",
  "unknown",
  "tbd",
  "-",
  "--",
  "—",
]);

function safeSliceEnd(text: string, end: number): number {
  if (
    end > 0 &&
    end < text.length &&
    text.charCodeAt(end - 1) >= 0xd800 &&
    text.charCodeAt(end - 1) <= 0xdbff &&
    text.charCodeAt(end) >= 0xdc00 &&
    text.charCodeAt(end) <= 0xdfff
  ) {
    return end - 1;
  }
  return end;
}

export function clipAtWordBoundary(text: string, maxChars: number): string {
  const clean = text.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  if (maxChars === 1) return clean.slice(0, safeSliceEnd(clean, 1));
  const limit = safeSliceEnd(clean, maxChars - 1);
  const slice = clean.slice(0, limit);
  const minKeep = Math.floor(limit * 0.6);
  let cut = -1;
  for (let i = slice.length - 1; i >= minKeep; i -= 1) {
    const ch = slice[i]!;
    if ((ch === "." || ch === "!" || ch === "?") && (i === slice.length - 1 || /\s/.test(slice[i + 1]!))) {
      cut = i + 1;
      break;
    }
  }
  if (cut < minKeep) {
    const lastSpace = slice.search(/\s+\S*$/);
    if (lastSpace >= minKeep) {
      cut = lastSpace;
    }
  }
  const baseEnd = cut >= minKeep ? safeSliceEnd(slice, cut) : slice.length;
  const base = slice.slice(0, baseEnd).trimEnd();
  return base.length < clean.length ? `${base}…` : base;
}

export function isPlaceholderEvidenceValue(raw: string): boolean {
  const norm = raw
    .trim()
    .replace(/^[`*_~"'(\[]+|[`*_~"')\]]+$/g, "")
    .replace(/[.,;:!?]+$/g, "")
    .replace(/^[`*_~"'(\[]+|[`*_~"')\]]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return PLACEHOLDER_EVIDENCE_VALUES.has(norm);
}

const SHELL_TOOL_NAMES = new Set(["shell", "bash", "sh", "exec", "run_command", "command", "terminal"]);
const SHELL_TARGET_RE =
  /(?:[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+(?:\.[a-zA-Z0-9]{1,8})?(?::\d+(?:-\d+)?)?|\b[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|sh|rs|go|json|yaml|yml|toml|md|csv|tsv|txt|log)\b|(?:npm|pnpm|yarn)\s+(?:test|run\s+[\w:-]+)|node\s+--test(?:\s+\S+)?|pytest(?:\s+\S+)?|vitest(?:\s+\S+)?|jest(?:\s+\S+)?|cargo\s+test(?:\s+\S+)?)/i;
const SHELL_BOILERPLATE_RE = /^(?:ls|pwd|cd|echo|true|false|which|type|whoami|date|uname|env|printenv)(?:\s|$)/i;

export function sanitizeToolTraceLocator(raw: string): { locator: string; snippet: string } | null {
  const clean = raw.trim();
  if (!clean || isPlaceholderEvidenceValue(clean)) return null;
  if (/^running\s+[\w.:-]+(?:\s*=>\s*(?:none\.?|n\/a|null|))?$/i.test(clean)) {
    return null;
  }

  const arrowIdx = clean.indexOf(" => ");
  const head = (arrowIdx >= 0 ? clean.slice(0, arrowIdx) : clean).trim();
  const tail = (arrowIdx >= 0 ? clean.slice(arrowIdx + 4) : "").trim();
  const meaningfulTail = tail && !isPlaceholderEvidenceValue(tail) ? tail : "";

  if (/^running\s+/i.test(head) && !meaningfulTail) {
    return null;
  }

  const colonMatch = /^([a-zA-Z_][\w.-]{0,40})\s*:\s*(.*)$/.exec(head);
  const spaceMatch = !colonMatch ? /^([a-zA-Z_][\w.-]{0,40})\s+(.+)$/.exec(head) : null;
  const toolName = (colonMatch?.[1] ?? spaceMatch?.[1] ?? "").trim();
  const rawTarget = (colonMatch?.[2] ?? spaceMatch?.[2] ?? head).trim();

  if (toolName && SHELL_TOOL_NAMES.has(toolName.toLowerCase())) {
    const targetMatch = SHELL_TARGET_RE.exec(rawTarget);
    if (targetMatch) {
      const locator = clipAtWordBoundary(`shell: ${targetMatch[0].trim()}`, 120);
      const snippet = meaningfulTail
        ? clipAtWordBoundary(`${locator} => ${meaningfulTail}`, 280)
        : clipAtWordBoundary(locator, 280);
      return { locator, snippet };
    }
    if (!meaningfulTail || SHELL_BOILERPLATE_RE.test(rawTarget) || isPlaceholderEvidenceValue(rawTarget)) {
      return null;
    }
    const locator = clipAtWordBoundary(`shell: ${rawTarget}`, 120);
    return {
      locator,
      snippet: clipAtWordBoundary(`${locator} => ${meaningfulTail}`, 280),
    };
  }

  if (toolName) {
    const target = isPlaceholderEvidenceValue(rawTarget) ? "" : rawTarget;
    if (!target && !meaningfulTail) return null;
    const locator = target
      ? clipAtWordBoundary(`${toolName}: ${target}`, 120)
      : clipAtWordBoundary(toolName, 120);
    const snippet = meaningfulTail
      ? clipAtWordBoundary(`${locator} => ${meaningfulTail}`, 280)
      : clipAtWordBoundary(locator, 280);
    return { locator, snippet };
  }

  if (isPlaceholderEvidenceValue(head) && !meaningfulTail) return null;
  const locator = clipAtWordBoundary(head, 120);
  const snippet = meaningfulTail
    ? clipAtWordBoundary(`${locator} => ${meaningfulTail}`, 280)
    : clipAtWordBoundary(locator, 280);
  return { locator, snippet };
}

export function stripThinkBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, "")
    .replace(/<(?:think|\|channel>thought)[\s\S]*$/gi, "")
    .replace(/<\/think>|<channel\|>/gi, "")
    .trim();
}

function extractAllBalancedJson(text: string): string[] {
  const results: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("{", cursor);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end >= start) {
      results.push(text.slice(start, end + 1));
      cursor = end + 1;
    } else {
      cursor = start + 1;
    }
  }
  return results;
}

function sanitizeJsonCandidate(cand: string): string {
  // Strip trailing commas and standalone // comments safely outside string literals.
  let out = "";
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < cand.length; i += 1) {
    const ch = cand[i]!;
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && cand[i + 1] === "/") {
      const nl = cand.indexOf("\n", i + 2);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripThinkBlocks(raw);
  const candidates: string[] = [];

  // 1. Fenced JSON blocks (prefer the last one in case of prose preamble)
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  const fenced: string[] = [];
  while ((match = fenceRe.exec(cleaned)) !== null) {
    if (match[1]?.trim()) fenced.push(match[1].trim());
  }
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    candidates.push(fenced[i]!);
  }
  candidates.push(cleaned);
  // 2. All balanced JSON objects in reverse order (last valid decision object wins over earlier tool/prose snippets)
  const allBalanced = extractAllBalancedJson(cleaned);
  for (let i = allBalanced.length - 1; i >= 0; i -= 1) {
    candidates.push(allBalanced[i]!);
  }

  let fallbackObj: Record<string, unknown> | null = null;
  for (const cand of candidates) {
    const attempts = [cand, sanitizeJsonCandidate(cand)];
    for (const attempt of attempts) {
      try {
        const parsed = JSON.parse(attempt) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec["action"] === "string" || Array.isArray(rec["dispatches"])) {
            return rec;
          }
          if (!fallbackObj) fallbackObj = rec;
        }
      } catch {
        // Try next candidate
      }
    }
  }
  return fallbackObj;
}

/** True when a reply carries a structured (JSON object) answer, such as a requested output block. */
export function containsJsonAnswer(text: string): boolean {
  return tryParseJsonObject(text) !== null;
}

/**
 * Reads the Lead's claim judgment, keeping only pairs of known claims from different artifacts. A pair listed as
 * both agreeing and conflicting counts as conflicting. Returns null when the reply is not a judgment.
 */
/** The Lead's reading of a check, or null if the reply is not one. */
export function parseVerdictReading(text: string): VerdictReading | null {
  const verdict = tryParseJsonObject(text)?.["verdict"];
  if (typeof verdict !== "string") return null;
  return verdict.trim().toLowerCase() === "none" ? "none" : normalizeParsedVerdict(verdict);
}

export function parseClaimJudgment(
  text: string,
  claims: ReadonlyArray<{ claimId: string; artifactId: string }>,
): ClaimJudgment | null {
  const parsed = tryParseJsonObject(text);
  if (!parsed || !Array.isArray(parsed["same"]) || !Array.isArray(parsed["conflicts"])) return null;
  const artifactOf = new Map(claims.map((c) => [c.claimId, c.artifactId]));
  const pairsOf = (groups: readonly unknown[]): Array<[string, string]> => {
    const pairs: Array<[string, string]> = [];
    for (const group of groups) {
      if (!Array.isArray(group)) continue;
      const ids = group.filter((id): id is string => typeof id === "string" && artifactOf.has(id));
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          if (artifactOf.get(ids[i]!) !== artifactOf.get(ids[j]!)) pairs.push([ids[i]!, ids[j]!]);
        }
      }
    }
    return pairs;
  };
  const conflicts = pairsOf(parsed["conflicts"]);
  const conflicting = new Set(conflicts.map((pair) => [...pair].sort().join("|")));
  const same = pairsOf(parsed["same"]).filter((pair) => !conflicting.has([...pair].sort().join("|")));
  return { judged: claims.map((c) => c.claimId), same, conflicts };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasTokenBoundaryMatch(haystack: string, needle: string): boolean {
  if (!needle) return false;
  // Guard both alphanumeric/dash/underscore boundaries and dot-separated version suffixes
  // so e.g. "gpt-5" never falsely matches "gpt-5.4-turbo" and "MEDGEMMA" never matches "MEDGEMMA-2".
  const re = new RegExp(
    `(?:^|[^a-z0-9_-])(?<![a-z0-9]\\.)${escapeRegExp(needle)}(?=$|[^a-z0-9_-])(?!\\.[a-z0-9])`,
    "i",
  );
  return re.test(haystack);
}

function resolveExecutor(
  rawKey: string,
  executors: readonly CompiledExecutorSpec[],
  usedWaveKeys?: ReadonlySet<string>,
): CompiledExecutorSpec | null {
  const norm = rawKey.trim().toLowerCase();
  if (!norm) return null;

  const pickUnusedFirst = (matches: readonly CompiledExecutorSpec[]): CompiledExecutorSpec | null => {
    if (matches.length === 0) return null;
    if (usedWaveKeys && matches.length > 1) {
      const unused = matches.find((e) => !usedWaveKeys.has(e.agentKey));
      if (unused) return unused;
    }
    return matches[0] ?? null;
  };

  // 1. Exact agentKey match
  const exactKey = executors.find((e) => e.agentKey.toLowerCase() === norm);
  if (exactKey) return exactKey;

  // 2. Explicit exec_N / agentKey boundary token match (sorted by descending key length so exec_10 beats exec_1)
  const keysByDescLen = [...executors].sort((a, b) => b.agentKey.length - a.agentKey.length);
  for (const ex of keysByDescLen) {
    if (hasTokenBoundaryMatch(norm, ex.agentKey.toLowerCase())) {
      return ex;
    }
  }

  // 3. Exact callsign match — unless rawKey also matches a duplicated modelId whose callsign-matched
  //    peer was already used in this wave, in which case disambiguate to an unused peer sharing that modelId.
  const exactCallsign = executors.find((e) => e.callsign.toLowerCase() === norm);
  const exactModelMatches = executors.filter((e) => e.modelId.toLowerCase() === norm);
  if (exactCallsign) {
    if (exactModelMatches.length > 1 && usedWaveKeys?.has(exactCallsign.agentKey)) {
      const unusedPeer = exactModelMatches.find((e) => !usedWaveKeys.has(e.agentKey));
      if (unusedPeer) return unusedPeer;
    }
    return exactCallsign;
  }

  // 4. Exact modelId or displayLabel match, disambiguating duplicate modelIds across unused wave keys
  const pickedModel = pickUnusedFirst(exactModelMatches);
  if (pickedModel) return pickedModel;

  const exactLabelMatches = executors.filter((e) => e.displayLabel.toLowerCase() === norm);
  const pickedLabel = pickUnusedFirst(exactLabelMatches);
  if (pickedLabel) return pickedLabel;

  // 5. Fallback boundary-checked match in strict specificity order:
  //    (a) Unique callsign tokens first (descending length so "MEDGEMMA-2" always beats "MEDGEMMA"
  //        and never loses to a longer shared displayLabel in e.g. "MedGemma 26B (MEDGEMMA-2)"),
  //    (b) modelId tokens (descending length, preferring unused wave keys for duplicate modelIds),
  //    (c) displayLabel tokens (descending length, preferring unused wave keys).
  const matchTier = (
    extractToken: (ex: CompiledExecutorSpec) => string,
    allowDuplicateModelDisambig: boolean,
  ): CompiledExecutorSpec | null => {
    const tierCandidates = executors
      .map((ex) => ({ ex, token: extractToken(ex).trim().toLowerCase() }))
      .filter((c) => c.token.length > 0)
      .sort((a, b) => {
        if (b.token.length !== a.token.length) return b.token.length - a.token.length;
        if (usedWaveKeys) {
          const aUsed = usedWaveKeys.has(a.ex.agentKey) ? 1 : 0;
          const bUsed = usedWaveKeys.has(b.ex.agentKey) ? 1 : 0;
          if (aUsed !== bUsed) return aUsed - bUsed;
        }
        return 0;
      });
    for (const cand of tierCandidates) {
      if (!hasTokenBoundaryMatch(norm, cand.token)) continue;
      if (
        allowDuplicateModelDisambig &&
        usedWaveKeys?.has(cand.ex.agentKey) &&
        cand.token === cand.ex.modelId.trim().toLowerCase()
      ) {
        const sameModelPeers = executors.filter(
          (e) => e.modelId.trim().toLowerCase() === cand.token,
        );
        if (sameModelPeers.length > 1) {
          const unusedPeer = sameModelPeers.find((e) => !usedWaveKeys.has(e.agentKey));
          if (unusedPeer) return unusedPeer;
        }
      }
      return cand.ex;
    }
    return null;
  };

  return (
    matchTier((e) => e.callsign, true) ??
    matchTier((e) => e.modelId, true) ??
    matchTier((e) => e.displayLabel, false) ??
    null
  );
}

const MODE_PRIVILEGE_RANK: Readonly<Record<Exclude<ExecutorMode, "visual">, number>> = {
  "pure-inference": 0,
  "read-only": 1,
  "workspace-write": 2,
};

function enforceModeForExecutor(
  requested: unknown,
  executor: CompiledExecutorSpec,
  workspaceAccess: OrchestratorWorkspaceAccess,
): ExecutorMode {
  if (executor.profile.tier === "visual" || executor.executionMode === "visual") {
    return "visual";
  }
  if (!executor.profile.supportsTools || executor.executionMode === "pure-inference") {
    return "pure-inference";
  }
  const parsed: ExecutorMode =
    requested === "workspace-write" || requested === "read-only" || requested === "pure-inference" || requested === "visual"
      ? requested
      : executor.executionMode;
  if (parsed === "visual") {
    return executor.profile.visualCapabilities.length > 0 ? "visual" : "read-only";
  }
  // Never let the Lead LLM escalate an executor beyond the user-configured mode ceiling.
  const ceiling = executor.executionMode;
  const clamped =
    MODE_PRIVILEGE_RANK[parsed] > MODE_PRIVILEGE_RANK[ceiling] ? ceiling : parsed;
  if (clamped === "workspace-write" && workspaceAccess === "read-only") {
    return "read-only";
  }
  return clamped;
}

export function isPureVisualUpscaler(ex: CompiledExecutorSpec): boolean {
  return (
    ex.profile.visualCapabilities.includes("image-upscaling") &&
    !ex.profile.visualCapabilities.includes("image-generation")
  );
}

const IMAGE_SOURCE_HINT_RE = /\.(?:png|jpe?g|webp|bmp)\b|\/api\/mesh\/media\//i;

export type ParseWaveResult =
  | { ok: true; value: OrchestratorWaveDecision }
  | { ok: false; reason: string };

/**
 * Parses and validates the Orchestrator's structured JSON wave decision, resolving agent references,
 * enforcing capability/workspace boundaries, and rejecting malformed plans cleanly.
 */
export function parseWaveDecision(
  raw: string,
  opts: {
    executors: readonly CompiledExecutorSpec[];
    knownArtifactIds: ReadonlySet<string>;
    artifactAuthors?: ReadonlyMap<string, string>;
    unavailableAgentKeys?: ReadonlySet<string>;
    workspaceAccess: OrchestratorWorkspaceAccess;
    maxDispatches?: number;
  },
): ParseWaveResult {
  const obj = tryParseJsonObject(raw);
  if (!obj) {
    return { ok: false, reason: "Response did not contain a valid JSON object." };
  }

  const rawAction = typeof obj["action"] === "string" ? obj["action"].trim().toLowerCase() : "";
  const rawDispatches = Array.isArray(obj["dispatches"]) ? obj["dispatches"] : [];
  let action: OrchestratorWaveDecision["action"];
  if (rawAction === "dispatch" || rawAction === "execute" || rawAction === "delegate") {
    action = "dispatch";
  } else if (rawAction === "verify" || rawAction === "critique" || rawAction === "review" || rawAction === "audit") {
    action = "verify";
  } else if (rawAction === "repair" || rawAction === "local-repair" || rawAction === "recompute") {
    action = "repair";
  } else if (rawAction === "hedge" || rawAction === "anticipate" || rawAction === "backup") {
    action = "hedge";
  } else if (rawAction === "restart" || rawAction === "replan" || rawAction === "reset") {
    action = "restart";
  } else if (rawAction === "refine" || rawAction === "fix" || rawAction === "iterate" || rawAction === "revise") {
    action = "refine";
  } else if (rawAction === "debate" || rawAction === "reconcile" || rawAction === "arbitrate" || rawAction === "adversarial") {
    action = "debate";
  } else if (rawAction === "synthesize" || rawAction === "finish" || rawAction === "complete" || rawAction === "done") {
    action = "synthesize";
  } else if (!rawAction && rawDispatches.length > 0) {
    const hasVerifyTarget = rawDispatches.some(
      (d) => d && typeof d === "object" && !Array.isArray(d) && typeof (d as Record<string, unknown>)["verifyArtifactId"] === "string",
    );
    action = hasVerifyTarget && opts.knownArtifactIds.size > 0 ? "verify" : "dispatch";
  } else {
    return {
      ok: false,
      reason: `Unknown action "${String(obj["action"] ?? "")}". Expected "dispatch", "verify", "refine", "repair", "hedge", "restart", "debate", or "synthesize".`,
    };
  }

  if (opts.knownArtifactIds.size === 0) {
    if (action === "verify" || action === "refine" || action === "debate" || action === "repair") {
      return {
        ok: false,
        reason: `Cannot run action "${action}" when the Blackboard is empty. Use action "dispatch" first to produce primary artifacts.`,
      };
    }
    if (action === "synthesize") {
      return {
        ok: false,
        reason: 'Cannot run action "synthesize" when the Blackboard is empty. Use action "dispatch" to delegate primary tasks first.',
      };
    }
  }

  const thought = typeof obj["thought"] === "string" ? obj["thought"].trim() : "";
  const waveGoal =
    typeof obj["waveGoal"] === "string" && obj["waveGoal"].trim()
      ? obj["waveGoal"].trim()
      : action === "synthesize"
        ? "Converge & Synthesize"
        : action === "verify"
          ? "Cross-Model Verification"
          : action === "repair"
            ? "Selective Dependency Repair"
            : action === "hedge"
              ? "Anticipatory Substitutable Evidence"
              : action === "restart"
                ? "Clean-Slate Restart Under Latest State"
                : action === "refine"
                  ? "Reflexive Refinement & Repair"
                  : action === "debate"
                    ? "Dialectical Multi-Agent Debate"
                    : "Coordinated Execution Wave";
  const synthesisGuidance =
    typeof obj["synthesisGuidance"] === "string" && obj["synthesisGuidance"].trim()
      ? obj["synthesisGuidance"].trim()
      : null;
  const convergenceAssessment =
    typeof obj["convergenceAssessment"] === "string" && obj["convergenceAssessment"].trim()
      ? obj["convergenceAssessment"].trim().slice(0, 400)
      : null;

  const limit = Math.max(1, opts.maxDispatches ?? Math.max(8, opts.executors.length));
  const dispatches: PlannedDispatch[] = [];
  const usedWaveKeys = new Set<string>();
  const validKeysSummary = opts.executors.map((e) => `"${e.agentKey}" (${e.callsign})`).join(", ");

  for (let idx = 0; idx < rawDispatches.length; idx += 1) {
    const entry = rawDispatches[idx];
    if (dispatches.length >= limit) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        reason: `Malformed dispatch entry at index ${idx}: expected a JSON object.`,
      };
    }
    const rec = entry as Record<string, unknown>;
    const rawAgent = typeof rec["agentKey"] === "string" ? rec["agentKey"] : typeof rec["agent"] === "string" ? rec["agent"] : "";
    const resolved = resolveExecutor(rawAgent, opts.executors, usedWaveKeys);
    if (!resolved) {
      return {
        ok: false,
        reason: `Unrecognized executor agentKey "${rawAgent}". Valid agentKey values are: ${validKeysSummary}.`,
      };
    }

    const instructions = typeof rec["instructions"] === "string" ? rec["instructions"].trim() : "";
    if (!instructions) {
      return {
        ok: false,
        reason: `Dispatch for "${resolved.agentKey}" (${resolved.callsign}) is missing non-empty instructions.`,
      };
    }

    const taskTitle =
      typeof rec["taskTitle"] === "string" && rec["taskTitle"].trim()
        ? rec["taskTitle"].trim().slice(0, 120)
        : `${resolved.callsign}: ${resolved.role}`;

    const extractKnownArtifactIds = (rawValue: string): string[] => {
      const cleanedVal = rawValue.trim().replace(/^@artifact:/i, "");
      if (opts.knownArtifactIds.has(cleanedVal)) return [cleanedVal];
      const matches = cleanedVal.match(/\bA\d+\b/gi) ?? [];
      const found: string[] = [];
      for (const m of matches) {
        const upper = m.toUpperCase();
        if (opts.knownArtifactIds.has(upper) && !found.includes(upper)) found.push(upper);
      }
      return found;
    };

    const mode = enforceModeForExecutor(rec["mode"], resolved, opts.workspaceAccess);
    const rawDeps = Array.isArray(rec["dependsOnArtifacts"])
      ? rec["dependsOnArtifacts"]
      : typeof rec["dependsOnArtifacts"] === "string"
        ? [rec["dependsOnArtifacts"]]
        : [];
    const dependsOnArtifacts = [
      ...new Set(
        rawDeps
          .filter((id): id is string => typeof id === "string")
          .flatMap((id) => extractKnownArtifactIds(id)),
      ),
    ];

    const rawVerify = typeof rec["verifyArtifactId"] === "string" ? rec["verifyArtifactId"] : null;
    let verifyArtifactId = rawVerify ? (extractKnownArtifactIds(rawVerify)[0] ?? null) : null;
    // Recover explicit Blackboard artifact references written inside taskTitle/instructions by models that omit verifyArtifactId/dependsOnArtifacts.
    if (
      opts.knownArtifactIds.size > 0 &&
      (action === "verify" || action === "refine" || action === "debate" || action === "repair") &&
      verifyArtifactId === null &&
      dependsOnArtifacts.length === 0
    ) {
      const mentioned = extractKnownArtifactIds(`${taskTitle} ${instructions}`);
      if (mentioned.length > 0) {
        for (const id of mentioned) {
          if (!dependsOnArtifacts.includes(id)) dependsOnArtifacts.push(id);
        }
        if (action === "verify") {
          verifyArtifactId = mentioned[0] ?? null;
        }
      }
    }
    if (action === "verify" && verifyArtifactId === null && dependsOnArtifacts.length > 0) {
      const preferredDep = opts.artifactAuthors
        ? dependsOnArtifacts.find((depId) => {
            const authorKey = opts.artifactAuthors!.get(depId);
            return (
              authorKey !== undefined &&
              isIndependentVerification({
                verifierAgentKey: resolved.agentKey,
                targetAgentKey: authorKey,
                executors: opts.executors,
                allowSingleExecutorSelfAudit: true,
                requireCrossFamily: true,
                unavailableAgentKeys: opts.unavailableAgentKeys,
              })
            );
          })
        : undefined;
      verifyArtifactId = preferredDep ?? dependsOnArtifacts[0] ?? null;
    }
    if (verifyArtifactId && !dependsOnArtifacts.includes(verifyArtifactId)) {
      dependsOnArtifacts.push(verifyArtifactId);
    }

    // Close self-verification / same-family-echo loophole at parse time when artifact authors are known.
    if (verifyArtifactId && opts.artifactAuthors?.has(verifyArtifactId)) {
      const targetAuthorKey = opts.artifactAuthors.get(verifyArtifactId)!;
      const isValidVerifier = isIndependentVerification({
        verifierAgentKey: resolved.agentKey,
        targetAgentKey: targetAuthorKey,
        executors: opts.executors,
        allowSingleExecutorSelfAudit: true,
        requireCrossFamily: true,
        unavailableAgentKeys: opts.unavailableAgentKeys,
      });
      if (!isValidVerifier) {
        const validVerifiers = opts.executors
          .filter(
            (e) =>
              e.executionMode !== "visual" &&
              !(opts.unavailableAgentKeys?.has(e.agentKey)) &&
              isIndependentVerification({
                verifierAgentKey: e.agentKey,
                targetAgentKey: targetAuthorKey,
                executors: opts.executors,
                allowSingleExecutorSelfAudit: false,
                requireCrossFamily: true,
                unavailableAgentKeys: opts.unavailableAgentKeys,
              }),
          )
          .map((e) => `"${e.agentKey}" (${e.callsign})`);
        const isSelf = resolved.agentKey === targetAuthorKey;
        return {
          ok: false,
          reason: isSelf
            ? `Self-verification rejected: "${resolved.agentKey}" (${resolved.callsign}) authored ${verifyArtifactId} and cannot verify its own artifact. Assign an independent verifier (${validVerifiers.join(", ") || "another executor"}).`
            : `Same-family verification rejected: "${resolved.agentKey}" (${resolved.callsign}) shares model family "${resolved.profile.family}" with the author of ${verifyArtifactId}. Assign a cross-family verifier (${validVerifiers.join(", ")}) for independent verification.`,
        };
      }
    }

    const expectedOutput =
      typeof rec["expectedOutput"] === "string" && rec["expectedOutput"].trim()
        ? rec["expectedOutput"].trim().slice(0, 400)
        : null;

    const perspective =
      typeof rec["perspective"] === "string" && rec["perspective"].trim()
        ? rec["perspective"].trim().slice(0, 120)
        : null;

    const premiseIds = Array.isArray(rec["premiseIds"])
      ? rec["premiseIds"].filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
      : undefined;
    const correlationGroup =
      typeof rec["correlationGroup"] === "string" && rec["correlationGroup"].trim()
        ? rec["correlationGroup"].trim().slice(0, 80)
        : undefined;
    const rawSupersedes = typeof rec["supersedesArtifactId"] === "string" ? rec["supersedesArtifactId"] : null;
    const supersedesArtifactId = rawSupersedes ? (extractKnownArtifactIds(rawSupersedes)[0] ?? null) : null;
    const rawHedgeFor = typeof rec["hedgeForArtifactId"] === "string" ? rec["hedgeForArtifactId"] : null;
    const hedgeForArtifactId = rawHedgeFor ? (extractKnownArtifactIds(rawHedgeFor)[0] ?? null) : null;
    const currentIdx = dispatches.length;
    const dependsOnDispatchIndices = Array.isArray(rec["dependsOnDispatchIndices"])
      ? [
          ...new Set(
            rec["dependsOnDispatchIndices"].filter(
              (depIdx): depIdx is number =>
                typeof depIdx === "number" &&
                Number.isInteger(depIdx) &&
                depIdx >= 0 &&
                depIdx < currentIdx,
            ),
          ),
        ]
      : [];

    usedWaveKeys.add(resolved.agentKey);
    dispatches.push({
      agentKey: resolved.agentKey,
      taskTitle,
      instructions,
      mode,
      dependsOnArtifacts,
      ...(dependsOnDispatchIndices.length > 0 ? { dependsOnDispatchIndices } : {}),
      verifyArtifactId,
      expectedOutput,
      ...(perspective ? { perspective } : {}),
      ...(premiseIds && premiseIds.length > 0 ? { premiseIds } : {}),
      ...(correlationGroup ? { correlationGroup } : {}),
      ...(supersedesArtifactId ? { supersedesArtifactId } : {}),
      ...(hedgeForArtifactId ? { hedgeForArtifactId } : {}),
    });
  }

  if (
    (action === "dispatch" ||
      action === "verify" ||
      action === "refine" ||
      action === "debate" ||
      action === "repair" ||
      action === "hedge" ||
      action === "restart") &&
    dispatches.length === 0
  ) {
    return {
      ok: false,
      reason: `Action "${action}" requires at least one valid dispatch referencing a known executor agentKey.`,
    };
  }
  if (
    action === "verify" &&
    !dispatches.some((d) => d.verifyArtifactId !== null || d.dependsOnArtifacts.length > 0)
  ) {
    return {
      ok: false,
      reason: 'Action "verify" requires at least one dispatch with a valid verifyArtifactId or dependsOnArtifacts referencing an existing Blackboard artifact.',
    };
  }
  if (action === "dispatch" && dispatches.length > 0) {
    const allPureUpscalersWithoutInput = dispatches.every((d) => {
      const ex = opts.executors.find((e) => e.agentKey === d.agentKey);
      return (
        Boolean(ex && isPureVisualUpscaler(ex)) &&
        d.dependsOnArtifacts.length === 0 &&
        !IMAGE_SOURCE_HINT_RE.test(d.instructions)
      );
    });
    if (allPureUpscalersWithoutInput) {
      const nonUpscalers = opts.executors.filter((e) => !isPureVisualUpscaler(e));
      if (nonUpscalers.length > 0) {
        const generators = opts.executors.filter((e) => e.profile.visualCapabilities.includes("image-generation"));
        const suggested = generators.length > 0 ? generators : nonUpscalers;
        return {
          ok: false,
          reason: `Pure image-upscaling executor(s) require an upstream generated image artifact in dependsOnArtifacts (or an explicit workspace image path). Dispatch ${suggested.map((g) => `${g.agentKey} (${g.callsign})`).join(" or ")} first to generate the source image, then chain the upscaler in the next wave.`,
        };
      }
    }
  }

  const missionChecklist: OrchestratorMissionItem[] = [];
  if (Array.isArray(obj["missionChecklist"])) {
    for (const rawItem of obj["missionChecklist"].slice(0, 12)) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const rec = rawItem as Record<string, unknown>;
      const label = typeof rec["label"] === "string" ? rec["label"].trim().slice(0, 180) : "";
      if (!label) continue;
      const id =
        typeof rec["id"] === "string" && rec["id"].trim()
          ? rec["id"].trim().slice(0, 32)
          : `M${missionChecklist.length + 1}`;
      const rawSt = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "pending";
      const status: OrchestratorMissionItem["status"] =
        rawSt === "verified" || rawSt === "in-progress" || rawSt === "blocked" ? rawSt : "pending";
      const rawCheckable =
        typeof rec["checkableCriterion"] === "string" && rec["checkableCriterion"].trim()
          ? clipAtWordBoundary(rec["checkableCriterion"].trim(), 240)
          : undefined;
      const rawKind = typeof rec["kind"] === "string" ? rec["kind"].trim().toLowerCase() : "";
      const kind: OrchestratorMissionItem["kind"] =
        rawKind === "constraint" || rawKind === "evidence" || rawKind === "method" || rawKind === "analysis"
          ? rawKind
          : undefined;
      const evidenceArtifactIds = Array.isArray(rec["evidenceArtifactIds"])
        ? rec["evidenceArtifactIds"]
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim().replace(/^@artifact:/i, ""))
            .filter((x) => opts.knownArtifactIds.has(x))
        : undefined;
      missionChecklist.push({
        id,
        label,
        ...(rawCheckable ? { checkableCriterion: rawCheckable } : {}),
        ...(kind ? { kind } : {}),
        status,
        ...(evidenceArtifactIds && evidenceArtifactIds.length > 0 ? { evidenceArtifactIds } : {}),
      });
    }
  }

  const hypotheses: OrchestratorHypothesis[] = [];
  if (Array.isArray(obj["hypotheses"])) {
    for (const rawHyp of obj["hypotheses"].slice(0, 10)) {
      if (!rawHyp || typeof rawHyp !== "object" || Array.isArray(rawHyp)) continue;
      const rec = rawHyp as Record<string, unknown>;
      const statement = typeof rec["statement"] === "string" ? rec["statement"].trim().slice(0, 240) : "";
      if (!statement) continue;
      const id =
        typeof rec["id"] === "string" && rec["id"].trim()
          ? rec["id"].trim().slice(0, 32)
          : `H${hypotheses.length + 1}`;
      const rawSt = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "proposed";
      const status: OrchestratorHypothesis["status"] =
        rawSt === "corroborated" || rawSt === "contested" || rawSt === "falsified" ? rawSt : "proposed";
      const supportingArtifacts = Array.isArray(rec["supportingArtifacts"])
        ? rec["supportingArtifacts"]
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim().replace(/^@artifact:/i, ""))
            .filter((x) => opts.knownArtifactIds.has(x))
        : undefined;
      const challengingArtifacts = Array.isArray(rec["challengingArtifacts"])
        ? rec["challengingArtifacts"]
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim().replace(/^@artifact:/i, ""))
            .filter((x) => opts.knownArtifactIds.has(x))
        : undefined;
      hypotheses.push({
        id,
        statement,
        status,
        ...(supportingArtifacts && supportingArtifacts.length > 0 ? { supportingArtifacts } : {}),
        ...(challengingArtifacts && challengingArtifacts.length > 0 ? { challengingArtifacts } : {}),
      });
    }
  }

  return {
    ok: true,
    value: {
      thought,
      action,
      waveGoal,
      dispatches,
      synthesisGuidance,
      ...(convergenceAssessment ? { convergenceAssessment } : {}),
      ...(missionChecklist.length > 0 ? { missionChecklist } : {}),
      ...(hypotheses.length > 0 ? { hypotheses } : {}),
    },
  };
}

const IMAGE_LINK_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;

const METADATA_BOUNDARY_RE =
  /^\s*(?:[-*•]\s*)?(?:\*{1,2}|`)?(?:confidence|verdict|files?\s+(?:modified|changed|touched|created)|rationale)\b(?:\*{1,2}|`)?\s*[:=-]/i;

function extractSectionLines(text: string, headingPattern: RegExp): string[] {
  const lines = text.split(/\r?\n/);
  let capturing = false;
  let fenceDelim: string | null = null;
  const out: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch) {
      const mark = fenceMatch[1]![0]!;
      const len = fenceMatch[1]!.length;
      if (fenceDelim === null) {
        fenceDelim = mark.repeat(len);
      } else if (fenceDelim[0] === mark && len >= fenceDelim.length && trimmed === mark.repeat(len)) {
        fenceDelim = null;
      }
      continue;
    }
    if (fenceDelim !== null) continue;

    const mdHeadingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    const boldHeadingMatch = /^\*{1,2}([^*\n]{2,80}?)\*{1,2}\s*:?\s*(.*)$/.exec(trimmed);
    const plainLabelMatch =
      !mdHeadingMatch && !boldHeadingMatch ? /^([A-Za-z][A-Za-z\s/_-]{1,40}):\s*(.*)$/.exec(trimmed) : null;

    if (mdHeadingMatch) {
      const normalized = mdHeadingMatch[1]!
        .replace(/^\*\*|\*\*$/g, "")
        .replace(/`+/g, "")
        .replace(/:.*$/, "")
        .trim();
      if (headingPattern.test(normalized)) {
        capturing = true;
        continue;
      }
      if (capturing) break;
      continue;
    }

    if (boldHeadingMatch) {
      const label = boldHeadingMatch[1]!.replace(/:$/, "").trim();
      const remainder = (boldHeadingMatch[2] ?? "").replace(/^\s*:\s*/, "").trim();
      if (headingPattern.test(label)) {
        capturing = true;
        if (remainder && !isPlaceholderEvidenceValue(remainder)) {
          out.push(clipAtWordBoundary(remainder, 400));
          if (out.length >= 12) break;
        }
        continue;
      }
      if (capturing) break;
    }

    if (plainLabelMatch) {
      const label = plainLabelMatch[1]!.trim();
      const remainder = (plainLabelMatch[2] ?? "").trim();
      if (headingPattern.test(label)) {
        capturing = true;
        if (remainder && !isPlaceholderEvidenceValue(remainder)) {
          out.push(clipAtWordBoundary(remainder, 400));
          if (out.length >= 12) break;
        }
        continue;
      }
      if (capturing && METADATA_BOUNDARY_RE.test(trimmed)) break;
    }

    if (!capturing) continue;
    if (!trimmed) continue;
    if (METADATA_BOUNDARY_RE.test(trimmed) || /^---+$/.test(trimmed)) {
      break;
    }
    const bullet = trimmed.replace(/^[-*•]\s+|^\d+\.\s+/, "").trim();
    if (bullet && !isPlaceholderEvidenceValue(bullet)) {
      out.push(clipAtWordBoundary(bullet, 400));
    }
    if (out.length >= 12) break;
  }
  return out;
}

function extractConfidence(text: string): "high" | "medium" | "low" | null {
  const inline =
    /^\s*(?:[-*•>#]+\s*)?(?:\*{1,2}|`)?\bconfidence\b(?:\s*[:=-]\s*(?:\*{1,2}|`)?|(?:\*{1,2}|`)?\s*[:=-])\s*(?:\*{1,2}|`)?\s*(high|medium|low)\b(?:\*{1,2}|`)?/im.exec(
      text,
    );
  if (inline) {
    const v = inline[1]!.toLowerCase();
    return v === "high" || v === "medium" || v === "low" ? v : null;
  }
  const heading =
    /^#{1,4}\s*(?:\*{1,2}|`)?confidence(?:\*{1,2}|`)?\s*:?\s*\n+\s*(?:[-*•]\s*)?(?:\*{1,2}|`)?(high|medium|low)\b/im.exec(
      text,
    );
  if (heading) {
    const v = heading[1]!.toLowerCase();
    return v === "high" || v === "medium" || v === "low" ? v : null;
  }
  return null;
}

const NEGATED_OR_RESOLVED_FINDING_RE =
  /(?:^|\b)(?:(?:no|zero|0|without|neither|none of the)\s+(?:[a-z0-9_-]+\s+){0,3}?(?:contradict\w*|falsif\w*|incorrect(?:\s+claims?)?|fatal\s+flaw\w*|critical\s+bug\w*|race\s+condition|issues?|flaws?|bugs?|warnings?|gaps?|bypass\w*|deadlock\w*|leak\w*|crash\w*|regress\w*|vulnerab\w*|missing(?:\s+[a-z0-9_-]+)?|edge\s+cases?)(?:\s*(?:,|or|and|nor)\s*(?:no\s+)?(?:[a-z0-9_-]+\s+){0,2}?(?:contradict\w*|falsif\w*|incorrect(?:\s+claims?)?|fatal\s+flaw\w*|critical\s+bug\w*|race\s+condition|issues?|flaws?|bugs?|warnings?|gaps?|bypass\w*|deadlock\w*|leak\w*|crash\w*|regress\w*|vulnerab\w*|missing(?:\s+[a-z0-9_-]+)?|edge\s+cases?))*|(?:fixed|resolved|addressed|cleared|corrected|eliminated)\s+(?:all\s+|every\s+|the\s+|this\s+|that\s+)?(?:contradict\w*|race\s+condition|issues?|flaws?|bugs?|warnings?|gaps?|bypass\w*|deadlock\w*|leak\w*|crash\w*|regress\w*|vulnerab\w*|edge\s+cases?)|(?:not|never|isn't|aren't|wasn't|weren't)\s+(?:contradict\w*|falsif\w*|incorrect|flaw\w*|bypass\w*|broken|vulnerab\w*|missing\b))\b/gi;

function normalizeParsedVerdict(raw: string): VerificationVerdict | null {
  const lower = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (lower === "verified" || lower === "pass" || lower === "passed") return "verified";
  if (lower === "contradicted") return "contradicted";
  if (lower === "issues-found" || lower === "fail" || lower === "failed") return "issues-found";
  return null;
}

function tryExtractJsonVerdict(text: string): VerificationVerdict | null {
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  const candidates: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fencedRegex.exec(text)) !== null) {
    if (match[1]) candidates.push(match[1].trim());
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }
  for (const candidate of candidates) {
    if (!candidate.includes("{") || !candidate.includes("verdict")) continue;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && typeof parsed["verdict"] === "string") {
        const normalized = normalizeParsedVerdict(parsed["verdict"]);
        if (normalized) return normalized;
      }
    } catch {
      /* ignore malformed JSON candidates */
    }
  }
  return null;
}

function tryExtractVerdictCriterionResults(content: string): CriterionEvaluationRecord[] | null {
  const candidates: string[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fenced: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(content)) !== null) {
    if (match[1]?.trim()) fenced.push(match[1].trim());
  }
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    candidates.push(fenced[i]!);
  }
  const trimmed = content.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }
  const allBalanced = extractAllBalancedJson(content);
  for (let i = allBalanced.length - 1; i >= 0; i -= 1) {
    candidates.push(allBalanced[i]!);
  }

  for (const cand of candidates) {
    if (!cand.includes("criterionResults")) continue;
    for (const attempt of [cand, sanitizeJsonCandidate(cand)]) {
      try {
        const parsed = JSON.parse(attempt) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const rawList = (parsed as Record<string, unknown>)["criterionResults"];
        if (!Array.isArray(rawList)) continue;
        const out: CriterionEvaluationRecord[] = [];
        for (const item of rawList) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const criterionId = typeof rec["criterionId"] === "string" ? rec["criterionId"].trim() : "";
          if (!criterionId || typeof rec["satisfied"] !== "boolean") continue;
          const rationale =
            typeof rec["rationale"] === "string" ? clipAtWordBoundary(rec["rationale"], 400) : "";
          const rawEv = rec["evidenceSource"];
          const evidenceSource =
            typeof rawEv === "string" && rawEv.trim() && !isPlaceholderEvidenceValue(rawEv)
              ? clipAtWordBoundary(rawEv.trim(), 200)
              : null;
          out.push({
            criterionId,
            satisfied: rec["satisfied"],
            rationale,
            ...(evidenceSource !== null ? { evidenceSource } : rawEv === null ? { evidenceSource: null } : {}),
          });
        }
        if (out.length > 0) return out;
      } catch {
        // Try next candidate
      }
    }
  }
  return null;
}

export function classifyVerificationVerdict(
  text: string,
  isVerification: boolean,
): { verdict: VerificationVerdict | null; fallback: boolean; ambiguous: boolean } {
  if (!isVerification) return { verdict: null, fallback: false, ambiguous: false };
  const cleaned = stripThinkBlocks(text);
  const jsonVerdict = tryExtractJsonVerdict(cleaned);
  if (jsonVerdict) return { verdict: jsonVerdict, fallback: false, ambiguous: false };

  const inline =
    /(?:\*{1,2}|`|"|')?\bverdict(?:\s*[:=-]\s*(?:\*{1,2}|`|"|')?|(?:\*{1,2}|`|"|')?\s*[:=-])\s*(?:\*{1,2}|`|"|')?\s*(verified|issues[-_\s]?found|contradicted|pass|passed|fail|failed)\b(?:\*{1,2}|`|"|')?/i.exec(
      cleaned,
    );
  const heading =
    /^#{1,4}\s*(?:\*{1,2}|`|"|')?verdict(?:\*{1,2}|`|"|')?\s*:?\s*\n+\s*(?:[-*]\s*)?(?:\*{1,2}|`|"|')?(verified|issues[-_\s]?found|contradicted|pass|passed|fail|failed)\b(?:\*{1,2}|`|"|')?/im.exec(
      cleaned,
    );
  const m = inline ?? heading;
  if (m) {
    const normalized = normalizeParsedVerdict(m[1]!);
    if (normalized) return { verdict: normalized, fallback: false, ambiguous: false };
  }

  // Strip explicitly negated or resolved findings before scanning heuristic issue keywords
  // so phrases like "No contradictions or incorrect claims found" or "fixed the bug" never trigger false failures.
  const stripped = cleaned.replace(NEGATED_OR_RESOLVED_FINDING_RE, " ");
  if (/\b(?:contradict\w*|falsif\w*|incorrect|critical bug\w*|fatal flaw\w*)\b/i.test(stripped)) {
    return { verdict: "contradicted", fallback: true, ambiguous: false };
  }
  if (
    /\b(?:issue\w*|flaw\w*|bug\w*|warning\w*|gap\w*|missing|edge case\w*|race\s+condition|bypass\w*|deadlock\w*|leak\w*|crash\w*|regress\w*|vulnerab\w*|broken|invalid\w*)\b/i.test(
      stripped,
    )
  ) {
    return { verdict: "issues-found", fallback: true, ambiguous: false };
  }
  if (
    /\b(?:verified|confirmed accurate|all checks pass(?:ed)?|passes? all checks|no contradictions|no issues found|zero issues|looks good|lgtm)\b/i.test(
      cleaned,
    )
  ) {
    return { verdict: "verified", fallback: true, ambiguous: false };
  }
  // Ambiguous prose with no explicit verdict or clean confirmation defaults conservatively to issues-found.
  return { verdict: "issues-found", fallback: true, ambiguous: true };
}

export function extractVerdictWithMeta(
  text: string,
  isVerification: boolean,
): { verdict: VerificationVerdict | null; fallback: boolean } {
  const meta = classifyVerificationVerdict(text, isVerification);
  return { verdict: meta.verdict, fallback: meta.fallback };
}

export function isActionableVerificationIssue(
  v: Pick<
    OrchestratorArtifact,
    "verdict" | "verdictParseFallback" | "verdictParseAmbiguous" | "uncertainties" | "keyFindings"
  >,
): boolean {
  if (v.verdict === "contradicted") return true;
  if (v.verdict !== "issues-found") return false;
  if (!v.verdictParseFallback) return true;
  if (v.uncertainties.length > 0) return true;
  if (v.verdictParseAmbiguous === false) return true;
  if (v.verdictParseAmbiguous === true) return false;
  // Legacy artifact without verdictParseAmbiguous flag:
  return v.keyFindings.length > 0;
}

export function extractVerdict(text: string, isVerification: boolean): VerificationVerdict | null {
  return classifyVerificationVerdict(text, isVerification).verdict;
}

function buildCompactSummary(text: string, keyFindings: readonly string[]): string {
  if (keyFindings.length > 0) {
    return clipAtWordBoundary(keyFindings.slice(0, 2).join(" · "), 280);
  }
  const paragraphs = stripThinkBlocks(text)
    .split(/\n{2,}/)
    .map((p) => p.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0 && !p.startsWith("```"));
  return clipAtWordBoundary(paragraphs[0] ?? text.trim(), 280);
}

const SIGNED_TOKEN_RE = /(?:^|[\s(,;\[])([+-][A-Za-z][A-Za-z0-9_-]{1,24})\b/g;
const INLINE_PATH_LINE_RE =
  /(?:^|[\s(`"'[])([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8}(?::\d+(?:-\d+)?)?)/g;
const SALIENT_PROSE_CUE_RE =
  /\b(?:\d+(?:\.\d+)?%|\d+(?:\.\d+)?\s*(?:ms|s|us|ns|kb|mb|gb|gib|mib|hz|x)\b|\d+\.\d+\b|p\s*[<=>]\s*0?\.\d+|n\s*=\s*\d+|\d{1,2}:\d{2}|v\d+(?:\.\d+)*|because|causes?|caused|leads?\s+to|correlat\w*|inhibit\w*|activat\w*|repress\w*|reliev\w*|suppress\w*|increas\w*|decreas\w*|deplet\w*|downregulat\w*|upregulat\w*|contrary|however|whereas|bypass\w*|error|bug\w*|flaw\w*|fails?|fail(?:ed|ing|ure)|mismatch|drops?|dropped|confirmed|verified|triggers?|triggered|amplif\w*|stall\w*|contradict\w*|counterexample|race\s+condition|deadlock\w*|leak\w*)\b/i;
const PROSE_NEGATED_NOMINAL_RE =
  /\b(?:no|zero|0|without|free\s+of)\s+(?:[a-z0-9_-]+\s+){0,2}?(?:anomal\w*|error\w*|issue\w*|bug\w*|fail\w*|fault\w*|mismatch\w*|conflict\w*|leak\w*|stall\w*|warning\w*|regress\w*)\b/gi;
const PROSE_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "onto", "upon",
  "have", "has", "had", "was", "were", "are", "been", "being", "will", "would",
  "could", "should", "about", "after", "before", "under", "over", "between",
  "through", "during", "while", "where", "when", "which", "their", "there",
  "these", "those", "such", "than", "then", "also", "only", "some", "each",
]);
const EPISTEMIC_HEDGE_RE =
  /\b(?:uncertain\w*|may|might|could|likely|limited|small\s+sample|n\s*=\s*\d+|unknown|cannot\s+verify|not\s+performed|no\s+independent|missing|caveat|however|preliminary|unverified)\b/i;
const CLAIM_NEGATION_RE =
  /\b(?:not|never|no|none|neither|nor|cannot|can't|doesn't|does not|didn't|did not|isn't|is not|aren't|false|refutes?|contradict\w*|absent|fails?\s+to)\b/i;
const CLAIM_CAVEAT_RE = /\b(?:caveat|uncertain|may|might|could|tentative|partial|limited)\b/i;
const DOWNREGULATION_CUE_RE =
  /\b(?:downregulat\w*|inhibit\w*|suppress\w*|repress\w*|deplet\w*|silenc\w*|knocked\s+out|ablat\w*|negative\s+for)\b/i;

const DIFF_CODE_ASSIGN_OR_CALL_RE =
  /^[+-](?![+-])\s*(?:(?:const|let|var|function|class|import|export|return|if|else|for|while|type|interface|def|async|await|try|catch|throw)\b.*|[A-Za-z_$][\w$.]*\s*(?:[+\-*/]?=|===|!==|==|!=|<=|>=|=>|\+\+|--)\s*.*|[A-Za-z_$][\w$.]*\([^)]*\)\s*[;{]?\s*$|.*[;{}]\s*$|\/\/.*|\/\*.*|\*\/.*)/;

function stripCodeAndDiffBlocksForTokens(text: string): string {
  const withoutFences = text
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/```[\s\S]*$/g, "\n")
    .replace(/~~~[\s\S]*?~~~/g, "\n")
    .replace(/~~~[\s\S]*$/g, "\n");
  const out: string[] = [];
  let inDiffHunk = false;
  for (const line of withoutFences.split(/\r?\n/)) {
    if (/^@@\s*-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@/.test(line) || /^@@[^\n]*@@/.test(line)) {
      inDiffHunk = true;
      continue;
    }
    if (/^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|(?:\+\+\+|---)\s+\S+)/.test(line)) {
      inDiffHunk = true;
      continue;
    }
    if (inDiffHunk) {
      if (/^\s*$/.test(line) || !/^[+\- \\]/.test(line)) {
        inDiffHunk = false;
        if (!/^\s*$/.test(line)) out.push(line);
      }
      continue;
    }
    if (DIFF_CODE_ASSIGN_OR_CALL_RE.test(line)) {
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

function extractSignedMarkerLists(text: string): { pos: string[]; neg: string[] } {
  const pos: string[] = [];
  const neg: string[] = [];
  SIGNED_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SIGNED_TOKEN_RE.exec(text)) !== null) {
    const tok = m[1]!;
    const stem = tok.slice(1).toLowerCase();
    if (tok.startsWith("+")) pos.push(stem);
    else if (tok.startsWith("-")) neg.push(stem);
  }
  return { pos, neg };
}

function inferClaimPolarity(statement: string): AtomicClaim["polarity"] {
  if (/^Negative\/downregulated markers:/i.test(statement)) return "refute";
  if (CLAIM_NEGATION_RE.test(statement)) return "refute";
  const { pos, neg } = extractSignedMarkerLists(statement);
  if (neg.length > 0 && pos.length === 0) return "refute";
  if (DOWNREGULATION_CUE_RE.test(statement)) return "refute";
  if (CLAIM_CAVEAT_RE.test(statement)) return "caveat";
  return "assert";
}

function tryExtractTier1JsonBlock(text: string): {
  keyFindings: string[];
  claims: string[];
  rawAtomicClaims: Array<{
    statement: string;
    polarity?: AtomicClaim["polarity"];
    confidence?: AtomicClaim["confidence"];
    evidenceSourceIds?: string[];
  }>;
  uncertainties: string[];
  unsharedEvidence: string[];
  rawEvidenceSources: Array<{
    kind?: EvidenceSourceRef["kind"];
    locator: string;
    snippet?: string;
    verifiedByTool?: boolean;
  }>;
  confidence: "high" | "medium" | "low" | null;
} | null {
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fenced: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    if (m[1]?.trim()) fenced.push(m[1].trim());
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    fenced.push(trimmed);
  }
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    const cand = fenced[i]!;
    if (!cand.includes("{")) continue;
    for (const attempt of [cand, sanitizeJsonCandidate(cand)]) {
      try {
        const parsed = JSON.parse(attempt) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const rec = parsed as Record<string, unknown>;
        const hasStructuredField =
          Array.isArray(rec["keyFindings"]) ||
          Array.isArray(rec["claims"]) ||
          Array.isArray(rec["atomicClaims"]) ||
          Array.isArray(rec["uncertainties"]) ||
          Array.isArray(rec["evidenceSources"]) ||
          Array.isArray(rec["unsharedEvidence"]) ||
          Array.isArray(rec["counterexamples"]);
        if (!hasStructuredField) continue;

        const cleanStrList = (val: unknown, cap = 12): string[] =>
          Array.isArray(val)
            ? val
                .filter((x): x is string => typeof x === "string" && !isPlaceholderEvidenceValue(x))
                .map((x) => clipAtWordBoundary(x, 400))
                .slice(0, cap)
            : [];

        const keyFindings = cleanStrList(rec["keyFindings"], 12);
        const counterexamples = cleanStrList(rec["counterexamples"], 8);
        const rawClaims = Array.isArray(rec["claims"]) ? rec["claims"] : [];
        const stringClaims = rawClaims
          .filter((x): x is string => typeof x === "string" && !isPlaceholderEvidenceValue(x))
          .map((x) => clipAtWordBoundary(x, 400));
        const rawAtomicClaims: Array<{
          statement: string;
          polarity?: AtomicClaim["polarity"];
          confidence?: AtomicClaim["confidence"];
          evidenceSourceIds?: string[];
        }> = [];
        for (const item of [...(Array.isArray(rec["atomicClaims"]) ? rec["atomicClaims"] : []), ...rawClaims]) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const cr = item as Record<string, unknown>;
          const statement =
            typeof cr["statement"] === "string" && !isPlaceholderEvidenceValue(cr["statement"])
              ? clipAtWordBoundary(cr["statement"], 480)
              : "";
          if (!statement) continue;
          const pol = cr["polarity"] === "assert" || cr["polarity"] === "caveat" || cr["polarity"] === "refute"
            ? cr["polarity"]
            : undefined;
          const conf = cr["confidence"] === "high" || cr["confidence"] === "medium" || cr["confidence"] === "low"
            ? cr["confidence"]
            : undefined;
          const srcIds = Array.isArray(cr["evidenceSourceIds"])
            ? cr["evidenceSourceIds"].filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            : undefined;
          rawAtomicClaims.push({ statement, polarity: pol, confidence: conf, evidenceSourceIds: srcIds });
        }
        const mergedClaims = [
          ...stringClaims,
          ...rawAtomicClaims.map((c) => clipAtWordBoundary(c.statement, 400)),
        ].slice(0, 12);
        const uncertainties = [
          ...cleanStrList(rec["uncertainties"], 12),
          ...counterexamples.filter((ce) => !keyFindings.includes(ce)),
        ].slice(0, 12);
        const unsharedEvidence = cleanStrList(rec["unsharedEvidence"], 10);

        const rawEvidenceSources: Array<{
          kind?: EvidenceSourceRef["kind"];
          locator: string;
          snippet?: string;
          verifiedByTool?: boolean;
        }> = [];
        if (Array.isArray(rec["evidenceSources"])) {
          for (const es of rec["evidenceSources"]) {
            if (typeof es === "string" && !isPlaceholderEvidenceValue(es)) {
              rawEvidenceSources.push({ locator: es.trim().slice(0, 200) });
            } else if (es && typeof es === "object" && !Array.isArray(es)) {
              const er = es as Record<string, unknown>;
              const locator =
                typeof er["locator"] === "string" && !isPlaceholderEvidenceValue(er["locator"])
                  ? er["locator"].trim().slice(0, 200)
                  : "";
              if (!locator) continue;
              const kind =
                er["kind"] === "file" ||
                er["kind"] === "tool" ||
                er["kind"] === "harbor" ||
                er["kind"] === "citation" ||
                er["kind"] === "data-token" ||
                er["kind"] === "reasoning"
                  ? er["kind"]
                  : undefined;
              const rawSnippet = typeof er["snippet"] === "string" ? er["snippet"].trim() : "";
              rawEvidenceSources.push({
                kind,
                locator,
                snippet: rawSnippet && !isPlaceholderEvidenceValue(rawSnippet) ? clipAtWordBoundary(rawSnippet, 280) : undefined,
                verifiedByTool: typeof er["verifiedByTool"] === "boolean" ? er["verifiedByTool"] : undefined,
              });
            }
          }
        }
        const rawConf = typeof rec["confidence"] === "string" ? rec["confidence"].trim().toLowerCase() : "";
        const confidence = rawConf === "high" || rawConf === "medium" || rawConf === "low" ? rawConf : null;
        return {
          keyFindings: keyFindings.length > 0 ? keyFindings : mergedClaims.slice(0, 6),
          claims: mergedClaims,
          rawAtomicClaims,
          uncertainties,
          unsharedEvidence,
          rawEvidenceSources,
          confidence,
        };
      } catch {
        // Hardening Note #9: truncated or malformed non-schema JSON safely falls back to Tier 2/3.
      }
    }
  }
  return null;
}

/**
 * Distills an executor's raw text output into a structured Blackboard artifact while preserving
 * full content, inline visual Markdown links, modified files, uncertainties, atomic claims,
 * evidence source refs, and verification verdict.
 */
/** The path that an entry in a report's list of files begins with, or null if it is a sentence. */
function listedPath(entry: string): string | null {
  const path = entry
    .trim()
    .split(/\s+/)[0]!
    .replace(/^[`"'*([]+/, "")
    .replace(/\]\(.*$/, "")
    .replace(/[`"'*)\],;:.]+$/, "")
    .replace(/:\d+(?:-\d+)?$/, "");
  const isPath = /[\\/]|^\.\w|\w{2,}\.[a-z]\w{0,7}$/i.test(path) || /^(?:Makefile|Dockerfile|LICENSE|README|Gemfile|Rakefile|Procfile)$/.test(path);
  return isPath && !isPlaceholderEvidenceValue(path) ? path : null;
}

export function buildBlackboardArtifact(params: {
  artifactId: string;
  wave: number;
  dispatchId: string;
  executor: CompiledExecutorSpec;
  mode: ExecutorMode;
  taskTitle: string;
  rawText: string;
  verifyArtifactId: string | null;
  extraMediaMarkdown?: readonly string[];
  extraFilesModified?: readonly string[];
  extraFilesRead?: readonly string[];
  toolTrace?: readonly string[];
  explicitDecisionDigest?: string | null;
  certainty?: OrchestratorCertaintyMetrics | null;
  perspective?: string | null;
  salvagedPartial?: boolean;
  harbor?: HarborVerificationSummary | null;
  taintTags?: readonly TaintTag[];
  isolationTier?: ProviderIsolationTier;
  hostEscapeDetected?: boolean;
  /** What the Lead read in a check that did not state its verdict. */
  verdictReading?: VerdictReading | null;
  createdAt: string;
}): OrchestratorArtifact {
  const content = stripThinkBlocks(params.rawText);

  // 3-Tier Multi-Format Extraction Cascade: Tier 1 (json-block) -> Tier 2 (headings) -> Tier 3 (prose-fallback)
  const tier1 = tryExtractTier1JsonBlock(content);
  const tier2KeyFindings = extractSectionLines(
    content,
    /^(?:key\s+findings|findings|highlights|takeaways|summary\s+of\s+findings|analysis|diagnosis|recommendations)$/i,
  );
  const tier2ExplicitClaims = extractSectionLines(
    content,
    /^(?:claims|atomic\s+claims|assertions|verified\s+facts|evidence|hypotheses)$/i,
  );
  const tier2Uncertainties = extractSectionLines(
    content,
    /^(?:uncertaint(?:y|ies)|open\s+questions|risks?|caveats|limitations|gaps)$/i,
  );
  const parsedFiles = extractSectionLines(content, /^files?\s+(?:modified|changed|touched|created)$/i);

  let extractionMethod: OrchestratorArtifact["extractionMethod"] = "headings";
  let keyFindings: string[] = [];
  let explicitClaims: string[] = [];
  let uncertainties: string[] = [];
  let unsharedEvidence: string[] = [];

  if (
    tier1 &&
    (tier1.keyFindings.length > 0 || tier1.claims.length > 0 || tier1.rawAtomicClaims.length > 0)
  ) {
    extractionMethod = "json-block";
    keyFindings = tier1.keyFindings;
    explicitClaims = tier1.claims;
    uncertainties = tier1.uncertainties.length > 0 ? tier1.uncertainties : tier2Uncertainties;
    unsharedEvidence = tier1.unsharedEvidence;
  } else if (tier2KeyFindings.length > 0 || tier2ExplicitClaims.length > 0) {
    extractionMethod = "headings";
    keyFindings = tier2KeyFindings;
    explicitClaims = tier2ExplicitClaims;
    uncertainties = tier2Uncertainties;
  } else {
    extractionMethod = "prose-fallback";
    uncertainties = [...tier2Uncertainties];
  }

  // Always scan stripped prose for signed domain tokens (data-token refs), and synthesize directional
  // findings when Tier 1/2 yielded nothing (Hardening Note #8: strip code & unified diffs first).
  const strippedForTokens = stripCodeAndDiffBlocksForTokens(content);
  const posTokens: string[] = [];
  const negTokens: string[] = [];
  const seenTokens = new Set<string>();
  SIGNED_TOKEN_RE.lastIndex = 0;
  let tokMatch: RegExpExecArray | null;
  while ((tokMatch = SIGNED_TOKEN_RE.exec(strippedForTokens)) !== null) {
    const tok = tokMatch[1]!;
    if (seenTokens.has(tok)) continue;
    seenTokens.add(tok);
    if (tok.startsWith("+")) posTokens.push(tok);
    else if (tok.startsWith("-")) negTokens.push(tok);
  }
  const signedTokens = [...posTokens, ...negTokens];

  if (extractionMethod === "prose-fallback") {
    const proseFindings: string[] = [];
    if (signedTokens.length >= 2) {
      if (posTokens.length > 0) {
        proseFindings.push(`Positive/upregulated markers: ${posTokens.slice(0, 10).join(", ")}`);
      }
      if (negTokens.length > 0) {
        proseFindings.push(`Negative/downregulated markers: ${negTokens.slice(0, 10).join(", ")}`);
      }
    }
    const candidateLines = strippedForTokens
      .split(/\r?\n/)
      .flatMap((line) => line.split(/(?<=[.!?])\s+/))
      .map((s) => s.replace(/^[-*•#>\d.\s]+/, "").trim())
      .filter((s) => s.length >= 16 && !METADATA_BOUNDARY_RE.test(s) && !/^---+$/.test(s));

    const nLines = candidateLines.length;
    if (nLines > 0) {
      const tplCounts = new Map<string, number>();
      const tokenDf = new Map<string, number>();
      const lineData = candidateLines.map((sentence, idx) => {
        const tpl = sentence
          .toLowerCase()
          .replace(/^\[[^\]\n]{1,40}\]\s*/, "")
          .replace(/\d+/g, "#")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120);
        tplCounts.set(tpl, (tplCounts.get(tpl) ?? 0) + 1);
        const toks = [
          ...new Set(
            sentence
              .toLowerCase()
              .replace(/^\[[^\]\n]{1,40}\]\s*/, "")
              .replace(/\d+/g, "#")
              .replace(/[^a-z0-9_#./:-]+/g, " ")
              .split(/\s+/)
              .map((t) => t.replace(/^[:./-]+|[:./-]+$/g, ""))
              .filter((t) => t.length >= 3 && t !== "#" && !PROSE_STOPWORDS.has(t)),
          ),
        ];
        for (const t of toks) {
          tokenDf.set(t, (tokenDf.get(t) ?? 0) + 1);
        }
        return { sentence, idx, tpl, toks };
      });

      const scored = lineData
        .map((item) => {
          const cueText = item.sentence
            .replace(/^\[[^\]\n]{1,40}\]\s*/, "")
            .replace(PROSE_NEGATED_NOMINAL_RE, " ");
          const hasCue = SALIENT_PROSE_CUE_RE.test(cueText);
          const hasFileRef = /[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]{1,8}/.test(cueText);
          const hasIdent =
            /\b(?:[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+|[a-z][a-z0-9]+(?:_[a-z0-9]+)+)\b|(?:^|[\s(,;\[])[+-][A-Za-z][A-Za-z0-9_-]{1,24}\b/.test(
              cueText,
            );
          const tplCount = tplCounts.get(item.tpl) ?? 1;
          const idfScore =
            nLines >= 4 && item.toks.length > 0
              ? Math.min(
                  10,
                  item.toks
                    .map((t) => Math.log((nLines + 1) / ((tokenDf.get(t) ?? 1) + 1)))
                    .sort((a, b) => b - a)
                    .slice(0, 5)
                    .reduce((s, v) => s + v, 0),
                )
              : 0;
          const score =
            (hasCue ? 8 : 0) +
            (hasFileRef ? 7 : 0) +
            (hasIdent ? 5 : 0) +
            idfScore -
            (tplCount > 1 ? 5 * Math.log2(tplCount) : 0);
          const admitted = score > 0 && (hasCue || hasFileRef || hasIdent || (tplCount === 1 && idfScore >= 4.5));
          return { ...item, score, admitted };
        })
        .filter((item) => item.admitted)
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));

      const slots = Math.max(0, 12 - proseFindings.length);
      const picked: Array<{ idx: number; clipped: string }> = [];
      const seenClips = new Set<string>(proseFindings);
      for (const item of scored) {
        if (picked.length >= slots) break;
        const clipped = clipAtWordBoundary(item.sentence, 400);
        if (!seenClips.has(clipped)) {
          seenClips.add(clipped);
          picked.push({ idx: item.idx, clipped });
        }
      }
      picked.sort((a, b) => a.idx - b.idx);
      for (const p of picked) {
        proseFindings.push(p.clipped);
      }
    }
    keyFindings = proseFindings.slice(0, 12);

    if (uncertainties.length === 0) {
      const hedgeOut: string[] = [];
      for (const sentence of candidateLines) {
        if (hedgeOut.length >= 6) break;
        if (EPISTEMIC_HEDGE_RE.test(sentence)) {
          const clipped = clipAtWordBoundary(sentence, 400);
          if (!hedgeOut.includes(clipped)) {
            hedgeOut.push(clipped);
          }
        }
      }
      uncertainties = hedgeOut;
    }
  }

  const claims = (explicitClaims.length > 0 ? explicitClaims : keyFindings).slice(0, 12);

  const mediaSet = new Set<string>(params.extraMediaMarkdown ?? []);
  let m: RegExpExecArray | null;
  IMAGE_LINK_RE.lastIndex = 0;
  while ((m = IMAGE_LINK_RE.exec(content)) !== null) {
    mediaSet.add(m[0]);
  }

  const filesSet = new Set<string>([
    ...(params.extraFilesModified ?? []).filter((f) => !isPlaceholderEvidenceValue(f)),
    ...parsedFiles.flatMap((entry) => listedPath(entry) ?? []),
  ]);
  const filesReadSet = new Set<string>([
    ...(params.extraFilesRead ?? []).filter((f) => !isPlaceholderEvidenceValue(f)),
    ...extractFileReferencesFromText(content).filter((f) => !filesSet.has(f) && !isPlaceholderEvidenceValue(f)),
  ]);

  const certainty = params.certainty ?? null;
  const parsedConf = tier1?.confidence ?? extractConfidence(content);
  const confidence = params.salvagedPartial ? "low" : certainty?.shouldVerify === true ? "low" : parsedConf;
  const wording = classifyVerificationVerdict(content, Boolean(params.verifyArtifactId));
  const reading = wording.fallback ? (params.verdictReading ?? null) : null;
  const verdictMeta =
    reading === null
      ? wording
      : reading === "none"
        ? { verdict: "issues-found" as const, fallback: true, ambiguous: true }
        : { verdict: reading, fallback: false, ambiguous: false };
  const verdict = verdictMeta.verdict;
  const criterionResults = tryExtractVerdictCriterionResults(content);
  const rubricScore =
    criterionResults && criterionResults.length > 0
      ? criterionResults.filter((c) => c.satisfied).length / criterionResults.length
      : undefined;
  const summary = buildCompactSummary(content, keyFindings);
  const filesModified = [...filesSet];
  const filesRead = [...filesReadSet];

  // Assemble deduplicated EvidenceSourceRef[]
  const evidenceSources: EvidenceSourceRef[] = [];
  const seenSourceKeys = new Set<string>();
  const pushSource = (ref: Omit<EvidenceSourceRef, "sourceId">): void => {
    if (evidenceSources.length >= 32) return;
    if (isPlaceholderEvidenceValue(ref.locator)) return;
    const normKey = `${ref.kind}:${ref.locator.toLowerCase()}`;
    if (seenSourceKeys.has(normKey)) return;
    seenSourceKeys.add(normKey);
    evidenceSources.push({
      sourceId: `src:${params.artifactId}:${evidenceSources.length + 1}`,
      ...ref,
    });
  };

  for (const f of filesModified) {
    pushSource({
      kind: "file",
      locator: f,
      snippet: `Modified file ${f}`,
      verifiedByTool: true,
    });
  }
  for (const f of filesRead) {
    const verifiedByTool = Boolean(params.extraFilesRead?.includes(f));
    pushSource({
      kind: "file",
      locator: f,
      snippet: `${verifiedByTool ? "Read via tool" : "Referenced file"} ${f}`,
      verifiedByTool,
    });
  }
  if (params.harbor) {
    const h = params.harbor;
    pushSource({
      kind: "harbor",
      locator: `harbor:${h.id}`,
      snippet: `${h.stage} ${h.status}${h.executedTests !== null ? ` (${h.passedTests ?? 0}/${h.executedTests})` : ""}`.slice(0, 280),
      verifiedByTool: h.status === "passed" && !h.hostEscapeDetected && h.tamperedPaths.length === 0,
    });
  }
  for (const tr of params.toolTrace ?? []) {
    const sanitized = sanitizeToolTraceLocator(tr);
    if (!sanitized) continue;
    pushSource({
      kind: "tool",
      locator: sanitized.locator,
      snippet: sanitized.snippet,
      verifiedByTool: true,
    });
  }
  INLINE_PATH_LINE_RE.lastIndex = 0;
  let spanMatch: RegExpExecArray | null;
  while ((spanMatch = INLINE_PATH_LINE_RE.exec(content)) !== null) {
    const span = spanMatch[1]!;
    const baseFile = span.replace(/:\d+(?:-\d+)?$/, "");
    pushSource({
      kind: "file",
      locator: span,
      snippet: `Inline span ${span}`,
      verifiedByTool: Boolean(params.extraFilesRead?.includes(baseFile) || filesModified.includes(baseFile)),
    });
  }
  for (const tok of signedTokens.slice(0, 16)) {
    pushSource({
      kind: "data-token",
      locator: tok,
      snippet: `Signed marker token ${tok}`,
      verifiedByTool: false,
    });
  }
  for (const es of tier1?.rawEvidenceSources ?? []) {
    pushSource({
      kind: es.kind ?? "citation",
      locator: es.locator,
      snippet: es.snippet ?? es.locator,
      verifiedByTool: es.verifiedByTool ?? false,
    });
  }

  // Construct AtomicClaim[]
  const lineage =
    params.executor.profile.modelLineage ??
    resolveModelLineage(params.executor.profile.family, params.executor.modelId, params.executor.canonicalId);
  const correlationGroup = `family:${lineage}`;
  const canonicalModelId = params.executor.canonicalId ?? params.executor.modelId;

  const linkEvidenceIds = (statement: string): string[] => {
    const lowerStmt = statement.toLowerCase();
    const matched = evidenceSources
      .filter((src) => {
        const locLower = src.locator.toLowerCase();
        const baseLoc = locLower.replace(/:\d+(?:-\d+)?$/, "");
        return lowerStmt.includes(locLower) || (baseLoc.length >= 4 && lowerStmt.includes(baseLoc));
      })
      .map((s) => s.sourceId);
    if (matched.length > 0) return matched.slice(0, 6);
    const toolBacked = evidenceSources.filter((s) => s.verifiedByTool).slice(0, 3).map((s) => s.sourceId);
    return toolBacked;
  };

  const atomicClaims: AtomicClaim[] = [];
  if (tier1 && tier1.rawAtomicClaims.length > 0) {
    for (const rc of tier1.rawAtomicClaims.slice(0, 16)) {
      atomicClaims.push({
        claimId: `${params.artifactId}:C${atomicClaims.length + 1}`,
        artifactId: params.artifactId,
        agentKey: params.executor.agentKey,
        canonicalModelId,
        correlationGroup,
        statement: clipAtWordBoundary(rc.statement, 480),
        polarity: rc.polarity ?? inferClaimPolarity(rc.statement),
        confidence: rc.confidence ?? confidence,
        evidenceSourceIds:
          rc.evidenceSourceIds && rc.evidenceSourceIds.length > 0
            ? rc.evidenceSourceIds
            : linkEvidenceIds(rc.statement),
        isUnshared: false,
      });
    }
  } else {
    const claimTexts = (explicitClaims.length > 0 ? explicitClaims : keyFindings).slice(0, 16);
    for (const text of claimTexts) {
      const statement = clipAtWordBoundary(text, 480);
      if (!statement || isPlaceholderEvidenceValue(statement)) continue;
      atomicClaims.push({
        claimId: `${params.artifactId}:C${atomicClaims.length + 1}`,
        artifactId: params.artifactId,
        agentKey: params.executor.agentKey,
        canonicalModelId,
        correlationGroup,
        statement,
        polarity: inferClaimPolarity(statement),
        confidence,
        evidenceSourceIds: linkEvidenceIds(statement),
        isUnshared: false,
      });
    }
  }

  const decisionDigest = computeSemanticDigest({
    text: content,
    claims,
    keyFindings,
    filesModified,
    explicitDigest: params.explicitDecisionDigest ?? null,
  });

  return {
    artifactId: params.artifactId,
    wave: params.wave,
    dispatchId: params.dispatchId,
    agentKey: params.executor.agentKey,
    callsign: params.executor.callsign,
    modelId: params.executor.modelId,
    displayLabel: params.executor.displayLabel,
    providerId: params.executor.providerId,
    role: params.executor.role,
    mode: params.mode,
    taskTitle: params.taskTitle,
    summary,
    content,
    keyFindings,
    ...(claims.length > 0 ? { claims } : {}),
    ...(atomicClaims.length > 0 ? { atomicClaims } : {}),
    ...(unsharedEvidence.length > 0 ? { unsharedEvidence } : {}),
    ...(evidenceSources.length > 0 ? { evidenceSources } : {}),
    extractionMethod,
    filesModified,
    ...(filesRead.length > 0 ? { filesRead } : {}),
    mediaMarkdown: [...mediaSet],
    uncertainties,
    confidence,
    ...(certainty ? { certainty } : {}),
    verdict,
    verifiedArtifactId: params.verifyArtifactId,
    ...(params.perspective ? { perspective: params.perspective } : {}),
    ...(params.salvagedPartial ? { salvagedPartial: true } : {}),
    ...(params.harbor ? { harbor: params.harbor } : {}),
    ...(params.taintTags && params.taintTags.length > 0 ? { taintTags: [...new Set(params.taintTags)] } : {}),
    ...(params.isolationTier ? { isolationTier: params.isolationTier } : {}),
    ...(params.hostEscapeDetected ? { hostEscapeDetected: true } : {}),
    ...(verdictMeta.fallback
      ? {
          verdictParseFallback: true,
          verdictParseAmbiguous: verdictMeta.ambiguous,
        }
      : {}),
    ...(criterionResults && criterionResults.length > 0 ? { criterionResults, rubricScore } : {}),
    decisionDigest,
    createdAt: params.createdAt,
  };
}
