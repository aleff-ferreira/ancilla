import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultExec, type Exec } from "./netsh.js";
import type { ReachResult } from "./reach.js";
import type { WifiView } from "./wifi.js";

/**
 * The health check: is the Wi-Fi link good enough to be left alone? It decides whether the order may touch the network at all.
 * A link passes when the adapter is associated and Windows itself says the internet is reachable (or, when it cannot say, the
 * gateway answers a ping). A link whose gateway answers while the internet is not reachable has a problem beyond the Wi-Fi (the
 * router's uplink, the provider): that is "upstream", and only a second proof makes it so. Windows can say "local network only"
 * on a network that blocks its own probe, so the internet counts as down only when Windows says so AND a plain TCP connection to
 * every public address of the manifest fails; one that connects means the internet is up and the link is left alone. The adapter
 * being down, an attempt stuck, or a gateway that is silent while the internet is not reachable are the Wi-Fi's own failures.
 */

export interface ProbeResult {
  /** How many wireless adapters the machine has: with more than one the order does not guess which to act on. */
  wireless: number;
  /** The adapter is associated (its operational status is up). */
  up: boolean;
  /** The adapter's IPv4 gateway: answers a ping, does not, or there is none (no address yet). */
  gateway: "answers" | "silent" | "none";
  /** What Windows says about the internet on this connection (IPv4Connectivity): reachable, local network only, none, or it cannot say. */
  internet: "internet" | "local" | "none" | "unknown";
}

export interface Probe {
  /** One look at the link, or null when it could not be taken (the order then goes by what the event log says). */
  check(): Promise<ProbeResult | null>;
}

export type Health =
  | { kind: "healthy" }
  | { kind: "upstream"; internet: string }
  | { kind: "ambiguous"; adapters: number }
  | { kind: "settling"; why: string }
  | { kind: "down"; cause: "disconnected" | "stuck" | "no-gateway" | "gateway-silent"; bounce: boolean };

export interface HealthInput {
  probe: ProbeResult | null;
  /** What plain TCP connections to the manifest's public addresses said, when they were tried ("untried" when they were not). Only read when Windows says the internet is not reachable. */
  reach: ReachResult;
  view: WifiView;
  now: number;
  /** A connection attempt this old is stuck; a link that came up this recently is given the time to finish. */
  stuckMs: number;
}

/** Whether a look needs the TCP proof: the adapter is up, its gateway answers, and Windows says the internet is not reachable. Nothing else does. */
export function needsReach(probe: ProbeResult | null): boolean {
  return probe !== null && probe.wireless === 1 && probe.up && probe.gateway === "answers" && (probe.internet === "none" || probe.internet === "local");
}

/** What the event log and the adapter readings say about the adapter, for when no probe could be taken. */
function associatedByView(view: WifiView): boolean | null {
  const reading = view.signal;
  // A reading newer than the last change of state speaks for the present.
  if (reading && reading.at >= (view.since ?? 0)) return reading.connected;
  if (view.state === "connected") return true;
  if (view.state === "disconnected" || view.state === "connecting") return false;
  return null;
}

export function assess(input: HealthInput): Health {
  const { probe, view, now, stuckMs } = input;
  // Not one adapter to act on: none found, or several. The order does not guess.
  if (probe && probe.wireless !== 1) return { kind: "ambiguous", adapters: probe.wireless };
  const associated = probe ? probe.up : associatedByView(view);
  if (associated === null) return { kind: "settling", why: "nothing has been read yet" };
  if (!associated) {
    if (view.state === "connecting") {
      return now - (view.since ?? now) < stuckMs ? { kind: "settling", why: "a connection attempt is in progress" } : { kind: "down", cause: "stuck", bounce: true };
    }
    return { kind: "down", cause: "disconnected", bounce: false };
  }
  if (!probe) return { kind: "healthy" };
  // Windows itself says the internet works: a gateway that does not answer a ping (some networks refuse it) is not a broken link.
  if (probe.internet === "internet") return { kind: "healthy" };
  if (probe.gateway === "answers") {
    // The internet is down only when Windows says it is not reachable AND every plain TCP connection failed: the hint alone can be wrong on a network that blocks Windows' own probe.
    // One connection that succeeds, or no proof at all, leaves the link alone.
    return (probe.internet === "none" || probe.internet === "local") && input.reach === "failed" ? { kind: "upstream", internet: probe.internet } : { kind: "healthy" };
  }
  // Associated, but the gateway does not answer. A link that has only just come up is still being given its address.
  if (view.state !== "connected") return { kind: "settling", why: "the connection is still being set up" };
  if (now - (view.since ?? now) < stuckMs) return { kind: "settling", why: "the link has only just come up" };
  return { kind: "down", cause: probe.gateway === "none" ? "no-gateway" : "gateway-silent", bounce: true };
}

// --------------------------------------------------------------------------------------------------------------- the probe script

/** Windows PowerShell 5.1, read-only: three Get- cmdlets for the adapter, its gateway and the connectivity hint, and .NET for the ping. No backtick and no dollar-brace, so it sits in a template literal unchanged. */
export const PROBE_SCRIPT = String.raw`# Ancilla Sentinel health probe v1. Read-only: looks at the Wi-Fi adapter, pings its gateway and asks Windows about the internet.
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
$o = [ordered]@{ t = 'probe'; wireless = 0; up = $false; gateway = 'none'; internet = 'unknown' }
# Present physical adapters only: Windows keeps an entry (status Not Present) for an adapter whose driver was reinstalled. This PC has two of its own card, measured live.
$wifi = @(Get-NetAdapter -Physical | Where-Object { ($_.InterfaceType -eq 71 -or $_.PhysicalMediaType -eq 'Native 802.11') -and [string]$_.Status -ne 'Not Present' })
$o['wireless'] = $wifi.Count
if ($wifi.Count -eq 1) {
  $adapter = $wifi[0]
  $o['up'] = ($adapter.Status -eq 'Up')
  $gateways = @(Get-NetRoute -InterfaceIndex $adapter.ifIndex -DestinationPrefix '0.0.0.0/0' | ForEach-Object { [string]$_.NextHop } | Where-Object { $_ -and $_ -ne '0.0.0.0' })
  if ($gateways.Count -gt 0) {
    $o['gateway'] = 'silent'
    $ping = New-Object System.Net.NetworkInformation.Ping
    foreach ($g in $gateways) {
      for ($i = 0; $i -lt 2 -and $o['gateway'] -ne 'answers'; $i++) {
        $reply = $ping.Send($g, 1500)
        if ($reply -and $reply.Status -eq 'Success') { $o['gateway'] = 'answers' }
      }
    }
  }
  $hint = [string](Get-NetConnectionProfile -InterfaceIndex $adapter.ifIndex).IPv4Connectivity
  $map = @{ 'Internet' = 'internet'; 'LocalNetwork' = 'local'; 'Subnet' = 'local'; 'NoTraffic' = 'none'; 'Disconnected' = 'none' }
  if ($map.ContainsKey($hint)) { $o['internet'] = $map[$hint] }
}
Write-Output (ConvertTo-Json -InputObject $o -Compress)
`;

const GATEWAYS = new Set(["answers", "silent", "none"]);
const INTERNETS = new Set(["internet", "local", "none", "unknown"]);

/** The probe's one JSON line, checked field by field: anything else is not a reading. */
export function parseProbe(text: string): ProbeResult | null {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part.startsWith("{"))
    .at(-1);
  if (!line || line.length > 1000) return null;
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (value["t"] !== "probe") return null;
    const { wireless, up, gateway, internet } = value;
    if (typeof wireless !== "number" || !Number.isInteger(wireless) || wireless < 0 || wireless > 32 || typeof up !== "boolean") return null;
    if (typeof gateway !== "string" || !GATEWAYS.has(gateway) || typeof internet !== "string" || !INTERNETS.has(internet)) return null;
    return { wireless, up, gateway: gateway as ProbeResult["gateway"], internet: internet as ProbeResult["internet"] };
  } catch {
    return null;
  }
}

export interface PowerShellProbeOptions {
  /** Where the script is written (the Sentinel's folder). */
  dir: string;
  exec?: Exec;
  platform?: NodeJS.Platform;
}

const PROBE_TIMEOUT_MS = 25_000;

export class PowerShellProbe implements Probe {
  private readonly exec: Exec;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: PowerShellProbeOptions) {
    this.exec = options.exec ?? defaultExec;
    this.platform = options.platform ?? process.platform;
  }

  async check(): Promise<ProbeResult | null> {
    if (this.platform !== "win32") return null;
    try {
      const result = await this.exec(this.powershell(), ["-NoProfile", "-NonInteractive", "-NoLogo", "-ExecutionPolicy", "RemoteSigned", "-File", this.scriptPath()], PROBE_TIMEOUT_MS);
      return result.timedOut ? null : parseProbe(result.stdout);
    } catch {
      return null;
    }
  }

  private scriptPath(): string {
    mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
    const path = join(this.options.dir, "probe.ps1");
    let same = false;
    try {
      same = readFileSync(path, "utf8") === PROBE_SCRIPT;
    } catch {
      same = false;
    }
    if (!same) writeFileSync(path, PROBE_SCRIPT, { mode: 0o600 });
    return path;
  }

  private powershell(): string {
    const root = process.env["SystemRoot"] ?? "C:\\Windows";
    const system = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return existsSync(system) ? system : "powershell.exe";
  }
}
