import type { DesktopFindingView, DesktopManifestView, DesktopOrderView, DesktopSettingsView, DesktopStandaloneView, DesktopStatusView } from "../src/types.js";

/** Fixtures for Desktop mode. Every network is made up. */

export const LIMITS = { stuckMs: 20_000, backoffMs: [5_000, 15_000, 45_000], steadyMs: 120_000, notifyAfterMs: 300_000, renotifyMs: 1_800_000, upstreamAfterMs: 180_000, upstreamEveryMs: 600_000 };

export const manifest = (over: Partial<DesktopManifestView> = {}): DesktopManifestView => ({
  id: "keep-wifi-connected",
  profiles: ["Example Home"],
  fallback: null,
  triggers: ["drop", "stuck", "unhealthy", "internet"],
  endpoints: ["1.1.1.1:443", "8.8.8.8:443"],
  limits: { ...LIMITS },
  ...over,
});

export const SUMMARY = [
  'Keeps "Example Home" connected, by itself, with no question asked.',
  "It acts when the connection drops and does not come back, when a connection attempt is stuck for over 20 s, or when the connection fails its health check.",
  "If that is not enough it has no backup network to move to.",
];

export const order = (over: Partial<DesktopOrderView> = {}): DesktopOrderView => ({
  manifest: manifest(),
  pin: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  approved: false,
  approvedAt: null,
  summary: SUMMARY,
  keeper: { armed: false, dryRun: false, episode: null, recoveries: 0, internetDownSince: null },
  ...over,
});

export const noOrder = (): DesktopOrderView => order({ manifest: null, pin: null, summary: [] });

export const settings = (over: Partial<DesktopSettingsView> = {}): DesktopSettingsView => ({ watch: false, act: false, dryRun: false, ...over });

export const standalone = (over: Partial<DesktopStandaloneView> = {}): DesktopStandaloneView => ({ available: true, reason: null, registered: false, via: null, stale: false, owner: "this-app", note: null, ...over });

export const status = (over: Partial<DesktopStatusView> = {}): DesktopStatusView => ({
  supported: true,
  settings: settings(),
  watching: false,
  collector: { state: "off", lastError: null },
  wifi: { state: "unknown", profile: "", ssid: "", since: null },
  open: [],
  order: noOrder(),
  presence: { state: "unknown", since: null, reason: null, locked: null, idleMs: null },
  ...over,
});

let counter = 0;
export const finding = (over: Partial<DesktopFindingView> = {}): DesktopFindingView => {
  counter += 1;
  const at = 1_000_000 + counter * 1_000;
  return { id: `f${counter}@${at}`, key: `f${counter}`, kind: "wifi-drop", severity: "warn", title: `Finding ${counter}`, detail: "It happened.", at, updatedAt: at, resolvedAt: null, count: 1, ...over };
};
