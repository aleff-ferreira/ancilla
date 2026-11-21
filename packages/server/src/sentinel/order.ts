import { pinOf } from "../canonical.js";
import { validProfile } from "./netsh.js";
import { DEFAULT_ENDPOINTS, MAX_ENDPOINTS, MIN_ENDPOINTS, validEndpoint } from "./reach.js";
import { spoken } from "./wifi.js";

/** A manifest or an approval that is not acceptable. It is the order's own error, so that the order runs without the assistant's code behind it; the routes answer it with a 400. */
export class OrderError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = "OrderError";
  }
}

/**
 * The standing order "keep Wi-Fi connected", as the person approves it. The manifest is everything the order may do and when: the
 * networks it acts on, an optional backup network, what sets it off, and its limits. It is hashed (`pinOf`, the same canonical
 * hashing the connector gate uses) and the approval is bound to that hash, so editing any field is a different manifest that waits
 * for its own approval. Whether the order may run by itself is the person's `act` switch and this approval together; `dryRun` is
 * outside the manifest (it makes the order do less, never more) and is audited when it changes.
 */

export const ORDER_ID = "keep-wifi-connected";
export const TRIGGERS = ["drop", "stuck", "unhealthy", "internet"] as const;
export type TriggerKind = (typeof TRIGGERS)[number];

export interface OrderLimits {
  /** A connection attempt this old is cancelled and made again, and a link that came up this recently is given the time to finish. */
  stuckMs: number;
  /** The pause after each of the first actions; after those, `steadyMs` for as long as it takes. There is no last attempt. */
  backoffMs: number[];
  steadyMs: number;
  /** The first notice when the link has been down this long (or when everything the order can do has failed, if that comes first), and another this often after. */
  notifyAfterMs: number;
  renotifyMs: number;
  /** When the Wi-Fi link works and only the internet is out: after this long of continuous loss the person is told and the link is reconnected, and then at most this often. */
  upstreamAfterMs: number;
  upstreamEveryMs: number;
}

export interface OrderManifest {
  id: typeof ORDER_ID;
  /** The networks it keeps connected, by Windows profile name. It acts on these and no others. */
  profiles: string[];
  /** A network to move to when the others cannot be reached, or null. */
  fallback: string | null;
  triggers: TriggerKind[];
  /** Public addresses (`ip:port`) the internet is checked against with a plain TCP connection, nothing sent. It is down only when every one fails. */
  endpoints: string[];
  limits: OrderLimits;
}

export const DEFAULT_LIMITS: OrderLimits = {
  stuckMs: 20_000,
  backoffMs: [5_000, 15_000, 45_000],
  steadyMs: 120_000,
  notifyAfterMs: 5 * 60_000,
  renotifyMs: 30 * 60_000,
  upstreamAfterMs: 3 * 60_000,
  upstreamEveryMs: 10 * 60_000,
};

const MAX_PROFILES = 4;

function bounded(field: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new OrderError(field, `${field} must be a whole number of milliseconds from ${min} to ${max}`);
  }
  return value;
}

function profileName(field: string, value: unknown): string {
  if (!validProfile(value)) throw new OrderError(field, `${field} must be a network profile name of 1 to 64 characters, without quotes, backslashes or control characters`);
  return value;
}

/** Checks a manifest (whole or from a request) and fills in what was left out. Throws `OrderError` for anything outside what is safe. */
export function parseManifest(input: unknown): OrderManifest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new OrderError("order", "the order must be an object");
  const body = input as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "id" && key !== "profiles" && key !== "fallback" && key !== "triggers" && key !== "endpoints" && key !== "limits") throw new OrderError(key, `${key} is not part of the order`);
  }
  if (body["id"] !== undefined && body["id"] !== ORDER_ID) throw new OrderError("id", `the only order is ${ORDER_ID}`);
  const rawProfiles = body["profiles"];
  if (!Array.isArray(rawProfiles) || rawProfiles.length < 1 || rawProfiles.length > MAX_PROFILES) throw new OrderError("profiles", `name 1 to ${MAX_PROFILES} networks`);
  const profiles = rawProfiles.map((name, index) => profileName(`profiles[${index}]`, name));
  if (new Set(profiles).size !== profiles.length) throw new OrderError("profiles", "a network is named twice");
  const fallback = body["fallback"] === undefined || body["fallback"] === null ? null : profileName("fallback", body["fallback"]);
  if (fallback !== null && profiles.includes(fallback)) throw new OrderError("fallback", "the backup network must not be one of the networks it keeps connected");
  let triggers: TriggerKind[] = [...TRIGGERS];
  if (body["triggers"] !== undefined) {
    const raw = body["triggers"];
    if (!Array.isArray(raw) || raw.length === 0 || raw.some((kind) => !TRIGGERS.includes(kind as TriggerKind))) throw new OrderError("triggers", `triggers are some of: ${TRIGGERS.join(", ")}`);
    triggers = TRIGGERS.filter((kind) => raw.includes(kind));
  }
  let endpoints: string[] = [...DEFAULT_ENDPOINTS];
  if (body["endpoints"] !== undefined) {
    const raw = body["endpoints"];
    // At least two, so that one address that is down or blocked cannot make a working internet look down; all of them public IPv4 addresses with a port.
    if (!Array.isArray(raw) || raw.length < MIN_ENDPOINTS || raw.length > MAX_ENDPOINTS || raw.some((endpoint) => !validEndpoint(endpoint))) {
      throw new OrderError("endpoints", `endpoints are ${MIN_ENDPOINTS} to ${MAX_ENDPOINTS} public IPv4 addresses with a port, like 1.1.1.1:443`);
    }
    endpoints = raw as string[];
    if (new Set(endpoints).size !== endpoints.length) throw new OrderError("endpoints", "an address is listed twice");
  }
  const given = body["limits"] === undefined ? {} : body["limits"];
  if (typeof given !== "object" || given === null || Array.isArray(given)) throw new OrderError("limits", "limits must be an object");
  const limits = { ...DEFAULT_LIMITS, ...(given as Record<string, unknown>) } as Record<string, unknown>;
  for (const key of Object.keys(limits)) if (!(key in DEFAULT_LIMITS)) throw new OrderError(`limits.${key}`, `${key} is not a limit`);
  const backoff = limits["backoffMs"];
  // Nothing may make the order act more often than every five seconds, so a manifest cannot turn it into a loop that hammers the adapter.
  if (!Array.isArray(backoff) || backoff.length > 6) throw new OrderError("limits.backoffMs", "backoffMs is a list of up to 6 pauses");
  return {
    id: ORDER_ID,
    profiles,
    fallback,
    triggers,
    endpoints,
    limits: {
      stuckMs: bounded("limits.stuckMs", limits["stuckMs"], 10_000, 120_000),
      backoffMs: backoff.map((ms, index) => bounded(`limits.backoffMs[${index}]`, ms, 5_000, 600_000)),
      steadyMs: bounded("limits.steadyMs", limits["steadyMs"], 30_000, 3_600_000),
      notifyAfterMs: bounded("limits.notifyAfterMs", limits["notifyAfterMs"], 60_000, 3_600_000),
      renotifyMs: bounded("limits.renotifyMs", limits["renotifyMs"], 300_000, 86_400_000),
      // A reconnect with the Wi-Fi link working costs the local network a few seconds, so it waits at least a minute to be sure and is at most every five.
      upstreamAfterMs: bounded("limits.upstreamAfterMs", limits["upstreamAfterMs"], 60_000, 3_600_000),
      upstreamEveryMs: bounded("limits.upstreamEveryMs", limits["upstreamEveryMs"], 300_000, 86_400_000),
    },
  };
}

/** Every network the order may touch: the ones it keeps connected and the backup. */
export function namedProfiles(manifest: OrderManifest): string[] {
  return manifest.fallback === null ? [...manifest.profiles] : [...manifest.profiles, manifest.fallback];
}

/** What the approval card says, in plain words: the person reads this and approves exactly what the pin covers. Network names are theirs and are shown as they are. */
export function summary(manifest: OrderManifest): string[] {
  const { limits } = manifest;
  const quoted = manifest.profiles.map((name) => `"${name}"`).join(", ");
  const pauses = [...limits.backoffMs, limits.steadyMs].map(spoken);
  const lines = [
    `Keeps ${quoted} connected, by itself, with no question asked.`,
    `It acts when the connection drops and does not come back (not after a sleep, not when you disconnected it), when a connection attempt is stuck for over ${spoken(limits.stuckMs)}, or when the connection fails its health check.`,
    `Then it reconnects, cancelling a stuck attempt first. It never gives up: it retries after ${pauses.slice(0, -1).join(", ")}, then every ${pauses.at(-1)} for as long as it takes.`,
    manifest.fallback === null ? "If that is not enough it has no backup network to move to." : `If that is not enough it also tries the backup network "${manifest.fallback}".`,
    "Restarting the adapter or the Wi-Fi service needs administrator rights, which it never asks for: it says so instead.",
    `It tells you when the connection has been down for ${spoken(limits.notifyAfterMs)} or everything it can do has failed, again every ${spoken(limits.renotifyMs)} while it is down, and when it is back.`,
    manifest.triggers.includes("internet")
      ? `When the Wi-Fi link works and only the internet is out, it looks about every 30 seconds by opening a plain TCP connection (nothing is sent) to ${manifest.endpoints.join(" and ")}. The internet counts as down only when Windows says it is not reachable and every one of those fails: if one connects, it touches nothing. After ${spoken(limits.upstreamAfterMs)} of that it tells you and reconnects the network (a few seconds without the local network), then again at most every ${spoken(limits.upstreamEveryMs)} for as long as it lasts.`
      : "It does not act when only the internet is out.",
    "It never touches a connection that works (a working internet included), never types a password, changes no setting and deletes no profile. Every attempt is written to the audit.",
  ];
  return lines;
}

/** Where the order is kept: the Sentinel's history database has a small key-value table for it. */
export interface MetaStore {
  meta(key: string): string | null;
  setMeta(key: string, value: string): void;
}

export interface OrderView {
  manifest: OrderManifest | null;
  /** The hash the approval is bound to, or null when there is no manifest. */
  pin: string | null;
  approved: boolean;
  approvedAt: number | null;
  summary: string[];
}

const MANIFEST_KEY = "order.manifest";
const APPROVAL_KEY = "order.approval";

export class OrderStore {
  constructor(private readonly store: MetaStore) {}

  manifest(): OrderManifest | null {
    const text = this.store.meta(MANIFEST_KEY);
    if (!text) return null;
    try {
      return parseManifest(JSON.parse(text));
    } catch {
      // A manifest that no longer passes the checks (the file was edited by hand) is no manifest: nothing runs on it.
      return null;
    }
  }

  private approval(): { pin: string; at: number } | null {
    const text = this.store.meta(APPROVAL_KEY);
    if (!text) return null;
    try {
      const value = JSON.parse(text) as { pin?: unknown; at?: unknown };
      return typeof value.pin === "string" && typeof value.at === "number" ? { pin: value.pin, at: value.at } : null;
    } catch {
      return null;
    }
  }

  /** The pin is recomputed from the manifest every time it is asked for: an approval is good for exactly the content it was given for. */
  view(): OrderView {
    const manifest = this.manifest();
    const pin = manifest ? pinOf(manifest) : null;
    const approval = this.approval();
    const approved = pin !== null && approval !== null && approval.pin === pin;
    return { manifest, pin, approved, approvedAt: approved ? (approval?.at ?? null) : null, summary: manifest ? summary(manifest) : [] };
  }

  /** The manifest that may act: the saved one, only while the approval is for exactly its pin. */
  approvedManifest(): OrderManifest | null {
    const view = this.view();
    return view.approved ? view.manifest : null;
  }

  /** Saves a manifest. Whatever was approved before is for another pin now, so the new one waits for its own approval. */
  save(manifest: OrderManifest): OrderView {
    this.store.setMeta(MANIFEST_KEY, JSON.stringify(manifest));
    return this.view();
  }

  /** Approves the manifest the person was shown: `pin` must be the pin of the saved one, so an approval can never land on content that changed after it was read. */
  approve(pin: string, at: number): OrderView {
    const view = this.view();
    if (view.pin === null || view.pin !== pin) throw new OrderError("pin", "the order changed after it was shown: read it again before approving");
    this.store.setMeta(APPROVAL_KEY, JSON.stringify({ pin, at }));
    return this.view();
  }

  revoke(): OrderView {
    this.store.setMeta(APPROVAL_KEY, "null");
    return this.view();
  }
}
