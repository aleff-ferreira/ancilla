export const EXPECTED_FEATURES = [
  "F01", "F02", "F03", "F04", "F05", "F06", "F07", "F08", "F09", "F10",
  "F11", "F12", "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20",
];

export const VALID_ENTRY_MODES = ["mock", "live", "ui", "hybrid"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateManifestCompleteness(manifest) {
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
    featureSet.add(f);
  }

  for (const expected of EXPECTED_FEATURES) {
    if (!featureSet.has(expected)) {
      errors.push(`manifest.features missing required feature ${expected}`);
    }
  }
  if (featureSet.size !== EXPECTED_FEATURES.length) {
    errors.push(`expected ${EXPECTED_FEATURES.length} unique features, got ${featureSet.size}`);
  }

  const thresholds = isPlainObject(manifest.thresholds) ? manifest.thresholds : {};
  const minT1PerFeature = Number.isInteger(thresholds.tier1PerFeature) ? thresholds.tier1PerFeature : 5;
  const minT2PerFeature = Number.isInteger(thresholds.tier2PerFeature) ? thresholds.tier2PerFeature : 5;
  const minT3 = Number.isInteger(thresholds.tier3Min) ? thresholds.tier3Min : 20;
  const minT4 = Number.isInteger(thresholds.tier4Min) ? thresholds.tier4Min : 5;

  const seenIds = new Set();
  const t1ByFeature = new Map(EXPECTED_FEATURES.map((f) => [f, 0]));
  const t2ByFeature = new Map(EXPECTED_FEATURES.map((f) => [f, 0]));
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
    } else if (entry.tier === 2) {
      if (!featureSet.has(entry.feature)) {
        errors.push(`test ${entry.id} references unknown primary feature ${String(entry.feature)}`);
      } else {
        t2ByFeature.set(entry.feature, (t2ByFeature.get(entry.feature) || 0) + 1);
      }
    } else if (entry.tier === 3) {
      if (!isNonEmptyString(entry.feature) || !featureSet.has(entry.feature)) {
        errors.push(`test ${entry.id} references unknown primary feature ${String(entry.feature)}`);
      }
      if (!Array.isArray(entry.features) || entry.features.length < 2) {
        errors.push(`Tier 3 test ${entry.id} must span at least 2 features`);
      }
      t3Count += 1;
    } else if (entry.tier === 4) {
      if (!isNonEmptyString(entry.feature) || !featureSet.has(entry.feature)) {
        errors.push(`test ${entry.id} references unknown primary feature ${String(entry.feature)}`);
      }
      if (!Array.isArray(entry.features) || entry.features.length < 2) {
        errors.push(`Tier 4 test ${entry.id} must span at least 2 features`);
      }
      t4Count += 1;
    } else {
      errors.push(`test ${entry.id} has invalid tier ${String(entry.tier)}`);
    }
  }

  for (const f of EXPECTED_FEATURES) {
    const c1 = t1ByFeature.get(f) || 0;
    const c2 = t2ByFeature.get(f) || 0;
    if (c1 < Math.max(5, minT1PerFeature)) {
      errors.push(`feature ${f} has ${c1} Tier 1 tests (< ${Math.max(5, minT1PerFeature)} required)`);
    }
    if (c2 < Math.max(5, minT2PerFeature)) {
      errors.push(`feature ${f} has ${c2} Tier 2 tests (< ${Math.max(5, minT2PerFeature)} required)`);
    }
  }

  if (t3Count < Math.max(20, minT3)) {
    errors.push(`Tier 3 has ${t3Count} tests (< ${Math.max(20, minT3)} required)`);
  }
  if (t4Count < Math.max(5, minT4)) {
    errors.push(`Tier 4 has ${t4Count} tests (< ${Math.max(5, minT4)} required)`);
  }

  const tier1Total = [...t1ByFeature.values()].reduce((a, b) => a + b, 0);
  const tier2Total = [...t2ByFeature.values()].reduce((a, b) => a + b, 0);

  return {
    ok: errors.length === 0,
    errors,
    counts: {
      features: featureSet.size,
      tier1: tier1Total,
      tier2: tier2Total,
      tier3: t3Count,
      tier4: t4Count,
      total: manifest.tests.length,
      tier1ByFeature: Object.fromEntries(t1ByFeature),
      tier2ByFeature: Object.fromEntries(t2ByFeature),
    },
  };
}

export function verifyRegistryParity(manifest, registries) {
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

  const manifestIds = new Set();
  for (const meta of manifest.tests || []) {
    manifestIds.add(meta.id);
    if (!registry.has(meta.id)) {
      errors.push(`Manifest test ${meta.id} has no implementation in tiers/*.test.mjs`);
    }
  }

  for (const id of registry.keys()) {
    if (!manifestIds.has(id)) {
      errors.push(`Implemented test ${id} is missing from matrix.manifest.json`);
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

export function extractUsageFromEvents(events) {
  let inputTokens = null;
  let outputTokens = null;
  let cachedTokens = null;
  let reasoningTokens = null;
  let contextTokens = null;
  let contextWindowTokens = null;

  for (const ev of events || []) {
    const payload = ev?.json ?? ev;
    if (!isPlainObject(payload)) continue;
    const method = payload.method;
    const params = isPlainObject(payload.params) ? payload.params : payload;

    if (method === "session/tokenUsage" || isPlainObject(params.tokenUsage) || isPlainObject(params.usage)) {
      const u = isPlainObject(params.tokenUsage)
        ? params.tokenUsage
        : isPlainObject(params.usage)
          ? params.usage
          : params;
      if (typeof u.inputTokens === "number") inputTokens = u.inputTokens;
      else if (typeof u.prompt_tokens === "number") inputTokens = u.prompt_tokens;
      else if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;

      if (typeof u.outputTokens === "number") outputTokens = u.outputTokens;
      else if (typeof u.completion_tokens === "number") outputTokens = u.completion_tokens;
      else if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;

      if (typeof u.cachedTokens === "number") cachedTokens = u.cachedTokens;
      else if (typeof u.prompt_tokens_details?.cached_tokens === "number") {
        cachedTokens = u.prompt_tokens_details.cached_tokens;
      } else if (typeof u.cache_read_input_tokens === "number") {
        cachedTokens = u.cache_read_input_tokens;
      }

      if (typeof u.reasoningTokens === "number") reasoningTokens = u.reasoningTokens;
      else if (typeof u.completion_tokens_details?.reasoning_tokens === "number") {
        reasoningTokens = u.completion_tokens_details.reasoning_tokens;
      }
    }

    if (method === "session/contextUsage" || typeof params.contextTokens === "number" || typeof params.usedTokens === "number") {
      if (typeof params.contextTokens === "number") contextTokens = params.contextTokens;
      else if (typeof params.usedTokens === "number") contextTokens = params.usedTokens;
      if (typeof params.contextWindowTokens === "number") contextWindowTokens = params.contextWindowTokens;
      else if (typeof params.contextLimit === "number") contextWindowTokens = params.contextLimit;
    }

    if (method === "session/started" && isPlainObject(params.session)) {
      if (typeof params.session.contextWindowTokens === "number") {
        contextWindowTokens = params.session.contextWindowTokens;
      }
    }
  }

  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    reasoningTokens,
    contextTokens,
    contextWindowTokens,
  };
}

export function validateCompactResult(body, { strictPatchedContract = true } = {}) {
  const errors = [];
  if (!isPlainObject(body) || !isPlainObject(body.result)) {
    return { ok: false, errors: ["compact response must contain a result object"] };
  }
  const r = body.result;
  if (typeof r.ok !== "boolean") errors.push("result.ok must be a boolean");
  if (!["compacted", "noop", "failed"].includes(r.outcome)) {
    errors.push(`result.outcome must be compacted|noop|failed, got ${String(r.outcome)}`);
  }
  if (strictPatchedContract) {
    if (!["compacted", "noop", "failed"].includes(r.status)) {
      errors.push(`result.status must be compacted|noop|failed, got ${String(r.status)}`);
    } else if (r.status !== r.outcome) {
      errors.push(`result.status (${r.status}) must match result.outcome (${r.outcome})`);
    }
    if (r.reason !== null && typeof r.reason !== "string") {
      errors.push("result.reason must be string or null");
    }
  }
  if (typeof r.tokensBefore !== "number" || !Number.isFinite(r.tokensBefore) || r.tokensBefore < 0) {
    errors.push("result.tokensBefore must be a non-negative number");
  }
  if (typeof r.tokensAfter !== "number" || !Number.isFinite(r.tokensAfter) || r.tokensAfter < 0) {
    errors.push("result.tokensAfter must be a non-negative number");
  }
  if (r.outcome === "compacted" && typeof r.tokensBefore === "number" && typeof r.tokensAfter === "number") {
    if (!(r.tokensAfter < r.tokensBefore)) {
      errors.push(`compacted outcome violated monotonic shrinkage: tokensAfter (${r.tokensAfter}) >= tokensBefore (${r.tokensBefore})`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateModelCatalogEntry(entry) {
  const errors = [];
  if (!isPlainObject(entry)) return { ok: false, errors: ["model entry must be an object"] };
  const id = entry.modelId ?? entry.id;
  if (!isNonEmptyString(id)) errors.push("model entry missing id/modelId");
  const ctx = entry.contextWindowTokens ?? entry.contextLimit;
  if (ctx !== undefined && ctx !== null && (typeof ctx !== "number" || !Number.isFinite(ctx) || ctx <= 0)) {
    errors.push(`model ${String(id)} has invalid context window ${String(ctx)}`);
  }
  if (entry.supportedReasoningEfforts !== undefined && !Array.isArray(entry.supportedReasoningEfforts)) {
    errors.push(`model ${String(id)} supportedReasoningEfforts must be an array`);
  }
  return { ok: errors.length === 0, errors };
}

export function assertZeroSessionLeak(beforeSessions, afterSessions, createdSessionIds = []) {
  const beforeIds = new Set((beforeSessions || []).map((s) => s.sessionId ?? s.id));
  const afterIds = new Set((afterSessions || []).map((s) => s.sessionId ?? s.id));
  const leaked = [];
  for (const id of createdSessionIds) {
    if (afterIds.has(id)) leaked.push(id);
  }
  const extra = [...afterIds].filter((id) => !beforeIds.has(id));
  if (leaked.length > 0 || extra.length > 0 || beforeIds.size !== afterIds.size) {
    throw new Error(
      `Session leak detected: before=${beforeIds.size}, after=${afterIds.size}, leakedCreated=[${leaked.join(",")}], extra=[${extra.join(",")}]`,
    );
  }
}
