import type { AncillaStore, SessionRecord } from "@ancilla/daemon";
import type { HotspotStartupPreference, PrivateWifiAction, PrivateWifiStatus } from "./privateWifi.js";
import { commitCompanionTurns, pullCompanionSync, type SessionApprovalView } from "../assistant/companionSync.js";
import type { AuthorizationHub } from "../assistant/launcher.js";
import type { AssistantService } from "../assistant/service.js";
import { NotFoundError, ValidationError } from "../assistant/store.js";
import type { WriteCard } from "../connectors/gate.js";
import { VoiceUnavailableError, type VoiceService } from "../voice/service.js";
import type { CompanionDeviceStore } from "./store.js";
import type { FleetSnapshot } from "./fleet.js";
import type { TunnelMode, TunnelSnapshot } from "./tunnel.js";
import {
  RuntimeBusyError,
  RuntimeModelNotFoundError,
  RuntimeValidationError,
} from "../runtime/manager.js";

export const COMPANION_PREFIX = "/api/companion";

export function isCompanionPath(path: string): boolean {
  return path === COMPANION_PREFIX || path.startsWith(`${COMPANION_PREFIX}/`);
}

export type CompanionAuthContext =
  | { kind: "server" }
  | { kind: "device"; deviceId: string }
  | null;

export interface CompanionConnectivityView {
  version?: string;
  lanUrls: string[];
  tlsPort?: number;
  certPinSha256?: string;
  remoteUrl?: string;
  tunnelStatus: TunnelSnapshot["tunnelStatus"];
  tunnelMode?: TunnelMode;
  tunnelError?: string;
  serverRole?: "cloud" | "desktop";
  hotspotReadyAt?: number;
}

export interface CompanionOrchestratorLeadSummary {
  displayLabel: string;
  providerId: string;
  locality: string;
}

export interface CompanionOrchestratorExecutorSummary {
  agentKey: string;
  callsign: string;
  displayLabel: string;
  providerId: string;
  locality: string;
  mode: string;
  hasVision: boolean;
}

export interface CompanionOrchestratorDispatchSummary {
  dispatchId: string;
  callsign: string;
  displayLabel: string;
  mode: string;
  status: string;
  activity: string | null;
  toolCalls: number;
  verdict: string | null;
  error: string | null;
  artifactId?: string | null;
  dependsOnArtifacts?: string[];
  verifyArtifactId?: string | null;
  abortedStale?: boolean;
  outputTokens?: number;
}

export interface CompanionOrchestratorWaveSummary {
  wave: number;
  kind: string;
  goal: string;
  dispatches: CompanionOrchestratorDispatchSummary[];
}

export interface CompanionOrchestratorConvergenceSummary {
  score: number;
  status: string;
  recommendation: string;
  verificationCoverage: number;
  agreementScore: number;
  diversityScore: number;
  certaintyScore: number | null;
  missionCoverage: number;
  unresolvedContradictions: number;
  openUncertainties: number;
}

export interface CompanionOrchestratorRecoveryDecisionSummary {
  epoch: number;
  action: string;
  blastRadius: number;
  rationale: string;
  timestamp: string;
}

export interface CompanionOrchestratorResilienceSummary {
  stateEpoch: number;
  activeRegime: string;
  validUnderLatestState: boolean;
  recoveryCount: number;
  hedgeDriftSuspended: boolean;
  recoveryDecisions?: CompanionOrchestratorRecoveryDecisionSummary[];
}

export interface CompanionOrchestratorHarborSummary {
  stage: string;
  status: string;
  passedTests: number | null;
  executedTests: number | null;
  baselineTests: number | null;
  hostEscapeDetected: boolean;
  durationMs: number;
  tamperedPaths?: string[];
}

export interface CompanionOrchestratorBudgetSummary {
  totalTokens: number;
  estimatedCostUsd: number;
  maxTotalTokens: number | null;
  maxCostUsd: number | null;
  exceeded: boolean;
}

export interface CompanionOrchestratorFaultLineSummary {
  faultLineId: string;
  topic: string;
  opposingArtifactIds: string[];
  severity: string;
  status: string;
  resolutionSummary?: string | null;
}

export interface CompanionOrchestratorClaimPoolSummary {
  faultLines: CompanionOrchestratorFaultLineSummary[];
  effectiveIndependentFamilies: number;
}

export interface CompanionOrchestratorHypothesisSummary {
  id: string;
  statement: string;
  status: string;
  supportingArtifacts: string[];
  challengingArtifacts: string[];
}

export interface CompanionOrchestratorSynthesisCoherenceSummary {
  passed: boolean;
  fragmentationRiskScore: number;
  unsharedEvidenceRecall: number;
  unresolvedFaultLinesCount: number;
  detectedIssues: string[];
  repaired: boolean;
}

export interface CompanionOrchestratorRunSummary {
  runId: string;
  sessionId: string;
  sessionTitle: string | null;
  status: string;
  phase: string;
  prompt: string;
  wave: number;
  maxWaves: number;
  topologyName: string;
  strategy: string;
  lead: CompanionOrchestratorLeadSummary;
  executors: CompanionOrchestratorExecutorSummary[];
  waves: CompanionOrchestratorWaveSummary[];
  synergiesTriggered: string[];
  convergence: CompanionOrchestratorConvergenceSummary | null;
  resilience: CompanionOrchestratorResilienceSummary | null;
  txnMode: string | null;
  harborSummary: CompanionOrchestratorHarborSummary | null;
  budgetLedger: CompanionOrchestratorBudgetSummary | null;
  claimPool?: CompanionOrchestratorClaimPoolSummary | null;
  hypotheses?: CompanionOrchestratorHypothesisSummary[];
  synthesisCoherence?: CompanionOrchestratorSynthesisCoherenceSummary | null;
  outputTokens?: number;
  synthesisPreview: string | null;
  failure: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface CompanionProviderSummary {
  id: string;
  displayName: string;
  vendorName: string;
  subscriptionSummary: string | null;
  installed: boolean;
  autoProvision: boolean;
  supportsInAppLogin: boolean;
  authState: "authenticated" | "unauthenticated" | "ready" | "missing-key" | "unknown";
  authSummary: string | null;
  accountEmail: string | null;
  planTier: string | null;
  accountCount: number;
}

export interface CompanionProvidersSummaryResponse {
  version: string;
  providers: CompanionProviderSummary[];
  activeDefault: {
    providerId: string;
    accountLabel: string | null;
    modelId: string | null;
  } | null;
}

export interface CompanionRouteHost {
  auth: CompanionAuthContext;
  isServerAuthorized: boolean;
  privateWifi?: (action: PrivateWifiAction) => Promise<PrivateWifiStatus>;
  hotspotStartup?: HotspotStartupPreference;
  assistant: (create: boolean) => AssistantService | null;
  daemonStore: AncillaStore;
  companionStore: CompanionDeviceStore;
  voiceService: () => VoiceService;
  authorizations: () => AuthorizationHub;
  ensureTls: () => Promise<{ tlsPort?: number; certPinSha256?: string }>;
  connectivity: () => Promise<CompanionConnectivityView>;
  controlTunnel: (opts: {
    action: "start" | "stop";
    mode?: TunnelMode;
    remoteUrl?: string;
    tailscalePort?: number;
  }) => Promise<CompanionConnectivityView>;
  fleet?: (force?: boolean) => Promise<FleetSnapshot>;
  syncFleet?: () => Promise<{ fleet: FleetSnapshot; syncedAccounts: string[] }>;
  localRuntimeStatus?: (refresh?: boolean) => Promise<Record<string, unknown>>;
  loadLocalModel?: (opts: {
    model: string;
    gpuIds?: number[] | null;
    contextLength?: number;
    parallelSlots?: number;
    kvCacheType?: "f16" | "q8_0" | "q4_0";
    keepExisting?: boolean;
  }) => Promise<Record<string, unknown>>;
  unloadLocalModel?: (opts: {
    model?: string;
    instanceKey?: string;
    all?: boolean;
  }) => Promise<Record<string, unknown>>;
  orchestratorRuns?: (limit?: number) => Promise<CompanionOrchestratorRunSummary[]> | CompanionOrchestratorRunSummary[];
  companionProviders?: () => Promise<CompanionProvidersSummaryResponse>;
  sessionSummary: (session: SessionRecord, cwd: string) => Record<string, unknown>;
  sessionApprovals: () => SessionApprovalView[];
  connectorApprovals?: () => WriteCard[];
  connectorProposals?: () => WriteCard[];
  offsetMinutes: () => number;
  emit: (event: Record<string, unknown>) => void;
  notifySessionsChange: () => void;
  closeDeviceStreams?: (deviceId: string) => void;
}

export interface CompanionRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: () => Promise<Record<string, unknown>>;
}

export interface CompanionReply {
  status: number;
  body: unknown;
}

export function sanitizeLocalRuntimeInstanceForDevice(item: unknown): Record<string, unknown> | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const inst = item as Record<string, unknown>;
  const copy: Record<string, unknown> = { ...inst };
  delete copy["modelPath"];
  delete copy["slotSavePath"];
  delete copy["logTail"];
  delete copy["controlToken"];
  delete copy["apiKey"];
  delete copy["apiKeyFile"];
  delete copy["ownerDataDir"];
  return copy;
}

export function sanitizeLocalRuntimeStatusForDevice(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const sanitizeModel = (item: unknown): Record<string, unknown> | null => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const m = item as Record<string, unknown>;
    const copy: Record<string, unknown> = { ...m };
    delete copy["modelPath"];
    delete copy["mmprojPath"];
    delete copy["mtpDraftPath"];
    delete copy["sourceDir"];
    delete copy["path"];
    return copy;
  };
  const out: Record<string, unknown> = {
    ...(typeof rec["enabled"] === "boolean" ? { enabled: rec["enabled"] } : {}),
    ...(rec["hardware"] !== undefined ? { hardware: rec["hardware"] } : {}),
    ...(typeof rec["queueDepth"] === "number" ? { queueDepth: rec["queueDepth"] } : {}),
    ...(typeof rec["updatedAt"] === "number" ? { updatedAt: rec["updatedAt"] } : {}),
    ...(typeof rec["sampledAt"] === "number" ? { sampledAt: rec["sampledAt"] } : {}),
  };
  if (rec["llamaBinary"] && typeof rec["llamaBinary"] === "object" && !Array.isArray(rec["llamaBinary"])) {
    const lb = { ...(rec["llamaBinary"] as Record<string, unknown>) };
    delete lb["path"];
    delete lb["libraryPaths"];
    out["llamaBinary"] = lb;
  }
  if (Array.isArray(rec["instances"])) {
    out["instances"] = rec["instances"].map(sanitizeLocalRuntimeInstanceForDevice).filter(Boolean);
  }
  if (Array.isArray(rec["models"])) {
    out["models"] = rec["models"].map(sanitizeModel).filter(Boolean);
  }
  return out;
}

function badRequest(message: string, field?: string): CompanionReply {
  return { status: 400, body: { error: message, kind: "invalid", ...(field ? { field } : {}) } };
}

function forbidden(message: string): CompanionReply {
  return { status: 403, body: { error: message, kind: "forbidden" } };
}

function strOpt(val: unknown): string | null {
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function parseNonNegInt(raw: string | null, fallback: number, max = Number.MAX_SAFE_INTEGER): number | null {
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > max) return null;
  return n;
}

export async function handleCompanion(host: CompanionRouteHost, req: CompanionRequest): Promise<CompanionReply | null> {
  if (!isCompanionPath(req.path)) return null;
  const sub = req.path.slice(COMPANION_PREFIX.length);
  const method = req.method.toUpperCase();

  if (sub === "/private-wifi" && (method === "GET" || method === "POST")) {
    if (!host.isServerAuthorized || !host.privateWifi) return forbidden("Manage private Wi-Fi from the local desktop.");
    const body = method === "POST" ? await req.body() : {};
    const action = method === "GET" ? "status" : body["action"];
    if (action !== "status" && action !== "start" && action !== "stop" && action !== "join" && action !== "open" && action !== "set-startup") {
      return badRequest("Choose a valid hotspot action.", "action");
    }
    try {
      const startup = host.hotspotStartup;
      if (action === "set-startup") {
        if (!startup?.supported) return { status: 409, body: { error: "Automatic hotspot startup requires Windows." } };
        if (typeof body["enabled"] !== "boolean") return badRequest("Choose whether to start the hotspot on open.", "enabled");
        startup.set(body["enabled"]);
        return { status: 200, body: { startOnOpen: startup.enabled } };
      }
      if (action === "open" && !startup?.enabled) return { status: 200, body: { startOnOpen: false } };
      const operation = action === "open" ? "start" : action;
      if (operation === "start" && !(await host.ensureTls()).tlsPort) {
        return { status: 409, body: { error: "Enable the companion TLS listener before starting private Wi-Fi." } };
      }
      const state = await host.privateWifi(operation);
      if (startup?.enabled) {
        if (operation === "start" && state.state === "on") {
          await startup.restoreUsbSelection();
          startup.readyAt = Date.now();
          host.emit({ type: "companion-hotspot-ready" });
        }
        if (state.state === "off") startup.readyAt = undefined;
      }
      return { status: 200, body: { ...state, ...(startup?.supported ? { startOnOpen: startup.enabled } : {}) } };
    } catch (error) {
      return { status: 503, body: { error: error instanceof Error ? error.message : "Private Wi-Fi is unavailable." } };
    }
  }

  // 1. POST /api/companion/pair/complete (unauthenticated except valid one-time pairCode)
  if (method === "POST" && sub === "/pair/complete") {
    const body = await req.body();
    const pairCode = typeof body["pairCode"] === "string" ? body["pairCode"] : "";
    if (!pairCode.trim()) {
      return badRequest("pairCode is required.", "pairCode");
    }
    if (!host.companionStore.consumePairingChallenge(pairCode)) {
      return {
        status: 401,
        body: { error: "Invalid or expired pairing code.", kind: "invalid_pair_code" },
      };
    }
    const assistant = host.assistant(true);
    if (!assistant) {
      return { status: 503, body: { error: "The assistant database could not be opened.", kind: "assistant_unavailable" } };
    }
    const serverId = host.companionStore.ensureServerId(assistant.store);
    const { certPinSha256 } = await host.ensureTls();
    const { device, deviceToken } = host.companionStore.registerDevice(assistant.store, {
      name: strOpt(body["name"]) ?? "Android Companion",
      platform: strOpt(body["platform"]) ?? "android",
      publicKey: strOpt(body["publicKey"]),
    });
    host.emit({
      type: "companion-device-paired",
      deviceId: device.deviceId,
      name: device.name,
      platform: device.platform,
    });
    return {
      status: 200,
      body: {
        deviceId: device.deviceId,
        deviceToken,
        serverId,
        ...(certPinSha256 ? { certPinSha256 } : {}),
      },
    };
  }

  // 2. POST /api/companion/pair/start (desktop/server admin only)
  if (method === "POST" && sub === "/pair/start") {
    if (!host.isServerAuthorized) {
      return forbidden("Only a desktop/admin session may start device pairing.");
    }
    const assistant = host.assistant(true);
    if (!assistant) {
      return { status: 503, body: { error: "The assistant database could not be opened.", kind: "assistant_unavailable" } };
    }
    const serverId = host.companionStore.ensureServerId(assistant.store);
    await host.ensureTls();
    const conn = await host.connectivity();
    const { pairCode, expiresAt } = host.companionStore.createPairingChallenge();
    const qrPayload = JSON.stringify({
      v: 1,
      serverId,
      pairCode,
      lanUrls: conn.lanUrls,
      ...(conn.remoteUrl ? { remoteUrl: conn.remoteUrl } : {}),
      ...(conn.certPinSha256 ? { certPinSha256: conn.certPinSha256 } : {}),
      expiresAt,
    });
    return {
      status: 200,
      body: { pairCode, expiresAt, qrPayload },
    };
  }

  // 3. GET /api/companion/devices (desktop/server admin only)
  if (method === "GET" && sub === "/devices") {
    if (!host.isServerAuthorized) {
      return forbidden("Only a desktop/admin session may list paired devices.");
    }
    const assistant = host.assistant(false);
    return {
      status: 200,
      body: { devices: host.companionStore.listDevices(assistant?.store ?? null) },
    };
  }

  // 4. POST /api/companion/devices/:id/revoke (admin OR self-revoking device)
  const revokeMatch = sub.match(/^\/devices\/([A-Za-z0-9_-]{1,80})\/revoke$/);
  if (method === "POST" && revokeMatch) {
    const targetId = revokeMatch[1] as string;
    const isSelfDevice = host.auth?.kind === "device" && host.auth.deviceId === targetId;
    if (!host.isServerAuthorized && !isSelfDevice) {
      return forbidden("You do not have permission to revoke that device.");
    }
    const assistant = host.assistant(false);
    const revoked = host.companionStore.revokeDevice(assistant?.store ?? null, targetId);
    if (!revoked) {
      return { status: 404, body: { error: "Paired device not found.", kind: "not_found" } };
    }
    host.closeDeviceStreams?.(targetId);
    await host.voiceService().closeDeviceCalls(targetId, "device revoked");
    host.emit({ type: "companion-device-revoked", deviceId: targetId });
    return { status: 200, body: { ok: true } };
  }

  // 5. GET /api/companion/connectivity (authorized desktop or device)
  if (method === "GET" && sub === "/connectivity") {
    const conn = await host.connectivity();
    return { status: 200, body: conn };
  }

  // 5b. GET /api/companion/fleet (authorized desktop or device)
  if (method === "GET" && sub === "/fleet") {
    if (!host.isServerAuthorized && host.auth?.kind !== "device") {
      return forbidden("Authentication is required to inspect tailnet machines.");
    }
    if (!host.fleet) {
      return { status: 503, body: { error: "Fleet discovery is unavailable." } };
    }
    const force = req.query.get("refresh") === "1" || req.query.get("refresh") === "true";
    return { status: 200, body: await host.fleet(force) };
  }

  // 5c. POST /api/companion/fleet/sync (admin only)
  if (method === "POST" && sub === "/fleet/sync") {
    if (!host.isServerAuthorized) {
      return forbidden("Only a desktop/admin session may sync remote tailnet model accounts.");
    }
    if (!host.syncFleet) {
      return { status: 503, body: { error: "Fleet sync is unavailable." } };
    }
    return { status: 200, body: await host.syncFleet() };
  }

  // 5c-2. GET /api/companion/local-runtime/status (sanitized for desktop or paired device)
  if (method === "GET" && sub === "/local-runtime/status") {
    if (!host.isServerAuthorized && host.auth?.kind !== "device") {
      return forbidden("Authentication is required to inspect local runtime status.");
    }
    if (!host.localRuntimeStatus) {
      return { status: 503, body: { error: "Local runtime status is unavailable." } };
    }
    const refresh = req.query.get("refresh") === "1" || req.query.get("refresh") === "true";
    const status = await host.localRuntimeStatus(refresh);
    return { status: 200, body: sanitizeLocalRuntimeStatusForDevice(status) ?? status };
  }

  // 5c-3. POST /api/companion/local-runtime/load (desktop or paired device)
  if (method === "POST" && sub === "/local-runtime/load") {
    if (!host.isServerAuthorized && host.auth?.kind !== "device") {
      return forbidden("Authentication is required to load a local model.");
    }
    if (!host.loadLocalModel) {
      return { status: 503, body: { error: "Local runtime loading is unavailable." } };
    }
    const body = await req.body();
    const model = strOpt(body["model"]);
    if (!model) {
      return badRequest("model is required.", "model");
    }
    let gpuIds: number[] | null | undefined;
    if (body["gpuIds"] !== undefined) {
      if (body["gpuIds"] === null) {
        gpuIds = null;
      } else if (Array.isArray(body["gpuIds"])) {
        const parsedGpus: number[] = [];
        for (const item of body["gpuIds"]) {
          if (typeof item !== "number" || !Number.isInteger(item) || item < 0) {
            return badRequest("gpuIds must be non-negative integers.", "gpuIds");
          }
          parsedGpus.push(item);
        }
        gpuIds = parsedGpus;
      } else {
        return badRequest("gpuIds must be an array of integers or null.", "gpuIds");
      }
    }
    let contextLength: number | undefined;
    if (body["contextLength"] !== undefined) {
      const n = typeof body["contextLength"] === "number" ? body["contextLength"] : Number(body["contextLength"]);
      if (!Number.isInteger(n) || n < 512) {
        return badRequest("contextLength must be an integer >= 512.", "contextLength");
      }
      contextLength = n;
    }
    let parallelSlots: number | undefined;
    if (body["parallelSlots"] !== undefined) {
      const n = typeof body["parallelSlots"] === "number" ? body["parallelSlots"] : Number(body["parallelSlots"]);
      if (!Number.isInteger(n) || n < 1 || n > 16) {
        return badRequest("parallelSlots must be an integer between 1 and 16.", "parallelSlots");
      }
      parallelSlots = n;
    }
    let kvCacheType: "f16" | "q8_0" | "q4_0" | undefined;
    if (body["kvCacheType"] !== undefined) {
      if (body["kvCacheType"] !== "f16" && body["kvCacheType"] !== "q8_0" && body["kvCacheType"] !== "q4_0") {
        return badRequest('kvCacheType must be "f16", "q8_0", or "q4_0".', "kvCacheType");
      }
      kvCacheType = body["kvCacheType"];
    }
    const keepExisting = body["keepExisting"] === true ? true : body["keepExisting"] === false ? false : undefined;
    try {
      const result = await host.loadLocalModel({
        model,
        ...(gpuIds !== undefined ? { gpuIds } : {}),
        ...(contextLength !== undefined ? { contextLength } : {}),
        ...(parallelSlots !== undefined ? { parallelSlots } : {}),
        ...(kvCacheType !== undefined ? { kvCacheType } : {}),
        ...(keepExisting !== undefined ? { keepExisting } : {}),
      });
      const rawStatus = result["status"] && typeof result["status"] === "object" ? result["status"] : result;
      const rawInst = result["instance"] ?? result["loadedInstance"];
      const sanitizedInstance = rawInst !== undefined ? sanitizeLocalRuntimeInstanceForDevice(rawInst) : null;
      const sanitizedStatus = sanitizeLocalRuntimeStatusForDevice(rawStatus) ?? rawStatus;
      return {
        status: 200,
        body: {
          ok: true,
          ...(sanitizedInstance ? { instance: sanitizedInstance } : {}),
          status: sanitizedStatus,
        },
      };
    } catch (err) {
      if (err instanceof RuntimeBusyError) {
        return {
          status: 409,
          body: {
            error: err.message,
            kind: "runtime_busy",
            retryable: err.retryable,
            ...(err.details ? { details: err.details } : {}),
          },
        };
      }
      if (err instanceof RuntimeModelNotFoundError) {
        return { status: 404, body: { error: err.message, kind: "not_found" } };
      }
      if (err instanceof RuntimeValidationError) {
        return badRequest(err.message);
      }
      throw err;
    }
  }

  // 5c-4. POST /api/companion/local-runtime/unload (desktop or paired device)
  if (method === "POST" && sub === "/local-runtime/unload") {
    if (!host.isServerAuthorized && host.auth?.kind !== "device") {
      return forbidden("Authentication is required to unload a local model.");
    }
    if (!host.unloadLocalModel) {
      return { status: 503, body: { error: "Local runtime unloading is unavailable." } };
    }
    const body = await req.body();
    const all = body["all"] === true;
    const model = strOpt(body["model"]) ?? undefined;
    const instanceKey = strOpt(body["instanceKey"]) ?? undefined;
    if (!all && !model && !instanceKey) {
      return badRequest("Provide model, instanceKey, or all: true.", "model");
    }
    try {
      const result = await host.unloadLocalModel({
        ...(all ? { all: true } : {}),
        ...(model ? { model } : {}),
        ...(instanceKey ? { instanceKey } : {}),
      });
      const rawStatus = result["status"] && typeof result["status"] === "object" ? result["status"] : result;
      const unloaded = typeof result["unloaded"] === "number" ? result["unloaded"] : undefined;
      const sanitizedStatus = sanitizeLocalRuntimeStatusForDevice(rawStatus) ?? rawStatus;
      return {
        status: 200,
        body: {
          ok: true,
          ...(unloaded !== undefined ? { unloaded } : {}),
          status: sanitizedStatus,
        },
      };
    } catch (err) {
      if (err instanceof RuntimeBusyError) {
        return {
          status: 409,
          body: {
            error: err.message,
            kind: "runtime_busy",
            retryable: err.retryable,
            ...(err.details ? { details: err.details } : {}),
          },
        };
      }
      if (err instanceof RuntimeModelNotFoundError) {
        return { status: 404, body: { error: err.message, kind: "not_found" } };
      }
      if (err instanceof RuntimeValidationError) {
        return badRequest(err.message);
      }
      throw err;
    }
  }

  // 5d. GET /api/companion/orchestrator/runs (read-only sanitized Run Monitor snapshot for desktop or paired device)
  if (method === "GET" && sub === "/orchestrator/runs") {
    if (!host.isServerAuthorized && host.auth?.kind !== "device") {
      return forbidden("Authentication is required to inspect orchestrator runs.");
    }
    const limit = parseNonNegInt(req.query.get("limit"), 20, 50);
    if (limit === null || limit < 1) {
      return badRequest("limit must be an integer between 1 and 50.", "limit");
    }
    const runs = host.orchestratorRuns ? await host.orchestratorRuns(limit) : [];
    return { status: 200, body: { runs } };
  }

  // 5e. GET /api/companion/providers (read-only non-secret provider & subscription status summary)
  if (method === "GET" && sub === "/providers") {
    if (!host.isServerAuthorized && host.auth?.kind !== "device") {
      return forbidden("Authentication is required to inspect provider status.");
    }
    if (!host.companionProviders) {
      return { status: 200, body: { version: "", providers: [], activeDefault: null } };
    }
    return { status: 200, body: await host.companionProviders() };
  }

  // 6. POST /api/companion/connectivity/tunnel (admin only)
  if (method === "POST" && sub === "/connectivity/tunnel") {
    if (!host.isServerAuthorized) {
      return forbidden("Only a desktop/admin session may control the remote tunnel.");
    }
    const body = await req.body();
    const action = body["action"];
    if (action !== "start" && action !== "stop") {
      return badRequest('action must be "start" or "stop".', "action");
    }
    const rawMode = body["mode"];
    if (
      rawMode !== undefined &&
      rawMode !== "off" &&
      rawMode !== "cloudflared" &&
      rawMode !== "tailscale" &&
      rawMode !== "external"
    ) {
      return badRequest('mode must be "off", "cloudflared", "tailscale", or "external".', "mode");
    }
    const remoteUrl = strOpt(body["remoteUrl"]) ?? undefined;
    let tailscalePort: number | undefined;
    if (body["tailscalePort"] !== undefined) {
      const portNum = typeof body["tailscalePort"] === "number" ? body["tailscalePort"] : Number(body["tailscalePort"]);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return badRequest("tailscalePort must be an integer between 1 and 65535.", "tailscalePort");
      }
      tailscalePort = portNum;
    }
    const conn = await host.controlTunnel({
      action,
      ...(rawMode ? { mode: rawMode } : {}),
      ...(remoteUrl ? { remoteUrl } : {}),
      ...(tailscalePort !== undefined ? { tailscalePort } : {}),
    });
    return { status: 200, body: conn };
  }

  // 7. GET /api/companion/sync
  if (method === "GET" && sub === "/sync") {
    const sinceSeq = parseNonNegInt(req.query.get("sinceSeq"), 0);
    const sessionCursor = parseNonNegInt(req.query.get("sessionCursor"), 0);
    const limit = parseNonNegInt(req.query.get("limit"), 500, 2000);
    if (sinceSeq === null || sessionCursor === null || limit === null || limit < 1) {
      return badRequest("sinceSeq, sessionCursor, and limit must be valid integers.");
    }
    const queryDeviceId = req.query.get("deviceId");
    let effectiveDeviceId: string | null = queryDeviceId && queryDeviceId.trim() ? queryDeviceId.trim() : null;
    if (host.auth?.kind === "device") {
      if (effectiveDeviceId && effectiveDeviceId !== host.auth.deviceId) {
        return forbidden("deviceId does not match authenticated device token.");
      }
      effectiveDeviceId = host.auth.deviceId;
    }
    const assistant = host.assistant(true);
    if (!assistant) {
      return { status: 503, body: { error: "The assistant database could not be opened.", kind: "assistant_unavailable" } };
    }
    const data = pullCompanionSync(
      {
        assistant,
        daemonStore: host.daemonStore,
        companionStore: host.companionStore,
        authorizations: host.authorizations(),
        sessionSummary: host.sessionSummary,
        sessionApprovals: host.sessionApprovals,
        ...(host.connectorApprovals ? { connectorApprovals: host.connectorApprovals } : {}),
        ...(host.connectorProposals ? { connectorProposals: host.connectorProposals } : {}),
        offsetMinutes: host.offsetMinutes,
        emit: host.emit,
        notifySessionsChange: host.notifySessionsChange,
      },
      { sinceSeq, sessionCursor, limit, deviceId: effectiveDeviceId },
    );
    return { status: 200, body: data };
  }

  // 8. POST /api/companion/sync/turns
  if (method === "POST" && sub === "/sync/turns") {
    const body = await req.body();
    const bodyDeviceId = strOpt(body["deviceId"]);
    let effectiveDeviceId: string | null = bodyDeviceId;
    if (host.auth?.kind === "device") {
      if (bodyDeviceId && bodyDeviceId !== host.auth.deviceId) {
        return forbidden("deviceId does not match authenticated device token.");
      }
      effectiveDeviceId = host.auth.deviceId;
    }
    if (!effectiveDeviceId) {
      return badRequest("deviceId is required.", "deviceId");
    }
    const assistant = host.assistant(true);
    if (!assistant) {
      return { status: 503, body: { error: "The assistant database could not be opened.", kind: "assistant_unavailable" } };
    }
    try {
      const result = commitCompanionTurns(
        {
          assistant,
          daemonStore: host.daemonStore,
          companionStore: host.companionStore,
          authorizations: host.authorizations(),
          sessionSummary: host.sessionSummary,
          sessionApprovals: host.sessionApprovals,
          offsetMinutes: host.offsetMinutes,
          emit: host.emit,
          notifySessionsChange: host.notifySessionsChange,
        },
        effectiveDeviceId,
        body["turns"],
      );
      return { status: 200, body: result };
    } catch (error) {
      if (error instanceof ValidationError) {
        return badRequest(error.message, error.field);
      }
      throw error;
    }
  }

  // 9. POST /api/companion/conversations/:id/turns
  const turnMatch = sub.match(/^\/conversations\/([A-Za-z0-9_-]{1,80})\/turns$/);
  if (method === "POST" && turnMatch) {
    const conversationId = turnMatch[1] as string;
    const body = await req.body();
    const text = typeof body["text"] === "string" ? body["text"] : "";
    if (!text.trim()) {
      return badRequest("text is required.", "text");
    }
    if (text.length > 32_000) {
      return badRequest("text is too long.", "text");
    }
    const bodyDeviceId = strOpt(body["deviceId"]);
    if (host.auth?.kind === "device" && bodyDeviceId && bodyDeviceId !== host.auth.deviceId) {
      return forbidden("deviceId does not match authenticated device token.");
    }
    const effectiveDeviceId = host.auth?.kind === "device" ? host.auth.deviceId : bodyDeviceId;
    if (effectiveDeviceId) {
      const assistant = host.assistant(true);
      if (!assistant) {
        return { status: 503, body: { error: "The assistant database could not be opened.", kind: "assistant_unavailable" } };
      }
      if (!host.companionStore.hasDevice(assistant.store, effectiveDeviceId)) {
        return badRequest("Unknown paired deviceId.", "deviceId");
      }
    }
    const source = body["source"] === "voice" ? "voice" : "text";
    const project = body["project"] === null ? null : strOpt(body["project"]) ?? undefined;
    const activeSessionId = body["activeSessionId"] === null ? null : strOpt(body["activeSessionId"]) ?? undefined;
    const createIfMissing = body["createIfMissing"] === true;
    const clientTurnId = strOpt(body["clientTurnId"]);
    const title = strOpt(body["title"]);
    try {
      const result = await host.voiceService().runConnectedTurn({
        conversationId,
        text,
        source,
        ...(project !== undefined ? { project } : {}),
        ...(activeSessionId !== undefined ? { activeSessionId } : {}),
        createIfMissing,
        clientTurnId,
        deviceId: effectiveDeviceId,
        title,
      });
      return { status: 200, body: result };
    } catch (error) {
      if (error instanceof NotFoundError) {
        return { status: 404, body: { error: error.message, kind: "not_found" } };
      }
      if (error instanceof ValidationError) {
        return badRequest(error.message, error.field);
      }
      if (error instanceof VoiceUnavailableError) {
        return { status: error.status, body: { error: error.message, kind: "voice_unavailable" } };
      }
      throw error;
    }
  }

  // 10. POST /api/companion/approvals/:id/decide
  const approvalMatch = sub.match(/^\/approvals\/([A-Za-z0-9_-]{1,120})\/decide$/);
  if (method === "POST" && approvalMatch) {
    const approvalId = approvalMatch[1] as string;
    const body = await req.body();
    if (typeof body["allow"] !== "boolean") {
      return badRequest("allow must be a boolean.", "allow");
    }
    const hub = host.authorizations();
    const res = await hub.decide(approvalId, body["allow"]);
    return {
      status: 200,
      body: {
        ok: res.ok,
        message: res.message,
        pending: hub.list(),
      },
    };
  }

  return { status: 404, body: { error: "No such companion route.", kind: "not_found" } };
}
