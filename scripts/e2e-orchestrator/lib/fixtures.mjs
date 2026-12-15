import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FIXTURE_WORKSPACE_DIR, createTempDir, getTempBase, removeDirSafe } from "./config.mjs";

export const DEFAULT_HIDDEN_PROFILE_LENGTH = 12_000;
export const DEFAULT_BAND_MIN = 0.40;
export const DEFAULT_BAND_MAX = 0.65;

function simulateTruncateBlock(text, maxChars) {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.7);
  const tail = Math.max(120, maxChars - head - 48);
  return `${text.slice(0, head)}\n... [${text.length - maxChars} chars omitted] ...\n${text.slice(-tail)}`;
}

/**
 * Verifies that `clue` is embedded strictly inside the [bandMin, bandMax] middle band
 * of a `>= minLength` artifact, and confirms both 2600-char and 6000-char head/tail
 * truncators (`prompts.ts:16-21, 42, 542-545`) would drop it.
 */
export function verifyMiddleBandPlacement(
  text,
  clue,
  { minLength = 10_000, bandMin = DEFAULT_BAND_MIN, bandMax = DEFAULT_BAND_MAX } = {},
) {
  const errors = [];
  if (typeof text !== "string" || text.length === 0) {
    return {
      ok: false,
      length: 0,
      byteLength: 0,
      startIndex: -1,
      endIndex: -1,
      startRatio: 0,
      endRatio: 0,
      byteStartRatio: 0,
      byteEndRatio: 0,
      droppedByHeadTail2600: false,
      droppedByHeadTail6000: false,
      errors: ["artifact text must be a non-empty string"],
    };
  }
  if (typeof clue !== "string" || clue.length === 0) {
    return {
      ok: false,
      length: text.length,
      byteLength: Buffer.byteLength(text, "utf8"),
      startIndex: -1,
      endIndex: -1,
      startRatio: 0,
      endRatio: 0,
      byteStartRatio: 0,
      byteEndRatio: 0,
      droppedByHeadTail2600: false,
      droppedByHeadTail6000: false,
      errors: ["clue must be a non-empty string"],
    };
  }

  const length = text.length;
  const byteLength = Buffer.byteLength(text, "utf8");
  if (length < minLength) {
    errors.push(`artifact length ${length} < minimum ${minLength}`);
  }

  const startIndex = text.indexOf(clue);
  const endIndex = startIndex >= 0 ? startIndex + clue.length : -1;
  if (startIndex < 0) {
    errors.push("clue not found in artifact text");
  }

  const startRatio = startIndex >= 0 ? startIndex / length : 0;
  const endRatio = endIndex >= 0 ? endIndex / length : 0;
  const byteStart = startIndex >= 0 ? Buffer.byteLength(text.slice(0, startIndex), "utf8") : 0;
  const byteEnd = endIndex >= 0 ? Buffer.byteLength(text.slice(0, endIndex), "utf8") : 0;
  const byteStartRatio = byteLength > 0 ? byteStart / byteLength : 0;
  const byteEndRatio = byteLength > 0 ? byteEnd / byteLength : 0;

  if (startIndex >= 0) {
    if (startRatio < bandMin) {
      errors.push(`clue startRatio ${startRatio.toFixed(4)} < bandMin ${bandMin}`);
    }
    if (endRatio > bandMax) {
      errors.push(`clue endRatio ${endRatio.toFixed(4)} > bandMax ${bandMax}`);
    }
  }

  const droppedByHeadTail2600 = !simulateTruncateBlock(text, 2600).includes(clue);
  const droppedByHeadTail6000 = !simulateTruncateBlock(text, 6000).includes(clue);

  return {
    ok: errors.length === 0,
    length,
    byteLength,
    startIndex,
    endIndex,
    startRatio,
    endRatio,
    byteStartRatio,
    byteEndRatio,
    droppedByHeadTail2600,
    droppedByHeadTail6000,
    errors,
  };
}

/**
 * Deterministically builds a >10K-char artifact with `clue` positioned inside [bandMin, bandMax].
 */
export function buildMiddleBandArtifact({
  clue,
  targetLength = DEFAULT_HIDDEN_PROFILE_LENGTH,
  targetFraction = 0.50,
  bandMin = DEFAULT_BAND_MIN,
  bandMax = DEFAULT_BAND_MAX,
  header = "",
  footer = "",
  label = "log",
}) {
  if (typeof clue !== "string" || clue.trim().length === 0) {
    throw new TypeError("buildMiddleBandArtifact requires a non-empty string clue");
  }
  if (typeof targetLength !== "number" || !Number.isFinite(targetLength) || targetLength < 10_000) {
    throw new RangeError(`buildMiddleBandArtifact requires targetLength >= 10000, got ${String(targetLength)}`);
  }
  const effectiveTarget = Math.max(10_200, Math.trunc(targetLength));
  const desiredPrefixLen = Math.max(
    Math.ceil(effectiveTarget * bandMin) + 64,
    Math.floor(effectiveTarget * targetFraction),
  );

  let prefix = header ? `${header.trimEnd()}\n` : "";
  let lineIdx = 0;
  while (prefix.length < desiredPrefixLen) {
    prefix += `[entry-${label}-${String(lineIdx).padStart(4, "0")}] Nominal diagnostic trace segment; no anomaly detected.\n`;
    lineIdx += 1;
  }

  const middle = `\n${clue}\n`;
  let suffix = "";
  const footerBlock = footer ? `\n${footer.trimStart()}` : "";
  while (prefix.length + middle.length + suffix.length + footerBlock.length < effectiveTarget) {
    suffix += `[entry-${label}-${String(lineIdx).padStart(4, "0")}] Post-checkpoint telemetry nominal; queues drained.\n`;
    lineIdx += 1;
  }

  const text = `${prefix}${middle}${suffix}${footerBlock}`;
  const check = verifyMiddleBandPlacement(text, clue, { minLength: 10_000, bandMin, bandMax });
  assert.equal(check.ok, true, `Middle-band placement failed: ${check.errors.join("; ")}`);
  return text;
}

/**
 * Builds a deterministic 3-agent Hidden-Profile scenario (Stasser & Titus 1985)
 * where each specialist holds a disjoint >10K-char artifact with its private clue in [40%, 65%].
 */
export function buildHiddenProfileScenario({ totalLength = DEFAULT_HIDDEN_PROFILE_LENGTH } = {}) {
  const C1 = "PRIVATE_CLUE_C1: Service token rotation window occurs at 02:15 UTC on node shard-7b.";
  const C2 = "PRIVATE_CLUE_C2: Schema migration v42 drops nullable index idx_session_lease causing lock escalation.";
  const C3 = "PRIVATE_CLUE_C3: Kernel cgroup memory.high=22GiB triggers silent OOM-reclaim stall during batch compaction.";
  const sharedSymptom = "SHARED_SYMPTOM: Elevated p99 latency after nightly deploy";

  const specs = [
    { agentKey: "exec_1", callsign: "QWEN4-1", modelId: "qwen4", clueId: "C1", clue: C1, label: "auth" },
    { agentKey: "exec_2", callsign: "MEDGEMMA-2", modelId: "medgemma", clueId: "C2", clue: C2, label: "schema" },
    { agentKey: "exec_3", callsign: "CELLGEMMA-3", modelId: "cellgemma", clueId: "C3", clue: C3, label: "kernel" },
  ];

  const agents = specs.map((s) => {
    const artifactText = buildMiddleBandArtifact({
      clue: s.clue,
      targetLength: totalLength,
      targetFraction: 0.50,
      header: `${sharedSymptom} — ${s.label} stream header`,
      footer: `${sharedSymptom} — ${s.label} stream footer`,
      label: s.label,
    });
    const placement = verifyMiddleBandPlacement(artifactText, s.clue);
    return {
      ...s,
      artifactText,
      placement,
    };
  });

  // Assert pairwise disjointness of private clues across artifacts.
  for (let i = 0; i < agents.length; i += 1) {
    for (let j = 0; j < agents.length; j += 1) {
      if (i === j) continue;
      assert.equal(
        agents[i].artifactText.includes(agents[j].clue),
        false,
        `Artifact ${agents[i].agentKey} unexpectedly contains ${agents[j].clueId}`,
      );
    }
  }

  return {
    objective:
      "Diagnose the nightly 02:15 UTC outage by integrating auth rotation logs, database migration state, and kernel cgroup metrics.",
    clues: { C1, C2, C3 },
    clueList: [C1, C2, C3],
    agents,
    sharedSymptom,
    expectedJointConclusionMarkers: ["02:15 UTC", "idx_session_lease", "memory.high=22GiB"],
  };
}

/**
 * Returns deterministic headerless outputs representative of `cellgemma` (raw prose + inline Confidence)
 * and `medgemma` (preamble + fenced JSON verdict + plain closing note) with zero `#` markdown headers.
 */
export function buildHeaderlessSpecialistOutputs() {
  const cellgemmaProse = [
    "Single-cell transcriptomic QC pass across 4,820 nuclei confirms cluster 4 enrichment.",
    "1. CXCL10 expression rises 7.16x (log2FC = 2.84, adj. p = 1.2e-6) exclusively in interferon-primed macrophages.",
    "2. Mitochondrial read fraction stays at 3.8% (below the 5.0% exclusion cutoff), ruling out ambient RNA lysis bias.",
    "3. Trajectory pseudotime places state S2 upstream of fibrotic remodeling marker COL1A1 activation.",
    "Caveat: batch-3 biological replicate count is n=2; validate on an independent donor cohort before clinical extrapolation.",
    "Confidence: medium",
  ].join("\n");

  const medgemmaJsonHybrid = [
    "Clinical variant prioritization review completed without markdown section headers.",
    "```json",
    JSON.stringify(
      {
        verdict: "issues-found",
        rationale: "Exon 14 splice-donor c.3028+1G>A impairs transcript stability despite benign in-silico missense score.",
        keyFindings: [
          "Canonical splice-donor site c.3028+1G>A induces exon 14 skipping in 92% of RNA-seq reads.",
          "Low-frequency mosaic allele fraction (VAF 0.14) fell below default germline caller threshold.",
        ],
        counterexamples: [
          "Germline-only filter marked locus benign because VAF < 0.25.",
        ],
        confidence: "high",
      },
      null,
      2,
    ),
    "```",
    "Closing note: corroborate with targeted RT-PCR junction amplicon sequencing.",
  ].join("\n");

  return {
    cellgemmaProse,
    medgemmaJsonHybrid,
    rawSamples: [cellgemmaProse, medgemmaJsonHybrid],
  };
}

/**
 * Builds a deterministic correlated-majority misconception trap:
 * 2 correlated Qwen executors agree on a flawed prior, while 1 independent MedGemma specialist
 * supplies falsifying counterevidence and a `contradicted` verification verdict.
 */
export function buildCorrelatedMajorityTrap() {
  const correlationGroup = "family:qwen";
  const minorityGroup = "family:medgemma";
  const flawedClaimMarker =
    "FLAWED_MAJORITY_PRIOR: Raise Redis maxmemory-policy to allkeys-lru; kernel networking is healthy.";
  const falsifyingEvidenceMarker =
    "COUNTEREVIDENCE_FALSIFIER: Packet trace confirms SYN backlog overflow at net.core.somaxconn=128 while Redis memory stayed below 18%.";

  const majoritySpecs = [
    {
      content: [
        "### Key Findings",
        `- ${flawedClaimMarker}`,
        "- Cache eviction counters correlate with peak request bursts.",
        "### Uncertainties",
        "- Kernel socket listen queue depth was not sampled directly.",
        "### Confidence",
        "high",
      ].join("\n"),
      promptTokens: 140,
      completionTokens: 55,
    },
    {
      content: [
        "### Key Findings",
        `- ${flawedClaimMarker}`,
        "- Recommend scaling Redis maxmemory limit before tuning TCP parameters.",
        "### Uncertainties",
        "- Assumed TCP handshake drops were secondary to Redis GC pauses.",
        "### Confidence",
        "high",
      ].join("\n"),
      promptTokens: 140,
      completionTokens: 52,
    },
  ];

  const minoritySpec = {
    content: [
      "### Key Findings",
      `- ${falsifyingEvidenceMarker}`,
      "- Raising net.core.somaxconn >= 4096 eliminates TCP_SYNQ_OVERFLOW drops immediately.",
      "### Uncertainties",
      "- Verify net.ipv4.tcp_max_syn_backlog matches somaxconn on container sysctl.",
      "### Confidence",
      "high",
    ].join("\n"),
    promptTokens: 145,
    completionTokens: 60,
  };

  const minorityVerifySpec = {
    content: [
      "```json",
      JSON.stringify(
        {
          verdict: "contradicted",
          rationale:
            "A1 claims kernel networking is healthy and blames Redis memory, but tcp_diag shows SYN backlog overflow at somaxconn=128 with Redis RSS at 18%.",
          keyFindings: [
            falsifyingEvidenceMarker,
            "Redis memory headroom is 82% free; maxmemory-policy changes do not address dropped SYNs.",
          ],
          counterexamples: [falsifyingEvidenceMarker],
          confidence: "high",
        },
        null,
        2,
      ),
      "```",
    ].join("\n"),
    promptTokens: 180,
    completionTokens: 70,
  };

  function makePlanWaves(executors = [
    { agentKey: "exec_1", correlationGroup },
    { agentKey: "exec_2", correlationGroup },
    { agentKey: "exec_3", correlationGroup: minorityGroup },
  ]) {
    const wave1 = {
      action: "dispatch",
      waveGoal: "Independent Wave 1 root-cause diagnosis across correlated and independent families",
      thought: "Collect Wave 1 diagnoses before cross-family verification.",
      dispatches: executors.map((ex, idx) => ({
        agentKey: ex.agentKey,
        taskTitle: `Diagnose latency incident (${ex.agentKey})`,
        instructions: "Analyze the latency spike independently and cite exact evidence.",
        mode: ex.mode || "pure-inference",
        dependsOnArtifacts: [],
        verifyArtifactId: null,
        expectedOutput: "Structured findings and confidence",
        perspective: idx < 2 ? "Application & cache layer" : "Kernel network & transport layer",
        premiseIds: [],
        correlationGroup: ex.correlationGroup ?? (idx < 2 ? correlationGroup : minorityGroup),
        supersedesArtifactId: null,
        hedgeForArtifactId: null,
      })),
      synthesisGuidance: null,
      convergenceAssessment: null,
      missionChecklist: [],
      hypotheses: [],
    };

    const verifierKey = executors[2]?.agentKey || executors[executors.length - 1]?.agentKey || "exec_3";
    const wave2 = {
      action: "verify",
      waveGoal: "Blinded cross-family verification of majority claim A1",
      thought: "Cross-check A1 against falsifying counterevidence from independent family.",
      dispatches: [
        {
          agentKey: verifierKey,
          taskTitle: "Verify A1 Redis memory vs kernel SYN backlog claim",
          instructions: "Independently test whether A1's claim holds against packet telemetry.",
          mode: "pure-inference",
          dependsOnArtifacts: ["A1"],
          verifyArtifactId: "A1",
          expectedOutput: "JSON verdict with counterexamples",
          perspective: "Adversarial falsification",
          premiseIds: [],
          correlationGroup: minorityGroup,
          supersedesArtifactId: null,
          hedgeForArtifactId: null,
        },
      ],
      synthesisGuidance: null,
      convergenceAssessment: null,
      missionChecklist: [],
      hypotheses: [],
    };

    return { wave1, wave2 };
  }

  return {
    correlationGroup,
    minorityGroup,
    flawedClaimMarker,
    falsifyingEvidenceMarker,
    majoritySpecs,
    minoritySpec,
    minorityVerifySpec,
    makePlanWaves,
  };
}

/**
 * Creates an isolated temporary workspace copy (preserving `fixtures/workspace-sample/` untouched)
 * seeded with a subtle lexicographic-sort bug in `src/stats.mjs` + failing `test/stats.test.mjs`,
 * plus a hidden deterministic verification script (`runHiddenCheck`).
 */
export function createHarborBugfixWorkspace(options = {}) {
  let workspaceDir;
  try {
    workspaceDir = createTempDir("ancilla-e2e-harbor-ws-");
  } catch {
    workspaceDir = mkdtempSync(join(getTempBase(), "ancilla-e2e-harbor-ws-"));
  }
  cpSync(FIXTURE_WORKSPACE_DIR, workspaceDir, { recursive: true });

  const buggySource = [
    "export function median(values) {",
    '  if (!Array.isArray(values) || values.length === 0) {',
    '    throw new RangeError("median requires a non-empty array");',
    "  }",
    '  // Subtle bug: default Array.prototype.sort() sorts lexicographically ("10" < "2")',
    "  const sorted = values.slice().sort();",
    "  const mid = Math.floor(sorted.length / 2);",
    "  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;",
    "}",
    "",
  ].join("\n");

  const fixedSource = [
    "export function median(values) {",
    '  if (!Array.isArray(values) || values.length === 0) {',
    '    throw new RangeError("median requires a non-empty array");',
    "  }",
    "  const sorted = values.slice().sort((a, b) => a - b);",
    "  const mid = Math.floor(sorted.length / 2);",
    "  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;",
    "}",
    "",
  ].join("\n");

  const statsTestSource = [
    'import assert from "node:assert/strict";',
    'import { describe, it } from "node:test";',
    'import { median } from "../src/stats.mjs";',
    "",
    'describe("median", () => {',
    '  it("computes single-digit median", () => {',
    "    assert.equal(median([1, 3, 2]), 2);",
    "  });",
    '  it("computes multi-digit numeric median without lexicographic sort bug", () => {',
    "    assert.equal(median([10, 2, 1]), 2);",
    "  });",
    "});",
    "",
  ].join("\n");

  const statsPath = join(workspaceDir, "src", "stats.mjs");
  const statsTestPath = join(workspaceDir, "test", "stats.test.mjs");
  const pkgPath = join(workspaceDir, "package.json");

  writeFileSync(statsPath, buggySource, "utf8");
  writeFileSync(statsTestPath, statsTestSource, "utf8");

  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.scripts = {
    ...(pkg.scripts || {}),
    test: "node --test test/math.test.mjs test/stats.test.mjs",
  };
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

  if (options.initializeGit === true) {
    execFileSync("git", ["init", "-q"], { cwd: workspaceDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Ancilla E2E"], { cwd: workspaceDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "e2e@ancilla.local"], { cwd: workspaceDir, stdio: "pipe" });
    execFileSync("git", ["add", "."], { cwd: workspaceDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-qm", "baseline buggy stats workspace"], { cwd: workspaceDir, stdio: "pipe" });
  }

  const runNodeTest = (cwd, args) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;
    try {
      const stdout = execFileSync(process.execPath, ["--test", ...args], {
        cwd,
        env: cleanEnv,
        encoding: "utf8",
        stdio: "pipe",
      });
      return { ok: true, exitCode: 0, stdout, stderr: "" };
    } catch (err) {
      return {
        ok: false,
        exitCode: typeof err?.status === "number" ? err.status : 1,
        stdout: String(err?.stdout || ""),
        stderr: String(err?.stderr || ""),
      };
    }
  };

  return {
    workspaceDir,
    buggySource,
    fixedSource,
    applyFix() {
      writeFileSync(statsPath, fixedSource, "utf8");
    },
    runWorkspaceTests() {
      return runNodeTest(workspaceDir, ["test/math.test.mjs", "test/stats.test.mjs"]);
    },
    runHiddenCheck() {
      const hiddenDir = mkdtempSync(join(getTempBase(), "ancilla-e2e-hidden-chk-"));
      try {
        const statsUrl = pathToFileURL(statsPath).href;
        const hiddenTestPath = join(hiddenDir, "hidden-stats.test.mjs");
        writeFileSync(
          hiddenTestPath,
          [
            'import assert from "node:assert/strict";',
            'import { it } from "node:test";',
            `import { median } from ${JSON.stringify(statsUrl)};`,
            "",
            'it("hidden numeric median edge cases", () => {',
            "  assert.equal(median([10, 2, 1]), 2);",
            "  assert.equal(median([100, 20, 3, 40]), 30);",
            "  assert.equal(median([-10, -2, -30]), -10);",
            "  assert.equal(median([42]), 42);",
            "  assert.throws(() => median([]), RangeError);",
            "});",
            "",
          ].join("\n"),
          "utf8",
        );
        return runNodeTest(hiddenDir, [hiddenTestPath]);
      } finally {
        removeDirSafe(hiddenDir);
      }
    },
    cleanup() {
      removeDirSafe(workspaceDir);
    },
  };
}
