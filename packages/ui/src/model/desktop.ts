import type {
  DesktopFindingView,
  DesktopManifestView,
  DesktopOrderView,
  DesktopProfilesView,
  DesktopSettingsView,
  DesktopSeverity,
  DesktopStandaloneView,
} from "../types.js";

/**
 * Desktop mode, as the screens need it: what the order card offers and sends, what is still missing before the order may act,
 * how the Sentinel's findings are told to the person, and what the "keep running when the window is closed" switch says. All
 * of it is plain functions of what the server answered, so that what the screen says can be checked without a screen.
 */

// ------------------------------------------------------------------------------------------------------------- words

/** A length of time as a person says it: "20 s", "2 min", "2 min 10 s", "1 h". */
export function spokenMs(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours} h` : `${hours} h ${restMinutes} min`;
}

/** The limits of an order, one line each, in the words the card shows beside its fingerprint. */
export function limitLines(manifest: DesktopManifestView): { label: string; text: string }[] {
  const { limits } = manifest;
  const pauses = [...limits.backoffMs, limits.steadyMs].map(spokenMs);
  const lines = [
    { label: "A stuck attempt", text: `Cancelled and made again after ${spokenMs(limits.stuckMs)}.` },
    { label: "Retries", text: `After ${pauses.slice(0, -1).join(", ")}, then every ${pauses.at(-1)}, for as long as it takes. There is no last attempt.` },
    { label: "Tells you", text: `After ${spokenMs(limits.notifyAfterMs)} down (or when everything it can do has failed), again every ${spokenMs(limits.renotifyMs)}, and when it is back.` },
  ];
  if (manifest.triggers.includes("internet")) {
    lines.push({
      label: "Only the internet is out",
      text: `Looks every 30 s with a plain connection (nothing is sent) to ${manifest.endpoints.join(" and ")}. After ${spokenMs(limits.upstreamAfterMs)} of failures it reconnects the network, then at most every ${spokenMs(limits.upstreamEveryMs)}.`,
    });
  }
  return lines;
}

/** What the order will run, exactly: the two commands, for each network it names. Nothing else is run. */
export function commandLines(manifest: DesktopManifestView): string[] {
  const names = manifest.fallback === null ? manifest.profiles : [...manifest.profiles, manifest.fallback];
  return [...names.map((name) => `netsh wlan connect name="${name}"`), "netsh wlan disconnect"];
}

/**
 * Which reads the switches make. Any read of the Sentinel's status makes the server start it (a database, a lock, a heartbeat), so a
 * page that only shows the switches (Settings) asks for the saved settings, which starts nothing; the Desktop tab, which the person
 * opened on purpose, reads the whole status.
 */
export function switchesReads(light: boolean): { status: string | null; settings: string | null } {
  return light ? { status: null, settings: "/desktop/settings" } : { status: "/desktop", settings: null };
}

// ----------------------------------------------------------------------------------------------------- the choices

export interface NetworkChoice {
  name: string;
  /** This PC is connected to it now. */
  connected: boolean;
}

/**
 * The networks the card lists for the person to pick from: the one connected now first, then the ones the Wi-Fi log mentions,
 * and any the saved order already names (so that a network it keeps is never missing from the list it is edited in).
 */
export function networkChoices(profiles: DesktopProfilesView | null, order: DesktopOrderView | null, extra: readonly string[] = []): NetworkChoice[] {
  const names: string[] = [];
  const add = (name: string | null | undefined): void => {
    if (typeof name === "string" && name !== "" && !names.includes(name)) names.push(name);
  };
  add(profiles?.connected);
  for (const entry of profiles?.known ?? []) add(entry.name);
  for (const name of order?.manifest?.profiles ?? []) add(name);
  add(order?.manifest?.fallback);
  for (const name of extra) add(name);
  return names.map((name) => ({ name, connected: name === profiles?.connected }));
}

/** The networks to keep when the person has not picked any yet: the saved order's, or else the one connected now. */
export function startingPick(profiles: DesktopProfilesView | null, order: DesktopOrderView | null): string[] {
  if (order?.manifest) return [...order.manifest.profiles];
  return profiles?.connected ? [profiles.connected] : [];
}

/** What is sent to save the order: the saved manifest with only the networks and the backup changed (so its limits and triggers are kept), or a new one with the defaults the server fills in. */
export function manifestRequest(order: DesktopOrderView | null, kept: readonly string[], fallback: string): Record<string, unknown> {
  const backup = fallback.trim() === "" ? null : fallback.trim();
  if (order?.manifest) return { ...order.manifest, profiles: [...kept], fallback: backup };
  return { profiles: [...kept], fallback: backup };
}

/** Whether the person's picks differ from the saved order: then the order shown is not the order that would be approved. With no order saved yet there is nothing to differ from. */
export function isEdited(order: DesktopOrderView | null, kept: readonly string[], fallback: string): boolean {
  const manifest = order?.manifest;
  if (!manifest) return false;
  const same = kept.length === manifest.profiles.length && kept.every((name) => manifest.profiles.includes(name));
  return !same || (fallback.trim() === "" ? null : fallback.trim()) !== manifest.fallback;
}

export interface DesktopRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
}

/**
 * Every call the Desktop screens make that changes something, written out once so that what is sent can be checked: a switch is a
 * patch of one setting; saving the order sends the order as it was edited; approving sends the pin of the order that was shown (the
 * server refuses it if the order changed since); the standalone call registers a start at sign-in and is only ever built by
 * `keepRunningControls`: to turn it on from the confirmation dialog's button, to turn it off from the switch.
 */
export const desktopRequests = {
  setting: (patch: Partial<DesktopSettingsView>): DesktopRequest => ({ method: "PATCH", path: "/desktop/settings", body: patch }),
  saveOrder: (order: DesktopOrderView | null, kept: readonly string[], fallback: string): DesktopRequest => ({ method: "PUT", path: "/desktop/order", body: manifestRequest(order, kept, fallback) }),
  approve: (order: DesktopOrderView): DesktopRequest => ({ method: "POST", path: "/desktop/order/approve", body: { pin: order.pin } }),
  revoke: (): DesktopRequest => ({ method: "DELETE", path: "/desktop/order/approval" }),
  standalone: (enable: boolean): DesktopRequest => ({ method: "POST", path: "/desktop/standalone", body: { enable } }),
};

export type ApprovalState = "none" | "needs-approval" | "approved";

export function approvalState(order: DesktopOrderView | null): ApprovalState {
  if (!order?.manifest) return "none";
  return order.approved ? "approved" : "needs-approval";
}

/** What stands between the person and an order that acts by itself: the three things that must all be true, as the card names the missing ones. */
export function missingForArmed(order: DesktopOrderView | null, settings: DesktopSettingsView, watching: boolean): string[] {
  const missing: string[] = [];
  if (!order?.manifest) missing.push("set up the order and approve it");
  else if (!order.approved) missing.push("approve the order");
  if (!settings.watch || !watching) missing.push("switch Watch on");
  if (!settings.act) missing.push("switch Act on");
  return missing;
}

// ------------------------------------------------------------------------------------------- keep running (standalone)

/** The "keep running when the window is closed" state, in a sentence. */
export function standaloneLine(view: DesktopStandaloneView | null): string {
  if (!view) return "";
  if (!view.available) return view.reason ?? "This cannot be offered here.";
  if (!view.registered) return "Off: the Sentinel stops when you close Ancilla.";
  const how = view.via === "run-key" ? "starts when you sign in" : "starts when you sign in, and again if it stops";
  const who = view.owner === "standalone" ? "It is running in the background now." : view.owner === "this-app" ? "It will take over when you close the window." : view.owner === "other" ? "Another Ancilla process is running it now." : "It is not running yet.";
  return `On: it ${how}. ${who}${view.stale ? " It is set up for another install of Ancilla: switch it off and on again to fix that." : ""}`;
}

export interface KeepRunningControls {
  /** The switch was flipped. */
  onSwitch(on: boolean): void;
  /** The confirm button of the dialog. */
  onConfirm(): void;
  /** The cancel button, Escape, or a click outside the dialog. */
  onCancel(): void;
}

/**
 * What the "keep running when the window is closed" switch and its confirmation dialog do. Setting up a start at sign-in changes the
 * person's Windows account, so turning the switch ON only opens the dialog (`setAsking(true)`): the call is made by the dialog's
 * confirm button and by nothing else, and cancelling sends nothing. Turning the switch OFF only takes that start away, so it acts at
 * once. A confirm with no dialog open (a second click while the dialog is closing) sends nothing, so one confirmation is one call.
 */
export function keepRunningControls(asking: boolean, setAsking: (asking: boolean) => void, send: (request: DesktopRequest) => void): KeepRunningControls {
  return {
    onSwitch: (on) => {
      if (on) {
        setAsking(true);
        return;
      }
      setAsking(false);
      send(desktopRequests.standalone(false));
    },
    onConfirm: () => {
      if (!asking) return;
      setAsking(false);
      send(desktopRequests.standalone(true));
    },
    onCancel: () => setAsking(false),
  };
}

// -------------------------------------------------------------------------------------------------- the notifications

const RANK: Record<DesktopSeverity, number> = { minor: 0, warn: 1, critical: 2 };
/** Findings that are events, not conditions: they are written closed, and are news once all the same. */
const EVENT_KINDS: ReadonlySet<string> = new Set(["order-recovered", "away-summary"]);

export interface DesktopRouted {
  /** Critical: said now and left up until the person acts. */
  sticky: DesktopFindingView[];
  /** Warnings: collected and said together. */
  batch: DesktopFindingView[];
  /** What the person is shown once when they are back. */
  away: DesktopFindingView | null;
  /** Minor findings, and a critical one that another notice already says: kept in the history and the daily digest, never raised. */
  history: DesktopFindingView[];
}

/**
 * Which of the Sentinel's findings are news, and how loud. `before` is what the last reading held (finding id to the severity it
 * had), or null for the first reading, which is never news: what was already open when the app began is there to be read, not
 * announced. A finding is said once, and again only if it gets worse. While the order is armed the engine's own "Wi-Fi is
 * down" is history, because the order tells the same outage in its own notice and the person must get one critical, not two.
 */
export function routeDesktop(before: ReadonlyMap<string, DesktopSeverity> | null, findings: readonly DesktopFindingView[], armed: boolean): { seen: Map<string, DesktopSeverity>; routed: DesktopRouted } {
  const seen = new Map<string, DesktopSeverity>();
  const routed: DesktopRouted = { sticky: [], batch: [], away: null, history: [] };
  for (const finding of findings) {
    if (finding.resolvedAt !== null && !EVENT_KINDS.has(finding.kind)) continue;
    seen.set(finding.id, finding.severity);
    if (before === null) continue;
    const was = before.get(finding.id);
    if (was !== undefined && RANK[was] >= RANK[finding.severity]) continue;
    if (finding.kind === "away-summary") {
      if (routed.away === null || finding.updatedAt > routed.away.updatedAt) routed.away = finding;
    } else if (finding.kind === "wifi-down" && armed) {
      routed.history.push(finding);
    } else if (finding.severity === "critical") {
      routed.sticky.push(finding);
    } else if (finding.severity === "warn") {
      routed.batch.push(finding);
    } else {
      routed.history.push(finding);
    }
  }
  return { seen, routed };
}

/** The next time of day the digest is told: 09:00 by the clock of the person's machine, strictly after `now`. */
export function nextDigestAt(now: number): number {
  const at = new Date(now);
  at.setHours(9, 0, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** The last day in a line, or null when it held nothing worth a notification. */
export function digestLine(digest: { total: number; blips: number; drops: number; stuck: number; flapping: number; weakSignal: number; down: number; cannotConnect: number; orderNotices: number }): string | null {
  if (digest.total === 0) return null;
  const parts = [
    digest.blips > 0 ? plural(digest.blips, "short blink", "short blinks") : null,
    digest.drops > 0 ? plural(digest.drops, "drop", "drops") : null,
    digest.stuck > 0 ? plural(digest.stuck, "stuck attempt", "stuck attempts") : null,
    digest.flapping > 0 ? plural(digest.flapping, "flapping spell", "flapping spells") : null,
    digest.weakSignal > 0 ? plural(digest.weakSignal, "weak-signal spell", "weak-signal spells") : null,
    digest.down > 0 ? plural(digest.down, "long outage", "long outages") : null,
    digest.cannotConnect > 0 ? plural(digest.cannotConnect, "failed connection", "failed connections") : null,
  ].filter((part): part is string => part !== null);
  const orders = digest.orderNotices > 0 ? ` The order told you ${plural(digest.orderNotices, "time", "times")}.` : "";
  return `In the last day the Wi-Fi had ${parts.length > 0 ? parts.join(", ") : plural(digest.total, "event", "events")}.${orders}`;
}
