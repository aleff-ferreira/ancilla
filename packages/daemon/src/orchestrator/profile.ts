import type { ProviderId } from "../providers/types.js";
import type { ReasoningEffort } from "../sessions.js";
import {
  makeModelRefKey,
  type AgentCapabilityProfile,
  type AgentFamily,
  type AgentTier,
  type CompiledExecutorSpec,
  type CompiledOrchestratorSpec,
  type ExecutorMode,
  type GpuCohostPackPlan,
  type GpuScheduleGroup,
  type ModelLocality,
  type OrchestratorAgentSelection,
  type OrchestratorCatalogEntry,
  type OrchestratorHardwareInfo,
  type OrchestratorPreset,
  type OrchestratorStrategy,
  type OrchestratorTeamBlueprint,
  type OrchestratorWorkspaceAccess,
  type SynergyMechanic,
  type VisualCapability,
} from "./types.js";

export const VRAM_COHOST_HEADROOM_MIB = 2048;

export interface LocalGpuPackGroupInput {
  groupId: string;
  groupKey: string;
  estimatedVramMiB: number;
  isSplittable: boolean;
}

function canFitNonSplittableOnGpus(nonSplittableVrams: readonly number[], gpuTotals: readonly number[]): boolean {
  if (nonSplittableVrams.length === 0) return true;
  if (gpuTotals.length === 0) return false;
  const remaining = [...gpuTotals];
  const place = (idx: number): boolean => {
    if (idx >= nonSplittableVrams.length) return true;
    const need = nonSplittableVrams[idx]!;
    const tried = new Set<number>();
    for (let g = 0; g < remaining.length; g += 1) {
      const cap = remaining[g]!;
      if (cap < need || tried.has(cap)) continue;
      tried.add(cap);
      remaining[g] = cap - need;
      if (place(idx + 1)) return true;
      remaining[g] = cap;
    }
    return false;
  };
  return place(0);
}

/**
 * Packs host-local GPU model groups into co-hostable subsets using First-Fit Decreasing (FFD)
 * within `totalGpuVramMiB - VRAM_COHOST_HEADROOM_MIB` while verifying that non-splittable models
 * (transformers / visual pipelines) fit cleanly onto distinct per-GPU VRAM capacities.
 */
export function planLocalGpuCohostPacks(
  groups: readonly LocalGpuPackGroupInput[],
  hardware?: OrchestratorHardwareInfo | null,
): GpuCohostPackPlan[] {
  if (groups.length === 0) return [];
  if (groups.length === 1) {
    const only = groups[0]!;
    return [
      {
        packId: "pack-1",
        groupIds: [only.groupId],
        groupKeys: [only.groupKey],
        estimatedVramMiB: only.estimatedVramMiB,
      },
    ];
  }

  const gpuCount = hardware?.gpuCount ?? 0;
  const totalGpuVramMiB = hardware?.totalGpuVramMiB ?? 0;
  const effectiveCapacity = totalGpuVramMiB > 0 ? Math.max(0, totalGpuVramMiB - VRAM_COHOST_HEADROOM_MIB) : 0;

  if (gpuCount < 2 || effectiveCapacity <= 0) {
    return groups.map((g, i) => ({
      packId: `pack-${i + 1}`,
      groupIds: [g.groupId],
      groupKeys: [g.groupKey],
      estimatedVramMiB: g.estimatedVramMiB,
    }));
  }

  const perGpuTotals =
    hardware?.gpus && hardware.gpus.length > 0
      ? hardware.gpus.map((g) => Math.max(0, g.memoryTotalMiB))
      : Array.from({ length: gpuCount }, () => Math.floor(totalGpuVramMiB / gpuCount));
  const maxSingleGpuVram = perGpuTotals.length > 0 ? Math.max(...perGpuTotals) : 0;

  const canFitGroupsInPack = (candidate: readonly LocalGpuPackGroupInput[]): boolean => {
    if (candidate.length <= 1) return true;
    const totalVram = candidate.reduce((sum, g) => sum + g.estimatedVramMiB, 0);
    if (totalVram > effectiveCapacity) return false;
    const nonSplittable = candidate
      .filter((g) => !g.isSplittable)
      .map((g) => g.estimatedVramMiB)
      .sort((a, b) => b - a);
    return canFitNonSplittableOnGpus(nonSplittable, perGpuTotals);
  };

  const indexed = groups.map((g, origIndex) => ({ g, origIndex }));
  indexed.sort((a, b) => b.g.estimatedVramMiB - a.g.estimatedVramMiB || a.origIndex - b.origIndex);

  const bins: Array<{ items: Array<{ g: LocalGpuPackGroupInput; origIndex: number }>; firstOrigIndex: number }> = [];
  for (const entry of indexed) {
    let bestBin: (typeof bins)[number] | null = null;
    let bestSpanningCount = Infinity;
    let bestRemainingHeadroom = -Infinity;

    for (const bin of bins) {
      const candidate = [...bin.items.map((x) => x.g), entry.g];
      if (!canFitGroupsInPack(candidate)) continue;
      const spanningCount = candidate.filter((item) => item.estimatedVramMiB > maxSingleGpuVram).length;
      const candidateTotal = candidate.reduce((sum, item) => sum + item.estimatedVramMiB, 0);
      const remainingHeadroom = effectiveCapacity - candidateTotal;
      if (
        spanningCount < bestSpanningCount ||
        (spanningCount === bestSpanningCount && remainingHeadroom > bestRemainingHeadroom)
      ) {
        bestBin = bin;
        bestSpanningCount = spanningCount;
        bestRemainingHeadroom = remainingHeadroom;
      }
    }

    if (bestBin) {
      bestBin.items.push(entry);
      bestBin.firstOrigIndex = Math.min(bestBin.firstOrigIndex, entry.origIndex);
    } else {
      bins.push({ items: [entry], firstOrigIndex: entry.origIndex });
    }
  }

  bins.sort((a, b) => b.items.length - a.items.length || a.firstOrigIndex - b.firstOrigIndex);
  return bins.map((bin, idx) => {
    const ordered = [...bin.items].sort((a, b) => a.origIndex - b.origIndex).map((x) => x.g);
    return {
      packId: `pack-${idx + 1}`,
      groupIds: ordered.map((x) => x.groupId),
      groupKeys: ordered.map((x) => x.groupKey),
      estimatedVramMiB: ordered.reduce((sum, x) => sum + x.estimatedVramMiB, 0),
    };
  });
}

export interface ProfileInferenceInput {
  providerId: ProviderId;
  modelId: string;
  canonicalId?: string | null;
  displayLabel?: string | null;
  description?: string | null;
  contextLimit?: number | null;
  supportsTools?: boolean;
  isConversational?: boolean;
  supportedReasoningEfforts?: readonly ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort | null;
  modelFamily?: string | null;
  capabilities?: readonly string[];
  hasVision?: boolean;
  isMoe?: boolean;
  sizeBytes?: number | null;
  estimatedVramMiB?: number | null;
  residentGpus?: readonly number[];
  parallelSlots?: number | null;
  locality?: ModelLocality;
}

const KNOWN_VISUAL_CAPS: Readonly<Record<string, readonly VisualCapability[]>> = {
  "sensenova-u1.6": ["image-generation", "image-editing"],
  "sensenova/sensenova-u1.6-8b-mot": ["image-generation", "image-editing"],
  "nemotron-image": ["image-generation"],
  "nvidia/nemotron-labs-image-30b-a3b": ["image-generation"],
  "kandinsky-imagesr": ["image-upscaling"],
  "kandinskylab/kandinsky-imagesr-2.0": ["image-upscaling"],
  "flux-1-dev": ["image-generation"],
  "black-forest-labs/flux.1-dev": ["image-generation"],
};

function detectVisualCapabilities(modelId: string, rawCaps?: readonly string[]): VisualCapability[] {
  const out = new Set<VisualCapability>();
  for (const cap of rawCaps ?? []) {
    if (cap === "image-generation" || cap === "image-editing" || cap === "image-upscaling") {
      out.add(cap);
    }
  }
  const lower = modelId.trim().toLowerCase();
  if (KNOWN_VISUAL_CAPS[lower]) {
    for (const cap of KNOWN_VISUAL_CAPS[lower]!) out.add(cap);
  } else {
    if (/imagesr|upscal/i.test(lower)) out.add("image-upscaling");
    else if (/flux|nemotron.*image|sensenova.*u1|sdxl|stable-diffusion|dall-e|imagen/i.test(lower)) {
      out.add("image-generation");
      if (/sensenova.*u1/i.test(lower)) out.add("image-editing");
    }
  }
  return [...out];
}

function detectFamily(
  modelId: string,
  providerId: ProviderId,
  explicitFamily?: string | null,
  isVisualOnly?: boolean,
  canonicalId?: string | null,
): AgentFamily {
  if (isVisualOnly) return "visual";
  const text = `${modelId} ${canonicalId ?? ""} ${explicitFamily ?? ""}`.toLowerCase();
  if (text.includes("cellgemma")) return "cellgemma";
  if (text.includes("medgemma")) return "medgemma";
  if (text.includes("muse") || providerId === "muse") return "muse";
  if (/(?:^|[\s/:_-])(?:gpt|o1|o3|o4|codex)/i.test(text) || providerId === "codex") return "gpt";
  if (/claude|sonnet|opus|haiku/i.test(text) || providerId === "claude") return "claude";
  if (/gemini/i.test(text) || providerId === "gemini") return "gemini";
  if (/qwen|qwq|pesto/i.test(text) || providerId === "qwen") return "qwen";
  if (/gemma/i.test(text)) return "gemma";
  if (/deepseek/i.test(text)) return "deepseek";
  if (/llama/i.test(text)) return "llama";
  return "other";
}

/**
 * Resolves the underlying base architecture lineage used for correlation-group deduplication
 * (e.g. `medgemma`, `cellgemma`, and `gemma-3` share lineage `"gemma"` even when given distinct
 * specialist callsigns/families).
 */
export function resolveModelLineage(
  family: AgentFamily,
  modelId?: string | null,
  canonicalId?: string | null,
): AgentFamily {
  if (family === "medgemma" || family === "cellgemma" || family === "gemma") {
    return "gemma";
  }
  if (family === "other") {
    const text = `${modelId ?? ""} ${canonicalId ?? ""}`.toLowerCase();
    if (/gemma/i.test(text)) return "gemma";
    if (/qwen|qwq|pesto/i.test(text)) return "qwen";
    if (/deepseek/i.test(text)) return "deepseek";
    if (/llama/i.test(text)) return "llama";
    if (/claude|sonnet|opus|haiku/i.test(text)) return "claude";
    if (/gemini/i.test(text)) return "gemini";
    if (/(?:^|[\s/:_-])(?:gpt|o1|o3|o4|codex)/i.test(text)) return "gpt";
    if (/muse/i.test(text)) return "muse";
  }
  return family;
}

function inferEstimatedVram(input: ProfileInferenceInput): number | null {
  if (typeof input.estimatedVramMiB === "number" && Number.isFinite(input.estimatedVramMiB) && input.estimatedVramMiB > 0) {
    return Math.trunc(input.estimatedVramMiB);
  }
  if (typeof input.sizeBytes === "number" && Number.isFinite(input.sizeBytes) && input.sizeBytes > 0) {
    return Math.ceil(input.sizeBytes / (1024 * 1024)) + 2400;
  }
  if (input.locality === "local") {
    const desc = input.description ?? "";
    const gibMatch = /(\d+(?:\.\d+)?)\s*GiB/i.exec(desc);
    if (gibMatch) {
      return Math.ceil(Number.parseFloat(gibMatch[1]!) * 1024) + 2400;
    }
  }
  return null;
}

/**
 * Derives a structured capability profile for any catalog model so the orchestrator understands
 * each agent's cognitive strengths, hard tool/context boundaries, and optimal prompting protocol.
 */
export function inferAgentCapabilityProfile(input: ProfileInferenceInput): AgentCapabilityProfile {
  const lower = input.modelId.trim().toLowerCase();
  const desc = (input.description ?? "").toLowerCase();
  const visualCapabilities = detectVisualCapabilities(input.modelId, input.capabilities);
  const hasChatCap = (input.capabilities ?? []).some((c) => c === "chat" || c === "text-generation");
  const isVisualOnly = visualCapabilities.length > 0 && !hasChatCap;
  const family = detectFamily(input.modelId, input.providerId, input.modelFamily, isVisualOnly, input.canonicalId);
  const modelLineage = resolveModelLineage(family, input.modelId, input.canonicalId);
  const locality: ModelLocality = input.locality ?? (input.providerId === "api" && /local|workstation/i.test(desc) ? "local" : "cloud");
  const isLocalWeight = locality === "local";
  const estimatedVramMiB = inferEstimatedVram(input);
  const residentGpus = [...(input.residentGpus ?? [])];
  const parallelSlots =
    typeof input.parallelSlots === "number" && Number.isFinite(input.parallelSlots) && input.parallelSlots >= 1
      ? Math.trunc(input.parallelSlots)
      : null;
  const isKnownMoeFamily =
    family === "medgemma" ||
    /\bqwen4\b/i.test(`${lower} ${(input.canonicalId ?? "").trim().toLowerCase()}`);
  const isMoe =
    input.isMoe ??
    (/\bA\d+B\b|moe|mot\b/i.test(`${input.modelId} ${input.canonicalId ?? ""} ${input.description ?? ""}`) ||
      isKnownMoeFamily);

  const fullIdText = `${input.modelId} ${input.canonicalId ?? ""} ${input.displayLabel ?? ""}`;
  const isResearchAdvisor =
    !isVisualOnly && family !== "cellgemma" && family !== "medgemma" && /pesto|research[-_\s]?advisor/i.test(fullIdText);

  const supportedReasoningEfforts = [...(input.supportedReasoningEfforts ?? [])];
  const defaultReasoningEffort = input.defaultReasoningEffort ?? null;
  const supportsReasoning = isVisualOnly || isResearchAdvisor
    ? false
    : supportedReasoningEfforts.length > 0
      ? true
      : family === "cellgemma"
        ? false
        : /(?:wonder|ember|astra|sol|terra|opus|sonnet|pro|r1|qwq|qwen3|qwen4|medgemma|o3|o4|thinking)/i.test(lower);

  const supportsTools = isVisualOnly
    ? false
    : isResearchAdvisor
      ? (input.supportsTools ?? false)
      : input.supportsTools !== undefined
        ? input.supportsTools
        : family === "cellgemma"
          ? false
          : true;

  const isConversational = isVisualOnly
    ? false
    : input.isConversational !== undefined
      ? input.isConversational
      : family === "cellgemma"
        ? false
        : true;

  const hasVision =
    input.hasVision === true ||
    /vision|visual|terra|multimodal|medgemma|qwen4|wonder|sonnet|opus|gemini|gpt-5|gpt-6/i.test(`${lower} ${desc}`);

  const contextWindowTokens =
    typeof input.contextLimit === "number" && Number.isFinite(input.contextLimit) && input.contextLimit > 0
      ? Math.trunc(input.contextLimit)
      : family === "muse"
        ? 1_000_000
        : family === "cellgemma"
          ? 16_384
          : family === "medgemma"
            ? 131_072
            : /long|128k/i.test(lower)
              ? 131_072
              : family === "qwen"
                ? 65_536
                : family === "gpt"
                  ? 400_000
                  : family === "claude"
                    ? 200_000
                    : family === "gemini"
                      ? 1_000_000
                      : null;

  // Classify tier, domains, strengths, constraints, prompting style, and default role.
  let tier: AgentTier = "balanced";
  const domains = new Set<string>();
  const strengths: string[] = [];
  const constraints: string[] = [];
  let optimalPromptingStyle = "Give clear scope, exact constraints, and structured output expectations.";
  let defaultRole = "General Specialist";
  let defaultExecutionMode: ExecutorMode = supportsTools ? "read-only" : "pure-inference";
  let canOrchestrate = !isVisualOnly;
  let orchestratorWarning: string | null = null;

  if (isVisualOnly) {
    tier = "visual";
    canOrchestrate = false;
    orchestratorWarning = "Visual media model — assign as an executor for image generation, editing, or upscaling.";
    defaultExecutionMode = "visual";
    for (const vc of visualCapabilities) domains.add(vc);
    if (visualCapabilities.includes("image-upscaling")) {
      defaultRole = "Visual Super-Resolution Specialist";
      strengths.push("Native 1x enhancement and 2x/4x detail-preserving image super-resolution");
      optimalPromptingStyle = "Provide concise upscaling/enhancement directive and source image path or artifact reference.";
    } else if (visualCapabilities.includes("image-editing")) {
      defaultRole = "Visual Generation & Editing Studio";
      strengths.push("High-fidelity text-to-image synthesis and targeted visual editing");
      optimalPromptingStyle = "Provide vivid, concrete visual composition, lighting, typography, and style prompts.";
    } else {
      defaultRole = "Visual Synthesis Specialist";
      strengths.push("High-resolution text-to-image synthesis directly saved to workspace media");
      optimalPromptingStyle = "Specify subject, composition, style, palette, and aspect/resolution cleanly.";
    }
    constraints.push("Non-text visual pipeline — accepts visual generation/edit prompts rather than code or chat turns.");
  } else if (family === "cellgemma") {
    tier = "specialist";
    domains.add("single-cell-biology");
    domains.add("biomedical");
    domains.add("genomics");
    defaultRole = "Single-Cell Biology Oracle";
    defaultExecutionMode = "pure-inference";
    orchestratorWarning = "Single-turn cellular biology specialist (16K ctx, no tools) — far more effective as a delegated executor fed clean data packets.";
    strengths.push(
      "Specialized single-cell transcriptomics, marker-gene interpretation, and cell-type/pathway annotation",
      "Compact 14.4 GiB PyTorch footprint that can co-host alongside other GPU models",
    );
    constraints.push(
      "No tool calling and single-turn focus — never ask it to read files or run commands",
      "16K context limit — feed compact, self-contained gene lists, expression summaries, or hypothesis questions",
    );
    optimalPromptingStyle =
      "Package all relevant biological data, marker genes, conditions, and exact questions directly in a single self-contained, concise prompt (under 6K tokens).";
  } else if (family === "medgemma") {
    tier = "specialist";
    domains.add("biomedical");
    domains.add("clinical-reasoning");
    domains.add("long-context");
    if (hasVision) domains.add("vision");
    defaultRole = "Biomedical & Clinical Specialist";
    defaultExecutionMode = "read-only";
    strengths.push(
      "Domain-specialized biomedical, clinical, molecular, and scientific literature reasoning",
      "128K context window with native multimodal medical imaging (CT/MRI/radiographs/histopathology via read_image) and workspace tool support for reading protocols and datasets",
    );
    if (isLocalWeight) {
      constraints.push("Local 26B-A4B MoE weights (~26 GiB) — co-hosts cleanly with compact specialists on multi-GPU setups.");
    }
    optimalPromptingStyle =
      "Assign direct clinical/biomedical interpretation, native CT/MRI/radiograph/histopathology visual inspection via read_image (in read-only mode), literature synthesis, experimental critique, and protocol review; ask for explicit evidence tiers and differential hypotheses.";
  } else if (family === "muse") {
    tier = /wonder-full|wonder/i.test(lower) ? "frontier" : /spark/i.test(lower) ? "fast" : "balanced";
    domains.add("architecture");
    domains.add("coding");
    domains.add("long-context");
    domains.add("deep-reasoning");
    domains.add("verification");
    defaultRole = tier === "frontier" ? "Long-Context Architect & Synthesizer" : tier === "fast" ? "Rapid Explorer" : "Systems Engineer";
    defaultExecutionMode = "workspace-write";
    strengths.push(
      "Massive ~1M token context window for holistic repository and multi-document synthesis",
      "Strong multi-step agentic tool use, codebase navigation, and deep reasoning",
    );
    optimalPromptingStyle =
      "Leverage its huge context for cross-file architectural reasoning, deep codebase audits, or full-context synthesis and verification.";
  } else if (family === "gpt") {
    const isAstra = /astra|5\.4|5\.3|o3|o4/i.test(lower);
    const isTerra = /terra/i.test(lower);
    const isFast = /luna|mini|nano|flash/i.test(lower);
    tier = isAstra ? "frontier" : isFast ? "fast" : "balanced";
    domains.add("coding");
    domains.add("architecture");
    domains.add("verification");
    if (isAstra) domains.add("deep-reasoning");
    if (isTerra) {
      domains.add("vision");
      domains.add("computer-use");
    }
    if (isFast) domains.add("fast-iteration");
    defaultRole = isTerra
      ? "Visual & Interface Engineer"
      : isAstra
        ? "Frontier Systems Engineer"
        : isFast
          ? "Rapid Triage & Test Runner"
          : "Implementation Engineer";
    defaultExecutionMode = "workspace-write";
    strengths.push(
      isTerra
        ? "Excels at visual understanding, UI diagnostics, and computer-use reasoning"
        : isAstra
          ? "High-precision complex coding, debugging, architectural trade-offs, and rigorous verification"
          : isFast
            ? "Low-latency codebase exploration, focused edits, and rapid test execution"
            : "Reliable fast coding, file edits, and iterative test verification",
    );
    optimalPromptingStyle =
      "Give concrete acceptance criteria, target files, and explicit verification commands; excels at disciplined engineering execution and sharp code critique.";
  } else if (family === "claude") {
    tier = /opus|fable/i.test(lower) ? "frontier" : /haiku/i.test(lower) ? "fast" : "balanced";
    domains.add("architecture");
    domains.add("coding");
    domains.add("deep-reasoning");
    domains.add("verification");
    defaultRole = tier === "frontier" ? "Principal Architect & Critic" : tier === "fast" ? "Rapid Reviewer" : "Full-Stack Engineer";
    defaultExecutionMode = "workspace-write";
    strengths.push("Careful multi-file reasoning, nuanced design critique, and high code craftsmanship");
    optimalPromptingStyle = "Frame intent, invariants, and failure modes clearly; excels at careful refactoring and adversarial review.";
  } else if (family === "gemini") {
    tier = /pro/i.test(lower) ? "frontier" : "fast";
    domains.add("long-context");
    domains.add("vision");
    domains.add("coding");
    domains.add("deep-reasoning");
    defaultRole = tier === "frontier" ? "Multimodal & Long-Context Strategist" : "Rapid Multimodal Scout";
    defaultExecutionMode = "read-only";
    strengths.push("Large context ingestion, multimodal analysis, and rapid cross-document synthesis");
    optimalPromptingStyle = "Supply rich context or multimodal inputs and ask for structured synthesis and edge-case discovery.";
  } else if (isResearchAdvisor) {
    tier = "specialist";
    domains.add("research-advising");
    domains.add("architecture");
    domains.add("experimental-design");
    if (hasVision) domains.add("vision");
    defaultRole = "Research Advisor & Experimental Strategist";
    defaultExecutionMode = supportsTools ? "read-only" : "pure-inference";
    strengths.push(
      "Dedicated ~27B research advising, experimental design, and architectural critique",
    );
    if (isLocalWeight && estimatedVramMiB) {
      constraints.push(`Local ~27B dense specialist (~${(estimatedVramMiB / 1024).toFixed(1)} GiB) — pair with tool-capable executors.`);
    }
    optimalPromptingStyle =
      "Package workspace evidence, hypotheses, and candidate trade-offs directly in the prompt for rigorous advisory critique and experimental design.";
  } else if (family === "qwen") {
    const isUncensored = /uncensored/i.test(lower);
    const isLong = /long|128k/i.test(lower) || (contextWindowTokens ?? 0) >= 100_000;
    tier = isLong || /35b|72b|qwen4/i.test(lower) ? "balanced" : "fast";
    domains.add("coding");
    domains.add("deep-reasoning");
    if (hasVision) domains.add("vision");
    if (isLong) domains.add("long-context");
    if (isUncensored) domains.add("uncensored-analysis");
    defaultRole = isUncensored
      ? "Unfiltered Red-Team & Security Analyst"
      : isLong
        ? "Long-Context Local Engineer"
        : "Local Coding & Tool Specialist";
    defaultExecutionMode = "workspace-write";
    strengths.push(
      isUncensored
        ? "Unfiltered adversarial analysis, security threat modeling, and direct local tool execution"
        : "Fast private local MoE inference with full workspace tools, vision, and zero cloud token cost",
    );
    if (isLocalWeight && estimatedVramMiB && estimatedVramMiB > 26_000) {
      constraints.push(`Large local footprint (~${(estimatedVramMiB / 1024).toFixed(1)} GiB) — batch same-model tasks together to preserve KV cache.`);
    }
    optimalPromptingStyle =
      "Provide scoped, concrete workspace steps with explicit file targets and concise output structure; pairs well with cloud frontier leads for private local work.";
  } else if (family === "deepseek") {
    tier = /r1|v3|reasoner/i.test(lower) ? "frontier" : "balanced";
    domains.add("deep-reasoning");
    domains.add("coding");
    domains.add("verification");
    defaultRole = "Formal Logic & Math Reasoner";
    defaultExecutionMode = supportsTools ? "read-only" : "pure-inference";
    strengths.push("Deep algorithmic, mathematical, and formal verification reasoning");
    optimalPromptingStyle = "Focus on algorithmic proofs, complexity analysis, tricky bug root-causes, and formal verification.";
  } else {
    domains.add("general");
    if (supportsTools) domains.add("coding");
    if (hasVision) domains.add("vision");
    strengths.push(
      supportsTools
        ? "Capable of workspace inspection and structured task execution"
        : "Direct analytical completion without tool overhead",
    );
  }

  if (contextWindowTokens && contextWindowTokens <= 20_000 && !constraints.some((c) => c.includes("context"))) {
    constraints.push(`Compact ${Math.round(contextWindowTokens / 1024)}K context window — keep delegated briefs focused.`);
  }
  if (!supportsTools && !isVisualOnly && !constraints.some((c) => c.toLowerCase().includes("tool"))) {
    constraints.push("No tool calling — provide self-contained input data inside the prompt.");
  }

  return {
    family,
    modelLineage,
    tier,
    domains: [...domains],
    contextWindowTokens,
    supportsTools,
    isConversational,
    supportsReasoning,
    supportedReasoningEfforts,
    defaultReasoningEffort,
    hasVision,
    visualCapabilities,
    canOrchestrate,
    orchestratorWarning,
    estimatedVramMiB,
    residentGpus,
    isLocalWeight,
    isMoe,
    parallelSlots,
    strengths,
    constraints,
    optimalPromptingStyle,
    defaultRole,
    defaultExecutionMode,
  };
}

function formatContextTag(tokens: number | null): string {
  if (!tokens) return "standard ctx";
  if (tokens >= 900_000) return `${(tokens / 1_000_000).toFixed(tokens >= 1_000_000 ? 0 : 1)}M ctx`;
  return `${Math.round(tokens / 1024)}K ctx`;
}

function makeCallsign(modelId: string, family: AgentFamily, index: number, usedCallsigns: Set<string>): string {
  const leaf = modelId
    .split("/")
    .pop()!
    .replace(/-gguf$/i, "")
    .trim();

  let base: string;
  if (family === "cellgemma") base = "CELLGEMMA";
  else if (family === "medgemma") base = "MEDGEMMA";
  else if (/pesto/i.test(leaf)) base = "PESTO";
  else if (/qwen4-uncensored/i.test(leaf)) base = "QWEN4-RED";
  else if (/qwen4-long/i.test(leaf)) base = "QWEN4-LONG";
  else if (/qwen4/i.test(leaf)) base = "QWEN4";
  else if (/sensenova/i.test(leaf)) base = "SENSENOVA";
  else if (/nemotron/i.test(leaf)) base = "NEMOTRON";
  else if (/kandinsky/i.test(leaf)) base = "KANDINSKY";
  else if (/flux/i.test(leaf)) base = "FLUX-1";
  else if (/wonder-full/i.test(leaf)) base = "WONDER-FULL";
  else if (/wonder/i.test(leaf)) base = "WONDER";
  else if (/ember/i.test(leaf)) {
    const ver = /ember[-_]?(\d+(?:\.\d+)?)/i.exec(leaf)?.[1];
    base = ver ? `EMBER-${ver}` : "EMBER";
  } else if (/spark/i.test(leaf)) base = "SPARK";
  else if (/astra/i.test(leaf)) base = "ASTRA";
  else if (/terra/i.test(leaf)) base = "TERRA";
  else if (/luna/i.test(leaf)) base = "LUNA";
  else if (/gpt[-_]?(\d+(?:\.\d+)?)[-_]?sol/i.test(leaf)) base = "GPT-SOL";
  else if (/opus/i.test(leaf)) base = "OPUS";
  else if (/sonnet/i.test(leaf)) base = "SONNET";
  else if (/haiku/i.test(leaf)) base = "HAIKU";
  else {
    const cleaned = leaf
      .replace(/[^a-z0-9.]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toUpperCase();
    base = cleaned.slice(0, 12).replace(/-+$/, "") || `AGENT-${index + 1}`;
  }

  if (!usedCallsigns.has(base)) {
    usedCallsigns.add(base);
    return base;
  }
  let suffix = 2;
  const trimmedBase = base.slice(0, 9).replace(/-+$/, "");
  while (usedCallsigns.has(`${trimmedBase}-${suffix}`)) suffix += 1;
  const candidate = `${trimmedBase}-${suffix}`;
  usedCallsigns.add(candidate);
  return candidate;
}

function resolveCatalogEntry(
  selection: OrchestratorAgentSelection,
  catalogMap: ReadonlyMap<string, OrchestratorCatalogEntry>,
  fallbackEntries: readonly OrchestratorCatalogEntry[],
): OrchestratorCatalogEntry {
  const exactKey = makeModelRefKey(selection.providerId, selection.accountId ?? null, selection.modelId);
  const direct = catalogMap.get(exactKey);
  if (direct) return direct;

  const lowerId = selection.modelId.trim().toLowerCase();
  const fuzzy = fallbackEntries.find(
    (e) =>
      e.providerId === selection.providerId &&
      (selection.accountId === null || e.accountId === selection.accountId) &&
      e.modelId.toLowerCase() === lowerId,
  );
  if (fuzzy) return fuzzy;

  const profile = inferAgentCapabilityProfile({
    providerId: selection.providerId,
    modelId: selection.modelId,
    locality: selection.providerId === "api" && selection.accountId === "api-mesh-local" ? "local" : "cloud",
  });
  return {
    refKey: exactKey,
    providerId: selection.providerId,
    providerDisplayName: selection.providerId.toUpperCase(),
    accountId: selection.accountId ?? null,
    accountLabel: selection.accountId ?? selection.providerId,
    modelId: selection.modelId,
    canonicalId: null,
    displayLabel: selection.modelId,
    description: null,
    locality: profile.isLocalWeight ? "local" : "cloud",
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

function clampExecutorMode(
  requested: ExecutorMode | null | undefined,
  profile: AgentCapabilityProfile,
  workspaceAccess: OrchestratorWorkspaceAccess,
): ExecutorMode {
  if (profile.tier === "visual") return "visual";
  if (!profile.supportsTools) return "pure-inference";
  const base = requested ?? profile.defaultExecutionMode;
  if (base === "visual") return profile.visualCapabilities.length > 0 ? "visual" : "read-only";
  if (base === "workspace-write" && workspaceAccess === "read-only") return "read-only";
  return base;
}

export const LEAD_AGENT_KEY = "lead";

/** The Lead as an agent with tools, for work it does itself instead of handing it out. */
export function leadAsExecutor(
  lead: CompiledOrchestratorSpec,
  workspaceAccess: OrchestratorWorkspaceAccess,
): CompiledExecutorSpec {
  return {
    ...lead,
    agentKey: LEAD_AGENT_KEY,
    callsign: "LEAD",
    role: "Lead",
    executionMode: clampExecutorMode("workspace-write", lead.profile, workspaceAccess),
    gpuGroupKey: localModelKey(lead),
    canRunInParallelWithLead: true,
    verifierCandidates: [],
  };
}

/** Agents with the same key share one local or tailnet model server; null for cloud models. */
function localModelKey(
  model: Pick<CompiledOrchestratorSpec, "canonicalId" | "modelId" | "locality" | "accountId" | "profile">,
): string | null {
  const name = (model.canonicalId ?? model.modelId).toLowerCase();
  if (model.profile.isLocalWeight) return name;
  return model.locality === "tailnet" ? `tailnet:${(model.accountId ?? "peer").toLowerCase()}:${name}` : null;
}

export const ORTHOGONAL_MECHANISM_AXES = [
  "data-invariant/schema",
  "concurrency/state-machine",
  "algorithmic/objective",
  "boundary/resource-guard",
] as const;

/** What sets parallel agents apart: code has the axes above, any other request its own aspects. */
export const ORTHOGONAL_LENSES = `for code one of ${ORTHOGONAL_MECHANISM_AXES.map((a) => `\`${a}\``).join(", ")}; for anything else an independent aspect of the request itself`;

function assignComplementaryRoles(
  entries: Array<{
    selection: OrchestratorAgentSelection;
    entry: OrchestratorCatalogEntry;
    mode: ExecutorMode;
  }>,
  orchestratorFamily: AgentFamily,
): string[] {
  const seenModels = new Map<string, number>();
  return entries.map(({ selection, entry, mode }) => {
    if (selection.role && selection.role.trim()) {
      return selection.role.trim();
    }
    const modelKey = `${entry.providerId}:${entry.modelId.toLowerCase()}`;
    const occurrence = (seenModels.get(modelKey) ?? 0) + 1;
    seenModels.set(modelKey, occurrence);

    if (occurrence === 2) {
      return mode === "pure-inference" || mode === "read-only"
        ? "Adversarial Verifier & Edge-Case Critic"
        : "Independent Verifier & Test Engineer";
    }
    if (occurrence >= 3) {
      return `Parallel Specialist #${occurrence}`;
    }
    if (entry.profile.tier !== "visual" && entry.profile.tier !== "specialist" && entry.profile.family !== orchestratorFamily && mode === "read-only") {
      return `${entry.profile.defaultRole} & Cross-Family Critic`;
    }
    return entry.profile.defaultRole;
  });
}

function buildCompiledSystemBriefing(params: {
  topologyName: string;
  topologySummary: string;
  orchestrator: CompiledOrchestratorSpec;
  executors: CompiledExecutorSpec[];
  synergies: SynergyMechanic[];
  warnings: string[];
  gpuSchedule: OrchestratorTeamBlueprint["gpuSchedule"];
  strategy: OrchestratorStrategy;
  workspaceAccess: OrchestratorWorkspaceAccess;
}): string {
  const { topologyName, topologySummary, orchestrator, executors, synergies, warnings, gpuSchedule, strategy, workspaceAccess } = params;
  const lines: string[] = [
    `# ANCILLA ORCHESTRATOR COMMAND BRIEFING`,
    `You are the Orchestrator Lead (${orchestrator.displayLabel} via ${orchestrator.accountLabel}, family=${orchestrator.profile.family}, ${formatContextTag(orchestrator.profile.contextWindowTokens)}).`,
    `Active Topology: **${topologyName}** — ${topologySummary}`,
    `Strategy: \`${strategy}\` | Workspace Access Policy: \`${workspaceAccess}\``,
    ``,
    `## YOUR EXECUTOR ROSTER (PRE-COMPILED AGENT DOSSIERS)`,
    `You ALREADY know every agent on your team, their exact capabilities, blind spots, and optimal prompting protocols. Delegate intentionally so the ensemble produces insights and accuracy NO single model could achieve alone:`,
  ];

  for (const ex of executors) {
    const caps: string[] = [
      `family=${ex.profile.family}`,
      `tier=${ex.profile.tier}`,
      `locality=${ex.locality}`,
      formatContextTag(ex.profile.contextWindowTokens),
      `default_mode=${ex.executionMode}`,
      ex.profile.supportsTools ? "tools=YES" : "tools=NO (pure-inference only)",
    ];
    if (ex.profile.hasVision) caps.push("vision=YES");
    if (ex.profile.visualCapabilities.length > 0) caps.push(`visual=[${ex.profile.visualCapabilities.join(",")}]`);
    if (ex.profile.estimatedVramMiB) caps.push(`vram~${(ex.profile.estimatedVramMiB / 1024).toFixed(1)}GiB`);

    lines.push(``);
    lines.push(`### [${ex.agentKey}] ${ex.callsign} — ${ex.role}`);
    lines.push(`- Model: \`${ex.modelId}\` (${ex.displayLabel} · ${ex.accountLabel})`);
    lines.push(`- Profile: ${caps.join(" | ")}`);
    if (ex.profile.domains.length > 0) {
      lines.push(`- Domains: ${ex.profile.domains.join(", ")}`);
    }
    if (ex.profile.strengths.length > 0) {
      lines.push(`- Strengths: ${ex.profile.strengths.join("; ")}`);
    }
    if (ex.profile.constraints.length > 0) {
      lines.push(`- Hard Constraints: ${ex.profile.constraints.join("; ")}`);
    }
    lines.push(`- How to Prompt ${ex.callsign}: ${ex.profile.optimalPromptingStyle}`);
    if (ex.verifierCandidates.length > 0) {
      lines.push(`- Recommended Cross-Family Verifier(s): ${ex.verifierCandidates.join(", ")}`);
    }
  }

  if (synergies.length > 0) {
    lines.push(``);
    lines.push(`## ACTIVE SYNERGY & EMERGENCE PROTOCOLS`);
    for (const syn of synergies) {
      lines.push(`- **${syn.title}** [${syn.agents.join(" ↔ ")}]: ${syn.directive}`);
    }
  }

  const serializedGroups = gpuSchedule.cohostGroups.filter(
    (g) => g.agentKeys.length >= 2 && (g.maxGroupParallel ?? 1) < g.agentKeys.length,
  );
  if (gpuSchedule.localBatchingActive || serializedGroups.length > 0) {
    lines.push(``);
    lines.push(`## LOCAL GPU CO-HOSTING & BATCHING GUIDANCE`);
    const parts: string[] = [];
    if (gpuSchedule.localBatchingActive) {
      parts.push(
        `Host GPU pool: ${gpuSchedule.gpuCount} GPU(s), ${(gpuSchedule.totalGpuVramMiB / 1024).toFixed(1)} GiB total VRAM. Cloud agents execute in parallel with local agents at zero VRAM cost, while mutually incompatible heavyweight local models are automatically sequenced to avoid weight-swap thrashing.`,
      );
    }
    for (const g of serializedGroups) {
      parts.push(
        `Shared local model "${g.canonicalModelId}" (${g.agentKeys.join(", ")}) is capped at ${g.maxGroupParallel ?? 1} concurrent slot(s)${g.serializationReason ? ` (${g.serializationReason})` : ""} to prevent multimodal/KV-cache prefill stalls. Ancilla automatically queues shared-slot dispatches safely — ALWAYS dispatch every selected executor freely in the same wave rather than skipping or holding any peer back, and keep each peer's prompt concise and orthogonal.`,
      );
    }
    for (const p of parts) {
      lines.push(`- ${p}`);
    }
  }

  if (warnings.length > 0) {
    lines.push(``);
    lines.push(`## OPERATIONAL GUARDRAILS`);
    for (const w of warnings) {
      lines.push(`- ${w}`);
    }
  }

  lines.push(``);
  lines.push(`## ORCHESTRATION PRINCIPLES FOR EMERGENT INTELLIGENCE & CONVERGENCE`);
  lines.push(
    `1. **Page's Diversity Principle & Full Team Participation**: Collective Error = Average Individual Error − Prediction Diversity. Every user-selected executor MUST participate in the analysis before synthesis (never leave selected peers idle when they can contribute independent evidence, inspection, or verification). Never send identical generic prompts to two executors — assign distinct, orthogonal lenses (${ORTHOGONAL_LENSES}) via explicit \`perspective\` fields.`,
  );
  lines.push(
    `2. **Popperian Conjecture & Refutation**: Track explicit \`missionChecklist\` items and \`hypotheses\` across waves. Treat Wave 1 outputs as conjectures; when verification is enabled, dispatch an independent model family with \`verifyArtifactId\` to hunt for counterexamples, missing data, or edge cases.`,
  );
  lines.push(
    `3. **Closed-Loop Reflexion (\`"refine"\`) & Dialectical Debate (\`"debate"\`)**: Verification is never a dead end. When a verifier reports \`issues-found\` or \`contradicted\`, issue a \`refine\` wave (feeding exact critique + evidence back for repair) or a \`debate\` wave (forcing opposing agents to confront each other's strongest evidence) before synthesizing.`,
  );
  lines.push(
    `4. **Blackboard Continuity & Tool-Bridged Packaging**: Reference prior artifacts by exact \`dependsOnArtifacts\` IDs (e.g. \`["A1"]\`). Never send raw file paths or tool instructions to a \`tools=NO\` specialist; gather/extract data via a tool-capable agent first, then pass self-contained packets.`,
  );
  lines.push(
    `5. **Information-Theoretic Convergence & Write Discipline**: Monitor the live Convergence Telemetry Dashboard each wave. Synthesize only when mission coverage is complete, unresolved contradictions are zero, and marginal information gain plateaus. Assign \`workspace-write\` only when edits or verification commands are needed.`,
  );

  return lines.join("\n");
}

/**
 * Compiles the full Synergy Blueprint for a chosen Orchestrator + Executors combination,
 * including callsigns, complementary roles, GPU co-hosting groups, emergent synergy protocols,
 * warnings, and the exact system briefing injected into the Orchestrator lead.
 */
export function compileTeamBlueprint(params: {
  orchestrator: OrchestratorAgentSelection;
  executors: readonly OrchestratorAgentSelection[];
  catalog: readonly OrchestratorCatalogEntry[];
  hardware?: OrchestratorHardwareInfo | null;
  strategy?: OrchestratorStrategy;
  workspaceAccess?: OrchestratorWorkspaceAccess;
}): OrchestratorTeamBlueprint {
  const strategy = params.strategy ?? "adaptive";
  const workspaceAccess = params.workspaceAccess ?? "workspace-write";
  const catalogMap = new Map<string, OrchestratorCatalogEntry>();
  for (const item of params.catalog) {
    catalogMap.set(item.refKey, item);
  }

  const orchEntry = resolveCatalogEntry(params.orchestrator, catalogMap, params.catalog);
  const compiledOrchestrator: CompiledOrchestratorSpec = {
    refKey: orchEntry.refKey,
    providerId: orchEntry.providerId,
    providerDisplayName: orchEntry.providerDisplayName,
    accountId: orchEntry.accountId,
    accountLabel: orchEntry.accountLabel,
    modelId: orchEntry.modelId,
    canonicalId: orchEntry.canonicalId,
    displayLabel: orchEntry.displayLabel,
    locality: orchEntry.locality,
    reasoningEffort: params.orchestrator.reasoningEffort ?? orchEntry.profile.defaultReasoningEffort ?? null,
    profile: orchEntry.profile,
  };

  const resolvedExecs = params.executors.map((selection) => {
    const entry = resolveCatalogEntry(selection, catalogMap, params.catalog);
    const mode = clampExecutorMode(selection.executionMode, entry.profile, workspaceAccess);
    return { selection, entry, mode };
  });

  const assignedRoles = assignComplementaryRoles(resolvedExecs, compiledOrchestrator.profile.family);
  const usedCallsigns = new Set<string>();
  const usedAgentKeys = new Set<string>();

  const compiledExecutors: CompiledExecutorSpec[] = resolvedExecs.map((item, idx) => {
    let agentKey = item.selection.agentKey?.trim() || `exec_${idx + 1}`;
    if (usedAgentKeys.has(agentKey)) {
      let n = idx + 1;
      while (usedAgentKeys.has(`exec_${n}`)) n += 1;
      agentKey = `exec_${n}`;
    }
    usedAgentKeys.add(agentKey);
    const callsign = makeCallsign(item.entry.modelId, item.entry.profile.family, idx, usedCallsigns);

    return {
      agentKey,
      callsign,
      refKey: item.entry.refKey,
      providerId: item.entry.providerId,
      providerDisplayName: item.entry.providerDisplayName,
      accountId: item.entry.accountId,
      accountLabel: item.entry.accountLabel,
      modelId: item.entry.modelId,
      canonicalId: item.entry.canonicalId,
      displayLabel: item.entry.displayLabel,
      locality: item.entry.locality,
      role: assignedRoles[idx]!,
      executionMode: item.mode,
      reasoningEffort: item.selection.reasoningEffort ?? item.entry.profile.defaultReasoningEffort ?? null,
      profile: item.entry.profile,
      gpuGroupKey: localModelKey(item.entry),
      canRunInParallelWithLead: !item.entry.profile.isLocalWeight || !compiledOrchestrator.profile.isLocalWeight,
      verifierCandidates: [],
    };
  });

  // Compute recommended cross-family verifiers for every non-visual executor.
  for (const ex of compiledExecutors) {
    if (ex.executionMode === "visual") continue;
    const candidates = compiledExecutors
      .filter((other) => other.agentKey !== ex.agentKey && other.executionMode !== "visual")
      .sort((a, b) => {
        const aDiffFam = a.profile.family !== ex.profile.family ? 0 : 1;
        const bDiffFam = b.profile.family !== ex.profile.family ? 0 : 1;
        if (aDiffFam !== bDiffFam) return aDiffFam - bDiffFam;
        const aVer = a.profile.domains.includes("verification") ? 0 : 1;
        const bVer = b.profile.domains.includes("verification") ? 0 : 1;
        return aVer - bVer;
      })
      .slice(0, 2)
      .map((c) => `${c.callsign} (${c.agentKey})`);
    ex.verifierCandidates = candidates;
  }

  // Gather family diversity across lead + executors (excluding pure visual from cognitive text families, but include in total families list).
  const allAgents = [compiledOrchestrator, ...compiledExecutors];
  const familySet = new Set<AgentFamily>();
  const cognitiveFamilySet = new Set<AgentFamily>();
  for (const a of allAgents) {
    familySet.add(a.profile.family);
    if (a.profile.tier !== "visual") cognitiveFamilySet.add(a.profile.family);
  }
  const families = [...familySet];
  const distinctFamilyCount = cognitiveFamilySet.size;

  // Compute GPU/slot schedule groups for all local AND tailnet self-hosted weights (text + visual models).
  const gpuCount = params.hardware?.gpuCount ?? 0;
  const totalGpuVramMiB = params.hardware?.totalGpuVramMiB ?? 0;
  const localGroupsMap = new Map<string, { group: GpuScheduleGroup; executors: CompiledExecutorSpec[]; isLocalHost: boolean }>();
  for (const ex of compiledExecutors) {
    if (!ex.gpuGroupKey) continue;
    const isLocalHost = ex.profile.isLocalWeight;
    const existing = localGroupsMap.get(ex.gpuGroupKey);
    const vram = ex.profile.estimatedVramMiB ?? (ex.executionMode === "visual" ? 18_000 : 12_000);
    if (existing) {
      existing.group.agentKeys.push(ex.agentKey);
      existing.group.estimatedVramMiB = Math.max(existing.group.estimatedVramMiB, vram);
      existing.executors.push(ex);
      existing.isLocalHost = existing.isLocalHost || isLocalHost;
    } else {
      localGroupsMap.set(ex.gpuGroupKey, {
        group: {
          groupId: `gpu-group-${localGroupsMap.size + 1}`,
          canonicalModelId: ex.canonicalId ?? ex.modelId,
          agentKeys: [ex.agentKey],
          estimatedVramMiB: vram,
          canCohostWithAll: true,
        },
        executors: [ex],
        isLocalHost,
      });
    }
  }
  const cohostGroups: GpuScheduleGroup[] = [];
  const localHostGroups: GpuScheduleGroup[] = [];
  const localPackInputs: LocalGpuPackGroupInput[] = [];
  for (const [groupKey, { group, executors: groupExecs, isLocalHost }] of localGroupsMap.entries()) {
    const hasVisualMode = groupExecs.some((ex) => ex.executionMode === "visual");
    const hasVisionModel = groupExecs.some((ex) => ex.profile.hasVision);
    const declaredSlots = groupExecs
      .map((ex) => ex.profile.parallelSlots)
      .filter((s): s is number => typeof s === "number" && Number.isFinite(s) && s >= 1);
    const minDeclaredSlots = declaredSlots.length > 0 ? Math.min(...declaredSlots) : null;

    let maxGroupParallel: number;
    let serializationReason: string | null = null;
    if (hasVisualMode) {
      maxGroupParallel = 1;
      serializationReason = "visual generation pipeline runs single-slot";
    } else if (minDeclaredSlots !== null && minDeclaredSlots <= 1) {
      maxGroupParallel = 1;
      serializationReason = isLocalHost ? "local runtime exposes 1 inference slot" : "self-hosted peer exposes 1 inference slot";
    } else if (minDeclaredSlots !== null) {
      maxGroupParallel = Math.max(1, Math.min(4, minDeclaredSlots));
    } else if (hasVisionModel && groupExecs.some((ex) => ex.executionMode !== "pure-inference")) {
      maxGroupParallel = 1;
      serializationReason = isLocalHost
        ? "multimodal vision encoder & KV prefill contention on shared local model"
        : "multimodal vision encoder & KV prefill contention on shared self-hosted peer model";
    } else if (isLocalHost && gpuCount <= 1 && group.estimatedVramMiB >= 16_000) {
      maxGroupParallel = 1;
      serializationReason = "heavy local model on single GPU";
    } else {
      maxGroupParallel = 2;
    }
    group.maxGroupParallel = maxGroupParallel;
    group.serializationReason = serializationReason;
    cohostGroups.push(group);
    if (isLocalHost) {
      localHostGroups.push(group);
      localPackInputs.push({
        groupId: group.groupId,
        groupKey,
        estimatedVramMiB: group.estimatedVramMiB,
        isSplittable: groupExecs.every((ex) => ex.executionMode !== "visual" && ex.profile.supportsTools),
      });
    }
  }
  const sumLocalVram = localHostGroups.reduce((acc, g) => acc + g.estimatedVramMiB, 0);
  const cohostPacks = planLocalGpuCohostPacks(localPackInputs, params.hardware);
  const packIdByGroupId = new Map<string, string>();
  for (const pack of cohostPacks) {
    for (const gid of pack.groupIds) {
      packIdByGroupId.set(gid, pack.packId);
    }
  }
  const canAllCohost = localHostGroups.length <= 1 || cohostPacks.length <= 1;
  for (const g of localHostGroups) {
    g.canCohostWithAll = canAllCohost;
    g.cohostGroupId = packIdByGroupId.get(g.groupId) ?? null;
  }
  const localBatchingActive = localHostGroups.length > 1 && !canAllCohost;

  const gpuSchedule = {
    totalGpuVramMiB,
    gpuCount,
    cohostGroups,
    cohostPacks,
    localBatchingActive,
    estimatedPeakLocalVramMiB:
      cohostPacks.length > 0 ? Math.max(...cohostPacks.map((p) => p.estimatedVramMiB)) : 0,
  };

  // Detect active emergent synergy mechanics.
  const synergies: SynergyMechanic[] = [];
  const warnings: string[] = [];

  if (compiledOrchestrator.profile.orchestratorWarning) {
    warnings.push(compiledOrchestrator.profile.orchestratorWarning);
  }
  if (!orchEntry.available && orchEntry.unavailableReason) {
    warnings.push(`Lead "${orchEntry.displayLabel}" reports: ${orchEntry.unavailableReason}`);
  }
  for (const item of resolvedExecs) {
    if (!item.entry.available && item.entry.unavailableReason) {
      warnings.push(`Executor "${item.entry.displayLabel}" reports: ${item.entry.unavailableReason}`);
    }
  }

  const nonToolSpecialists = compiledExecutors.filter((e) => !e.profile.supportsTools && e.executionMode !== "visual");
  const toolCapableExecs = compiledExecutors.filter((e) => e.profile.supportsTools && e.executionMode !== "visual");
  const domainSpecialists = compiledExecutors.filter(
    (e) =>
      e.profile.tier === "specialist" ||
      e.profile.domains.includes("biomedical") ||
      e.profile.domains.includes("single-cell-biology") ||
      e.profile.domains.includes("uncensored-analysis"),
  );
  const visualExecs = compiledExecutors.filter((e) => e.executionMode === "visual");
  const visionExecs = compiledExecutors.filter((e) => e.profile.hasVision && e.executionMode !== "visual");
  const cloudAgents = allAgents.filter((a) => a.locality === "cloud");
  const selfHostedAgents = allAgents.filter((a) => a.locality === "local" || a.locality === "tailnet");
  const fastExecs = compiledExecutors.filter((e) => e.profile.tier === "fast");
  const frontierAgents = allAgents.filter((a) => a.profile.tier === "frontier");

  // 1. Cross-Family Cognitive Diversity & Verification
  if (distinctFamilyCount >= 2 && compiledExecutors.length >= 1) {
    const familyList = [...cognitiveFamilySet].join(" + ");
    synergies.push({
      id: "syn-cross-family",
      kind: "cross-family-verification",
      title: "Cross-Family Adversarial Verification",
      summary: `${distinctFamilyCount} distinct model families (${familyList}) reduce correlated hallucinations via independent cross-checks.`,
      agents: [compiledOrchestrator.displayLabel, ...compiledExecutors.filter((e) => e.executionMode !== "visual").map((e) => e.callsign)],
      directive:
        "Use distinct model families to challenge each other's outputs: dispatch a different family with `verifyArtifactId` to audit claims, logic, edge cases, and code changes before final synthesis.",
    });
  }

  // 2. Tool-Bridged Specialist Amplification (e.g., cellgemma paired with tool agents)
  if (nonToolSpecialists.length > 0 && (toolCapableExecs.length > 0 || compiledOrchestrator.profile.supportsTools)) {
    const specialistsStr = nonToolSpecialists.map((s) => s.callsign).join(", ");
    const bridgesStr = toolCapableExecs.length > 0 ? toolCapableExecs.map((t) => t.callsign).join(", ") : "the Orchestrator";
    synergies.push({
      id: "syn-tool-bridge",
      kind: "tool-bridged-specialist",
      title: "Tool-Bridged Specialist Amplification",
      summary: `${bridgesStr} gathers workspace files/data and feeds clean, self-contained packets to ${specialistsStr}.`,
      agents: [...toolCapableExecs.map((t) => t.callsign), ...nonToolSpecialists.map((s) => s.callsign)],
      directive: `Wave 1: have ${bridgesStr} inspect files, extract tables/genes/metrics, and write clean structured Blackboard artifacts. Wave 2: pass those artifact IDs to ${specialistsStr} in pure-inference mode so the specialist operates purely on verified domain signal.`,
    });
  }

  // 3. Domain Specialist Fusion (e.g., medgemma, cellgemma, uncensored analyst)
  if (domainSpecialists.length > 0) {
    const specNames = domainSpecialists.map((s) => `${s.callsign} (${s.role})`).join(", ");
    synergies.push({
      id: "syn-domain-fusion",
      kind: "domain-specialist-fusion",
      title: "Domain-Specialist Intelligence Fusion",
      summary: `Domain specialists (${specNames}) anchor scientific, clinical, or red-team accuracy while generalist agents handle structure and execution.`,
      agents: domainSpecialists.map((s) => s.callsign),
      directive: `Route domain-sensitive hypotheses, biological/clinical interpretations, or threat-model checks directly to ${domainSpecialists.map((s) => s.callsign).join(", ")} instead of relying on generalist priors alone.`,
    });
  }

  // 4. Context-Asymmetry Funnel
  const ctxValues = allAgents
    .map((a) => a.profile.contextWindowTokens)
    .filter((n): n is number => typeof n === "number" && n > 0);
  const maxCtx = ctxValues.length > 0 ? Math.max(...ctxValues) : null;
  const minCtx = ctxValues.length > 0 ? Math.min(...ctxValues) : null;
  if (maxCtx && minCtx && maxCtx >= minCtx * 4) {
    const wideAgent = allAgents.find((a) => a.profile.contextWindowTokens === maxCtx)!;
    const tightAgents = compiledExecutors.filter((e) => (e.profile.contextWindowTokens ?? maxCtx) <= minCtx * 1.5);
    if (tightAgents.length > 0) {
      synergies.push({
        id: "syn-context-funnel",
        kind: "context-funnel",
        title: "Context-Asymmetry Compression Funnel",
        summary: `${wideAgent.displayLabel} (${formatContextTag(maxCtx)}) ingests broad context and distills pinpoint briefs for focused ${formatContextTag(minCtx)} specialists.`,
        agents: [wideAgent.displayLabel, ...tightAgents.map((t) => t.callsign)],
        directive: `Keep prompts to ${tightAgents.map((t) => t.callsign).join(", ")} tightly distilled (<30% of their ${formatContextTag(minCtx)} window) by summarizing large files/logs via wide-context agents first.`,
      });
    }
  }

  // 5. Speed–Depth Tiering
  if (frontierAgents.length > 0 && fastExecs.length > 0) {
    synergies.push({
      id: "syn-speed-depth",
      kind: "speculative-escalation",
      title: "Speed–Depth Escalation Tiering",
      summary: `Fast executors (${fastExecs.map((f) => f.callsign).join(", ")}) fan out rapid exploration while frontier models handle high-leverage design and verification.`,
      agents: [...fastExecs.map((f) => f.callsign), ...frontierAgents.map((f) => f.displayLabel)],
      directive: `Use ${fastExecs.map((f) => f.callsign).join(", ")} for parallel reconnaissance, boilerplate, or quick test sweeps, reserving deeper reasoning rounds for subtle integration and proof.`,
    });
  }

  // 6. Visual Creation & Critique Loop
  if (visualExecs.length > 0) {
    const visNames = visualExecs.map((v) => v.callsign).join(", ");
    synergies.push({
      id: "syn-visual-loop",
      kind: "visual-creation-loop",
      title: visionExecs.length > 0 ? "Multimodal Create-and-Critique Loop" : "Integrated Visual Asset Pipeline",
      summary:
        visionExecs.length > 0
          ? `${visNames} synthesizes visual media inline while vision-capable agents (${visionExecs.map((v) => v.callsign).join(", ")}) evaluate alignment.`
          : `${visNames} renders visual deliverables directly into the Blackboard and final synthesis.`,
      agents: [...visualExecs.map((v) => v.callsign), ...visionExecs.slice(0, 2).map((v) => v.callsign)],
      directive: `Craft vivid, self-contained visual prompts for ${visNames} with \`mode: "visual"\`, and preserve returned Markdown image links verbatim in the final synthesis.`,
    });
  }

  // 7. Hybrid Cloud + Local / Tailnet Privacy & Zero-Contention Matrix
  if (cloudAgents.length > 0 && selfHostedAgents.length > 0) {
    const hasTailnet = selfHostedAgents.some((a) => a.locality === "tailnet");
    synergies.push({
      id: "syn-hybrid-matrix",
      kind: "hybrid-cloud-local",
      title: "Hybrid Cloud–Local Parallelism",
      summary: hasTailnet
        ? `Cloud agents and self-hosted local/tailnet GPUs execute simultaneously with zero resource contention.`
        : `Cloud agents and local workstation GPUs execute simultaneously with zero resource contention.`,
      agents: [...cloudAgents.slice(0, 2).map((c) => c.displayLabel), ...selfHostedAgents.slice(0, 2).map((l) => l.displayLabel)],
      directive: hasTailnet
        ? "Dispatch cloud and local/tailnet self-hosted executors in the same wave whenever tasks are independent — they run on disjoint compute with zero GPU blocking."
        : "Dispatch cloud and local executors in the same wave whenever tasks are independent — they run on disjoint compute with zero GPU blocking.",
    });
  }

  // 8. GPU Co-Hosting / Batching Intelligence (strictly host-local GPU groups)
  if (localHostGroups.length >= 2) {
    const localHostAgents = compiledExecutors.filter((e) => e.gpuGroupKey && e.profile.isLocalWeight).map((e) => e.callsign);
    if (canAllCohost) {
      synergies.push({
        id: "syn-gpu-cohost",
        kind: "gpu-cohost-scheduling",
        title: "Multi-GPU Simultaneous Co-Hosting",
        summary: `All ${localHostGroups.length} local model groups (~${(sumLocalVram / 1024).toFixed(1)} GiB) fit concurrently across ${gpuCount} GPUs (${(totalGpuVramMiB / 1024).toFixed(1)} GiB VRAM).`,
        agents: localHostAgents,
        directive: "Local models fit simultaneously on your GPUs; dispatch them in parallel within the same wave without weight eviction.",
      });
    } else {
      const hasSubsetCohosting = cohostPacks.some((p) => p.groupIds.length >= 2);
      warnings.push(
        hasSubsetCohosting
          ? `Combined local executor VRAM (~${(sumLocalVram / 1024).toFixed(1)} GiB) exceeds ${totalGpuVramMiB > 0 ? `${(totalGpuVramMiB / 1024).toFixed(1)} GiB VRAM` : "single-load GPU capacity"}; Ancilla will co-host compatible subsets across ${cohostPacks.length} packs while running cloud agents in parallel.`
          : `Combined local executor VRAM (~${(sumLocalVram / 1024).toFixed(1)} GiB) exceeds ${totalGpuVramMiB > 0 ? `${(totalGpuVramMiB / 1024).toFixed(1)} GiB VRAM` : "single-load GPU capacity"}; Ancilla will automatically batch local weight groups sequentially while running cloud agents in parallel.`,
      );
      synergies.push({
        id: "syn-gpu-batch",
        kind: "gpu-cohost-scheduling",
        title: hasSubsetCohosting ? "VRAM-Aware Subset Co-Hosting & Batching" : "VRAM-Aware Local Weight Batching",
        summary: hasSubsetCohosting
          ? `Co-hosts compatible local weight subsets concurrently across ${cohostPacks.length} packs and sequences remaining weights cleanly to prevent GPU OOM or swap thrashing.`
          : `Automatically batches same-weight tasks together and sequences incompatible local weights cleanly to prevent GPU OOM or swap thrashing.`,
        agents: localHostAgents,
        directive: "Group tasks targeting the same local model within the same wave so its loaded weights and KV slots are reused before switching weights.",
      });
    }
  }

  // 9. Same-model / same-family dual-role adversarial synergy
  const hasDuplicateExecutorModel = (() => {
    const counts = new Map<string, number>();
    for (const ex of compiledExecutors) {
      const next = (counts.get(ex.refKey) ?? 0) + 1;
      if (next >= 2) return true;
      counts.set(ex.refKey, next);
    }
    return false;
  })();
  if ((distinctFamilyCount === 1 && compiledExecutors.length >= 2) || hasDuplicateExecutorModel) {
    synergies.push({
      id: "syn-dual-role",
      kind: "adversarial-dual-role",
      title: "Perspective-Split Builder / Critic",
      summary: `Separates fresh-context builder and skeptical critic instances to prevent confirmation bias within the same model family.`,
      agents: compiledExecutors.map((e) => e.callsign),
      directive: "Keep builder and critic dispatches in fresh independent contexts with orthogonal hypotheses so confirmation bias does not leak across turns.",
    });
  }

  // 10. Orthogonal Epistemic Decomposition (Page's Diversity Prediction Theorem)
  const nonVisualExecs = compiledExecutors.filter((e) => e.executionMode !== "visual");
  if (nonVisualExecs.length >= 2) {
    synergies.push({
      id: "syn-epistemic-decomp",
      kind: "epistemic-decomposition",
      title: "Orthogonal Epistemic Decomposition",
      summary: `Partitions the mission across ${nonVisualExecs.length} independent analytical lenses to maximize prediction diversity and prevent correlated blind spots.`,
      agents: nonVisualExecs.map((e) => e.callsign),
      directive:
        `Assign each parallel executor a strictly non-overlapping lens (${ORTHOGONAL_LENSES}) via \`perspective\` so independent errors cancel out during synthesis.`,
    });
  }

  // 11. Iterative Reflexion & Self-Correction Loop
  if (nonVisualExecs.length >= 2 || strategy === "emergent-convergence") {
    synergies.push({
      id: "syn-reflexion-loop",
      kind: "iterative-reflexion-loop",
      title: "Closed-Loop Reflexion & Repair",
      summary: `Feeds verification critiques and uncovered gaps directly back into targeted \`refine\` waves rather than stopping at first-pass answers.`,
      agents: nonVisualExecs.map((e) => e.callsign),
      directive:
        "Whenever verification returns `issues-found` or `contradicted` (or open uncertainties block completion), issue `action: \"refine\"` targeting the defective artifact so builders fix flaws with exact critique evidence.",
    });
  }

  // 12. Dialectical Multi-Agent Debate
  const distinctExecFamilies = new Set(nonVisualExecs.map((e) => e.profile.family)).size;
  if (distinctExecFamilies >= 2 || (nonVisualExecs.length >= 2 && (strategy === "emergent-convergence" || strategy === "parallel-consensus"))) {
    synergies.push({
      id: "syn-dialectical-debate",
      kind: "dialectical-debate",
      title: "Dialectical Multi-Agent Debate",
      summary: `Resolves competing hypotheses by confronting divergent agents with each other's strongest opposing evidence in a dedicated \`debate\` wave.`,
      agents: nonVisualExecs.map((e) => e.callsign),
      directive:
        "When artifacts conflict on key conclusions or design trade-offs, run `action: \"debate\"` referencing both conflicting artifact IDs so agents synthesize falsifiable resolution criteria.",
    });
  }

  // 13. Certainty-Weighted Arbitration
  if (selfHostedAgents.length > 0 && nonVisualExecs.length >= 2) {
    synergies.push({
      id: "syn-certainty-arbitration",
      kind: "certainty-weighted-arbitration",
      title: "Certainty-Weighted Epistemic Arbitration",
      summary: `Combines native token-entropy telemetry from self-hosted local/tailnet models with cross-family verification to escalate uncertain claims automatically.`,
      agents: nonVisualExecs.map((e) => e.callsign),
      directive:
        "Weight Blackboard claims by empirical tool evidence, cross-family corroboration, and token certainty; escalate any high-entropy artifact (`shouldVerify=true`) to an independent family.",
    });
  }

  // 14. Recursive Convergence Protocol (Emergent Convergence Strategy)
  if (strategy === "emergent-convergence") {
    synergies.push({
      id: "syn-recursive-convergence",
      kind: "recursive-refinement",
      title: "Recursive Convergence & Optimal Stopping",
      summary: `Iterates Decompose -> Verify -> Refine/Debate waves until Convergence Score, Mission Checklist, and Contradiction Count reach convergence.`,
      agents: [compiledOrchestrator.displayLabel, ...nonVisualExecs.map((e) => e.callsign)],
      directive:
        "Maintain `missionChecklist` and `hypotheses` every wave; stop only when convergence telemetry reports `ready-to-synthesize`, zero unresolved contradictions, and plateauing marginal gain.",
    });
  }

  if (compiledExecutors.length === 0) {
    warnings.push("Select at least one executor model to unlock multi-model orchestration.");
  }

  // Classify named topology.
  let topologyId = "hierarchical-mesh";
  let topologyName = "Adaptive Multi-Agent Mesh";
  let topologySummary = "Dynamic multi-wave orchestration with Blackboard state sharing and synthesis.";

  if (domainSpecialists.length > 0 && nonToolSpecialists.length > 0 && toolCapableExecs.length > 0) {
    topologyId = "tool-bridged-specialist-pipeline";
    topologyName = "Tool-Bridged Specialist Pipeline";
    topologySummary = "Tool-capable engineers extract grounded workspace packets for specialized domain oracles, then synthesize verified outcomes.";
  } else if (visualExecs.length > 0 && compiledExecutors.length > visualExecs.length) {
    topologyId = "multimodal-synthesis-studio";
    topologyName = "Multimodal Synthesis Studio";
    topologySummary = "Reasoning and engineering agents collaborate alongside native visual synthesis and editing pipelines.";
  } else if (domainSpecialists.length > 0 && distinctFamilyCount >= 2) {
    topologyId = "cross-family-specialist-mesh";
    topologyName = "Cross-Family Specialist Mesh";
    topologySummary = "Heterogeneous model families combine domain-specialist depth with independent cross-family verification.";
  } else if (cloudAgents.length > 0 && selfHostedAgents.length > 0) {
    topologyId = "hybrid-cloud-local-matrix";
    topologyName = "Hybrid Cloud–Local Matrix";
    topologySummary = "Zero-contention parallel execution spanning frontier cloud models and private local/tailnet GPU workstations.";
  } else if (distinctFamilyCount >= 2) {
    topologyId = "cross-family-verification-swarm";
    topologyName = "Cross-Family Verification Swarm";
    topologySummary = "Independent model architectures answer and cross-check one another before the Lead converges them.";
  } else if (selfHostedAgents.length === allAgents.length && selfHostedAgents.length > 1) {
    topologyId = "sovereign-local-fleet";
    topologyName = "Sovereign Local GPU Fleet";
    topologySummary = "100% private self-hosted local/tailnet multi-model orchestration with VRAM-aware scheduling.";
  }

  const capabilities = {
    hasTools: compiledExecutors.some((e) => e.profile.supportsTools && e.executionMode !== "pure-inference" && e.executionMode !== "visual"),
    hasVision: allAgents.some((a) => a.profile.hasVision),
    hasVisualGen: visualExecs.length > 0,
    hasDomainSpecialists: domainSpecialists.length > 0,
    hasCrossFamilyVerification: distinctFamilyCount >= 2 && compiledExecutors.some((e) => e.executionMode !== "visual"),
    maxContextTokens: maxCtx,
  };

  const compiledSystemBriefing = buildCompiledSystemBriefing({
    topologyName,
    topologySummary,
    orchestrator: compiledOrchestrator,
    executors: compiledExecutors,
    synergies,
    warnings,
    gpuSchedule,
    strategy,
    workspaceAccess,
  });

  return {
    version: 1,
    topologyId,
    topologyName,
    topologySummary,
    orchestrator: compiledOrchestrator,
    executors: compiledExecutors,
    families,
    distinctFamilyCount,
    synergies,
    warnings,
    gpuSchedule,
    capabilities,
    compiledSystemBriefing,
  };
}

/**
 * Generates high-synergy, one-click ensemble presets directly from the user's actually available models.
 */
export function buildSmartPresets(catalog: readonly OrchestratorCatalogEntry[]): OrchestratorPreset[] {
  const ready = catalog.filter((m) => m.available && !m.isCanonicalDuplicate);
  const textReady = ready.filter((m) => m.profile.canOrchestrate);
  if (textReady.length === 0) return [];

  const toSel = (e: OrchestratorCatalogEntry, role?: string, executionMode?: ExecutorMode): OrchestratorAgentSelection => ({
    providerId: e.providerId,
    accountId: e.accountId,
    modelId: e.modelId,
    ...(role ? { role } : {}),
    ...(executionMode ? { executionMode } : {}),
  });

  const pickBestFrontier = (excludeFamily?: AgentFamily): OrchestratorCatalogEntry | null => {
    const pool = textReady.filter((m) => !excludeFamily || m.profile.family !== excludeFamily);
    return (
      pool.find((m) => m.profile.tier === "frontier" && /astra|wonder-full|opus|5\.4|pro/i.test(m.modelId)) ??
      pool.find((m) => m.profile.tier === "frontier") ??
      pool.find((m) => m.profile.tier === "balanced" && m.profile.supportsTools) ??
      pool[0] ??
      null
    );
  };

  const presets: OrchestratorPreset[] = [];
  const primaryLead = pickBestFrontier();
  if (!primaryLead) return [];

  // Preset 1: Cross-Family Code & Adversarial Verify
  const altFamilyCoder = textReady.find(
    (m) =>
      m.refKey !== primaryLead.refKey &&
      m.profile.family !== primaryLead.profile.family &&
      m.profile.supportsTools &&
      m.profile.tier !== "specialist",
  );
  const thirdFamily = textReady.find(
    (m) =>
      m.refKey !== primaryLead.refKey &&
      m.refKey !== altFamilyCoder?.refKey &&
      m.profile.family !== primaryLead.profile.family &&
      m.profile.family !== altFamilyCoder?.profile.family &&
      m.profile.supportsTools &&
      m.profile.tier !== "specialist",
  );
  if (altFamilyCoder) {
    const execs: OrchestratorAgentSelection[] = [
      toSel(altFamilyCoder, "Primary Implementation Engineer", "workspace-write"),
    ];
    if (thirdFamily) {
      execs.push(toSel(thirdFamily, "Cross-Family Verifier & Security Auditor", "read-only"));
    } else {
      const secondary = textReady.find((m) => m.refKey !== altFamilyCoder.refKey && m.profile.supportsTools);
      if (secondary) execs.push(toSel(secondary, "Independent Verifier & Edge-Case Critic", "read-only"));
    }
    presets.push({
      id: "preset-cross-family-eng",
      name: "Cross-Family Engineering Mesh",
      tagline: "Distinct model architectures implement, test, and adversarially cross-verify.",
      strategy: "adaptive",
      verificationPolicy: "strict",
      orchestrator: toSel(primaryLead),
      executors: execs,
      tags: ["Cross-Family", "Strict Verify", "Coding"],
    });

    const councilExecs: OrchestratorAgentSelection[] = [
      toSel(altFamilyCoder, "Empirical Investigator & Primary Builder", "workspace-write"),
    ];
    if (thirdFamily) {
      councilExecs.push(toSel(thirdFamily, "Popperian Falsifier & Adversarial Critic", "read-only"));
    } else {
      const secondary = textReady.find((m) => m.refKey !== altFamilyCoder.refKey && m.profile.supportsTools);
      if (secondary) councilExecs.push(toSel(secondary, "Popperian Falsifier & Adversarial Critic", "read-only"));
    }
    const fourthFamily = textReady.find(
      (m) =>
        m.refKey !== primaryLead.refKey &&
        m.refKey !== altFamilyCoder.refKey &&
        m.refKey !== thirdFamily?.refKey &&
        m.profile.supportsTools &&
        m.profile.family !== primaryLead.profile.family,
    );
    if (fourthFamily) {
      councilExecs.push(toSel(fourthFamily, "Orthogonal Specialist & Debate Arbiter", "read-only"));
    }
    presets.push({
      id: "preset-emergent-convergence",
      name: "Emergent Convergence Council",
      tagline: "Independent answers reconciled into one; with a workspace, verify and debate loops.",
      strategy: "emergent-convergence",
      verificationPolicy: "strict",
      orchestrator: toSel(primaryLead),
      executors: councilExecs,
      tags: ["Emergent", "Iterative", "Convergence"],
    });
  }

  // Preset 2: Bio / Single-Cell Specialist Pipeline (if medgemma or cellgemma exist!)
  const medgemma = ready.find((m) => m.profile.family === "medgemma");
  const cellgemma = ready.find((m) => m.profile.family === "cellgemma");
  if (medgemma || cellgemma) {
    const bioExecs: OrchestratorAgentSelection[] = [];
    const dataEngineer =
      textReady.find((m) => m.refKey !== primaryLead.refKey && m.profile.supportsTools && m.profile.family !== "medgemma" && m.profile.family !== "cellgemma") ??
      primaryLead;
    if (dataEngineer) bioExecs.push(toSel(dataEngineer, "Workspace Data Extractor & Code Builder", "workspace-write"));
    if (medgemma) bioExecs.push(toSel(medgemma, "Biomedical & Clinical Specialist", "read-only"));
    if (cellgemma) bioExecs.push(toSel(cellgemma, "Single-Cell Biology Oracle", "pure-inference"));
    presets.push({
      id: "preset-bio-specialist",
      name: "Bio-Compute Specialist Lab",
      tagline: "Tool-bridged pipeline pairing frontier planning with dedicated biomedical & cellular models.",
      strategy: "pipeline-verify",
      verificationPolicy: "auto",
      orchestrator: toSel(primaryLead),
      executors: bioExecs,
      tags: ["Biomedical", "Tool-Bridged", "Specialists"],
    });
  }

  // Preset 3: Sovereign Local GPU Fleet (if >= 2 local or tailnet self-hosted text models exist)
  const localTexts = textReady.filter((m) => m.locality === "local" || m.locality === "tailnet");
  if (localTexts.length >= 2) {
    const localLead =
      localTexts.find((m) => m.profile.supportsTools && /qwen4\b/i.test(m.modelId)) ??
      localTexts.find((m) => m.profile.supportsTools) ??
      localTexts[0]!;
    const localExecs = localTexts
      .filter((m) => m.refKey !== localLead.refKey && !/long/i.test(m.modelId))
      .slice(0, 3)
      .map((m) => toSel(m));
    if (localExecs.length > 0) {
      presets.push({
        id: "preset-local-fleet",
        name: "Sovereign Local GPU Fleet",
        tagline: "100% private workstation orchestration with VRAM-aware scheduling and zero cloud calls.",
        strategy: "adaptive",
        verificationPolicy: "auto",
        orchestrator: toSel(localLead),
        executors: localExecs,
        tags: ["100% Local", "Private", "GPU-Aware"],
      });
    }
  }

  // Preset 4: Multimodal Visual Studio (if visual executors exist)
  const visualGen = ready.find((m) => m.profile.visualCapabilities.includes("image-generation"));
  const visualUp = ready.find((m) => m.profile.visualCapabilities.includes("image-upscaling"));
  if (visualGen) {
    const execs: OrchestratorAgentSelection[] = [toSel(visualGen, "Visual Concept Generator", "visual")];
    if (visualUp) execs.push(toSel(visualUp, "4x Super-Resolution Enhancer", "visual"));
    const visionCritic = textReady.find((m) => m.refKey !== primaryLead.refKey && m.profile.hasVision && m.profile.supportsTools);
    if (visionCritic) execs.push(toSel(visionCritic, "Creative Director & Visual Critic", "read-only"));
    presets.push({
      id: "preset-visual-studio",
      name: "Multimodal Visual Studio",
      tagline: "Combine reasoning, visual generation, super-resolution, and multimodal critique.",
      strategy: "adaptive",
      verificationPolicy: "auto",
      orchestrator: toSel(primaryLead),
      executors: execs,
      tags: ["Visual Gen", "Multimodal"],
    });
  }

  // Preset 5: Advisor-Executor Research & Coding Pair (when a pure-inference advisor/specialist and tool-capable coder coexist)
  const advisorSpecialist = ready.find(
    (m) =>
      m.profile.canOrchestrate &&
      !m.profile.supportsTools &&
      (m.profile.domains.includes("research-advising") || m.profile.tier === "specialist"),
  );
  const toolCoder = textReady.find(
    (m) =>
      m.refKey !== advisorSpecialist?.refKey &&
      m.profile.supportsTools &&
      (m.profile.domains.includes("coding") || m.profile.tier !== "specialist"),
  );
  if (advisorSpecialist && toolCoder) {
    const advisorLead =
      textReady.find(
        (m) =>
          m.refKey !== advisorSpecialist.refKey &&
          m.refKey !== toolCoder.refKey &&
          m.profile.tier === "frontier",
      ) ?? (primaryLead.refKey !== advisorSpecialist.refKey ? primaryLead : toolCoder);
    presets.push({
      id: "preset-advisor-executor",
      name: "Advisor–Executor Research & Coding Pair",
      tagline: "Pure-inference research advisor pairs with a tool-capable coding executor under closed-loop verification.",
      strategy: "adaptive",
      verificationPolicy: "auto",
      orchestrator: toSel(advisorLead),
      executors: [
        toSel(advisorSpecialist, "Research Advisor & Experimental Strategist", "pure-inference"),
        toSel(toolCoder, "Primary Implementation & Verification Engineer", "workspace-write"),
      ],
      tags: ["Advisor", "Tool-Bridged", "Research"],
    });
  }

  return presets;
}
