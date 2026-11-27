import { X509Certificate, createHash } from "node:crypto";

export const AUDIO_IN = 0x01;
export const AUDIO_OUT = 0x02;
export const INPUT_RATE = 16_000;
export const MAX_AUDIO_FRAME_BYTES = 1 + INPUT_RATE * 2;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isHttpOrHttpsUrl(value, { requireHttps = false } = {}) {
  if (!isNonEmptyString(value)) return false;
  try {
    const parsed = new URL(value);
    if (requireHttps) return parsed.protocol === "https:";
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isValidCertPinSha256(pin) {
  if (!isNonEmptyString(pin)) return false;
  const trimmed = pin.trim().replace(/^sha256\//i, "");
  return /^[A-Za-z0-9+/]{43}=?$/.test(trimmed) || /^[0-9a-f]{64}$/i.test(trimmed);
}

export function normalizeCertPinSha256(pin) {
  return String(pin).trim().replace(/^sha256\//i, "");
}

export function computeSpkiSha256(certInput) {
  const x509 = certInput instanceof X509Certificate ? certInput : new X509Certificate(certInput);
  const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spkiDer).digest("base64");
}

export function validateQrPayloadV1(rawOrObj) {
  const errors = [];
  let obj = rawOrObj;
  if (typeof rawOrObj === "string") {
    try {
      obj = JSON.parse(rawOrObj);
    } catch {
      return { ok: false, errors: ["qrPayload must be valid JSON"] };
    }
  }
  if (!isPlainObject(obj)) {
    return { ok: false, errors: ["qrPayload must be a JSON object"] };
  }
  if (obj.v !== 1) errors.push("qrPayload.v must equal 1");
  if (!isNonEmptyString(obj.serverId)) errors.push("qrPayload.serverId must be a non-empty string");
  if (!isNonEmptyString(obj.pairCode)) errors.push("qrPayload.pairCode must be a non-empty string");
  if (!Array.isArray(obj.lanUrls) || obj.lanUrls.length === 0) {
    errors.push("qrPayload.lanUrls must be a non-empty array");
  } else {
    for (const u of obj.lanUrls) {
      if (!isHttpOrHttpsUrl(u)) errors.push(`qrPayload.lanUrls contains invalid URL: ${String(u)}`);
    }
  }
  if (obj.remoteUrl !== undefined && obj.remoteUrl !== null) {
    if (!isHttpOrHttpsUrl(obj.remoteUrl, { requireHttps: true })) {
      errors.push("qrPayload.remoteUrl must be an https:// URL when present");
    }
  }
  if (obj.certPinSha256 !== undefined && obj.certPinSha256 !== null) {
    if (!isValidCertPinSha256(obj.certPinSha256)) {
      errors.push("qrPayload.certPinSha256 must be a valid SHA-256 fingerprint");
    }
  }
  if (typeof obj.expiresAt !== "number" || !Number.isFinite(obj.expiresAt) || obj.expiresAt <= 0) {
    errors.push("qrPayload.expiresAt must be a positive epoch timestamp");
  }
  return { ok: errors.length === 0, errors, value: obj };
}

export function validatePairStartResponse(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, errors: ["response must be an object"] };
  if (!isNonEmptyString(obj.pairCode)) errors.push("pairCode must be a non-empty string");
  if (typeof obj.expiresAt !== "number" || !Number.isFinite(obj.expiresAt)) errors.push("expiresAt must be a number");
  if (!isNonEmptyString(obj.qrPayload)) {
    errors.push("qrPayload must be a JSON string");
  } else {
    const qrCheck = validateQrPayloadV1(obj.qrPayload);
    if (!qrCheck.ok) errors.push(...qrCheck.errors);
  }
  return { ok: errors.length === 0, errors };
}

export function validatePairCompleteResponse(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, errors: ["response must be an object"] };
  if (!isNonEmptyString(obj.deviceId)) errors.push("deviceId must be a non-empty string");
  if (!isNonEmptyString(obj.deviceToken)) errors.push("deviceToken must be a non-empty string");
  if (!isNonEmptyString(obj.serverId)) errors.push("serverId must be a non-empty string");
  if (obj.certPinSha256 !== undefined && obj.certPinSha256 !== null && !isValidCertPinSha256(obj.certPinSha256)) {
    errors.push("certPinSha256 must be valid SHA-256 when provided");
  }
  return { ok: errors.length === 0, errors };
}

export function validateDevicesResponse(obj) {
  const errors = [];
  if (!isPlainObject(obj) || !Array.isArray(obj.devices)) {
    return { ok: false, errors: ["devices response must contain devices array"] };
  }
  for (const d of obj.devices) {
    if (!isPlainObject(d)) {
      errors.push("device item must be an object");
      continue;
    }
    if (!isNonEmptyString(d.deviceId)) errors.push("device.deviceId required");
    if (!isNonEmptyString(d.name)) errors.push("device.name required");
    if (!isNonEmptyString(d.platform)) errors.push("device.platform required");
    if (typeof d.createdAt !== "number") errors.push("device.createdAt must be a number");
    if ("tokenHash" in d || "token_hash" in d || "deviceToken" in d || "token" in d) {
      errors.push("device listing must never expose token hashes or raw tokens");
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateConnectivityResponse(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, errors: ["connectivity response must be an object"] };
  if (!Array.isArray(obj.lanUrls)) {
    errors.push("lanUrls must be an array");
  } else {
    for (const u of obj.lanUrls) {
      if (!isHttpOrHttpsUrl(u)) errors.push(`invalid lanUrl: ${String(u)}`);
    }
  }
  if (obj.tlsPort !== undefined && obj.tlsPort !== null && (!Number.isInteger(obj.tlsPort) || obj.tlsPort <= 0 || obj.tlsPort > 65535)) {
    errors.push("tlsPort must be a valid TCP port");
  }
  if (obj.certPinSha256 !== undefined && obj.certPinSha256 !== null && !isValidCertPinSha256(obj.certPinSha256)) {
    errors.push("certPinSha256 invalid");
  }
  if (obj.remoteUrl !== undefined && obj.remoteUrl !== null && !isHttpOrHttpsUrl(obj.remoteUrl, { requireHttps: true })) {
    errors.push("remoteUrl must be an https:// URL");
  }
  if (!["inactive", "running", "error"].includes(obj.tunnelStatus)) {
    errors.push("tunnelStatus must be inactive, running, or error");
  }
  return { ok: errors.length === 0, errors };
}

export function validateUtteranceSyncRecord(u) {
  const errors = [];
  if (!isPlainObject(u)) return { ok: false, errors: ["utterance must be an object"] };
  if (!Number.isInteger(u.id) || u.id < 0) errors.push("utterance.id must be a non-negative integer");
  if (!isNonEmptyString(u.conversationId)) errors.push("utterance.conversationId required");
  if (!Number.isInteger(u.turn) || u.turn < 0) errors.push("utterance.turn must be non-negative integer");
  if (u.role !== "user" && u.role !== "assistant") errors.push("utterance.role must be user or assistant");
  if (typeof u.source !== "string") errors.push("utterance.source must be string");
  if (typeof u.text !== "string") errors.push("utterance.text must be string");
  if (u.heard !== null && typeof u.heard !== "string" && typeof u.heard !== "number") errors.push("utterance.heard must be string, number, or null");
  if (typeof u.interrupted !== "number" && typeof u.interrupted !== "boolean") errors.push("utterance.interrupted must be number or boolean");
  if (typeof u.at !== "number" || !Number.isFinite(u.at)) errors.push("utterance.at must be a finite number");
  if (u.clientTurnId !== null && typeof u.clientTurnId !== "string") errors.push("utterance.clientTurnId must be string or null");
  if (u.deviceId !== null && typeof u.deviceId !== "string") errors.push("utterance.deviceId must be string or null");
  if (!Number.isInteger(u.serverSeq) || u.serverSeq < 0) errors.push("utterance.serverSeq must be a non-negative integer");
  if (u.originAt !== null && (typeof u.originAt !== "number" || !Number.isFinite(u.originAt))) errors.push("utterance.originAt must be a finite number or null");
  if (u.deletedAt !== null && (typeof u.deletedAt !== "number" || !Number.isFinite(u.deletedAt))) errors.push("utterance.deletedAt must be a finite number or null");
  return { ok: errors.length === 0, errors };
}

export function validateSyncResponse(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, errors: ["sync response must be an object"] };
  if (!Number.isInteger(obj.serverSeq) || obj.serverSeq < 0) errors.push("serverSeq must be a non-negative integer");
  if (!Number.isInteger(obj.wipeBefore) || obj.wipeBefore < 0) errors.push("wipeBefore must be a non-negative integer");
  if (obj.hasMore !== undefined && typeof obj.hasMore !== "boolean") errors.push("hasMore must be a boolean");
  if (obj.wipeConversationsBefore !== undefined && (!Number.isInteger(obj.wipeConversationsBefore) || obj.wipeConversationsBefore < 0)) {
    errors.push("wipeConversationsBefore must be a non-negative integer");
  }
  if (obj.nextSessionCursor !== undefined && (!Number.isInteger(obj.nextSessionCursor) || obj.nextSessionCursor < 0)) {
    errors.push("nextSessionCursor must be a non-negative integer");
  }
  if (!isPlainObject(obj.profile)) errors.push("profile must be an object");
  for (const arrField of [
    "memoryItems",
    "memoryTombstones",
    "userModelBlocks",
    "goals",
    "conversations",
    "utterances",
    "sessions",
    "sessionEvents",
    "deletedSessions",
  ]) {
    if (!Array.isArray(obj[arrField])) errors.push(`${arrField} must be an array`);
  }
  for (const optArrField of ["deletedMemoryIds", "pendingApprovals", "pendingTaskApprovals", "sessionApprovals"]) {
    if (obj[optArrField] !== undefined && !Array.isArray(obj[optArrField])) {
      errors.push(`${optArrField} must be an array when present`);
    }
  }
  if (obj.tombstoneKey !== undefined && obj.tombstoneKey !== null && typeof obj.tombstoneKey !== "string") {
    errors.push("tombstoneKey must be a string or null when present");
  }
  if (Array.isArray(obj.memoryItems)) {
    for (const m of obj.memoryItems) {
      if (!isPlainObject(m) || !isNonEmptyString(m.id) || !isNonEmptyString(m.kind) || !isPlainObject(m.scope) || typeof m.text !== "string" || typeof m.status !== "string") {
        errors.push("memoryItems entries must include id, kind, scope, text, and status");
        break;
      }
    }
  }
  if (Array.isArray(obj.conversations)) {
    for (const c of obj.conversations) {
      if (!isPlainObject(c) || !isNonEmptyString(c.id) || typeof c.title !== "string" || typeof c.turns !== "number" || typeof c.deleted !== "boolean") {
        errors.push("conversations entries must include id, title, turns, and deleted");
        break;
      }
    }
  }
  if (Array.isArray(obj.sessions)) {
    for (const s of obj.sessions) {
      if (!isPlainObject(s) || !isNonEmptyString(s.id ?? s.sessionId)) {
        errors.push("sessions entries must be objects with id or sessionId");
        break;
      }
    }
  }
  if (Array.isArray(obj.sessionEvents)) {
    for (const ev of obj.sessionEvents) {
      if (!isPlainObject(ev) || typeof ev.rowid !== "number" || !isNonEmptyString(ev.sessionId) || typeof ev.seq !== "number" || !isNonEmptyString(ev.method)) {
        errors.push("sessionEvents entries must include rowid, sessionId, seq, and method");
        break;
      }
    }
  }
  if (Array.isArray(obj.utterances)) {
    for (const u of obj.utterances) {
      const check = validateUtteranceSyncRecord(u);
      if (!check.ok) {
        errors.push(...check.errors);
        break;
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateSyncTurnsResponse(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, errors: ["sync/turns response must be an object"] };
  if (obj.ok !== true) errors.push("ok must be true");
  if (!Number.isInteger(obj.serverSeq) || obj.serverSeq < 0) errors.push("serverSeq must be a non-negative integer");
  if (!Array.isArray(obj.committed)) {
    errors.push("committed must be an array");
  } else {
    for (const c of obj.committed) {
      if (!isPlainObject(c)) {
        errors.push("committed item must be an object");
        continue;
      }
      if (!isNonEmptyString(c.clientTurnId)) errors.push("committed.clientTurnId required");
      if (!isNonEmptyString(c.conversationId)) errors.push("committed.conversationId required");
      if (!Number.isInteger(c.serverSeq) || c.serverSeq < 0) errors.push("committed.serverSeq must be a non-negative integer");
      if (!Array.isArray(c.turnNumbers)) errors.push("committed.turnNumbers must be array");
      if (typeof c.deduplicated !== "boolean") errors.push("committed.deduplicated must be boolean");
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateVoiceHelloV1(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, errors: ["hello must be an object"] };
  if (obj.type !== "hello") errors.push("hello.type must be 'hello'");
  if (obj.v !== 1) errors.push("hello.v must be 1");
  if (obj.mode !== "hands-free" && obj.mode !== "push-to-talk") errors.push("hello.mode invalid");
  if (obj.deviceId !== undefined && obj.deviceId !== null && !isNonEmptyString(obj.deviceId)) {
    errors.push("hello.deviceId must be non-empty string when provided");
  }
  if (obj.handoff !== undefined && obj.handoff !== "transfer" && obj.handoff !== "coexist") {
    errors.push("hello.handoff must be 'transfer' or 'coexist'");
  }
  return { ok: errors.length === 0, errors };
}

export function validateLatencyTelemetry(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, errors: ["telemetry must be an object"] };
  if (obj.mode !== "offline" && obj.mode !== "connected") errors.push("telemetry.mode must be offline or connected");
  if (!isNonEmptyString(obj.target)) errors.push("telemetry.target required");
  if (typeof obj.endOfSpeechMs !== "number" || !Number.isFinite(obj.endOfSpeechMs) || obj.endOfSpeechMs < 0) {
    errors.push("telemetry.endOfSpeechMs must be >= 0");
  }
  if (typeof obj.firstAudioMs !== "number" || !Number.isFinite(obj.firstAudioMs) || obj.firstAudioMs < obj.endOfSpeechMs) {
    errors.push("telemetry.firstAudioMs must be >= endOfSpeechMs");
  }
  if (typeof obj.endOfSpeechToFirstAudioMs !== "number" || !Number.isFinite(obj.endOfSpeechToFirstAudioMs) || obj.endOfSpeechToFirstAudioMs < 0) {
    errors.push("telemetry.endOfSpeechToFirstAudioMs must be >= 0");
  } else if (typeof obj.endOfSpeechMs === "number" && typeof obj.firstAudioMs === "number") {
    const delta = obj.firstAudioMs - obj.endOfSpeechMs;
    if (Math.abs(delta - obj.endOfSpeechToFirstAudioMs) > 5) {
      errors.push(`latency delta mismatch: ${obj.endOfSpeechToFirstAudioMs} vs ${delta}`);
    }
  }
  return { ok: errors.length === 0, errors };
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
    try {
      json = JSON.parse(data);
    } catch {
      json = null;
    }
    frames.push({ id, event, data, json });
  }
  return frames;
}

export function encodeAudioInFrame(pcm) {
  const buf = Buffer.allocUnsafe(1 + pcm.length * 2);
  buf[0] = AUDIO_IN;
  for (let i = 0; i < pcm.length; i++) buf.writeInt16LE(pcm[i], 1 + i * 2);
  return buf;
}

export function decodeAudioOutFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 13 || buf[0] !== AUDIO_OUT || (buf.length - 13) % 2 !== 0) {
    return null;
  }
  const pcm = new Int16Array((buf.length - 13) / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = buf.readInt16LE(13 + i * 2);
  return {
    utterance: buf.readUInt32LE(1),
    chunk: buf.readUInt32LE(5),
    firstSample: buf.readUInt32LE(9),
    pcm,
  };
}

export function validateManifestCompleteness(manifest) {
  const errors = [];
  if (!isPlainObject(manifest) || !Array.isArray(manifest.features) || !Array.isArray(manifest.tests)) {
    return { ok: false, errors: ["manifest must contain features and tests arrays"] };
  }
  const uniqueFeatures = new Set();
  for (const f of manifest.features) {
    if (!isNonEmptyString(f)) {
      errors.push("manifest.features contains empty/non-string feature id");
      continue;
    }
    if (uniqueFeatures.has(f)) {
      errors.push(`duplicate feature id in manifest.features: ${f}`);
    }
    uniqueFeatures.add(f);
  }
  if (manifest.features.length !== 16 || uniqueFeatures.size !== 16) {
    errors.push(`expected 16 unique features, got ${manifest.features.length} (${uniqueFeatures.size} unique)`);
  }
  const seenIds = new Set();
  const t1ByFeature = new Map();
  const t2ByFeature = new Map();
  let t3Count = 0;
  let t4Count = 0;

  for (const f of uniqueFeatures) {
    t1ByFeature.set(f, 0);
    t2ByFeature.set(f, 0);
  }

  for (const t of manifest.tests) {
    if (!isPlainObject(t) || !isNonEmptyString(t.id)) {
      errors.push("test entry missing id");
      continue;
    }
    if (seenIds.has(t.id)) errors.push(`duplicate test id: ${t.id}`);
    seenIds.add(t.id);
    if (!uniqueFeatures.has(t.feature)) {
      errors.push(`test ${t.id} references unknown feature ${String(t.feature)}`);
    }
    if (t.tier === 1) {
      t1ByFeature.set(t.feature, (t1ByFeature.get(t.feature) || 0) + 1);
    } else if (t.tier === 2) {
      t2ByFeature.set(t.feature, (t2ByFeature.get(t.feature) || 0) + 1);
    } else if (t.tier === 3) {
      t3Count++;
    } else if (t.tier === 4) {
      t4Count++;
    } else {
      errors.push(`test ${t.id} has invalid tier ${String(t.tier)}`);
    }
  }

  for (const f of uniqueFeatures) {
    const c1 = t1ByFeature.get(f) || 0;
    const c2 = t2ByFeature.get(f) || 0;
    if (c1 < 5) errors.push(`feature ${f} has ${c1} Tier 1 tests (< 5 required)`);
    if (c2 < 5) errors.push(`feature ${f} has ${c2} Tier 2 tests (< 5 required)`);
  }
  if (t3Count < 16) errors.push(`Tier 3 has ${t3Count} tests (< 16 required)`);
  if (t4Count < 5) errors.push(`Tier 4 has ${t4Count} tests (< 5 required)`);

  return {
    ok: errors.length === 0,
    errors,
    counts: {
      features: uniqueFeatures.size,
      tier1: [...t1ByFeature.values()].reduce((a, b) => a + b, 0),
      tier2: [...t2ByFeature.values()].reduce((a, b) => a + b, 0),
      tier3: t3Count,
      tier4: t4Count,
      total: manifest.tests.length,
    },
  };
}
