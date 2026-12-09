import type {
  CompiledExecutorSpec,
  ExecutorMode,
  OrchestratorArtifact,
  OrchestratorCertaintyMetrics,
  OrchestratorWaveDecision,
  OrchestratorWorkspaceAccess,
  PlannedDispatch,
  VerificationVerdict,
} from "./types.js";

export const ORCHESTRATOR_WAVE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["thought", "action", "waveGoal", "dispatches"],
  properties: {
    thought: { type: "string" },
    action: { type: "string", enum: ["dispatch", "verify", "synthesize"] },
    waveGoal: { type: "string" },
    dispatches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["agentKey", "taskTitle", "instructions"],
        properties: {
          agentKey: { type: "string" },
          taskTitle: { type: "string" },
          instructions: { type: "string" },
          mode: { type: "string", enum: ["workspace-write", "read-only", "pure-inference", "visual"] },
          dependsOnArtifacts: { type: "array", items: { type: "string" } },
          verifyArtifactId: { type: ["string", "null"] },
          expectedOutput: { type: ["string", "null"] },
        },
      },
    },
    synthesisGuidance: { type: ["string", "null"] },
  },
} as const;

export function stripThinkBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

function extractBalancedJson(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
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
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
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
  const balanced = extractBalancedJson(cleaned);
  if (balanced) candidates.push(balanced);

  for (const cand of candidates) {
    const attempts = [cand, cand.replace(/,\s*([}\]])/g, "$1")];
    for (const attempt of attempts) {
      try {
        const parsed = JSON.parse(attempt) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Try next candidate
      }
    }
  }
  return null;
}

function resolveExecutor(
  rawKey: string,
  executors: readonly CompiledExecutorSpec[],
): CompiledExecutorSpec | null {
  const norm = rawKey.trim().toLowerCase();
  if (!norm) return null;
  return (
    executors.find((e) => e.agentKey.toLowerCase() === norm) ??
    executors.find((e) => e.callsign.toLowerCase() === norm) ??
    executors.find((e) => e.modelId.toLowerCase() === norm) ??
    executors.find((e) => e.displayLabel.toLowerCase() === norm) ??
    executors.find((e) => norm.includes(e.agentKey.toLowerCase()) || norm.includes(e.callsign.toLowerCase())) ??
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
    workspaceAccess: OrchestratorWorkspaceAccess;
    maxDispatches?: number;
  },
): ParseWaveResult {
  const obj = tryParseJsonObject(raw);
  if (!obj) {
    return { ok: false, reason: "Response did not contain a valid JSON object." };
  }

  const rawAction = typeof obj["action"] === "string" ? obj["action"].trim().toLowerCase() : "";
  let action: OrchestratorWaveDecision["action"];
  if (rawAction === "dispatch" || rawAction === "execute" || rawAction === "delegate") {
    action = "dispatch";
  } else if (rawAction === "verify" || rawAction === "critique" || rawAction === "review") {
    action = "verify";
  } else if (rawAction === "synthesize" || rawAction === "finish" || rawAction === "complete" || rawAction === "done") {
    action = "synthesize";
  } else {
    return { ok: false, reason: `Unknown action "${String(obj["action"] ?? "")}". Expected "dispatch", "verify", or "synthesize".` };
  }

  if (opts.knownArtifactIds.size === 0) {
    if (action === "verify") {
      return {
        ok: false,
        reason: 'Cannot run action "verify" when the Blackboard is empty. Use action "dispatch" first to produce primary artifacts.',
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
          : "Coordinated Execution Wave";
  const synthesisGuidance =
    typeof obj["synthesisGuidance"] === "string" && obj["synthesisGuidance"].trim()
      ? obj["synthesisGuidance"].trim()
      : null;

  const rawDispatches = Array.isArray(obj["dispatches"]) ? obj["dispatches"] : [];
  const limit = Math.max(1, opts.maxDispatches ?? 8);
  const dispatches: PlannedDispatch[] = [];

  for (const entry of rawDispatches) {
    if (dispatches.length >= limit) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawAgent = typeof rec["agentKey"] === "string" ? rec["agentKey"] : typeof rec["agent"] === "string" ? rec["agent"] : "";
    const resolved = resolveExecutor(rawAgent, opts.executors);
    if (!resolved) continue;

    const instructions = typeof rec["instructions"] === "string" ? rec["instructions"].trim() : "";
    if (!instructions) continue;

    const taskTitle =
      typeof rec["taskTitle"] === "string" && rec["taskTitle"].trim()
        ? rec["taskTitle"].trim().slice(0, 120)
        : `${resolved.callsign}: ${resolved.role}`;

    const mode = enforceModeForExecutor(rec["mode"], resolved, opts.workspaceAccess);
    const rawDeps = Array.isArray(rec["dependsOnArtifacts"]) ? rec["dependsOnArtifacts"] : [];
    const dependsOnArtifacts = [
      ...new Set(
        rawDeps
          .filter((id): id is string => typeof id === "string")
          .map((id) => id.trim().replace(/^@artifact:/i, ""))
          .filter((id) => opts.knownArtifactIds.has(id)),
      ),
    ];

    const rawVerify =
      typeof rec["verifyArtifactId"] === "string"
        ? rec["verifyArtifactId"].trim().replace(/^@artifact:/i, "")
        : null;
    const verifyArtifactId = rawVerify && opts.knownArtifactIds.has(rawVerify) ? rawVerify : null;
    if (verifyArtifactId && !dependsOnArtifacts.includes(verifyArtifactId)) {
      dependsOnArtifacts.push(verifyArtifactId);
    }

    const expectedOutput =
      typeof rec["expectedOutput"] === "string" && rec["expectedOutput"].trim()
        ? rec["expectedOutput"].trim().slice(0, 400)
        : null;

    dispatches.push({
      agentKey: resolved.agentKey,
      taskTitle,
      instructions,
      mode,
      dependsOnArtifacts,
      verifyArtifactId,
      expectedOutput,
    });
  }

  if ((action === "dispatch" || action === "verify") && dispatches.length === 0) {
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

  return {
    ok: true,
    value: {
      thought,
      action,
      waveGoal,
      dispatches,
      synthesisGuidance,
    },
  };
}

const IMAGE_LINK_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;

function extractSectionLines(text: string, headingPattern: RegExp): string[] {
  const lines = text.split(/\r?\n/);
  let capturing = false;
  const out: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^#{1,4}\s+/.test(trimmed) || /^\*\*[A-Z][A-Z\s/_-]+:?\*\*$/i.test(trimmed)) {
      const normalized = trimmed.replace(/^#+\s*/, "").replace(/^\*\*|\*\*$/g, "").replace(/:$/, "").trim();
      if (headingPattern.test(normalized)) {
        capturing = true;
        continue;
      }
      if (capturing) break;
    }
    if (!capturing) continue;
    if (!trimmed) continue;
    const bullet = trimmed.replace(/^[-*•]\s+|^\d+\.\s+/, "").trim();
    if (bullet && bullet.toLowerCase() !== "none" && bullet !== "—") {
      out.push(bullet.slice(0, 320));
    }
    if (out.length >= 12) break;
  }
  return out;
}

function extractConfidence(text: string): "high" | "medium" | "low" | null {
  const inline = /(?:\*{1,2})?\bconfidence(?:\*{1,2})?\s*[:=-]\s*(?:\*{1,2})?(high|medium|low)\b/i.exec(text);
  if (inline) {
    const v = inline[1]!.toLowerCase();
    return v === "high" || v === "medium" || v === "low" ? v : null;
  }
  const heading = /^#{1,4}\s*confidence\s*\n+\s*(?:[-*]\s*)?(?:\*{1,2})?(high|medium|low)\b/im.exec(text);
  if (heading) {
    const v = heading[1]!.toLowerCase();
    return v === "high" || v === "medium" || v === "low" ? v : null;
  }
  return null;
}

function extractVerdict(text: string, isVerification: boolean): VerificationVerdict | null {
  if (!isVerification) return null;
  const inline = /(?:\*{1,2})?\bverdict(?:\*{1,2})?\s*[:=-]\s*(?:\*{1,2})?(verified|issues[-_\s]?found|contradicted|pass|fail)\b/i.exec(text);
  const heading = /^#{1,4}\s*verdict\s*\n+\s*(?:[-*]\s*)?(?:\*{1,2})?(verified|issues[-_\s]?found|contradicted|pass|fail)\b/im.exec(text);
  const m = inline ?? heading;
  if (m) {
    const raw = m[1]!.toLowerCase();
    if (raw === "verified" || raw === "pass") return "verified";
    if (raw === "contradicted") return "contradicted";
    return "issues-found";
  }
  if (/\b(?:contradict|falsif|incorrect|critical bug|fatal flaw)\b/i.test(text)) {
    return "contradicted";
  }
  if (/\b(?:issue|flaw|bug|warning|gap|missing|edge case)\b/i.test(text)) {
    return "issues-found";
  }
  return "verified";
}

function buildCompactSummary(text: string, keyFindings: readonly string[]): string {
  if (keyFindings.length > 0) {
    return keyFindings.slice(0, 2).join(" · ").slice(0, 280);
  }
  const paragraphs = stripThinkBlocks(text)
    .split(/\n{2,}/)
    .map((p) => p.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0 && !p.startsWith("```"));
  return (paragraphs[0] ?? text.trim()).slice(0, 280);
}

/**
 * Distills an executor's raw text output into a structured Blackboard artifact while preserving
 * full content, inline visual Markdown links, modified files, uncertainties, and verification verdict.
 */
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
  certainty?: OrchestratorCertaintyMetrics | null;
  createdAt: string;
}): OrchestratorArtifact {
  const content = stripThinkBlocks(params.rawText);
  const keyFindings = extractSectionLines(content, /^key\s+findings|findings|highlights|takeaways$/i);
  const parsedFiles = extractSectionLines(content, /^files?\s+(?:modified|changed|touched|created)$/i);
  const uncertainties = extractSectionLines(content, /^uncertaint(?:y|ies)|open\s+questions|risks?|caveats$/i);

  const mediaSet = new Set<string>(params.extraMediaMarkdown ?? []);
  let m: RegExpExecArray | null;
  IMAGE_LINK_RE.lastIndex = 0;
  while ((m = IMAGE_LINK_RE.exec(content)) !== null) {
    mediaSet.add(m[0]);
  }

  const filesSet = new Set<string>([
    ...(params.extraFilesModified ?? []),
    ...parsedFiles.map((f) => f.replace(/^`|`$/g, "").split(/\s+/)[0] ?? f).filter(Boolean),
  ]);

  const certainty = params.certainty ?? null;
  const confidence = certainty?.shouldVerify === true ? "low" : extractConfidence(content);
  const verdict = extractVerdict(content, Boolean(params.verifyArtifactId));
  const summary = buildCompactSummary(content, keyFindings);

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
    filesModified: [...filesSet],
    mediaMarkdown: [...mediaSet],
    uncertainties,
    confidence,
    ...(certainty ? { certainty } : {}),
    verdict,
    verifiedArtifactId: params.verifyArtifactId,
    createdAt: params.createdAt,
  };
}
