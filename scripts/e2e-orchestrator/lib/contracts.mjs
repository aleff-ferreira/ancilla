import assert from "node:assert/strict";
import {
  COLLECTIVE_FEATURES,
  ORCH_FEATURES,
  PLACEMENT_FEATURES,
  resolveEntryTrack,
} from "./config.mjs";

export const EXPECTED_PLACEMENT_FEATURES = PLACEMENT_FEATURES;
export const EXPECTED_COLLECTIVE_FEATURES = COLLECTIVE_FEATURES;
export const ALL_EXPECTED_FEATURES = ORCH_FEATURES;
export const EXPECTED_FEATURES = PLACEMENT_FEATURES;
export const VALID_ENTRY_MODES = ["smoke", "mock", "live", "hybrid"];
export const VALID_ENTRY_TRACKS = ["placement", "collective"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validates manifest schema, feature coverage, and tier thresholds.
 * Preserves existing F3..F11 placement checks while supporting additive track metadata
 * and optional/registered F12..F19 collective features.
 */
export function validateManifestCompleteness(
  manifest,
  { requireAllTiers = true, requireCollective = false, requireCollectiveTiers34 = false } = {},
) {
  const errors = [];
  if (!isPlainObject(manifest) || !Array.isArray(manifest.features) || !Array.isArray(manifest.tests)) {
    return { ok: false, errors: ["manifest must contain features and tests arrays"], counts: null };
  }

  const featureSet = new Set();
  for (const f of manifest.features) {
    if (!isNonEmptyString(f)) {
      errors.push("manifest.features contains empty/non-string feature id");
      continue;
    }
    if (featureSet.has(f)) {
      errors.push(`duplicate feature id in manifest.features: ${f}`);
    }
    if (!ORCH_FEATURES.includes(f)) {
      errors.push(`unknown feature id in manifest.features: ${f}`);
    }
    featureSet.add(f);
  }

  for (const expected of PLACEMENT_FEATURES) {
    if (!featureSet.has(expected)) {
      errors.push(`manifest.features missing required feature ${expected}`);
    }
  }
  if (requireCollective) {
    for (const expected of COLLECTIVE_FEATURES) {
      if (!featureSet.has(expected)) {
        errors.push(`manifest.features missing required collective feature ${expected}`);
      }
    }
  }
  const registeredCollective = COLLECTIVE_FEATURES.filter((f) => featureSet.has(f));

  const thresholds = isPlainObject(manifest.thresholds) ? manifest.thresholds : {};
  const minT1PerFeature = Number.isInteger(thresholds.tier1PerFeature) ? thresholds.tier1PerFeature : 5;
  const minT2PerFeature = Number.isInteger(thresholds.tier2PerFeature) ? thresholds.tier2PerFeature : 5;
  const minT3 = Number.isInteger(thresholds.tier3Min) ? thresholds.tier3Min : 12;
  const minT4 = Number.isInteger(thresholds.tier4Min) ? thresholds.tier4Min : 6;
  const minCollectiveT3 = Number.isInteger(thresholds.collectiveTier3Min) ? thresholds.collectiveTier3Min : 10;
  const minCollectiveT4 = Number.isInteger(thresholds.collectiveTier4Min) ? thresholds.collectiveTier4Min : 6;

  const seenIds = new Set();
  const t1ByFeature = new Map(ORCH_FEATURES.map((f) => [f, 0]));
  const t2ByFeature = new Map(ORCH_FEATURES.map((f) => [f, 0]));
  const placementCounts = { tier1: 0, tier2: 0, tier3: 0, tier4: 0, total: 0 };
  const collectiveCounts = { tier1: 0, tier2: 0, tier3: 0, tier4: 0, total: 0 };
  let t3Count = 0;
  let t4Count = 0;

  for (const entry of manifest.tests) {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.id)) {
      errors.push("manifest test entry missing string id");
      continue;
    }
    if (seenIds.has(entry.id)) {
      errors.push(`duplicate manifest test id: ${entry.id}`);
    }
    seenIds.add(entry.id);

    if (!isNonEmptyString(entry.title)) {
      errors.push(`test ${entry.id} missing non-empty title`);
    }
    if (!VALID_ENTRY_MODES.includes(entry.mode)) {
      errors.push(`test ${entry.id} has invalid mode ${String(entry.mode)}`);
    }
    if (typeof entry.requiresLiveModel !== "boolean") {
      errors.push(`test ${entry.id} missing boolean requiresLiveModel`);
    }
    if (typeof entry.timeoutMs !== "number" || !Number.isFinite(entry.timeoutMs) || entry.timeoutMs <= 0) {
      errors.push(`test ${entry.id} missing positive numeric timeoutMs`);
    }
    if (entry.track !== undefined) {
      if (!VALID_ENTRY_TRACKS.includes(entry.track)) {
        errors.push(`test ${entry.id} has invalid track ${String(entry.track)}`);
      } else if (isNonEmptyString(entry.feature)) {
        const inferredFromFeature = COLLECTIVE_FEATURES.includes(entry.feature) ? "collective" : "placement";
        if (entry.track !== inferredFromFeature) {
          errors.push(`test ${entry.id} track "${entry.track}" conflicts with primary feature ${entry.feature}`);
        }
      }
    }
    const entryTrack = resolveEntryTrack(entry);
    const trackBucket = entryTrack === "collective" ? collectiveCounts : placementCounts;
    trackBucket.total += 1;

    if (!Array.isArray(entry.features) || entry.features.length === 0) {
      errors.push(`test ${entry.id} missing non-empty features array`);
    } else {
      for (const f of entry.features) {
        if (!featureSet.has(f)) {
          errors.push(`test ${entry.id} references unknown feature ${String(f)} in features[]`);
        }
      }
    }

    if (entry.tier === 1) {
      if (!featureSet.has(entry.feature)) {
        errors.push(`test ${entry.id} references unknown primary feature ${String(entry.feature)}`);
      } else {
        t1ByFeature.set(entry.feature, (t1ByFeature.get(entry.feature) || 0) + 1);
      }
      trackBucket.tier1 += 1;
    } else if (entry.tier === 2) {
      if (!featureSet.has(entry.feature)) {
        errors.push(`test ${entry.id} references unknown primary feature ${String(entry.feature)}`);
      } else {
        t2ByFeature.set(entry.feature, (t2ByFeature.get(entry.feature) || 0) + 1);
      }
      trackBucket.tier2 += 1;
    } else if (entry.tier === 3) {
      if (!isNonEmptyString(entry.feature) || !featureSet.has(entry.feature)) {
        errors.push(`test ${entry.id} references unknown primary feature ${String(entry.feature)}`);
      }
      if (!Array.isArray(entry.features) || entry.features.length < 2) {
        errors.push(`Tier 3 test ${entry.id} must span at least 2 features`);
      }
      t3Count += 1;
      trackBucket.tier3 += 1;
    } else if (entry.tier === 4) {
      if (!isNonEmptyString(entry.feature) || !featureSet.has(entry.feature)) {
        errors.push(`test ${entry.id} references unknown primary feature ${String(entry.feature)}`);
      }
      if (!Array.isArray(entry.features) || entry.features.length < 2) {
        errors.push(`Tier 4 test ${entry.id} must span at least 2 features`);
      }
      t4Count += 1;
      trackBucket.tier4 += 1;
    } else {
      errors.push(`test ${entry.id} has invalid tier ${String(entry.tier)}`);
    }
  }

  const requiredFeatures = [
    ...PLACEMENT_FEATURES,
    ...(requireCollective ? COLLECTIVE_FEATURES : registeredCollective),
  ];
  for (const f of requiredFeatures) {
    const c1 = t1ByFeature.get(f) || 0;
    if (c1 < Math.max(5, minT1PerFeature)) {
      errors.push(`feature ${f} has ${c1} Tier 1 tests (< ${Math.max(5, minT1PerFeature)} required)`);
    }
    if (requireAllTiers) {
      const c2 = t2ByFeature.get(f) || 0;
      if (c2 < Math.max(5, minT2PerFeature)) {
        errors.push(`feature ${f} has ${c2} Tier 2 tests (< ${Math.max(5, minT2PerFeature)} required)`);
      }
    }
  }

  if (requireAllTiers) {
    if (placementCounts.tier3 < Math.max(9, minT3)) {
      errors.push(`Placement Tier 3 has ${placementCounts.tier3} tests (< ${Math.max(9, minT3)} required)`);
    }
    if (placementCounts.tier4 < Math.max(5, minT4)) {
      errors.push(`Placement Tier 4 has ${placementCounts.tier4} tests (< ${Math.max(5, minT4)} required)`);
    }
    if (requireCollectiveTiers34) {
      if (collectiveCounts.tier3 < minCollectiveT3) {
        errors.push(`Collective Tier 3 has ${collectiveCounts.tier3} tests (< ${minCollectiveT3} required)`);
      }
      if (collectiveCounts.tier4 < minCollectiveT4) {
        errors.push(`Collective Tier 4 has ${collectiveCounts.tier4} tests (< ${minCollectiveT4} required)`);
      }
    }
  }

  const tier1Total = [...t1ByFeature.values()].reduce((a, b) => a + b, 0);
  const tier2Total = [...t2ByFeature.values()].reduce((a, b) => a + b, 0);

  return {
    ok: errors.length === 0,
    errors,
    counts: {
      features: featureSet.size,
      registeredCollectiveFeatures: registeredCollective,
      tier1: tier1Total,
      tier2: tier2Total,
      tier3: t3Count,
      tier4: t4Count,
      total: manifest.tests.length,
      tier1ByFeature: Object.fromEntries(t1ByFeature),
      tier2ByFeature: Object.fromEntries(t2ByFeature),
      byTrack: {
        placement: placementCounts,
        collective: collectiveCounts,
      },
    },
  };
}

export function verifyRegistryParity(manifest, registries, { track = "all" } = {}) {
  const errors = [];
  const registry = new Map();
  const list = Array.isArray(registries) ? registries.flat() : [];

  for (const item of list) {
    if (!item || !isNonEmptyString(item.id) || typeof item.run !== "function") {
      errors.push(`Invalid test registration entry: ${JSON.stringify(item)}`);
      continue;
    }
    if (registry.has(item.id)) {
      errors.push(`Duplicate test implementation id: ${item.id}`);
      continue;
    }
    registry.set(item.id, item);
  }

  const allManifestById = new Map();
  for (const meta of manifest.tests || []) {
    if (meta && isNonEmptyString(meta.id)) {
      allManifestById.set(meta.id, meta);
    }
  }

  const manifestTests =
    track === "all"
      ? manifest.tests || []
      : (manifest.tests || []).filter((m) => resolveEntryTrack(m) === track);

  const manifestIds = new Set();
  for (const meta of manifestTests) {
    manifestIds.add(meta.id);
    if (!registry.has(meta.id)) {
      errors.push(`Manifest test ${meta.id} has no implementation in tiers/*.test.mjs`);
    }
  }

  for (const id of registry.keys()) {
    if (track === "all") {
      if (!manifestIds.has(id)) {
        errors.push(`Implemented test ${id} is missing from matrix.manifest.json`);
      }
    } else {
      const meta = allManifestById.get(id);
      if (!meta) {
        errors.push(`Implemented test ${id} is missing from matrix.manifest.json`);
      } else if (resolveEntryTrack(meta) === track && !manifestIds.has(id)) {
        errors.push(`Implemented test ${id} is missing from filtered manifest track ${track}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    registry,
  };
}

export function parseSseFrames(rawText) {
  const normalized = String(rawText).replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const frames = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    let id = null;
    let event = "message";
    let hasField = false;
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":") || line === "") continue;
      const idx = line.indexOf(":");
      const field = idx >= 0 ? line.slice(0, idx) : line;
      let val = idx >= 0 ? line.slice(idx + 1) : "";
      if (val.startsWith(" ")) val = val.slice(1);
      if (field === "id") {
        id = val;
        hasField = true;
      } else if (field === "event") {
        event = val;
        hasField = true;
      } else if (field === "data") {
        dataLines.push(val);
        hasField = true;
      } else if (field === "retry") {
        hasField = true;
      }
    }
    if (!hasField && dataLines.length === 0) continue;
    const data = dataLines.join("\n");
    let json = null;
    if (data !== "[DONE]") {
      try {
        json = JSON.parse(data);
      } catch {
        json = null;
      }
    }
    frames.push({ id, event, data, json });
  }
  return frames;
}

export function createSseStreamParser() {
  let buffer = "";
  return {
    push(chunk) {
      buffer += String(chunk).replace(/\r\n/g, "\n");
      const frames = [];
      let sep;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (block.trim()) {
          frames.push(...parseSseFrames(block + "\n\n"));
        }
      }
      return frames;
    },
    flush() {
      if (!buffer.trim()) {
        buffer = "";
        return [];
      }
      const frames = parseSseFrames(buffer + "\n\n");
      buffer = "";
      return frames;
    },
  };
}

/**
 * Opaque-box validator for OrchestratorHardwareInfo and additive F6 fields.
 */
export function assertHardwareDtoShape(hardware, { requireF6Fields = false, minGpus = 0 } = {}) {
  assert.ok(isPlainObject(hardware), "hardware must be a plain object");
  assert.equal(typeof hardware.gpuCount, "number", "hardware.gpuCount must be numeric");
  assert.equal(typeof hardware.totalGpuVramMiB, "number", "hardware.totalGpuVramMiB must be numeric");
  assert.ok(Array.isArray(hardware.gpus), "hardware.gpus must be an array");
  assert.ok(hardware.gpus.length >= minGpus, `expected >= ${minGpus} GPUs, got ${hardware.gpus.length}`);

  for (const gpu of hardware.gpus) {
    assert.ok(isPlainObject(gpu), "hardware.gpus[i] must be an object");
    assert.equal(typeof gpu.index, "number", "gpu.index must be numeric");
    assert.ok(isNonEmptyString(gpu.name), "gpu.name must be non-empty string");
    assert.equal(typeof gpu.memoryUsedMiB, "number", "gpu.memoryUsedMiB must be numeric");
    assert.equal(typeof gpu.memoryTotalMiB, "number", "gpu.memoryTotalMiB must be numeric");
    if (requireF6Fields) {
      assert.equal(typeof gpu.utilizationPct, "number", "F6 gpu.utilizationPct must be numeric");
      assert.equal(typeof gpu.temperatureC, "number", "F6 gpu.temperatureC must be numeric");
      if (gpu.powerDrawW !== undefined) {
        assert.equal(typeof gpu.powerDrawW, "number", "F6 gpu.powerDrawW must be numeric when present");
      }
    }
  }

  if (requireF6Fields) {
    assert.equal(typeof hardware.telemetryAgeMs, "number", "F6 hardware.telemetryAgeMs must be numeric");
    assert.ok(hardware.telemetryAgeMs >= 0, "F6 hardware.telemetryAgeMs must be >= 0");
    assert.ok(Array.isArray(hardware.hosts) && hardware.hosts.length >= 1, "F6 hardware.hosts must be a non-empty array");
    for (const host of hardware.hosts) {
      assert.ok(isPlainObject(host), "hardware.hosts[i] must be an object");
      assert.ok(isNonEmptyString(host.hostId || host.id || host.hostname), "F6 host entry missing identifier");
      assert.ok(Array.isArray(host.gpus), "F6 host entry must include gpus[]");
    }
  }
}

/**
 * Opaque-box validator for OrchestratorDispatchRecord and additive F6 placement fields.
 */
export function assertDispatchDtoShape(dispatch, { requireF6Fields = false } = {}) {
  assert.ok(isPlainObject(dispatch), "dispatch must be a plain object");
  assert.ok(isNonEmptyString(dispatch.dispatchId), "dispatch.dispatchId must be non-empty");
  assert.equal(typeof dispatch.wave, "number", "dispatch.wave must be numeric");
  assert.ok(isNonEmptyString(dispatch.agentKey), "dispatch.agentKey must be non-empty");
  assert.ok(isNonEmptyString(dispatch.modelId), "dispatch.modelId must be non-empty");
  assert.ok(
    ["queued", "running", "completed", "failed", "timed_out", "cancelled"].includes(dispatch.status),
    `unexpected dispatch.status: ${String(dispatch.status)}`,
  );

  if (requireF6Fields) {
    assert.ok(isNonEmptyString(dispatch.hostId), `F6 dispatch ${dispatch.dispatchId} missing hostId`);
    assert.ok(Array.isArray(dispatch.gpuIds), `F6 dispatch ${dispatch.dispatchId} missing gpuIds[]`);
    for (const gid of dispatch.gpuIds) {
      assert.equal(typeof gid, "number", "F6 dispatch.gpuIds[] entries must be numbers");
    }
    assert.ok(
      isNonEmptyString(dispatch.placementReason),
      `F6 dispatch ${dispatch.dispatchId} missing non-empty placementReason`,
    );
  }
}

/**
 * Opaque-box validator for baseline OrchestratorRunView invariants.
 */
export function assertValidRunView(run, { expectTerminal = false } = {}) {
  assert.ok(isPlainObject(run), "run must be a plain object");
  assert.ok(isNonEmptyString(run.runId), "run.runId must be non-empty");
  assert.ok(isNonEmptyString(run.sessionId), "run.sessionId must be non-empty");
  assert.ok(isPlainObject(run.blueprint), "run.blueprint must be present");
  assert.ok(isPlainObject(run.blueprint.gpuSchedule), "run.blueprint.gpuSchedule must be present");
  assert.ok(Array.isArray(run.waves), "run.waves must be an array");
  assert.ok(Array.isArray(run.blackboard), "run.blackboard must be an array");
  if (expectTerminal) {
    assert.ok(
      ["completed", "partial", "failed", "cancelled", "interrupted"].includes(run.status),
      `expected terminal run status, got ${String(run.status)}`,
    );
  }
}

/**
 * F11 invariant: paid Lead calls and tokens must never increase relative to baseline.
 */
export function assertPaidLeadInvariance({
  baselineLeadCalls,
  upgradedLeadCalls,
  baselineLeadTokens,
  upgradedLeadTokens,
  label = "paid-lead-invariance",
}) {
  assert.equal(typeof baselineLeadCalls, "number", `${label}: baselineLeadCalls must be numeric`);
  assert.equal(typeof upgradedLeadCalls, "number", `${label}: upgradedLeadCalls must be numeric`);
  assert.ok(
    upgradedLeadCalls <= baselineLeadCalls,
    `${label}: paid Lead calls increased (${upgradedLeadCalls} > baseline ${baselineLeadCalls})`,
  );
  if (typeof baselineLeadTokens === "number" && typeof upgradedLeadTokens === "number") {
    assert.ok(
      upgradedLeadTokens <= baselineLeadTokens,
      `${label}: paid Lead tokens increased (${upgradedLeadTokens} > baseline ${baselineLeadTokens})`,
    );
  }
}

/**
 * F8/F11 invariant: placement decision overhead must remain negligible relative to model execution latency.
 */
export function assertNegligiblePlacementOverhead({
  placementOverheadMs,
  modelLatencyMs,
  maxRatio = 0.2,
  maxAbsMs = 150,
  label = "placement-overhead",
}) {
  assert.equal(typeof placementOverheadMs, "number", `${label}: placementOverheadMs must be numeric`);
  assert.ok(placementOverheadMs >= 0, `${label}: placementOverheadMs must be >= 0`);
  assert.ok(
    placementOverheadMs <= maxAbsMs,
    `${label}: placement overhead ${placementOverheadMs}ms exceeded absolute ceiling ${maxAbsMs}ms`,
  );
  if (typeof modelLatencyMs === "number" && modelLatencyMs > 0) {
    const allowed = Math.max(maxAbsMs, modelLatencyMs * maxRatio);
    assert.ok(
      placementOverheadMs <= allowed,
      `${label}: placement overhead ${placementOverheadMs}ms exceeded ${maxRatio * 100}% of model latency ${modelLatencyMs}ms`,
    );
  }
}

function extractMessagesText(messages) {
  if (typeof messages === "string") return messages;
  if (!Array.isArray(messages)) return "";
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (typeof m.content === "string") {
      out.push(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === "object" && typeof part.text === "string") {
          out.push(part.text);
        }
      }
    }
  }
  return out.join("\n");
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * F4/F12 opaque-box assertion: verifies Wave-1 executor wire requests are blinded
 * and contain neither sibling Wave-1 response markers nor cross-agent Blackboard headers.
 */
export function assertWave1Blinded(
  recordedRequests,
  forbiddenSiblingTokens = [],
  {
    minRequests = 1,
    checkStructuralMarkers = true,
    caseSensitive = false,
    excludePlanRequests = false,
    label = "wave1-blinded",
  } = {},
) {
  assert.ok(Array.isArray(recordedRequests), `${label}: recordedRequests must be an array`);
  const reqs = excludePlanRequests ? recordedRequests.filter((r) => !r?.isPlanRequest) : recordedRequests;
  assert.ok(
    reqs.length >= minRequests,
    `${label}: expected >= ${minRequests} Wave-1 request(s), got ${reqs.length}`,
  );

  const tokens = (Array.isArray(forbiddenSiblingTokens) ? forbiddenSiblingTokens : [forbiddenSiblingTokens]).filter(
    isNonEmptyString,
  );

  for (let i = 0; i < reqs.length; i += 1) {
    const req = reqs[i];
    const text =
      typeof req === "string"
        ? req
        : extractMessagesText(req?.body?.messages ?? req?.messages) || req?.promptText || req?.prompt || req?.text || "";
    assert.ok(isNonEmptyString(text), `${label}: request[${i}] has empty prompt text`);

    const haystack = caseSensitive ? text : text.toLowerCase();
    for (const tok of tokens) {
      const needle = caseSensitive ? tok : tok.toLowerCase();
      assert.equal(
        haystack.includes(needle),
        false,
        `${label}: request[${i}] (model=${req?.model || "unknown"}) leaked forbidden sibling token ${JSON.stringify(tok)}`,
      );
    }

    if (checkStructuralMarkers) {
      assert.equal(
        /^##\s+REFERENCED BLACKBOARD ARTIFACTS\b/im.test(text) ||
          /^##\s+BLINDED ADVERSARIAL VERIFICATION TARGET\b/im.test(text) ||
          /^###\s+(?:Artifact\s+)?A\d+(?:\s*\([^)]*\))?\s*[·:\-—]/im.test(text) ||
          /^###\s+Artifact\s+A\d+\b/im.test(text),
        false,
        `${label}: request[${i}] contains cross-agent Blackboard reference marker in Wave 1`,
      );
    }
  }

  return { checkedRequests: reqs.length };
}

/**
 * F4/F12 opaque-box assertion: verifies extracted structured claims/findings (and optional uncertainties)
 * are populated on an artifact even for headerless specialist outputs.
 */
export function assertStructuredClaimsPresent(
  artifact,
  minItems = 1,
  {
    requireClaimsField = false,
    requireUncertaintiesField = false,
    minUncertainties = 0,
    label = "structured-claims",
  } = {},
) {
  assert.ok(isPlainObject(artifact), `${label}: artifact must be a plain object`);
  assert.ok(Number.isInteger(minItems) && minItems >= 1, `${label}: minItems must be a positive integer`);

  if (artifact.keyFindings !== undefined) {
    assert.ok(Array.isArray(artifact.keyFindings), `${label}: artifact.keyFindings must be an array`);
  }
  if (requireClaimsField || artifact.claims !== undefined) {
    assert.ok(Array.isArray(artifact.claims), `${label}: artifact.claims must be an array`);
  }
  assert.ok(
    Array.isArray(artifact.claims) || Array.isArray(artifact.keyFindings),
    `${label}: artifact must expose claims[] or keyFindings[]`,
  );
  if (requireUncertaintiesField || minUncertainties > 0 || artifact.uncertainties !== undefined) {
    assert.ok(Array.isArray(artifact.uncertainties), `${label}: artifact.uncertainties must be an array`);
  }

  const claims = (Array.isArray(artifact.claims) ? artifact.claims : [])
    .filter(isNonEmptyString)
    .map((s) => s.trim());
  const keyFindings = (Array.isArray(artifact.keyFindings) ? artifact.keyFindings : [])
    .filter(isNonEmptyString)
    .map((s) => s.trim());
  const uncertainties = (Array.isArray(artifact.uncertainties) ? artifact.uncertainties : [])
    .filter(isNonEmptyString)
    .map((s) => s.trim());

  const uniqueClaims = new Set([...claims, ...keyFindings]);
  if (requireClaimsField) {
    assert.ok(
      claims.length >= minItems,
      `${label}: expected >= ${minItems} claims on ${artifact.artifactId || "artifact"}, got ${claims.length}`,
    );
  } else {
    assert.ok(
      uniqueClaims.size >= minItems,
      `${label}: expected >= ${minItems} structured claims/keyFindings on ${artifact.artifactId || "artifact"}, got ${uniqueClaims.size}`,
    );
  }
  assert.ok(
    uncertainties.length >= minUncertainties,
    `${label}: expected >= ${minUncertainties} uncertainties on ${artifact.artifactId || "artifact"}, got ${uncertainties.length}`,
  );

  return {
    claimsCount: claims.length,
    keyFindingsCount: keyFindings.length,
    uniqueClaimCount: uniqueClaims.size,
    uncertaintiesCount: uncertainties.length,
  };
}

/**
 * F5/F13 opaque-box assertion: verifies unshared/privately-held clues survive into
 * planning prompts, synthesis prompts, or final synthesis text without middle-drop loss.
 */
export function assertUnsharedEvidencePreserved(
  text,
  clues,
  { minMatched = null, caseSensitive = false, normalizeWhitespace = true, label = "unshared-evidence" } = {},
) {
  const raw = Array.isArray(text) ? text.filter((v) => typeof v === "string").join("\n") : text;
  assert.ok(isNonEmptyString(raw), `${label}: text must be a non-empty string`);
  assert.ok(Array.isArray(clues) && clues.length > 0, `${label}: clues must be a non-empty array`);

  const normRaw = normalizeWhitespace ? String(raw).replace(/\s+/g, " ").trim() : String(raw);
  const prep = (s) => {
    const norm = normalizeWhitespace ? String(s).replace(/\s+/g, " ").trim() : String(s);
    return caseSensitive ? norm : norm.toLowerCase();
  };
  const haystack = caseSensitive ? normRaw : normRaw.toLowerCase();

  const matchesToken = (tok) => haystack.includes(prep(tok));
  const testPattern = (re) => {
    if (re.global || re.sticky) re.lastIndex = 0;
    if (re.test(raw)) return true;
    if (normalizeWhitespace) {
      if (re.global || re.sticky) re.lastIndex = 0;
      if (re.test(normRaw)) return true;
    }
    return false;
  };
  const matched = [];
  const missing = [];

  for (let i = 0; i < clues.length; i += 1) {
    const clue = clues[i];
    let clueId = `clue[${i}]`;
    let hit = false;

    if (typeof clue === "string") {
      clueId = clue;
      hit = matchesToken(clue);
    } else if (clue instanceof RegExp) {
      clueId = String(clue);
      hit = testPattern(clue);
    } else if (isPlainObject(clue)) {
      clueId = clue.id || clue.token || (clue.pattern ? String(clue.pattern) : clueId);
      if (clue.pattern instanceof RegExp) {
        hit = testPattern(clue.pattern);
      } else if (isNonEmptyString(clue.token)) {
        hit = matchesToken(clue.token);
      } else if (Array.isArray(clue.allOf) && clue.allOf.length > 0) {
        hit = clue.allOf.every((t) => matchesToken(t));
      } else if (Array.isArray(clue.anyOf) && clue.anyOf.length > 0) {
        hit = clue.anyOf.some((t) => matchesToken(t));
      }
    }

    if (hit) matched.push(clueId);
    else missing.push(clueId);
  }

  const required = minMatched === null ? clues.length : minMatched;
  assert.ok(
    matched.length >= required,
    `${label}: preserved ${matched.length}/${clues.length} clues (required >= ${required}); missing: ${missing.join(", ")}`,
  );

  return {
    total: clues.length,
    matchedCount: matched.length,
    matched,
    missing,
  };
}

/**
 * F7/F15 opaque-box assertion: verifies final synthesis is integrated by problem space
 * rather than concatenating Blackboard artifacts or dumping per-agent report sections.
 */
export function assertAntiFragmentationSynthesis(
  synthesis,
  agentCallsigns = [],
  { minLength = 80, minProblemHeadings = 1, label = "anti-fragmentation-synthesis" } = {},
) {
  assert.ok(isNonEmptyString(synthesis), `${label}: synthesis must be a non-empty string`);
  const trimmed = synthesis.trim();
  assert.ok(
    trimmed.length >= minLength,
    `${label}: synthesis length ${trimmed.length} < minimum ${minLength}`,
  );
  assert.equal(
    /^>\s*\*Synthesized directly from completed team Blackboard artifacts/im.test(trimmed),
    false,
    `${label}: synthesis fell back to raw Blackboard concatenation banner`,
  );

  const withoutCode = trimmed.replace(/```[\s\S]*?```/g, "");
  const bodyWithoutMeta = withoutCode.replace(
    /^#{1,4}\s+(?:Ensemble Synergy Summary|Visual Deliverables|Verification\s*&\s*Provenance)\b[^\n]*(?:\r?\n(?!#{1,6}\s)[^\n]*)*/gim,
    "",
  );

  const exemptHeadingRe =
    /^(?:Ensemble Synergy Summary|Visual Deliverables|Verification\s*&\s*Provenance|Final Synthesis|Summary for:\s*.+)$/i;
  const escapedCallsigns = (Array.isArray(agentCallsigns) ? agentCallsigns : [])
    .filter(isNonEmptyString)
    .map((cs) => escapeRegExp(cs.trim()));

  const isAgentDumpHeading = (h) => {
    if (/^(?:Artifact\s+)?A\d+\s*[·:\-—]/i.test(h) || /^Artifact\s+A\d+\b/i.test(h)) return true;
    if (/^(?:Agent|Executor|Model|Specialist|Worker|Participant)\s+(?:\d+|[A-Z]\b|\[?exec_\d+\]?)/i.test(h)) {
      return true;
    }
    if (
      /^(?:Report|Output|Summary|Findings|Contribution|Analysis)\s+(?:from|by)\s+(?:Agent|Executor|Model|A\d+|\[?exec_\d+\]?)/i.test(
        h,
      )
    ) {
      return true;
    }
    if (/^\[exec_\d+\]/i.test(h)) return true;
    for (const cs of escapedCallsigns) {
      const csRe = new RegExp(
        `^(?:${cs}(?:\\b|\\s*$|[·:\\-—(])|(?:Report|Findings|Output|Analysis|Perspective|Response)\\s+(?:from|by|of)\\s+${cs}\\b|${cs}'s\\s+(?:Report|Findings|Output|Analysis)\\b)`,
        "i",
      );
      if (csRe.test(h)) return true;
    }
    return false;
  };

  const problemHeadings = [];
  const agentDumpHeadings = [];
  const headingMatches = bodyWithoutMeta.matchAll(/^#{1,6}\s+(.+)$/gm);
  for (const m of headingMatches) {
    const h = m[1].trim();
    if (!h) continue;
    assert.equal(
      /^(?:Artifact\s+)?A\d+\s*·/i.test(h),
      false,
      `${label}: synthesis uses raw Blackboard artifact-dump heading "${h}"`,
    );
    if (exemptHeadingRe.test(h)) continue;
    if (isAgentDumpHeading(h)) agentDumpHeadings.push(h);
    else problemHeadings.push(h);
  }

  assert.equal(
    agentDumpHeadings.length >= 2 && (problemHeadings.length === 0 || agentDumpHeadings.length >= problemHeadings.length),
    false,
    `${label}: synthesis is fragmented into per-agent dump sections (${agentDumpHeadings.join(", ")})`,
  );

  const agentPrefixes = ["Agent\\s+\\d+", "A\\d+", ...escapedCallsigns].join("|");
  const blockRe = new RegExp(
    `^(?:[-*]\\s*)?(?:\\*\\*)?(?:${agentPrefixes})(?:\\*\\*)?\\s*[:\\-—](?:\\*\\*)?`,
    "gim",
  );
  const labeledBlocks = bodyWithoutMeta.match(blockRe) || [];
  assert.equal(
    labeledBlocks.length >= 2 && problemHeadings.length === 0,
    false,
    `${label}: synthesis consists of per-agent labeled blocks without problem-space headings`,
  );

  assert.ok(
    problemHeadings.length >= minProblemHeadings,
    `${label}: expected >= ${minProblemHeadings} problem-space heading(s), got ${problemHeadings.length}`,
  );

  return {
    length: trimmed.length,
    problemHeadings,
    agentDumpHeadings,
  };
}

/**
 * F12/F19 opaque-box assertion: verifies 3-axis budget accounting on OrchestratorRunView:
 * (1) token ledger + usage, (2) cloud & total call accounting, (3) wall-clock & dispatch latency.
 */
export function assertBudgetLedgerThreeAxis(
  runView,
  {
    requirePositiveTokens = true,
    requirePositiveLatency = true,
    expectCloudCalls = null,
    maxTotalTokens = null,
    maxCloudCalls = null,
    maxWallClockMs = null,
    label = "budget-ledger-3axis",
  } = {},
) {
  assert.ok(isPlainObject(runView), `${label}: runView must be a plain object`);

  // Axis 1: Tokens & USD budget ledger
  assert.ok(isPlainObject(runView.budgetLedger), `${label}: runView.budgetLedger must be present`);
  assert.ok(isPlainObject(runView.usage), `${label}: runView.usage must be present`);
  const ledger = runView.budgetLedger;
  const usage = runView.usage;
  for (const key of ["totalTokens", "inputTokens", "outputTokens", "cachedInputTokens", "estimatedCostUsd"]) {
    assert.ok(
      typeof ledger[key] === "number" && Number.isFinite(ledger[key]) && ledger[key] >= 0,
      `${label}: budgetLedger.${key} must be a non-negative finite number`,
    );
  }
  assert.equal(typeof ledger.exceeded, "boolean", `${label}: budgetLedger.exceeded must be boolean`);
  for (const key of ["totalTokens", "inputTokens", "outputTokens"]) {
    assert.ok(
      typeof usage[key] === "number" && Number.isFinite(usage[key]) && usage[key] >= 0,
      `${label}: usage.${key} must be a non-negative finite number`,
    );
  }
  if (requirePositiveTokens) {
    assert.ok(ledger.totalTokens > 0, `${label}: budgetLedger.totalTokens must be > 0`);
    assert.ok(usage.totalTokens > 0, `${label}: usage.totalTokens must be > 0`);
  }
  if (maxTotalTokens !== null) {
    assert.ok(
      ledger.totalTokens <= maxTotalTokens,
      `${label}: budgetLedger.totalTokens ${ledger.totalTokens} exceeded maxTotalTokens ${maxTotalTokens}`,
    );
  }

  // Axis 2: Cloud & total call accounting
  assert.ok(Array.isArray(runView.waves) && runView.waves.length >= 1, `${label}: runView.waves must be non-empty`);
  const dispatches = [];
  for (const wave of runView.waves) {
    assert.ok(isPlainObject(wave) && Array.isArray(wave.dispatches), `${label}: wave must contain dispatches[]`);
    dispatches.push(...wave.dispatches);
  }

  const execByKey = new Map();
  if (Array.isArray(runView.blueprint?.executors)) {
    for (const ex of runView.blueprint.executors) {
      if (ex && isNonEmptyString(ex.agentKey)) execByKey.set(ex.agentKey, ex);
    }
  }

  let cloudCalls = 0;
  for (const d of dispatches) {
    const bpExec = execByKey.get(d.agentKey);
    if (bpExec?.locality === "cloud" || d.locality === "cloud") {
      cloudCalls += 1;
    }
  }

  let coordCalls = 0;
  const cb = runView.resilience?.costBreakdown;
  if (cb !== undefined && cb !== null) {
    assert.ok(isPlainObject(cb), `${label}: resilience.costBreakdown must be a plain object`);
    for (const key of ["coordinationCalls", "primaryCalls", "verificationCalls", "repairCalls"]) {
      assert.ok(
        typeof cb[key] === "number" && Number.isFinite(cb[key]) && cb[key] >= 0,
        `${label}: costBreakdown.${key} must be a non-negative finite number`,
      );
    }
    coordCalls = cb.coordinationCalls;
  }
  if (runView.blueprint?.orchestrator?.locality === "cloud") {
    cloudCalls += coordCalls;
  }
  const totalCalls = dispatches.length + coordCalls;

  if (expectCloudCalls === true) {
    assert.ok(cloudCalls > 0, `${label}: expected > 0 cloud calls`);
    const orchFamily = runView.blueprint?.orchestrator?.family;
    if (runView.blueprint?.orchestrator?.locality === "cloud" && orchFamily && !["medgemma", "cellgemma", "visual"].includes(orchFamily)) {
      assert.ok(ledger.estimatedCostUsd > 0, `${label}: expected estimatedCostUsd > 0 for paid cloud orchestrator`);
    }
  } else if (expectCloudCalls === false) {
    assert.equal(cloudCalls, 0, `${label}: expected 0 cloud calls, got ${cloudCalls}`);
  }
  if (maxCloudCalls !== null) {
    assert.ok(cloudCalls <= maxCloudCalls, `${label}: cloudCalls ${cloudCalls} exceeded maxCloudCalls ${maxCloudCalls}`);
  }

  // Axis 3: Wall-clock & dispatch latency
  assert.ok(isNonEmptyString(runView.startedAt), `${label}: runView.startedAt must be non-empty ISO string`);
  assert.ok(isNonEmptyString(runView.endedAt), `${label}: runView.endedAt must be non-empty ISO string`);
  const startedMs = Date.parse(runView.startedAt);
  const endedMs = Date.parse(runView.endedAt);
  assert.ok(Number.isFinite(startedMs) && Number.isFinite(endedMs), `${label}: startedAt/endedAt must be valid timestamps`);
  const wallClockMs = endedMs - startedMs;
  assert.ok(wallClockMs >= 0, `${label}: wallClockMs must be >= 0 (got ${wallClockMs})`);

  if (requirePositiveLatency) {
    for (const d of dispatches) {
      if (d.status === "completed") {
        assert.ok(
          typeof d.durationMs === "number" && Number.isFinite(d.durationMs) && d.durationMs >= 0,
          `${label}: completed dispatch ${d.dispatchId || d.agentKey} missing non-negative durationMs`,
        );
      }
    }
  }
  if (maxWallClockMs !== null) {
    assert.ok(wallClockMs <= maxWallClockMs, `${label}: wallClockMs ${wallClockMs} exceeded maxWallClockMs ${maxWallClockMs}`);
  }

  return {
    totalTokens: ledger.totalTokens,
    estimatedCostUsd: ledger.estimatedCostUsd,
    cloudCalls,
    totalCalls,
    wallClockMs,
  };
}

/**
 * F10/F18 opaque-box assertion: verifies /api/companion/fleet returns a bounded,
 * schema-valid FleetSnapshot without stalling on tailnet peers.
 */
export function assertFleetSnapshotBounded(fleetResult, maxDurationMsOrOpts = 2_000, options = {}) {
  let maxDurationMs = 2_000;
  let resolvedOpts = isPlainObject(options) ? options : {};
  if (isPlainObject(maxDurationMsOrOpts)) {
    resolvedOpts = maxDurationMsOrOpts;
    maxDurationMs = resolvedOpts.maxDurationMs ?? resolvedOpts.maxLatencyMs ?? 2_000;
  } else if (typeof maxDurationMsOrOpts === "number") {
    maxDurationMs = maxDurationMsOrOpts;
  } else if (resolvedOpts.maxLatencyMs !== undefined || resolvedOpts.maxDurationMs !== undefined) {
    maxDurationMs = resolvedOpts.maxDurationMs ?? resolvedOpts.maxLatencyMs ?? 2_000;
  }

  const { elapsedMs, minGpus = 0, requireOk = true, label = "fleet-snapshot" } = resolvedOpts;

  const measuredMs = fleetResult?.elapsedMs ?? fleetResult?.durationMs ?? elapsedMs;
  if (measuredMs !== undefined) {
    assert.ok(
      typeof measuredMs === "number" && Number.isFinite(measuredMs) && measuredMs >= 0,
      `${label}: elapsedMs must be a non-negative finite number`,
    );
    assert.ok(
      measuredMs <= maxDurationMs,
      `${label}: fleet response latency ${measuredMs}ms exceeded bound ${maxDurationMs}ms`,
    );
  }

  const snap = fleetResult?.snapshot ?? fleetResult?.fleet ?? fleetResult;
  assert.ok(isPlainObject(snap), `${label}: FleetSnapshot must be a plain object`);
  assert.equal(typeof snap.ok, "boolean", `${label}: snap.ok must be boolean`);
  if (requireOk) {
    assert.equal(snap.ok, true, `${label}: expected snap.ok === true (error=${snap.error || "none"})`);
  }
  assert.equal(typeof snap.tailscaleConnected, "boolean", `${label}: snap.tailscaleConnected must be boolean`);
  assert.ok(
    typeof snap.updatedAt === "number" && Number.isFinite(snap.updatedAt) && snap.updatedAt > 0,
    `${label}: snap.updatedAt must be a positive timestamp`,
  );
  if (snap.telemetryAgeMs !== undefined) {
    assert.ok(
      typeof snap.telemetryAgeMs === "number" && Number.isFinite(snap.telemetryAgeMs) && snap.telemetryAgeMs >= 0,
      `${label}: snap.telemetryAgeMs must be non-negative when present`,
    );
  }

  assert.ok(isPlainObject(snap.localHardware), `${label}: snap.localHardware must be a plain object`);
  const lh = snap.localHardware;
  assert.ok(isNonEmptyString(lh.hostname), `${label}: localHardware.hostname must be non-empty`);
  assert.ok(isNonEmptyString(lh.platform), `${label}: localHardware.platform must be non-empty`);
  assert.ok(isNonEmptyString(lh.arch), `${label}: localHardware.arch must be non-empty`);
  assert.ok(typeof lh.cpuCount === "number" && lh.cpuCount >= 1, `${label}: localHardware.cpuCount must be >= 1`);
  assert.ok(
    typeof lh.totalMemoryMiB === "number" && lh.totalMemoryMiB >= 0,
    `${label}: localHardware.totalMemoryMiB must be >= 0`,
  );
  assert.ok(
    typeof lh.freeMemoryMiB === "number" && lh.freeMemoryMiB >= 0,
    `${label}: localHardware.freeMemoryMiB must be >= 0`,
  );
  assert.ok(Array.isArray(lh.gpus), `${label}: localHardware.gpus must be an array`);
  assert.ok(lh.gpus.length >= minGpus, `${label}: expected >= ${minGpus} local GPUs, got ${lh.gpus.length}`);
  for (const gpu of lh.gpus) {
    assert.ok(isPlainObject(gpu), `${label}: gpu entry must be a plain object`);
    assert.equal(typeof gpu.index, "number", `${label}: gpu.index must be numeric`);
    assert.ok(isNonEmptyString(gpu.name), `${label}: gpu.name must be non-empty`);
    assert.equal(typeof gpu.memoryUsedMiB, "number", `${label}: gpu.memoryUsedMiB must be numeric`);
    assert.equal(typeof gpu.memoryTotalMiB, "number", `${label}: gpu.memoryTotalMiB must be numeric`);
    assert.equal(typeof gpu.utilizationPct, "number", `${label}: gpu.utilizationPct must be numeric`);
    assert.equal(typeof gpu.temperatureC, "number", `${label}: gpu.temperatureC must be numeric`);
    if (gpu.powerDrawW !== undefined) {
      assert.equal(typeof gpu.powerDrawW, "number", `${label}: gpu.powerDrawW must be numeric`);
    }
  }

  assert.ok(Array.isArray(snap.machines), `${label}: snap.machines must be an array`);
  for (const m of snap.machines) {
    assert.ok(isPlainObject(m), `${label}: machine entry must be a plain object`);
    assert.ok(isNonEmptyString(m.id), `${label}: machine.id must be non-empty`);
    assert.ok(isNonEmptyString(m.hostname), `${label}: machine.hostname must be non-empty`);
    assert.equal(typeof m.online, "boolean", `${label}: machine.online must be boolean`);
    assert.equal(typeof m.isSelf, "boolean", `${label}: machine.isSelf must be boolean`);
    assert.ok(Array.isArray(m.modelServers), `${label}: machine.modelServers must be an array`);
    if (m.hardware !== undefined) {
      assert.ok(Array.isArray(m.hardware.gpus), `${label}: machine.hardware.gpus must be an array`);
    }
    if (m.telemetryAgeMs !== undefined) {
      assert.ok(
        typeof m.telemetryAgeMs === "number" && Number.isFinite(m.telemetryAgeMs) && m.telemetryAgeMs >= 0,
        `${label}: machine.telemetryAgeMs must be non-negative`,
      );
    }
  }

  return {
    elapsedMs: measuredMs ?? null,
    gpus: lh.gpus.length,
    machines: snap.machines.length,
    updatedAt: snap.updatedAt,
  };
}
