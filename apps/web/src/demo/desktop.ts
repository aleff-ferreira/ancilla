import type { DesktopDigestView, DesktopFindingView, DesktopManifestView, DesktopOrderView, DesktopProfilesView, DesktopSettingsView, DesktopStandaloneView, DesktopStatusView } from "@ancilla/ui";

/**
 * Desktop mode in the browser demo: the Sentinel's HTTP surface answered from a small in-memory state, so that the Desktop tab can
 * be tried: switch Watch and Act, read the order, change a network and see its fingerprint change, approve it, take the approval
 * back. Every network name here is made up. Nothing is watched and nothing is run.
 */

const MIN = 60_000;

const LIMITS = { stuckMs: 20_000, backoffMs: [5_000, 15_000, 45_000], steadyMs: 120_000, notifyAfterMs: 5 * MIN, renotifyMs: 30 * MIN, upstreamAfterMs: 3 * MIN, upstreamEveryMs: 10 * MIN };

function spoken(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
}

function manifestOf(profiles: string[], fallback: string | null): DesktopManifestView {
  return { id: "keep-wifi-connected", profiles, fallback, triggers: ["drop", "stuck", "unhealthy", "internet"], endpoints: ["1.1.1.1:443", "8.8.8.8:443"], limits: { ...LIMITS, backoffMs: [...LIMITS.backoffMs] } };
}

/** A stand-in for the server's hash of the order: the same content gives the same 64 hex characters, any change gives others. */
function pinOf(manifest: DesktopManifestView): string {
  const text = JSON.stringify(manifest);
  let out = "";
  for (let round = 0; out.length < 64; round += 1) {
    let h = (0x811c9dc5 ^ round) >>> 0;
    for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return out;
}

/** The card's words, as the server writes them from the order. */
function summaryOf(m: DesktopManifestView): string[] {
  const pauses = [...m.limits.backoffMs, m.limits.steadyMs].map(spoken);
  return [
    `Keeps ${m.profiles.map((name) => `"${name}"`).join(", ")} connected, by itself, with no question asked.`,
    `It acts when the connection drops and does not come back (not after a sleep, not when you disconnected it), when a connection attempt is stuck for over ${spoken(m.limits.stuckMs)}, or when the connection fails its health check.`,
    `Then it reconnects, cancelling a stuck attempt first. It never gives up: it retries after ${pauses.slice(0, -1).join(", ")}, then every ${pauses.at(-1)} for as long as it takes.`,
    m.fallback === null ? "If that is not enough it has no backup network to move to." : `If that is not enough it also tries the backup network "${m.fallback}".`,
    "Restarting the adapter or the Wi-Fi service needs administrator rights, which it never asks for: it says so instead.",
    `It tells you when the connection has been down for ${spoken(m.limits.notifyAfterMs)} or everything it can do has failed, again every ${spoken(m.limits.renotifyMs)} while it is down, and when it is back.`,
    `When the Wi-Fi link works and only the internet is out, it looks about every 30 seconds by opening a plain TCP connection (nothing is sent) to ${m.endpoints.join(" and ")}. The internet counts as down only when Windows says it is not reachable and every one of those fails: if one connects, it touches nothing. After ${spoken(m.limits.upstreamAfterMs)} of that it tells you and reconnects the network (a few seconds without the local network), then again at most every ${spoken(m.limits.upstreamEveryMs)} for as long as it lasts.`,
    "It never touches a connection that works (a working internet included), never types a password, changes no setting and deletes no profile. Every attempt is written to the audit.",
  ];
}

function invalid(field: string, message: string): Error {
  return Object.assign(new Error(message), { kind: "invalid", field });
}

export class DemoDesktop {
  private settings: DesktopSettingsView = { watch: true, act: false, dryRun: false };
  private manifest: DesktopManifestView | null = manifestOf(["Example Home"], null);
  private approval: { pin: string; at: number } | null = null;
  private keepRunning = false;
  private readonly findings: DesktopFindingView[] = [
    {
      id: "away-summary:1@1",
      key: "away-summary:1",
      kind: "away-summary",
      severity: "warn",
      title: "While you were away (47 min)",
      detail: "The Wi-Fi dropped twice. Ancilla reconnected it twice. The longest outage was 1 min 20 s. Causes: the driver failed while connecting (2).",
      at: Date.now() - 2 * 3_600_000,
      updatedAt: Date.now() - 73 * MIN,
      resolvedAt: Date.now() - 73 * MIN,
      count: 1,
    },
  ];

  private view(): DesktopOrderView {
    const manifest = this.manifest;
    const pin = manifest ? pinOf(manifest) : null;
    const approved = pin !== null && this.approval !== null && this.approval.pin === pin;
    return {
      manifest,
      pin,
      approved,
      approvedAt: approved ? (this.approval?.at ?? null) : null,
      summary: manifest ? summaryOf(manifest) : [],
      keeper: { armed: approved && this.settings.act && this.settings.watch, dryRun: this.settings.dryRun, episode: null, recoveries: 0, internetDownSince: null },
    };
  }

  private standalone(): DesktopStandaloneView {
    return { available: true, reason: null, registered: this.keepRunning, via: this.keepRunning ? "task" : null, stale: false, owner: this.keepRunning ? "standalone" : "this-app", note: null };
  }

  async route(method: string, sub: string, query: URLSearchParams, body: Record<string, unknown>): Promise<unknown> {
    if (method === "GET" && sub === "") {
      const status: DesktopStatusView = {
        supported: true,
        settings: { ...this.settings },
        watching: this.settings.watch,
        collector: { state: this.settings.watch ? "running" : "off", lastError: null },
        wifi: { state: "connected", profile: "Example Home", ssid: "Example Home", since: Date.now() - 3 * 3_600_000 },
        open: [],
        order: this.view(),
        presence: { state: "here", since: null, reason: null, locked: false, idleMs: 1_200 },
      };
      return status;
    }
    if (method === "GET" && sub === "/settings") return { settings: { ...this.settings }, supported: true };
    if (method === "PATCH" && sub === "/settings") {
      for (const key of ["watch", "act", "dryRun"] as const) if (typeof body[key] === "boolean") this.settings[key] = body[key];
      return { settings: { ...this.settings } };
    }
    if (method === "GET" && sub === "/standalone") return { standalone: this.standalone() };
    if (method === "POST" && sub === "/standalone") {
      // Registering the start at sign-in and waiting for the standalone process to take over is not instant.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      this.keepRunning = body["enable"] === true;
      return { standalone: this.standalone() };
    }
    if (method === "GET" && sub === "/profiles") {
      const profiles: DesktopProfilesView = { connected: "Example Home", known: [{ name: "Example Home", lastSeen: Date.now() - MIN }, { name: "Example Phone", lastSeen: Date.now() - 26 * 3_600_000 }, { name: "Example Cafe", lastSeen: Date.now() - 9 * 24 * 3_600_000 }] };
      return profiles;
    }
    if (method === "GET" && sub === "/findings") return { findings: this.findings };
    if (method === "GET" && sub === "/digest") {
      const digest: DesktopDigestView = { since: Date.now() - 24 * 3_600_000, total: 5, blips: 3, drops: 2, stuck: 0, flapping: 0, weakSignal: 0, down: 0, cannotConnect: 0, orderNotices: 0 };
      return { digest };
    }
    if (method === "GET" && sub === "/order") return { order: this.view() };
    if (method === "PUT" && sub === "/order") {
      const profiles = body["profiles"];
      if (!Array.isArray(profiles) || profiles.length < 1 || profiles.length > 4) throw invalid("profiles", "name 1 to 4 networks");
      for (const name of [...profiles, body["fallback"]]) {
        if (typeof name === "string" && /["\\]/.test(name)) throw invalid("profiles", "profiles must be a network profile name of 1 to 64 characters, without quotes, backslashes or control characters");
      }
      const fallback = typeof body["fallback"] === "string" && body["fallback"] !== "" ? body["fallback"] : null;
      if (fallback !== null && profiles.includes(fallback)) throw invalid("fallback", "the backup network must not be one of the networks it keeps connected");
      this.manifest = manifestOf(profiles as string[], fallback);
      return { order: this.view() };
    }
    if (method === "POST" && sub === "/order/approve") {
      const view = this.view();
      if (view.pin === null || view.pin !== body["pin"]) throw invalid("pin", "the order changed after it was shown: read it again before approving");
      this.approval = { pin: view.pin, at: Date.now() };
      return { order: this.view() };
    }
    if (method === "DELETE" && sub === "/order/approval") {
      this.approval = null;
      return { order: this.view() };
    }
    void query;
    throw Object.assign(new Error("Nothing is here."), { kind: "not_found" });
  }
}
