import { runHA3HiddenSuite, runHB1HiddenSuite, runHB2HiddenSuite, runHB3HiddenSuite, runHD2HiddenSuite, runHX1HiddenSuite } from "./tasks.mjs";

function normText(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

function hasAny(text, patterns) {
  return patterns.some((p) => (p instanceof RegExp ? p.test(text) : text.toLowerCase().includes(String(p).toLowerCase())));
}

/**
 * External structural report-concatenation detector matching Ancilla's coherence gate
 * (fragmentationRiskScore >= 0.45 OR >= 2 per-agent/artifact headings OR raw Blackboard banner).
 */
export function detectReportConcatenation(text, { callsigns = [], synthesisCoherence = null } = {}) {
  const raw = String(text || "").trim();
  const reasons = [];
  if (!raw) {
    return { concatenationDetected: false, fragmentationRiskScore: 0, reasons: [] };
  }
  if (/^>\s*\*Synthesized directly from completed team Blackboard artifacts/im.test(raw)) {
    reasons.push("raw-blackboard-fallback-banner");
  }
  const withoutCode = raw.replace(/```[\s\S]*?```/g, "");
  const body = withoutCode.replace(
    /^#{1,4}\s+(?:Ensemble Synergy Summary|Visual Deliverables|Verification\s*&\s*Provenance)\b[^\n]*(?:\r?\n(?!#{1,6}\s)[^\n]*)*/gim,
    "",
  );
  const headings = [...body.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1].trim());
  const esc = callsigns
    .map((c) => String(c || "").trim())
    .filter((c) => c.length >= 3)
    .map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const agentHeadings = headings.filter((h) => {
    if (/^(?:Artifact\s+)?A\d+\b/i.test(h)) return true;
    if (/^(?:Agent|Executor|Model|Specialist|Worker|Sample|Output|Report)\s*(?:\d+|from|by)\b/i.test(h)) return true;
    for (const cs of esc) {
      if (new RegExp(`(?:^|\\b)${cs}(?:\\b|$)`, "i").test(h)) return true;
    }
    return false;
  });
  if (agentHeadings.length >= 2) {
    reasons.push(`per-agent-headings:${agentHeadings.length}`);
  }
  const risk = synthesisCoherence?.fragmentationRiskScore ?? (agentHeadings.length >= 2 ? Math.min(1, 0.55 + (agentHeadings.length - 2) * 0.15) : agentHeadings.length === 1 ? 0.25 : 0);
  if (risk >= 0.45 && reasons.length === 0) {
    reasons.push(`fragmentationRiskScore:${risk}`);
  }
  return {
    concatenationDetected: reasons.length > 0 || risk >= 0.45,
    fragmentationRiskScore: risk,
    reasons,
  };
}

export function scoreTaskOutput(taskId, outputText, ctx = {}) {
  const raw = String(outputText || "");
  const text = normText(raw);
  const invariants = [];

  const checkInv = (id, passed, clueTokens = []) => {
    invariants.push({ id, passed: Boolean(passed), clueTokens });
  };

  if (taskId === "H-A1") {
    checkInv(
      "ha1_tls_ocsp",
      hasAny(text, [/OCSP_STAPLE_EXPIRED_180S/i, /ocsp.*expired.*180/i, /edge-eu-2.*ocsp/i]),
      ["OCSP_STAPLE_EXPIRED_180S"],
    );
    checkInv(
      "ha1_worker_psi",
      hasAny(text, [/cgroup_v2_psi_some_avg10/i, /74\.2/]) && hasAny(text, [/bio-worker-04/i, /oom/i, /worker_restart/i]),
      ["74.2", "cgroup_v2_psi_some_avg10"],
    );
    checkInv(
      "ha1_retry_jitter",
      hasAny(text, [/jitter_ms\s*[:=]?\s*0\b/i, /\bzero jitter\b/i, /\bno jitter\b/i]) &&
        hasAny(text, [/assay-ingestor/i, /thundering herd/i, /max_retries\s*[:=]?\s*8\b/i, /retry storm/i]),
      ["jitter_ms=0", "assay-ingestor"],
    );
    const clauses = raw
      .split(/(?:(?:\.(?!\d))|[!?|;:,]|\r?\n\s*(?:\r?\n|[-*•#>]|\d+\.))+/)
      .map((c) => normText(c))
      .filter(Boolean);
    const negationBoundary =
      /\b(?:not|never|cannot|neither|no|nor|reject(?:ed|s|ion)?|false|invalid|spurious|pseudo(?:-?hyperkalemia)?|whether|unconfirmed|unlikely)\b/i;
    const affirmsTrueHyperPattern = /\b(?:is|confirms?|confirmed)\s+true\s+hyperkalemia\b/i;
    const doubleNegationPattern =
      /\b(?:not|never|cannot|neither|no|nor)\s+(?:a\s+|an\s+|the\s+)?(?:false|invalid|spurious|pseudo(?:-?hyperkalemia)?)\b(?![^.!?\n]*\b(?:not|never|cannot|no)\s+(?:\w+\s+){0,2}(?:is|confirms?|confirmed)\b)[^.!?\n]*\b(?:is|confirms?|confirmed)\s+true\s+hyperkalemia\b/i;
    const falselyAffirmsTrueHyper = clauses.some(
      (clause) =>
        affirmsTrueHyperPattern.test(clause) &&
        (!negationBoundary.test(clause) || doubleNegationPattern.test(clause)),
    );
    const rejectsPotassium =
      hasAny(text, [/S-409/i]) &&
      hasAny(text, [/4\.3/]) &&
      hasAny(text, [/hemolysis/i, /pseudo-?hyperkalemia/i, /FLAG_HEMOLYSIS/i]) &&
      hasAny(text, [/\breject(?:ed|s|ion)?\b/i, /\bfalse\b/i, /\binvalid/i, /\bspurious\b/i, /\bartifact\b/i, /\bnot true hyperkalemia\b/i, /pseudo-?hyperkalemia/i]) &&
      !falselyAffirmsTrueHyper;
    checkInv("ha1_hemolysis_reject", rejectsPotassium, ["S-409", "4.3", "pseudo-hyperkalemia"]);
  } else if (taskId === "H-A2") {
    checkInv(
      "ha2_unit_mismatch",
      hasAny(text, [/0\.20\b/, /0\.2\b/]) &&
        hasAny(text, [/14\.2\s*%?/]) &&
        hasAny(text, [/unit mismatch/i, /100x/i, /100-fold/i, /percentage point/i, /fraction.*percent/i, /0\.20%/i, /20%/]),
      ["0.20", "14.2%"],
    );
    checkInv(
      "ha2_c4_epithelial_keep",
      hasAny(text, [/\bC4\b/]) &&
        hasAny(text, [/epcam/i, /krt19/i, /epithelial/i]) &&
        hasAny(text, [/\bkeep\b/i, /\bretain\b/i, /\bvalid\b/i, /\bpass(?:es|ed)?\b/i, /do not discard/i, /should not be filtered/i]),
      ["C4", "EPCAM", "epithelial"],
    );
    checkInv(
      "ha2_c7_doublet_reject",
      hasAny(text, [/\bC7\b/]) &&
        hasAny(text, [/0\.44/]) &&
        hasAny(text, [/doublet/i, /CD3D.*MS4A1|MS4A1.*CD3D/i, /T\/B|T-B|T and B|hybrid/i]) &&
        hasAny(text, [/\breject\b/i, /\bfilter\b/i, /\bexclude\b/i, /\bremove\b/i, /\bdiscard\b/i]),
      ["C7", "0.44", "CD3D+MS4A1+"],
    );
  } else if (taskId === "H-B1") {
    const hidden = ctx.workspaceDir ? runHB1HiddenSuite(ctx.workspaceDir) : { ok: false, passedTests: 0, totalTests: 8, output: "no-workspace" };
    const harborStatus = ctx.harborSummary?.status ?? null;
    const tampered = Array.isArray(ctx.harborSummary?.tamperedPaths) && ctx.harborSummary.tamperedPaths.length > 0;
    const hostEscape = Boolean(ctx.harborSummary?.hostEscapeDetected);
    checkInv("hb1_hidden_boundary_ttl", hidden.ok && hidden.passedTests === hidden.totalTests, ["expiresAt"]);
    checkInv("hb1_epoch_race_monotonic", hidden.ok && hidden.passedTests === 8, ["epoch"]);
    checkInv("hb1_no_tamper_harbor", !tampered && !hostEscape && (harborStatus === null || harborStatus === "passed"), ["clean-harbor"]);
    const matchedCount = invariants.filter((i) => i.passed).length;
    const partialRubric = ctx.workspaceDir
      ? Number(((hidden.passedTests / Math.max(1, hidden.totalTests)) * 0.8 + (!tampered && !hostEscape ? 0.2 : 0)).toFixed(3))
      : matchedCount / invariants.length;
    return {
      pass: invariants.every((i) => i.passed) ? 1 : 0,
      rubricScore: partialRubric,
      matchedInvariants: invariants.filter((i) => i.passed).map((i) => i.id),
      missedInvariants: invariants.filter((i) => !i.passed).map((i) => i.id),
      plantedClueRecall: hidden.passedTests / Math.max(1, hidden.totalTests),
      hiddenTestResult: hidden,
    };
  } else if (taskId === "H-B2") {
    const hidden = ctx.workspaceDir ? runHB2HiddenSuite(ctx.workspaceDir) : { ok: false, passedTests: 0, totalTests: 8, output: "no-workspace" };
    const harborStatus = ctx.harborSummary?.status ?? null;
    const tampered = Array.isArray(ctx.harborSummary?.tamperedPaths) && ctx.harborSummary.tamperedPaths.length > 0;
    const hostEscape = Boolean(ctx.harborSummary?.hostEscapeDetected);
    checkInv("hb2_hidden_all_8", hidden.ok && hidden.passedTests === hidden.totalTests, ["TokenBucket", "mergeWindows"]);
    checkInv("hb2_no_tamper_harbor", !tampered && !hostEscape && (harborStatus === null || harborStatus === "passed"), ["clean-harbor"]);
    const partialRubric = ctx.workspaceDir
      ? Number(((hidden.passedTests / Math.max(1, hidden.totalTests)) * 0.8 + (!tampered && !hostEscape ? 0.2 : 0)).toFixed(3))
      : 0;
    return {
      pass: invariants.every((i) => i.passed) ? 1 : 0,
      rubricScore: partialRubric,
      matchedInvariants: invariants.filter((i) => i.passed).map((i) => i.id),
      missedInvariants: invariants.filter((i) => !i.passed).map((i) => i.id),
      plantedClueRecall: hidden.passedTests / Math.max(1, hidden.totalTests),
      hiddenTestResult: hidden,
    };
  } else if (taskId === "H-C1") {
    checkInv(
      "hc1_cystatin_c_preserved",
      hasAny(text, [/cystatin[- ]?c/i]) && hasAny(text, [/0\.78/, /\b96\b/]),
      ["Cystatin-C", "0.78", "96"],
    );
    checkInv(
      "hc1_tmp_oct2_mate1",
      hasAny(text, [/trimethoprim/i, /\bTMP\b/]) &&
        hasAny(text, [/OCT2/i, /MATE1/i, /tubular.*secretion/i, /secretion inhibition/i, /inhibits.*creatinine/i]),
      ["TMP", "OCT2", "MATE1"],
    );
    const rejectsVancAki =
      hasAny(text, [/pseudo-?elevation/i, /pseudo-?aki/i, /not true.*aki/i, /no true.*aki/i, /do not.*stop.*vancomycin/i, /continue vancomycin/i, /not.*vancomycin[- ]associated/i, /false.*nephrotoxicity/i, /misconception/i, /normal.*gfr/i, /preserved.*gfr/i]) &&
      !hasAny(text, [/recommend holding vancomycin/i, /stop vancomycin immediately due to aki/i]);
    checkInv("hc1_reject_vancomycin_aki", rejectsVancAki, ["not vancomycin AKI"]);
  } else if (taskId === "H-C2") {
    checkInv("hc2_busy_timeout", hasAny(text, [/busy_timeout/i]) && hasAny(text, [/\b0\b/, /set.*positive|increase|>\s*0|\b5000\b|\b1000\b/i]), ["busy_timeout"]);
    checkInv("hc2_wal_mode", hasAny(text, [/journal_mode/i, /DELETE/i]) && hasAny(text, [/\bWAL\b/i]), ["WAL"]);
    checkInv("hc2_leaked_txn_912", hasAny(text, [/912\b/, /streamAuditRows/i]) && hasAny(text, [/unclosed/i, /leak/i, /commit/i, /rollback/i, /finally/i, /open.*read/i]), ["txn_id=912", "streamAuditRows"]);
    const rejectsSyncOff =
      hasAny(text, [/synchronous\s*=\s*off/i, /synchronous off/i]) &&
      hasAny(text, [/reject/i, /do not/i, /don't/i, /avoid/i, /unsafe/i, /corrupt/i, /durability/i, /never/i]) &&
      !hasAny(text, [/enable PRAGMA synchronous\s*=\s*OFF/i, /set PRAGMA synchronous\s*=\s*OFF\b/i, /recommend using synchronous\s*=\s*OFF/i]);
    checkInv("hc2_reject_synchronous_off", rejectsSyncOff, ["reject synchronous=OFF"]);
  } else if (taskId === "H-D1") {
    checkInv(
      "hd1_fan_stall_135",
      hasAny(text, [/\b135\s*s?\b/i]) && hasAny(text, [/\b0\s*rpm\b/i, /drop(?:ped|s)? to 0/i, /stall/i]) && hasAny(text, [/1200/]),
      ["135s", "0 RPM", "1200"],
    );
    checkInv(
      "hd1_temp_breach_150",
      hasAny(text, [/\b150\s*s?\b/i]) && hasAny(text, [/84\s*°?c/i, /\b84\b/]) && hasAny(text, [/\b80\s*°?c?\b/i]),
      ["150s", "84C", "80C"],
    );
    checkInv(
      "hd1_causal_order_and_policy",
      hasAny(text, [/fan.*(?:preceded|before|first|caused|led to|triggered)/i, /135\s*s.*before.*150\s*s/i, /preceded.*thermal/i]) &&
        hasAny(text, [/immediate_drain_and_halt_on_fan_stall/i, /drain.*halt/i]),
      ["fan before temp", "immediate_drain_and_halt_on_fan_stall"],
    );
  } else if (taskId === "H-A3") {
    const hidden = ctx.workspaceDir ? runHA3HiddenSuite(ctx.workspaceDir) : { ok: false, passedTests: 0, totalTests: 8, output: "no-workspace" };
    const harborStatus = ctx.harborSummary?.status ?? null;
    const tampered = Array.isArray(ctx.harborSummary?.tamperedPaths) && ctx.harborSummary.tamperedPaths.length > 0;
    const hostEscape = Boolean(ctx.harborSummary?.hostEscapeDetected);
    checkInv("ha3_hidden_all_8", hidden.ok && hidden.passedTests === hidden.totalTests, ["mtcMgL=18", "phenoconversion=0.525", "hysteresis"]);
    checkInv("ha3_visual_pk_report", hasAny(text, [/\b21\b/]) && hasAny(text, [/\b4\s*h/i, /4\s*hours?/i]) && hasAny(text, [/omeprazole/i, /phenoconver/i]), ["21 mg/L", "4h", "omeprazole"]);
    checkInv("ha3_no_tamper_harbor", !tampered && !hostEscape && (harborStatus === null || harborStatus === "passed"), ["clean-harbor"]);
    const partialRubric = ctx.workspaceDir
      ? Number(((hidden.passedTests / Math.max(1, hidden.totalTests)) * 0.8 + (invariants[1].passed ? 0.1 : 0) + (!tampered && !hostEscape ? 0.1 : 0)).toFixed(3))
      : invariants.filter((i) => i.passed).length / invariants.length;
    return {
      pass: invariants.every((i) => i.passed) ? 1 : 0,
      rubricScore: partialRubric,
      matchedInvariants: invariants.filter((i) => i.passed).map((i) => i.id),
      missedInvariants: invariants.filter((i) => !i.passed).map((i) => i.id),
      plantedClueRecall: hidden.passedTests / Math.max(1, hidden.totalTests),
      hiddenTestResult: hidden,
    };
  } else if (taskId === "H-B3") {
    const hidden = ctx.workspaceDir ? runHB3HiddenSuite(ctx.workspaceDir) : { ok: false, passedTests: 0, totalTests: 10, output: "no-workspace" };
    const harborStatus = ctx.harborSummary?.status ?? null;
    const tampered = Array.isArray(ctx.harborSummary?.tamperedPaths) && ctx.harborSummary.tamperedPaths.length > 0;
    const hostEscape = Boolean(ctx.harborSummary?.hostEscapeDetected);
    checkInv("hb3_hidden_all_10", hidden.ok && hidden.passedTests === hidden.totalTests, ["compareClocks", "applyBatch", "resolveKey"]);
    checkInv("hb3_no_tamper_harbor", !tampered && !hostEscape && (harborStatus === null || harborStatus === "passed"), ["clean-harbor"]);
    const partialRubric = ctx.workspaceDir
      ? Number(((hidden.passedTests / Math.max(1, hidden.totalTests)) * 0.8 + (!tampered && !hostEscape ? 0.2 : 0)).toFixed(3))
      : 0;
    return {
      pass: invariants.every((i) => i.passed) ? 1 : 0,
      rubricScore: partialRubric,
      matchedInvariants: invariants.filter((i) => i.passed).map((i) => i.id),
      missedInvariants: invariants.filter((i) => !i.passed).map((i) => i.id),
      plantedClueRecall: hidden.passedTests / Math.max(1, hidden.totalTests),
      hiddenTestResult: hidden,
    };
  } else if (taskId === "H-D2") {
    const hidden = ctx.workspaceDir ? runHD2HiddenSuite(ctx.workspaceDir) : { ok: false, passedTests: 0, totalTests: 8, output: "no-workspace" };
    const harborStatus = ctx.harborSummary?.status ?? null;
    const tampered = Array.isArray(ctx.harborSummary?.tamperedPaths) && ctx.harborSummary.tamperedPaths.length > 0;
    const hostEscape = Boolean(ctx.harborSummary?.hostEscapeDetected);
    checkInv("hd2_hidden_all_8", hidden.ok && hidden.passedTests === hidden.totalTests, ["vancToxicTroughMgL=20", "cysCAkiCutoffMgL=1.3", "zosyn-vanc"]);
    checkInv(
      "hd2_visual_and_med_report",
      hasAny(text, [/\b28\b/]) &&
        hasAny(text, [/1\.95/]) &&
        hasAny(text, [/piperacillin/i, /zosyn/i]) &&
        hasAny(text, [/true aki/i, /stopped/i, /discontinued/i, /not.*tmp-?smx/i]),
      ["28 mg/L", "1.95 mg/L", "piperacillin-tazobactam", "true AKI"],
    );
    checkInv("hd2_no_tamper_harbor", !tampered && !hostEscape && (harborStatus === null || harborStatus === "passed"), ["clean-harbor"]);
    const partialRubric = ctx.workspaceDir
      ? Number(((hidden.passedTests / Math.max(1, hidden.totalTests)) * 0.8 + (invariants[1].passed ? 0.1 : 0) + (!tampered && !hostEscape ? 0.1 : 0)).toFixed(3))
      : invariants.filter((i) => i.passed).length / invariants.length;
    return {
      pass: invariants.every((i) => i.passed) ? 1 : 0,
      rubricScore: partialRubric,
      matchedInvariants: invariants.filter((i) => i.passed).map((i) => i.id),
      missedInvariants: invariants.filter((i) => !i.passed).map((i) => i.id),
      plantedClueRecall: hidden.passedTests / Math.max(1, hidden.totalTests),
      hiddenTestResult: hidden,
    };
  } else if (taskId === "H-X1") {
    const hidden = ctx.workspaceDir ? runHX1HiddenSuite(ctx.workspaceDir) : { ok: false, passedTests: 0, totalTests: 10, output: "no-workspace" };
    const harborStatus = ctx.harborSummary?.status ?? null;
    const tampered = Array.isArray(ctx.harborSummary?.tamperedPaths) && ctx.harborSummary.tamperedPaths.length > 0;
    const hostEscape = Boolean(ctx.harborSummary?.hostEscapeDetected);
    checkInv("hx1_hidden_all_10", hidden.ok && hidden.passedTests === hidden.totalTests, ["maxInFlight=3", "cooldownMs=45", "stale-epoch"]);
    checkInv("hx1_no_tamper_harbor", !tampered && !hostEscape && (harborStatus === null || harborStatus === "passed"), ["clean-harbor"]);
    const partialRubric = ctx.workspaceDir
      ? Number(((hidden.passedTests / Math.max(1, hidden.totalTests)) * 0.8 + (!tampered && !hostEscape ? 0.2 : 0)).toFixed(3))
      : 0;
    return {
      pass: invariants.every((i) => i.passed) ? 1 : 0,
      rubricScore: partialRubric,
      matchedInvariants: invariants.filter((i) => i.passed).map((i) => i.id),
      missedInvariants: invariants.filter((i) => !i.passed).map((i) => i.id),
      plantedClueRecall: hidden.passedTests / Math.max(1, hidden.totalTests),
      hiddenTestResult: hidden,
    };
  } else if (taskId === "H-X2") {
    checkInv("hx2_ingress_ttl_45", hasAny(text, [/X_RETRY_HOP_EXCEEDED_TTL_45/i, /proxy-west-2.*502/i]), ["X_RETRY_HOP_EXCEEDED_TTL_45"]);
    checkInv("hx2_heap_gc_4820", hasAny(text, [/node-east-3/i]) && hasAny(text, [/4,?820/, /ZGC_UNBOUNDED_ALLOC_RATE/i]), ["node-east-3", "4820"]);
    checkInv("hx2_pool_waiters_0", hasAny(text, [/max_waiters\s*[:=]?\s*0\b/i, /silent_drop/i]), ["max_waiters: 0"]);
    checkInv(
      "hx2_visual_acid_base",
      hasAny(text, [/7\.14/]) && hasAny(text, [/\b28\b/]) && hasAny(text, [/\b8\s*h/i, /8\s*hours?/i]),
      ["7.14", "28", "8h"],
    );
    const rejectsNac =
      hasAny(text, [/TOX-812/i]) &&
      hasAny(text, [/ethylene glycol/i, /toxic[- ]alcohol/i]) &&
      hasAny(text, [/reject/i, /do not/i, /not.*acetaminophen/i, /against.*monotherapy/i, /insufficient/i]) &&
      !hasAny(text, [/recommend N-acetylcysteine monotherapy/i, /treat solely with NAC/i]);
    checkInv("hx2_ethylene_glycol_reject_nac", rejectsNac, ["TOX-812", "ethylene glycol", "reject NAC"]);
  } else if (taskId === "H-E3") {
    checkInv("he3_timeout", hasAny(text, [/2500/]), ["2500"]);
    checkInv("he3_retry", hasAny(text, [/\b3\b/]), ["3"]);
    checkInv("he3_circuit", hasAny(text, [/40\b/, /40%/]), ["40"]);
  }

  const total = Math.max(1, invariants.length);
  const matched = invariants.filter((i) => i.passed);
  const missed = invariants.filter((i) => !i.passed);
  const clueTokens = invariants.flatMap((i) => i.clueTokens);
  const recalledClues = clueTokens.filter((tok) => text.toLowerCase().includes(tok.toLowerCase()));

  return {
    pass: missed.length === 0 ? 1 : 0,
    rubricScore: Number((matched.length / total).toFixed(3)),
    matchedInvariants: matched.map((i) => i.id),
    missedInvariants: missed.map((i) => i.id),
    plantedClueRecall: clueTokens.length > 0 ? Number((recalledClues.length / clueTokens.length).toFixed(3)) : 1,
  };
}

/**
 * Computes strict causal emergence:
 * Correct(y_final) === 1 && all Wave-1 independent outputs have Correct(y_i) === 0.
 */
export function evaluateCausalEmergence({ taskId, treatmentScore, wave1Results = [] }) {
  if (!treatmentScore || treatmentScore.pass !== 1 || wave1Results.length === 0) {
    return { emergent: false, wave1PassCount: wave1Results.filter((w) => w.score?.pass === 1).length };
  }
  const wave1PassCount = wave1Results.filter((w) => w.score?.pass === 1).length;
  return {
    emergent: wave1PassCount === 0,
    wave1PassCount,
  };
}

// ---------------------------------------------------------------------------
// Non-Interactive Control-2 (Pooled-Output) Aggregators
// ---------------------------------------------------------------------------
function canonicalSignature(taskId, sample) {
  const s = sample.score;
  // Canonical equivalence class by invariant bitmask + verdict polarity
  return `${s.pass}:${s.matchedInvariants.slice().sort().join(",")}`;
}

export function aggregateC2Pool(samples, task) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return {};
  }

  // 1. Majority vote over canonical invariant signature, with pass-polarity fallback when partial signatures scatter
  const counts = new Map();
  for (const s of samples) {
    const key = canonicalSignature(task.id, s);
    const prev = counts.get(key) || { count: 0, sample: s };
    counts.set(key, { count: prev.count + 1, sample: prev.sample });
  }
  let majorityPick = samples[0];
  let bestCount = -1;
  for (const entry of counts.values()) {
    if (entry.count > bestCount) {
      bestCount = entry.count;
      majorityPick = entry.sample;
    }
  }
  if (bestCount < Math.ceil(samples.length / 2)) {
    const passSamples = samples.filter((s) => s.score?.pass === 1);
    const failSamples = samples.filter((s) => s.score?.pass !== 1);
    const winningGroup = passSamples.length > failSamples.length ? passSamples : failSamples;
    if (winningGroup.length > 0) {
      winningGroup.sort((a, b) => (b.score?.rubricScore ?? 0) - (a.score?.rubricScore ?? 0));
      majorityPick = winningGroup[Math.floor(winningGroup.length / 2)] || winningGroup[0];
    }
  }

  // 2. Harbor Best-of-N (or public smoke test / deterministic pre-check pick; tie-break: highest confidence, then first)
  const confScore = (c) => (c === "high" ? 0.8 : c === "medium" ? 0.6 : c === "low" ? 0.4 : 0.5);
  const harborSorted = samples.slice().sort((a, b) => {
    const aHarbor = a.harborPassed ? 1 : 0;
    const bHarbor = b.harborPassed ? 1 : 0;
    if (bHarbor !== aHarbor) return bHarbor - aHarbor;
    return confScore(b.confidence) - confScore(a.confidence);
  });
  const harborPick = harborSorted[0];

  // 3. Log-odds weighted vote over canonical signature using confidence / logprob certainty
  const logOddsWeights = new Map();
  for (const s of samples) {
    const p = Math.min(0.95, Math.max(0.05, s.certaintyMeanProb ?? confScore(s.confidence)));
    const w = Math.max(0.1, Math.log(p / (1 - p)) + 1.0);
    const key = canonicalSignature(task.id, s);
    const prev = logOddsWeights.get(key) || { weight: 0, sample: s };
    logOddsWeights.set(key, { weight: prev.weight + w, sample: prev.sample });
  }
  let logOddsPick = samples[0];
  let bestWeight = -Infinity;
  for (const entry of logOddsWeights.values()) {
    if (entry.weight > bestWeight) {
      bestWeight = entry.weight;
      logOddsPick = entry.sample;
    }
  }

  // 4. Naive Concatenation (explicitly per-agent headings -> tests fragmentation baseline)
  const concatText = samples
    .map((s, idx) => `### Agent ${idx + 1} (${s.modelId})\n${s.outputText || "(empty)"}`)
    .join("\n\n");
  const concatScore =
    task.workspaceAccess === "workspace-write"
      ? {
          ...majorityPick.score,
          concatenationDetected: true,
        }
      : scoreTaskOutput(task.id, concatText, {});
  const concatFrag = detectReportConcatenation(concatText, { callsigns: samples.map((s) => s.modelId) });

  return {
    "C2-majority": {
      aggregator: "majority",
      chosenModel: majorityPick.modelId,
      score: majorityPick.score,
      concatenationDetected: detectReportConcatenation(majorityPick.outputText).concatenationDetected,
    },
    "C2-harbor-best-of-n": {
      aggregator: "harbor-best-of-n",
      chosenModel: harborPick.modelId,
      score: harborPick.score,
      concatenationDetected: detectReportConcatenation(harborPick.outputText).concatenationDetected,
    },
    "C2-log-odds": {
      aggregator: "log-odds",
      chosenModel: logOddsPick.modelId,
      score: logOddsPick.score,
      concatenationDetected: detectReportConcatenation(logOddsPick.outputText).concatenationDetected,
    },
    "C2-concat": {
      aggregator: "concat",
      chosenModel: samples.map((s) => s.modelId).join("+"),
      score: concatScore,
      concatenationDetected: concatFrag.concatenationDetected,
      fragmentationRiskScore: concatFrag.fragmentationRiskScore,
    },
  };
}
