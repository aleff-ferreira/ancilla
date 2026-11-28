import { execFile } from "node:child_process";

/**
 * Short-lived least-privilege Google Compute Engine token acquisition via IAM Service Account Impersonation.
 *
 * Security invariants:
 * - Zero static service account JSON keys on disk.
 * - On Ancilla Cloud VMs, the attached VM identity (`ancilla-cloud-vm`) holds ZERO Compute Engine
 *   permissions and holds `roles/iam.serviceAccountTokenCreator` scoped solely to `ancilla-worker-ops`
 *   (which is CEL-restricted to `ancilla-worker-*` instances/disks and can never touch `ancilla-cloud-primary`).
 * - When `ANCILLA_GCE_WORKER_SA` (or GCE instance metadata `ancilla-worker-sa`) is configured,
 *   impersonation failures fail closed instead of falling back to `ancilla-cloud-vm`'s identity.
 */

export const GCE_METADATA_BASE_URL = "http://metadata.google.internal/computeMetadata/v1";
export const IAM_CREDENTIALS_BASE_URL = "https://iamcredentials.googleapis.com/v1";
export const GCE_COMPUTE_SCOPE = "https://www.googleapis.com/auth/compute";

const SA_EMAIL_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

export type GceTokenSource = "env" | "iam_impersonation" | "gce_metadata" | "gcloud_cli";

export interface AcquiredGceToken {
  accessToken: string;
  expiresAt: number;
  source: GceTokenSource;
  serviceAccount?: string;
}

export interface GceCliExec {
  (bin: string, args: string[], timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const DEFAULT_CLI_EXEC: GceCliExec = (bin, args, timeoutMs = 4_000) =>
  new Promise((resolveExec) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          resolveExec({
            exitCode: typeof error.code === "number" ? error.code : 1,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
          return;
        }
        resolveExec({ exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });

export function isValidServiceAccountEmail(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("?") || trimmed.includes("#")) {
    return false;
  }
  return SA_EMAIL_RX.test(trimmed);
}

async function fetchGceMetadataAttributeState(
  attribute: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ status: "found"; value: string } | { status: "absent" } | { status: "error"; detail: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${GCE_METADATA_BASE_URL}/instance/attributes/${encodeURIComponent(attribute)}`, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 1_500),
    });
    if (res.status === 404) return { status: "absent" };
    if (!res.ok) return { status: "error", detail: `HTTP ${res.status}` };
    const text = (await res.text()).trim();
    return text.length > 0 ? { status: "found", value: text } : { status: "absent" };
  } catch (error) {
    return { status: "error", detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function fetchGceMetadataAttribute(
  attribute: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<string | null> {
  const res = await fetchGceMetadataAttributeState(attribute, options);
  return res.status === "found" ? res.value : null;
}

export async function fetchGceMetadataToken(
  options: { fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number } = {},
): Promise<{ accessToken: string; expiresAt: number } | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  try {
    const res = await fetchImpl(`${GCE_METADATA_BASE_URL}/instance/service-accounts/default/token`, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 1_500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof data.access_token !== "string" || data.access_token.trim().length < 16) {
      return null;
    }
    const expiresInSec =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? data.expires_in
        : 3600;
    return {
      accessToken: data.access_token.trim(),
      expiresAt: now() + Math.floor(expiresInSec * 1000),
    };
  } catch {
    return null;
  }
}

export async function impersonateServiceAccount(
  sourceAccessToken: string,
  targetServiceAccount: string,
  options: {
    fetchImpl?: typeof fetch;
    now?: () => number;
    scopes?: readonly string[];
    lifetimeSeconds?: number;
    quotaProject?: string | null;
    timeoutMs?: number;
  } = {},
): Promise<{ accessToken: string; expiresAt: number; serviceAccount: string }> {
  const sa = targetServiceAccount.trim();
  if (!isValidServiceAccountEmail(sa)) {
    throw new Error(`Invalid target Google Cloud service account email: "${targetServiceAccount}".`);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const lifetimeSeconds = Math.max(60, Math.min(3600, Math.floor(options.lifetimeSeconds ?? 3600)));
  const scopes = options.scopes && options.scopes.length > 0 ? [...options.scopes] : [GCE_COMPUTE_SCOPE];

  const headers: Record<string, string> = {
    Authorization: `Bearer ${sourceAccessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (options.quotaProject && options.quotaProject.trim()) {
    headers["X-Goog-User-Project"] = options.quotaProject.trim();
  }

  const url = `${IAM_CREDENTIALS_BASE_URL}/projects/-/serviceAccounts/${encodeURIComponent(sa)}:generateAccessToken`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: scopes, lifetime: `${lifetimeSeconds}s` }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 8_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`IAM impersonation for ${sa} failed (HTTP ${res.status}): ${text.slice(0, 240)}`);
  }
  let parsed: { accessToken?: unknown; expireTime?: unknown };
  try {
    parsed = JSON.parse(text) as { accessToken?: unknown; expireTime?: unknown };
  } catch {
    throw new Error(`IAM impersonation for ${sa} returned invalid JSON.`);
  }
  if (typeof parsed.accessToken !== "string" || parsed.accessToken.trim().length < 16) {
    throw new Error(`IAM impersonation for ${sa} returned no accessToken.`);
  }
  const parsedExpiry = typeof parsed.expireTime === "string" ? Date.parse(parsed.expireTime) : Number.NaN;
  const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : now() + lifetimeSeconds * 1000;
  return {
    accessToken: parsed.accessToken.trim(),
    expiresAt,
    serviceAccount: sa,
  };
}

export interface AcquireGceTokenOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  cliExec?: GceCliExec;
  now?: () => number;
  allowEnvToken?: boolean;
  quotaProject?: string | null;
  scopes?: readonly string[];
  lifetimeSeconds?: number;
  log?: (line: string) => void;
}

/**
 * Acquires a short-lived Google Compute Engine access token, preferring least-privilege IAM Service
 * Account Impersonation (`ANCILLA_GCE_WORKER_SA` or GCE instance metadata `ancilla-worker-sa`).
 */
export async function acquireGceWorkerToken(options: AcquireGceTokenOptions = {}): Promise<AcquiredGceToken | null> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const cliExec = options.cliExec ?? DEFAULT_CLI_EXEC;
  const now = options.now ?? Date.now;

  if (options.allowEnvToken === true) {
    const envTok = env["GOOGLE_OAUTH_ACCESS_TOKEN"]?.trim();
    if (envTok && envTok.length >= 16) {
      return {
        accessToken: envTok,
        expiresAt: now() + 3600_000,
        source: "env",
      };
    }
  }

  const envWorkerSa = env["ANCILLA_GCE_WORKER_SA"]?.trim() ?? "";
  if (envWorkerSa && !isValidServiceAccountEmail(envWorkerSa)) {
    options.log?.(`gce-auth: ignoring invalid ANCILLA_GCE_WORKER_SA value`);
    return null;
  }

  // 1. GCE VM metadata server path (preferred on Ancilla Cloud VMs)
  const metaToken = await fetchGceMetadataToken({ fetchImpl, now });
  if (metaToken) {
    let targetSa = envWorkerSa;
    if (!targetSa) {
      const attrState = await fetchGceMetadataAttributeState("ancilla-worker-sa", { fetchImpl });
      if (attrState.status === "error") {
        options.log?.(
          `gce-auth: failed to query ancilla-worker-sa metadata (${attrState.detail}); refusing to fall back to default VM SA`,
        );
        return null;
      }
      if (attrState.status === "found") {
        targetSa = attrState.value;
      }
    }
    if (targetSa) {
      if (!isValidServiceAccountEmail(targetSa)) {
        options.log?.(`gce-auth: invalid ancilla-worker-sa metadata value; refusing to fall back to default VM SA`);
        return null;
      }
      try {
        // Do NOT pass X-Goog-User-Project with ancilla-cloud-vm's metadata token: ancilla-cloud-vm
        // intentionally lacks serviceusage.services.use and bills quota to its own project natively.
        const imp = await impersonateServiceAccount(metaToken.accessToken, targetSa, {
          fetchImpl,
          now,
          ...(options.scopes ? { scopes: options.scopes } : {}),
          ...(options.lifetimeSeconds !== undefined ? { lifetimeSeconds: options.lifetimeSeconds } : {}),
        });
        return {
          accessToken: imp.accessToken,
          expiresAt: imp.expiresAt,
          source: "iam_impersonation",
          serviceAccount: imp.serviceAccount,
        };
      } catch (error) {
        options.log?.(`gce-auth: ${error instanceof Error ? error.message : String(error)}`);
        // Fail closed: never silently fall back to ancilla-cloud-vm's zero-Compute default token.
        return null;
      }
    }
    return {
      accessToken: metaToken.accessToken,
      expiresAt: metaToken.expiresAt,
      source: "gce_metadata",
    };
  }

  // 2. Local developer workstation fallback (`gcloud` ADC or user credentials)
  let localSourceToken: string | null = null;
  const adc = await cliExec("gcloud", ["auth", "application-default", "print-access-token"], 4_000);
  if (adc.exitCode === 0 && adc.stdout.trim().length >= 16) {
    localSourceToken = adc.stdout.trim();
  } else {
    const userTok = await cliExec("gcloud", ["auth", "print-access-token"], 4_000);
    if (userTok.exitCode === 0 && userTok.stdout.trim().length >= 16) {
      localSourceToken = userTok.stdout.trim();
    }
  }

  if (!localSourceToken) return null;

  if (envWorkerSa) {
    try {
      const imp = await impersonateServiceAccount(localSourceToken, envWorkerSa, {
        fetchImpl,
        now,
        ...(options.scopes ? { scopes: options.scopes } : {}),
        ...(options.lifetimeSeconds !== undefined ? { lifetimeSeconds: options.lifetimeSeconds } : {}),
        ...(options.quotaProject ? { quotaProject: options.quotaProject } : {}),
      });
      return {
        accessToken: imp.accessToken,
        expiresAt: imp.expiresAt,
        source: "iam_impersonation",
        serviceAccount: imp.serviceAccount,
      };
    } catch (error) {
      options.log?.(`gce-auth: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  return {
    accessToken: localSourceToken,
    expiresAt: now() + 3600_000,
    source: "gcloud_cli",
  };
}
