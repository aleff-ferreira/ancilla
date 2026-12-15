import type {
  ModelLocality,
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorHardwareGpu,
  OrchestratorHardwareHost,
  OrchestratorHardwareInfo,
  ProviderId,
  ReasoningEffort,
} from "@ancilla/daemon";
import {
  buildSmartPresets,
  inferAgentCapabilityProfile,
  makeModelRefKey,
} from "@ancilla/daemon";
import { isLocalOrPrivateNetworkUrl, isLocalOrTailscaleUrl } from "../companion/fleet.js";
import { estimateModelVramMiB, type LocalRuntimeManager, type LocalRuntimeStatusSnapshot } from "../runtime/manager.js";

const PROVIDER_CATALOG_TIMEOUT_MS = 6_000;

export interface ProviderSummaryAccount {
  id: string;
  name: string;
  providerId?: ProviderId;
  hasLogin?: boolean;
  apiKind?: "openai" | "anthropic" | "google" | null;
  apiBaseUrl?: string | null;
  hasApiKey?: boolean;
  defaultModelId?: string | null;
  customModels?: string[];
  auth?: {
    state?: string;
    summary?: string | null;
  };
}

export interface ProviderSummaryEntry {
  id: ProviderId;
  displayName: string;
  binary?: { available?: boolean };
  defaultAuth?: { state?: string; summary?: string | null };
  accounts?: ProviderSummaryAccount[];
}

export interface OrchestratorCatalogHost {
  listProviders(refresh: boolean): Promise<{ providers: ProviderSummaryEntry[] }>;
  resolveModelsForScope(providerId: ProviderId, accountId: string | null, force: boolean): Promise<{ models: unknown }>;
  localRuntime?: LocalRuntimeManager | null;
  getClusterHardware?(refresh: boolean): Promise<OrchestratorHardwareInfo | null>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function extractRawModels(payload: unknown): Record<string, unknown>[] {
  const rec = asRecord(payload);
  if (!rec) return Array.isArray(payload) ? (payload as Record<string, unknown>[]) : [];
  const inner = asRecord(rec["models"]);
  if (inner && Array.isArray(inner["models"])) {
    return inner["models"].filter((m): m is Record<string, unknown> => Boolean(asRecord(m)));
  }
  if (Array.isArray(rec["models"])) {
    return rec["models"].filter((m): m is Record<string, unknown> => Boolean(asRecord(m)));
  }
  return [];
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function classifyLocality(providerId: ProviderId, accountId: string | null, apiBaseUrl?: string | null): ModelLocality {
  if (providerId !== "api") return "cloud";
  if (accountId === "api-mesh-local") return "local";
  if (accountId && accountId.startsWith("api-mesh-")) return "tailnet";
  if (!apiBaseUrl) return "cloud";
  try {
    const host = new URL(apiBaseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "local";
    if (isLocalOrTailscaleUrl(apiBaseUrl)) return "tailnet";
    if (isLocalOrPrivateNetworkUrl(apiBaseUrl)) return "local";
  } catch {
    // default cloud
  }
  return "cloud";
}

function parseEfforts(raw: Record<string, unknown>): ReasoningEffort[] {
  const valid = new Set<string>(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  const sources = [raw["supportedReasoningEfforts"], raw["reasoningEffortVariants"], raw["variants"]];
  const out: ReasoningEffort[] = [];
  for (const src of sources) {
    if (!Array.isArray(src)) continue;
    for (const item of src) {
      if (typeof item === "string" && valid.has(item) && !out.includes(item as ReasoningEffort)) {
        out.push(item as ReasoningEffort);
      }
    }
    if (out.length > 0) break;
  }
  return out;
}

function normalizeHostSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "local"
  );
}

function hardwareFromLocalStatus(status: LocalRuntimeStatusSnapshot | null): OrchestratorHardwareInfo {
  const gpus: OrchestratorHardwareGpu[] = (status?.hardware.gpus ?? []).map((g) => ({
    index: g.index,
    name: g.name,
    memoryUsedMiB: g.memoryUsedMiB,
    memoryTotalMiB: g.memoryTotalMiB,
    utilizationPct: g.utilizationPct,
    temperatureC: g.temperatureC,
    ...(g.powerDrawW !== undefined ? { powerDrawW: g.powerDrawW } : {}),
  }));
  const totalGpuVramMiB = gpus.reduce((sum, g) => sum + g.memoryTotalMiB, 0);
  const now = Date.now();
  const sampledAt = status?.sampledAt ?? status?.hardware.sampledAt ?? status?.updatedAt ?? now;
  const telemetryAgeMs = status?.hardware.telemetryAgeMs ?? Math.max(0, now - sampledAt);
  const hostname = status?.hardware.hostname?.trim() || "local";
  const hosts: OrchestratorHardwareHost[] = [
    {
      hostId: normalizeHostSlug(hostname),
      hostname,
      accountId: "api-mesh-local",
      locality: "local",
      gpuCount: gpus.length,
      totalGpuVramMiB,
      gpus,
      sampledAt,
      telemetryAgeMs,
      circuitState: "closed",
      circuitOpen: false,
      online: true,
      rttMs: 0,
    },
  ];
  return {
    gpuCount: gpus.length,
    totalGpuVramMiB,
    gpus,
    hosts,
    sampledAt,
    telemetryAgeMs,
  };
}

interface CatalogTarget {
  providerId: ProviderId;
  providerDisplayName: string;
  accountId: string | null;
  accountLabel: string;
  locality: ModelLocality;
  available: boolean;
  unavailableReason: string | null;
  fallbackCustomModels: string[];
}

function collectCatalogTargets(providers: readonly ProviderSummaryEntry[]): CatalogTarget[] {
  const targets: CatalogTarget[] = [];

  for (const prov of providers) {
    const accounts = prov.accounts ?? [];
    if (prov.id === "api") {
      for (const acct of accounts) {
        const locality = classifyLocality("api", acct.id, acct.apiBaseUrl);
        const needsKey = !acct.hasApiKey && acct.id !== "api-mesh-local" && !isLocalOrPrivateNetworkUrl(acct.apiBaseUrl ?? "");
        const fallbackCustom = [
          ...(acct.defaultModelId ? [acct.defaultModelId] : []),
          ...(acct.customModels ?? []),
        ];
        targets.push({
          providerId: "api",
          providerDisplayName: prov.displayName,
          accountId: acct.id,
          accountLabel: acct.name,
          locality,
          available: !needsKey,
          unavailableReason: needsKey ? "API key required in Settings" : null,
          fallbackCustomModels: [...new Set(fallbackCustom.filter(Boolean))],
        });
      }
      continue;
    }

    const binReady = prov.binary?.available === true;
    const defaultAuthState = prov.defaultAuth?.state ?? "unknown";
    const defaultReady =
      binReady &&
      defaultAuthState !== "unauthenticated" &&
      defaultAuthState !== "missing-key";

    // Include default login for installed CLI/ACP providers (skip unauthenticated/uninstalled unless ready accounts exist).
    if (binReady && defaultReady) {
      targets.push({
        providerId: prov.id,
        providerDisplayName: prov.displayName,
        accountId: null,
        accountLabel: prov.displayName,
        locality: "cloud",
        available: true,
        unavailableReason: null,
        fallbackCustomModels: [],
      });
    }

    for (const acct of accounts) {
      const acctReady =
        prov.id === "muse"
          ? binReady && acct.hasLogin === true
          : binReady && acct.auth?.state !== "unauthenticated" && acct.auth?.state !== "missing-key";
      if (!acctReady) continue;
      targets.push({
        providerId: prov.id,
        providerDisplayName: prov.displayName,
        accountId: acct.id,
        accountLabel: `${prov.displayName} · ${acct.name}`,
        locality: "cloud",
        available: true,
        unavailableReason: null,
        fallbackCustomModels: acct.defaultModelId ? [acct.defaultModelId] : [],
      });
    }
  }

  return targets;
}

/**
 * Aggregates every selectable model across all ready providers, accounts, and the local GPU runtime,
 * enriching each entry with live capability dossiers, GPU residency metadata, and smart presets.
 */
export async function buildOrchestratorCatalog(
  host: OrchestratorCatalogHost,
  opts: { refresh?: boolean } = {},
): Promise<OrchestratorCatalogSnapshot> {
  const refresh = opts.refresh === true;
  const [providersView, localStatus] = await Promise.all([
    host.listProviders(refresh),
    host.localRuntime ? host.localRuntime.status({ refresh }).catch(() => null) : Promise.resolve(null),
  ]);

  const localModelsById = new Map<string, NonNullable<LocalRuntimeStatusSnapshot["models"]>[number]>();
  const residentGpusByModel = new Map<string, number[]>();
  const parallelSlotsByModel = new Map<string, number>();
  if (localStatus) {
    for (const m of localStatus.models) {
      localModelsById.set(m.id.toLowerCase(), m);
    }
    for (const inst of localStatus.instances) {
      if (inst.status === "stopping") continue;
      const gpus = [...inst.gpuIds];
      const liveSlots = inst.backend === "transformers" ? 1 : Math.max(1, Math.trunc(inst.parallelSlots || 1));
      residentGpusByModel.set(inst.modelId.toLowerCase(), gpus);
      residentGpusByModel.set(inst.canonicalId.toLowerCase(), gpus);
      parallelSlotsByModel.set(inst.modelId.toLowerCase(), liveSlots);
      parallelSlotsByModel.set(inst.canonicalId.toLowerCase(), liveSlots);
      for (const alias of inst.aliases) {
        residentGpusByModel.set(alias.toLowerCase(), gpus);
        parallelSlotsByModel.set(alias.toLowerCase(), liveSlots);
      }
    }
  }

  const targets = collectCatalogTargets(providersView.providers);
  const [resolvedLists, clusterHardware] = await Promise.all([
    Promise.all(
      targets.map(async (target) => {
        const fetched = await withTimeout(
          host.resolveModelsForScope(target.providerId, target.accountId, refresh),
          PROVIDER_CATALOG_TIMEOUT_MS,
        );
        const rawModels = fetched ? extractRawModels(fetched) : [];
        return { target, rawModels };
      }),
    ),
    host.getClusterHardware ? host.getClusterHardware(refresh).catch(() => null) : Promise.resolve(null),
  ]);

  const entries: OrchestratorCatalogEntry[] = [];
  const seenRefKeys = new Set<string>();

  for (const { target, rawModels } of resolvedLists) {
    const scopeRecords: Record<string, unknown>[] =
      rawModels.length > 0
        ? rawModels
        : target.fallbackCustomModels.map((id) => ({ modelId: id, displayLabel: id }));

    // Track canonical IDs that already have a friendly alias inside this same local or tailnet account so we
    // can flag raw canonical duplicate entries (never hiding them, while keeping default views crisp).
    const stripQuantSuffix = (rawId: string): string => {
      if (/^[A-Za-z]:[\\/]/.test(rawId)) return rawId;
      const colonIdx = rawId.indexOf(":");
      return colonIdx > 0 ? rawId.slice(0, colonIdx).trim() : rawId;
    };
    const readStrField = (rec: Record<string, unknown>, ...keys: string[]): string | null => {
      for (const k of keys) {
        const val = rec[k];
        if (typeof val === "string" && val.trim()) return val.trim();
      }
      return null;
    };
    const aliasedCanonicals = new Set<string>();
    if (target.locality === "local" && localStatus) {
      for (const m of localStatus.models) {
        if (m.aliasFor) {
          aliasedCanonicals.add(m.canonicalId.toLowerCase());
          aliasedCanonicals.add(m.aliasFor.toLowerCase());
          aliasedCanonicals.add(stripQuantSuffix(m.aliasFor).toLowerCase());
        }
      }
    }
    if (target.locality === "local" || target.locality === "tailnet") {
      for (const raw of scopeRecords) {
        const rawAliasFor = readStrField(raw, "aliasFor", "alias_for");
        if (!rawAliasFor) continue;
        const rawCanonicalId = readStrField(raw, "canonicalId", "canonical_id");
        aliasedCanonicals.add((rawCanonicalId ?? stripQuantSuffix(rawAliasFor)).toLowerCase());
        aliasedCanonicals.add(rawAliasFor.toLowerCase());
        aliasedCanonicals.add(stripQuantSuffix(rawAliasFor).toLowerCase());
      }
    }

    for (const raw of scopeRecords) {
      const modelId = typeof raw["modelId"] === "string" ? raw["modelId"].trim() : "";
      if (!modelId) continue;

      const refKey = makeModelRefKey(target.providerId, target.accountId, modelId);
      if (seenRefKeys.has(refKey)) continue;
      seenRefKeys.add(refKey);

      const localMeta = target.locality === "local" ? (localModelsById.get(modelId.toLowerCase()) ?? null) : null;
      const rawCanonicalId = readStrField(raw, "canonicalId", "canonical_id");
      const rawAliasFor = readStrField(raw, "aliasFor", "alias_for");
      const canonicalId =
        localMeta?.canonicalId ??
        rawCanonicalId ??
        (rawAliasFor ? stripQuantSuffix(rawAliasFor) : null);
      const aliasFor = localMeta?.aliasFor ?? rawAliasFor;
      const effectiveCanonForDup = (canonicalId ?? modelId).toLowerCase();
      const effectiveCanonStripped = stripQuantSuffix(canonicalId ?? modelId).toLowerCase();
      const isCanonicalDuplicate = Boolean(
        (target.locality === "local" || target.locality === "tailnet") &&
          !aliasFor &&
          (aliasedCanonicals.has(effectiveCanonForDup) || aliasedCanonicals.has(effectiveCanonStripped)),
      );

      const displayLabel =
        typeof raw["displayLabel"] === "string" && raw["displayLabel"].trim()
          ? raw["displayLabel"].trim()
          : (localMeta?.displayName ?? modelId);
      const description =
        typeof raw["description"] === "string" && raw["description"].trim()
          ? raw["description"].trim()
          : (localMeta?.description ?? null);

      const contextLimit =
        typeof raw["contextLimit"] === "number" && Number.isFinite(raw["contextLimit"])
          ? raw["contextLimit"]
          : typeof raw["contextWindowTokens"] === "number" && Number.isFinite(raw["contextWindowTokens"])
            ? raw["contextWindowTokens"]
            : (localMeta?.contextLength ?? null);

      const capabilities = Array.isArray(raw["capabilities"])
        ? raw["capabilities"].filter((c): c is string => typeof c === "string")
        : [];
      const efforts = parseEfforts(raw);
      const rawDefaultEffort = typeof raw["defaultReasoningEffort"] === "string" ? (raw["defaultReasoningEffort"] as ReasoningEffort) : null;
      const rawEstimatedVram =
        typeof raw["estimatedVramMiB"] === "number" && Number.isFinite(raw["estimatedVramMiB"]) && raw["estimatedVramMiB"] > 0
          ? Math.round(raw["estimatedVramMiB"])
          : typeof raw["estimated_vram_mib"] === "number" && Number.isFinite(raw["estimated_vram_mib"]) && raw["estimated_vram_mib"] > 0
            ? Math.round(raw["estimated_vram_mib"])
            : null;
      const estimatedVramMiB = localMeta ? estimateModelVramMiB(localMeta) : rawEstimatedVram;
      const residentGpus =
        target.locality === "local"
          ? (residentGpusByModel.get(modelId.toLowerCase()) ??
              (canonicalId ? residentGpusByModel.get(canonicalId.toLowerCase()) : undefined) ??
              [])
          : [];
      const rawParallelSlots =
        typeof raw["parallelSlots"] === "number" && Number.isFinite(raw["parallelSlots"]) && raw["parallelSlots"] >= 1
          ? Math.trunc(raw["parallelSlots"])
          : typeof raw["parallel_slots"] === "number" && Number.isFinite(raw["parallel_slots"]) && raw["parallel_slots"] >= 1
            ? Math.trunc(raw["parallel_slots"])
            : null;
      const parallelSlots =
        target.locality === "local"
          ? (parallelSlotsByModel.get(modelId.toLowerCase()) ??
              (canonicalId ? parallelSlotsByModel.get(canonicalId.toLowerCase()) : undefined) ??
              (localMeta ? (localMeta.backend === "transformers" ? 1 : (localMeta.loadSettings.parallelSlots ?? null)) : null) ??
              rawParallelSlots)
          : rawParallelSlots;

      const profile = inferAgentCapabilityProfile({
        providerId: target.providerId,
        modelId,
        canonicalId,
        displayLabel,
        description,
        contextLimit,
        supportsTools: typeof raw["supportsTools"] === "boolean" ? raw["supportsTools"] : localMeta?.supportsTools,
        isConversational: typeof raw["isConversational"] === "boolean" ? raw["isConversational"] : localMeta?.isConversational,
        supportedReasoningEfforts: efforts.length > 0 ? efforts : localMeta?.supportedReasoningEfforts,
        defaultReasoningEffort: rawDefaultEffort ?? localMeta?.defaultReasoningEffort ?? null,
        modelFamily: typeof raw["modelFamily"] === "string" ? raw["modelFamily"] : localMeta?.modelFamily,
        capabilities,
        hasVision:
          typeof raw["hasVision"] === "boolean"
            ? raw["hasVision"]
            : typeof raw["has_vision"] === "boolean"
              ? raw["has_vision"]
              : localMeta?.hasVision,
        isMoe:
          typeof raw["isMoe"] === "boolean"
            ? raw["isMoe"]
            : typeof raw["is_moe"] === "boolean"
              ? raw["is_moe"]
              : localMeta?.isMoe,
        sizeBytes: localMeta?.sizeBytes ?? null,
        estimatedVramMiB,
        residentGpus,
        parallelSlots,
        locality: target.locality,
      });

      entries.push({
        refKey,
        providerId: target.providerId,
        providerDisplayName: target.providerDisplayName,
        accountId: target.accountId,
        accountLabel: target.accountLabel,
        modelId,
        canonicalId,
        displayLabel,
        description,
        locality: target.locality,
        available: target.available && raw["ready"] !== false,
        unavailableReason: target.unavailableReason ?? (raw["ready"] === false ? "Model weights not ready" : null),
        isCanonicalDuplicate,
        aliasFor,
        profile,
      });
    }
  }

  const fallbackHardware = hardwareFromLocalStatus(localStatus);
  const patchedClusterHosts =
    clusterHardware?.hosts && clusterHardware.hosts.length > 0
      ? clusterHardware.hosts.map((host, idx) =>
          (host.locality === "local" || idx === 0) &&
          host.gpus.length === 0 &&
          fallbackHardware.gpus.length > 0
            ? {
                ...host,
                gpuCount: fallbackHardware.gpuCount,
                totalGpuVramMiB: fallbackHardware.totalGpuVramMiB,
                gpus: fallbackHardware.gpus,
              }
            : host,
        )
      : fallbackHardware.hosts;
  const hardware: OrchestratorHardwareInfo = clusterHardware
    ? {
        ...clusterHardware,
        ...(clusterHardware.gpuCount === 0 && fallbackHardware.gpuCount > 0
          ? {
              gpuCount: fallbackHardware.gpuCount,
              totalGpuVramMiB: fallbackHardware.totalGpuVramMiB,
              gpus: fallbackHardware.gpus,
            }
          : {}),
        hosts: patchedClusterHosts,
        sampledAt: clusterHardware.sampledAt ?? fallbackHardware.sampledAt,
        telemetryAgeMs: clusterHardware.telemetryAgeMs ?? fallbackHardware.telemetryAgeMs,
      }
    : fallbackHardware;
  const presets = buildSmartPresets(entries);

  return {
    models: entries,
    presets,
    hardware,
    updatedAt: Date.now(),
  };
}
