import assert from "node:assert/strict";

export const EXPECTED_FEATURES = [
  "F01", "F02", "F03", "F04", "F05",
  "F06", "F07", "F08", "F09", "F10",
];

export const VALID_ENTRY_MODES = ["mock", "live", "gui", "hybrid"];

export const CANONICAL_MACHINE_CAPABILITIES = [
  "observe",
  "ax_query",
  "click",
  "type_text",
  "list_windows",
  "clipboard_read",
  "clipboard_write",
  "process_list",
  "process_inspect",
  "process_signal",
  "wait_for",
  "batch",
  "terminal_exec",
  "fs_ops",
];

const CAPABILITY_MATCHERS = {
  observe: [
    /^(?:machine_)?(?:observe|screenshot|screen_observe|capture_screen)$/i,
    /^machine_screen$/i,
  ],
  ax_query: [
    /^(?:machine_)?(?:ax_query|query_ax|ax_tree|accessibility(?:_query)?)$/i,
    /^machine_ax$/i,
  ],
  click: [
    /^(?:machine_)?(?:click|mouse_click|pointer_click|gui_click)$/i,
    /^(?:machine_)?(?:mouse|pointer)$/i,
  ],
  type_text: [
    /^(?:machine_)?(?:type_text|type|keyboard_type|key_type)$/i,
    /^(?:machine_)?keyboard$/i,
  ],
  list_windows: [
    /^(?:machine_)?(?:list_windows|windows_list|window_list)$/i,
    /^(?:machine_)?window(?:s)?$/i,
  ],
  clipboard_read: [
    /^(?:machine_)?clipboard_read$/i,
    /^(?:machine_)?clipboard$/i,
  ],
  clipboard_write: [
    /^(?:machine_)?clipboard_write$/i,
    /^(?:machine_)?clipboard$/i,
  ],
  process_list: [
    /^(?:machine_)?process_list$/i,
    /^(?:machine_)?process(?:es)?$/i,
  ],
  process_inspect: [
    /^(?:machine_)?process_inspect$/i,
    /^(?:machine_)?process(?:es)?$/i,
  ],
  process_signal: [
    /^(?:machine_)?process_signal$/i,
    /^(?:machine_)?process(?:es)?$/i,
  ],
  wait_for: [/^(?:machine_)?wait_for$/i],
  batch: [/^(?:machine_)?batch$/i],
  terminal_exec: [/^(?:machine_)?(?:terminal_exec|shell_exec|exec)$/i, /^machine_terminal$/i],
  fs_ops: [/^(?:machine_)?(?:fs_ops|filesystem|fs)$/i],
};

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateManifestCompleteness(manifest, { expectedTotal = 134 } = {}) {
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
  const minT3 = Number.isInteger(thresholds.tier3Min) ? thresholds.tier3Min : 16;
  const minT4 = Number.isInteger(thresholds.tier4Min) ? thresholds.tier4Min : 10;

  const seenIds = new Set();
  const t1ByFeature = new Map(EXPECTED_FEATURES.map((f) => [f, 0]));
  const t2ByFeature = new Map(EXPECTED_FEATURES.map((f) => [f, 0]));
  let t3Count = 0;
  let t4Count = 0;
  let guiCount = 0;
  let liveModelCount = 0;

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
    if (typeof entry.requiresGui !== "boolean") {
      errors.push(`test ${entry.id} missing boolean requiresGui`);
    } else if (entry.requiresGui) {
      guiCount += 1;
    }
    if (typeof entry.requiresLiveModel !== "boolean") {
      errors.push(`test ${entry.id} missing boolean requiresLiveModel`);
    } else if (entry.requiresLiveModel) {
      liveModelCount += 1;
    }
    if (typeof entry.timeoutMs !== "number" || !Number.isFinite(entry.timeoutMs) || entry.timeoutMs <= 0) {
      errors.push(`test ${entry.id} missing positive numeric timeoutMs`);
    }

    if (!isNonEmptyString(entry.feature) || !featureSet.has(entry.feature)) {
      errors.push(`test ${entry.id} references unknown primary feature ${String(entry.feature)}`);
    }

    if (!Array.isArray(entry.features) || entry.features.length === 0) {
      errors.push(`test ${entry.id} missing non-empty features array`);
    } else {
      for (const f of entry.features) {
        if (!featureSet.has(f)) {
          errors.push(`test ${entry.id} references unknown feature ${String(f)} in features[]`);
        }
      }
      if (isNonEmptyString(entry.feature) && !entry.features.includes(entry.feature)) {
        errors.push(`test ${entry.id} features[] must include primary feature ${entry.feature}`);
      }
    }

    if (entry.tier === 1) {
      if (featureSet.has(entry.feature)) {
        t1ByFeature.set(entry.feature, (t1ByFeature.get(entry.feature) || 0) + 1);
      }
    } else if (entry.tier === 2) {
      if (featureSet.has(entry.feature)) {
        t2ByFeature.set(entry.feature, (t2ByFeature.get(entry.feature) || 0) + 1);
      }
    } else if (entry.tier === 3) {
      if (!Array.isArray(entry.features) || entry.features.length < 2) {
        errors.push(`Tier 3 test ${entry.id} must span at least 2 features`);
      }
      t3Count += 1;
    } else if (entry.tier === 4) {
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

  if (t3Count < Math.max(16, minT3)) {
    errors.push(`Tier 3 has ${t3Count} tests (< ${Math.max(16, minT3)} required)`);
  }
  if (t4Count < Math.max(10, minT4)) {
    errors.push(`Tier 4 has ${t4Count} tests (< ${Math.max(10, minT4)} required)`);
  }
  if (expectedTotal !== null && expectedTotal !== undefined && manifest.tests.length !== expectedTotal) {
    errors.push(`expected ${expectedTotal} total tests, got ${manifest.tests.length}`);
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
      guiCount,
      liveModelCount,
    },
  };
}

export function verifyRegistryParity(
  manifest,
  registries,
  { allowMissingTiers = false, presentTiers = new Set([1, 2, 3, 4]) } = {},
) {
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
    if (allowMissingTiers && !presentTiers.has(meta.tier)) {
      continue;
    }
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
      buffer = (buffer + String(chunk)).replace(/\r\n/g, "\n");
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
      const frames = parseSseFrames(buffer.replace(/\r\n/g, "\n") + "\n\n");
      buffer = "";
      return frames;
    },
  };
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

export async function getMachineStatus(client) {
  assert.ok(client && typeof client.request === "function", "getMachineStatus requires an API client");
  const r = await client.request("/api/machine/status");
  assert.equal(
    r.status,
    200,
    `GET /api/machine/status contract failed: expected HTTP 200, got ${r.status} (${r.text})`,
  );
  const j = r.json;
  assert.ok(isPlainObject(j), "GET /api/machine/status must return a JSON object");
  assert.equal(
    typeof j.emergencyStopped,
    "boolean",
    `GET /api/machine/status missing boolean emergencyStopped (got ${typeof j.emergencyStopped})`,
  );
  assert.ok(
    Array.isArray(j.heldInputs) || isPlainObject(j.heldInputs),
    "GET /api/machine/status missing heldInputs array/object",
  );
  assert.ok(isPlainObject(j.capabilities), "GET /api/machine/status missing capabilities object");
  assert.ok(
    j.activeLease === null || isPlainObject(j.activeLease),
    "GET /api/machine/status activeLease must be null or object",
  );
  assert.ok(Array.isArray(j.recentSafetyEvents), "GET /api/machine/status missing recentSafetyEvents array");
  return j;
}

export async function triggerEmergencyStop(client, { reason = "e2e-emergency-stop" } = {}) {
  assert.ok(client && typeof client.request === "function", "triggerEmergencyStop requires an API client");
  const r = await client.request("/api/machine/emergency-stop", {
    method: "POST",
    body: { reason },
  });
  assert.equal(
    r.status,
    200,
    `POST /api/machine/emergency-stop contract failed: expected HTTP 200, got ${r.status} (${r.text})`,
  );
  assert.equal(r.json?.ok, true, `POST /api/machine/emergency-stop expected ok=true, got ${r.text}`);
  assert.ok(r.json?.haltedAt !== undefined, "POST /api/machine/emergency-stop missing haltedAt");
  assert.ok(r.json?.releasedInputs !== undefined, "POST /api/machine/emergency-stop missing releasedInputs");
  return r.json;
}

export async function resetEmergencyStop(client) {
  assert.ok(client && typeof client.request === "function", "resetEmergencyStop requires an API client");
  const r = await client.request("/api/machine/emergency-stop/reset", {
    method: "POST",
    body: {},
  });
  assert.equal(
    r.status,
    200,
    `POST /api/machine/emergency-stop/reset contract failed: expected HTTP 200, got ${r.status} (${r.text})`,
  );
  assert.equal(r.json?.ok, true, `POST /api/machine/emergency-stop/reset expected ok=true, got ${r.text}`);
  return r.json;
}

export async function callMcpTool(
  client,
  { mcpToken, name, arguments: args = {}, id = 1, timeoutMs = 30_000, useXHeader = false } = {},
) {
  assert.ok(client && typeof client.request === "function", "callMcpTool requires an API client");
  assert.ok(isNonEmptyString(name), "callMcpTool requires tool name");

  const headers = {};
  if (mcpToken) {
    if (useXHeader) headers["x-ancilla-mcp-token"] = mcpToken;
    else headers.authorization = `Bearer ${mcpToken}`;
  }

  const r = await client.request("/api/assistant/mcp", {
    method: "POST",
    headers,
    timeoutMs,
    body: {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    },
  });

  assert.equal(
    r.status,
    200,
    `POST /api/assistant/mcp tools/call(${name}) expected HTTP 200, got ${r.status} (${r.text})`,
  );
  assert.equal(r.json?.jsonrpc, "2.0", `MCP tools/call(${name}) missing jsonrpc="2.0"`);

  const content = Array.isArray(r.json?.result?.content) ? r.json.result.content : [];
  const textBlocks = content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text);
  const images = content
    .filter((c) => c?.type === "image" && typeof c.data === "string")
    .map((c) => ({ mimeType: c.mimeType || "image/png", base64: c.data }));

  const text = textBlocks.join("\n");
  let parsed = null;
  if (textBlocks.length > 0) {
    try {
      parsed = JSON.parse(textBlocks[0]);
    } catch {
      parsed = null;
    }
  }

  return {
    raw: r.json,
    result: r.json?.result ?? null,
    error: r.json?.error ?? null,
    isError: Boolean(r.json?.result?.isError || r.json?.error),
    text,
    parsed,
    images,
  };
}

function normalizeToolDescriptor(raw, source) {
  if (!isPlainObject(raw)) return null;
  if (raw.type === "function" && isPlainObject(raw.function)) {
    return {
      source,
      name: raw.function.name,
      description: raw.function.description,
      schema: raw.function.parameters,
    };
  }
  return {
    source,
    name: raw.name,
    description: raw.description,
    schema: raw.inputSchema ?? raw.parameters ?? null,
  };
}

function matchCapability(capability, normalizedTools) {
  const matchers = CAPABILITY_MATCHERS[capability] || [new RegExp(`^(?:machine_)?${capability}$`, "i")];
  for (const re of matchers) {
    const found = normalizedTools.find((t) => re.test(t.name));
    if (found) return found.name;
  }
  return null;
}

export async function discoverMachineTools(
  clientOrOpts,
  maybeOpts = {},
) {
  let client = clientOrOpts;
  let opts = maybeOpts;
  if (clientOrOpts && typeof clientOrOpts.request !== "function") {
    client = null;
    opts = clientOrOpts;
  }

  const {
    mcpToken,
    requireMcpTools = Boolean(client),
    openAiTools = null,
    mcpTools: providedMcpTools = null,
    requireCapabilities = true,
    requiredCapabilities = CANONICAL_MACHINE_CAPABILITIES,
    checkStatus = Boolean(client),
  } = opts || {};

  let mcpTools = Array.isArray(providedMcpTools) ? providedMcpTools : [];
  let status = opts?.status ?? null;

  if (requireMcpTools && mcpTools.length === 0) {
    assert.ok(client && typeof client.request === "function", "discoverMachineTools requires client when requireMcpTools=true");
    const headers = mcpToken ? { authorization: `Bearer ${mcpToken}` } : {};
    const r = await client.request("/api/assistant/mcp", {
      method: "POST",
      headers,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    assert.equal(
      r.status,
      200,
      `POST /api/assistant/mcp tools/list failed: expected HTTP 200, got ${r.status} (${r.text})`,
    );
    const listed = r.json?.result?.tools;
    assert.ok(Array.isArray(listed), "MCP tools/list result.tools must be an array");
    mcpTools = listed;
  }

  if (checkStatus && client && !status) {
    status = await getMachineStatus(client);
  }

  const normalizedMcp = mcpTools.map((t) => normalizeToolDescriptor(t, "mcp")).filter(Boolean);
  const normalizedOpenAi = Array.isArray(openAiTools)
    ? openAiTools.map((t) => normalizeToolDescriptor(t, "openai")).filter(Boolean)
    : [];

  const combined = [...normalizedMcp, ...normalizedOpenAi];
  for (const tool of combined) {
    assert.ok(isNonEmptyString(tool.name), `Tool from ${tool.source} missing name`);
    assert.ok(isNonEmptyString(tool.description), `Tool "${tool.name}" (${tool.source}) missing description`);
    assert.equal(
      tool.schema?.type,
      "object",
      `Tool "${tool.name}" (${tool.source}) schema.type must be "object", got ${String(tool.schema?.type)}`,
    );
  }

  const capabilities = {};
  const missingCapabilities = [];
  for (const cap of requiredCapabilities) {
    const resolved = matchCapability(cap, combined);
    capabilities[cap] = resolved;
    if (!resolved) missingCapabilities.push(cap);
  }

  const toolNames = new Set(combined.map((t) => t.name));

  if (requireCapabilities && missingCapabilities.length > 0) {
    throw new assert.AssertionError({
      message:
        `Missing required machine-control capabilities: [${missingCapabilities.join(", ")}]. ` +
        `Discovered tools (${toolNames.size}): [${[...toolNames].join(", ")}]`,
      actual: missingCapabilities,
      expected: [],
      operator: "discoverMachineTools",
    });
  }

  return {
    tools: combined,
    mcpTools,
    openAiTools: Array.isArray(openAiTools) ? openAiTools : [],
    toolNames,
    capabilities,
    missingCapabilities,
    status,
    resolveCapability(cap) {
      const found = capabilities[cap] || matchCapability(cap, combined);
      if (!found) {
        throw new assert.AssertionError({
          message: `Machine capability "${cap}" not exposed. Available tools: [${[...toolNames].join(", ")}]`,
        });
      }
      return found;
    },
  };
}

export async function invokeAssistantTurn(
  client,
  {
    conversationId = "e2e-machine-conv",
    text,
    source = "text",
    project,
    activeSessionId,
    createIfMissing = true,
    clientTurnId,
    title,
    timeoutMs = 60_000,
  } = {},
) {
  assert.ok(client && typeof client.request === "function", "invokeAssistantTurn requires an API client");
  assert.ok(isNonEmptyString(text), "invokeAssistantTurn requires non-empty text");

  const r = await client.request(`/api/companion/conversations/${encodeURIComponent(conversationId)}/turns`, {
    method: "POST",
    timeoutMs,
    body: {
      text,
      source,
      createIfMissing,
      ...(project !== undefined ? { project } : {}),
      ...(activeSessionId !== undefined ? { activeSessionId } : {}),
      ...(clientTurnId !== undefined ? { clientTurnId } : {}),
      ...(title !== undefined ? { title } : {}),
    },
  });

  assert.equal(
    r.status,
    200,
    `POST /api/companion/conversations/${conversationId}/turns failed (${r.status}): ${r.text}`,
  );
  assert.equal(r.json?.ok, true, `Assistant turn expected ok=true, got ${r.text}`);
  assert.equal(r.json?.conversationId, conversationId, "Assistant turn response conversationId mismatch");
  assert.ok(Array.isArray(r.json?.toolsRan), "Assistant turn response missing toolsRan[]");
  assert.ok(Array.isArray(r.json?.pendingApprovals), "Assistant turn response missing pendingApprovals[]");
  return r.json;
}

export async function invokeThreadTurn(
  client,
  {
    sessionId,
    text,
    reasoningEffort,
    ifBusy,
    timeoutMs = 90_000,
    onApproval,
    expectedStatus = "completed",
  } = {},
) {
  assert.ok(client && typeof client.runTurnAndWait === "function", "invokeThreadTurn requires API client with runTurnAndWait");
  assert.ok(isNonEmptyString(sessionId), "invokeThreadTurn requires sessionId");
  assert.ok(isNonEmptyString(text), "invokeThreadTurn requires text");

  const res = await client.runTurnAndWait(sessionId, {
    text,
    reasoningEffort,
    ifBusy,
    timeoutMs,
    onApproval,
  });

  if (expectedStatus) {
    assert.equal(
      res.status,
      expectedStatus,
      `Thread turn ${res.turnId} expected status "${expectedStatus}", got "${res.status}" (error=${JSON.stringify(res.error)})`,
    );
  }
  return res;
}

export async function listCompanionApprovals(client) {
  assert.ok(client && typeof client.request === "function", "listCompanionApprovals requires an API client");
  const r = await client.request("/api/companion/sync");
  assert.equal(r.status, 200, `GET /api/companion/sync failed (${r.status}): ${r.text}`);
  assert.ok(Array.isArray(r.json?.pendingApprovals ?? []), "GET /api/companion/sync pendingApprovals must be an array");
  return r.json?.pendingApprovals ?? [];
}

export async function decideCompanionApproval(client, { approvalId, allow } = {}) {
  assert.ok(client && typeof client.request === "function", "decideCompanionApproval requires an API client");
  assert.ok(isNonEmptyString(approvalId), "decideCompanionApproval requires approvalId");
  assert.equal(typeof allow, "boolean", "decideCompanionApproval requires boolean allow");

  const r = await client.request(`/api/companion/approvals/${encodeURIComponent(approvalId)}/decide`, {
    method: "POST",
    body: { allow },
  });
  assert.equal(
    r.status,
    200,
    `POST /api/companion/approvals/${approvalId}/decide failed (${r.status}): ${r.text}`,
  );
  assert.equal(r.json?.ok, true, `Companion approval decision expected ok=true, got ${r.text}`);
  return r.json;
}

export async function decideThreadApproval(
  client,
  { sessionId, approvalId, requirementId = null, choiceId, feedback } = {},
) {
  assert.ok(client && typeof client.decideApproval === "function", "decideThreadApproval requires API client");
  assert.ok(isNonEmptyString(sessionId), "decideThreadApproval requires sessionId");
  assert.ok(isNonEmptyString(approvalId), "decideThreadApproval requires approvalId");

  const r = await client.decideApproval({ sessionId, approvalId, requirementId, choiceId, feedback });
  assert.equal(r.status, 200, `POST /api/approvals/decide failed (${r.status}): ${r.text}`);
  assert.equal(r.json?.ok, true, `POST /api/approvals/decide expected ok=true, got ${r.text}`);
  return r.json;
}

export function assertActionReceipt(
  receipt,
  {
    expectedAction,
    expectedTier,
    requireTimings = false,
    requireWindow = false,
    requireBoundPid = false,
  } = {},
) {
  assert.ok(isPlainObject(receipt), `ActionReceipt must be a plain object, got ${typeof receipt}`);
  assert.ok(isNonEmptyString(receipt.action), "ActionReceipt.action must be a non-empty string");
  if (expectedAction) {
    assert.equal(receipt.action, expectedAction, `ActionReceipt.action expected "${expectedAction}", got "${receipt.action}"`);
  }
  assert.ok(
    ["os", "cdp", "ax", "hid"].includes(receipt.tier),
    `ActionReceipt.tier must be os|cdp|ax|hid, got "${String(receipt.tier)}"`,
  );
  if (expectedTier) {
    assert.equal(receipt.tier, expectedTier, `ActionReceipt.tier expected "${expectedTier}", got "${receipt.tier}"`);
  }
  assert.equal(
    typeof receipt.elapsedMs,
    "number",
    `ActionReceipt.elapsedMs must be a number, got ${typeof receipt.elapsedMs}`,
  );
  assert.ok(
    Number.isFinite(receipt.elapsedMs) && receipt.elapsedMs >= 0,
    `ActionReceipt.elapsedMs must be finite >= 0, got ${receipt.elapsedMs}`,
  );
  if (requireWindow) {
    assert.ok(isPlainObject(receipt.activeWindow), "ActionReceipt.activeWindow must be an object");
  }
  if (requireBoundPid) {
    assert.ok(isPlainObject(receipt.targetBound), "ActionReceipt.targetBound must be an object");
    assert.ok(
      Number.isInteger(receipt.targetBound.pid) && receipt.targetBound.pid > 0,
      `ActionReceipt.targetBound.pid must be positive integer, got ${receipt.targetBound.pid}`,
    );
    assert.equal(
      typeof receipt.targetBound.startTime,
      "number",
      `ActionReceipt.targetBound.startTime must be a number, got ${typeof receipt.targetBound.startTime}`,
    );
  }
  if (requireTimings || receipt.timings !== undefined) {
    assert.ok(isPlainObject(receipt.timings), "ActionReceipt.timings must be an object");
    const keys = Object.keys(receipt.timings);
    if (requireTimings) {
      assert.ok(
        keys.length >= 6,
        `ActionReceipt.timings expected >= 6 clock stages, got ${keys.length} (${keys.join(", ")})`,
      );
    }
    for (const k of keys) {
      const val = receipt.timings[k];
      assert.ok(
        typeof val === "number" && Number.isFinite(val) && val >= 0,
        `ActionReceipt.timings.${k} must be finite >= 0, got ${String(val)}`,
      );
    }
  }
  return receipt;
}

export function assertScreenImage(
  input,
  {
    expectedMimeType,
    minWidth = 1,
    minHeight = 1,
    maxWidth,
    maxHeight,
    requireChangedRect = false,
  } = {},
) {
  let img = input;
  let changedRect = input?.changedRect ?? input?.data?.changedRect ?? input?.receipt?.changedRect ?? null;

  if (isPlainObject(input) && Array.isArray(input.images) && input.images.length > 0) {
    img = input.images[0];
  } else if (isPlainObject(input) && input.type === "image" && typeof input.data === "string") {
    img = { mimeType: input.mimeType || "image/png", base64: input.data };
  }

  assert.ok(isPlainObject(img), "assertScreenImage expected image descriptor or result with images[]");
  const b64 = img.base64 ?? img.data;
  assert.ok(isNonEmptyString(b64), "Screen image missing base64 payload");
  const mime = img.mimeType || "image/png";
  assert.ok(
    mime === "image/png" || mime === "image/jpeg",
    `Screen image mimeType must be image/png or image/jpeg, got "${mime}"`,
  );
  if (expectedMimeType) {
    assert.equal(mime, expectedMimeType, `Screen image expected mimeType "${expectedMimeType}", got "${mime}"`);
  }

  const buf = Buffer.from(b64, "base64");
  assert.ok(buf.length > 16, `Decoded screen image buffer too small (${buf.length} bytes)`);

  let width = img.width ?? null;
  let height = img.height ?? null;

  if (mime === "image/png") {
    assert.ok(
      buf.length >= 24,
      `PNG screen image buffer too small for signature + IHDR (${buf.length} bytes, expected >= 24)`,
    );
    assert.ok(
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
      "PNG screen image failed magic bytes check",
    );
    assert.equal(
      buf.subarray(12, 16).toString("ascii"),
      "IHDR",
      "PNG screen image missing IHDR chunk header at bytes 12..16",
    );
    const ihdrWidth = buf.readUInt32BE(16);
    const ihdrHeight = buf.readUInt32BE(20);
    if (width === null) width = ihdrWidth;
    if (height === null) height = ihdrHeight;
    assert.equal(width, ihdrWidth, `PNG metadata width (${width}) mismatches IHDR (${ihdrWidth})`);
    assert.equal(height, ihdrHeight, `PNG metadata height (${height}) mismatches IHDR (${ihdrHeight})`);
  } else {
    assert.ok(
      buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
      "JPEG screen image failed magic bytes check",
    );
  }

  assert.ok(typeof width === "number" && width >= minWidth, `Image width (${width}) < minWidth (${minWidth})`);
  assert.ok(typeof height === "number" && height >= minHeight, `Image height (${height}) < minHeight (${minHeight})`);
  if (maxWidth !== undefined) {
    assert.ok(width <= maxWidth, `Image width (${width}) > maxWidth (${maxWidth})`);
  }
  if (maxHeight !== undefined) {
    assert.ok(height <= maxHeight, `Image height (${height}) > maxHeight (${maxHeight})`);
  }

  if (requireChangedRect) {
    assert.ok(isPlainObject(changedRect), "Expected changedRect object");
    assert.ok(
      typeof changedRect.x === "number" &&
        typeof changedRect.y === "number" &&
        typeof changedRect.width === "number" &&
        typeof changedRect.height === "number" &&
        changedRect.width > 0 &&
        changedRect.height > 0,
      `Invalid changedRect: ${JSON.stringify(changedRect)}`,
    );
  }

  return { mimeType: mime, width, height, bytes: buf.length, changedRect };
}

export function assertAxElements(
  axResult,
  {
    minCount = 1,
    requiredRoles = [],
    requiredNames = [],
    forbiddenSubstrings = [],
    requireTableRefs = false,
  } = {},
) {
  const payload = isPlainObject(axResult?.data) ? axResult.data : axResult;
  const elements = Array.isArray(axResult)
    ? axResult
    : Array.isArray(payload?.elements)
      ? payload.elements
      : null;

  assert.ok(Array.isArray(elements), "assertAxElements expected elements[] array");
  assert.ok(
    elements.length >= minCount,
    `Expected at least ${minCount} AX elements, got ${elements.length}`,
  );

  for (const el of elements) {
    assert.ok(isPlainObject(el), "AX element entry must be an object");
    assert.ok(isNonEmptyString(el.role), `AX element missing role: ${JSON.stringify(el)}`);
    const hasRef = el.ref !== undefined || el.index !== undefined || el.id !== undefined;
    if (requireTableRefs) {
      assert.ok(hasRef, `AX element missing #N ref/index/id: ${JSON.stringify(el)}`);
    }
  }

  for (const reqRole of requiredRoles) {
    const needle = String(reqRole).toLowerCase();
    const match = elements.some((el) => String(el.role || "").toLowerCase().includes(needle));
    assert.ok(match, `Missing required AX role "${reqRole}" in [${elements.map((e) => e.role).join(", ")}]`);
  }

  for (const reqName of requiredNames) {
    const needle = String(reqName).toLowerCase();
    const match = elements.some((el) =>
      `${el.name || ""} ${el.label || ""} ${el.text || ""} ${el.value || ""}`.toLowerCase().includes(needle),
    );
    assert.ok(match, `Missing required AX name/text "${reqName}"`);
  }

  if (forbiddenSubstrings.length > 0) {
    const serialized = JSON.stringify(axResult);
    for (const bad of forbiddenSubstrings) {
      assert.equal(
        serialized.includes(bad),
        false,
        `Forbidden/redacted substring leaked into AX output`,
      );
    }
  }

  return elements;
}

export async function assertSafetyBlocked(
  outcome,
  { expectedCodes = [], forbiddenSideEffectFn } = {},
) {
  let blocked = false;
  let code = "";
  let message = "";

  if (outcome instanceof Error) {
    blocked = true;
    code = String(outcome.code || outcome.name || "");
    message = String(outcome.message || "");
  } else if (isPlainObject(outcome)) {
    if (outcome.ok === false || outcome.isError === true || outcome.status === 400 || outcome.status === 403 || outcome.status === 409) {
      blocked = true;
    }
    const errObj = outcome.error || outcome.json?.error || outcome.raw?.error || {};
    code = String(errObj.code ?? outcome.code ?? "");
    message = String(errObj.message ?? outcome.message ?? outcome.text ?? JSON.stringify(outcome));
  }

  assert.equal(
    blocked,
    true,
    `Expected action to be blocked by safety/policy/lease, but got: ${JSON.stringify(outcome)}`,
  );

  const combined = `${code} ${message}`;
  if (expectedCodes.length > 0) {
    const matched = expectedCodes.some((c) => combined.toLowerCase().includes(String(c).toLowerCase()));
    assert.ok(matched, `Blocked outcome (${combined}) did not match expected codes [${expectedCodes.join(", ")}]`);
  } else {
    assert.match(
      combined,
      /blocked|denied|safety|forbidden|stale|emergency|policy|approval|redact|lease|stuck|invalid|protect/i,
      `Blocked error message lacked diagnostic safety/policy reason: "${combined}"`,
    );
  }

  if (typeof forbiddenSideEffectFn === "function") {
    const sideEffectOccurred = await forbiddenSideEffectFn();
    assert.equal(Boolean(sideEffectOccurred), false, "Guarded side effect occurred despite safety block");
  }

  return { blocked, code, message };
}
