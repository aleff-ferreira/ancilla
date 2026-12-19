import { useEffect, useMemo, useState } from "react";
import qrcode from "qrcode-generator";
import { useController } from "../../app/context.js";
import type { CompanionFleetSnapshot, DiscoveredFleetMachine, DiscoveredModelServer } from "../../client.js";
import { Button } from "../ui/primitives.js";

interface WifiStatus {
  state: "on" | "off" | "intransition" | "unknown" | "unavailable";
  ssid?: string;
  clients?: number;
  startOnOpen?: boolean;
  reason?: string;
  passphrase?: string;
  authentication?: "WPA" | "SAE";
}

interface ConnectivityStatus {
  lanUrls: string[];
  remoteUrl?: string;
  tunnelStatus: "inactive" | "running" | "error";
  tunnelMode?: "off" | "cloudflared" | "tailscale" | "external";
  tunnelError?: string;
}

interface PairingCode {
  qrPayload: string;
  expiresAt: number;
  pairCode: string;
}

function formatGiB(mib: number): string {
  return `${(mib / 1024).toFixed(1)} GiB`;
}

function LocalQr({ value, label }: { value: string; label: string }) {
  const src = useMemo(() => {
    const qr = qrcode(0, "M");
    const bytes = new TextEncoder().encode(value);
    qr.addData(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""), "Byte");
    qr.make();
    return qr.createDataURL(5, 20);
  }, [value]);
  return <img className="h-auto max-w-full rounded bg-white" src={src} alt={label} />;
}

function wifiField(value: string): string {
  return value.replace(/[\\;,":]/g, "\\$&");
}

function CompanionControls() {
  const controller = useController();
  const client = controller.client;
  const [wifi, setWifi] = useState<WifiStatus | null>(null);
  const [connectivity, setConnectivity] = useState<ConnectivityStatus | null>(null);
  const [fleet, setFleet] = useState<CompanionFleetSnapshot | null>(null);
  const [fleetNotice, setFleetNotice] = useState("");
  const [devices, setDevices] = useState<string[]>([]);
  const [joinQr, setJoinQr] = useState("");
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    let opened = false;
    function onHotspotStatus(event: Event) {
      opened = true;
      setWifi((event as CustomEvent<WifiStatus>).detail);
    }
    window.addEventListener("ancilla-hotspot-status", onHotspotStatus);
    client?.companion?.<WifiStatus>("GET", "/private-wifi").then(
      (status) => { if (active && !opened) setWifi(status); },
      (err: Error) => { if (active && !opened) setWifi({ state: "unavailable", reason: err.message }); },
    );
    client?.companion?.<ConnectivityStatus>("GET", "/connectivity").then(
      (conn) => { if (active) setConnectivity(conn); },
      () => {},
    );
    client?.companion?.<CompanionFleetSnapshot>("GET", "/fleet").then(
      (snapshot) => { if (active) setFleet(snapshot); },
      () => {},
    );
    client?.companion?.<{ devices: { name: string; revokedAt?: number }[] }>("GET", "/devices").then(
      (result) => { if (active) setDevices(result.devices.filter((device) => !device.revokedAt).map((device) => device.name)); },
      () => {},
    );
    return () => { active = false; window.removeEventListener("ancilla-hotspot-status", onHotspotStatus); };
  }, [client]);

  useEffect(() => {
    if (!pairing) return;
    const timeout = setTimeout(() => setPairing(null), Math.max(0, pairing.expiresAt - Date.now()));
    return () => clearTimeout(timeout);
  }, [pairing]);

  async function refreshFleet() {
    if (!client.companion || busy) return;
    setBusy(true);
    setError("");
    try {
      const snapshot = await client.companion<CompanionFleetSnapshot>("GET", "/fleet");
      setFleet(snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function controlTailscaleTunnel(action: "start" | "stop") {
    if (!client.companion || busy) return;
    setBusy(true);
    setError("");
    try {
      const conn = await client.companion<ConnectivityStatus>(
        "POST",
        "/connectivity/tunnel",
        action === "start" ? { action: "start", mode: "tailscale" } : { action: "stop" },
      );
      setConnectivity(conn);
      setPairing(null);
      if (conn.tunnelStatus === "error" && conn.tunnelError) {
        setError(conn.tunnelError);
      }
      const snapshot = await client.companion<CompanionFleetSnapshot>("GET", "/fleet").catch(() => null);
      if (snapshot) setFleet(snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function connectMachineServer(machine: DiscoveredFleetMachine, server: DiscoveredModelServer) {
    if (busy) return;
    setBusy(true);
    setError("");
    setFleetNotice("");
    try {
      const slug = `${machine.hostname}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40) || "remote";
      const isMesh = server.kind === "ancilla-mesh";
      const accountId = isMesh
        ? `api-mesh-${slug}`
        : `api-tailnet-${slug}-${server.kind}`.slice(0, 56);
      const defaultModelId = server.activeModel ?? server.models[0] ?? (server.kind === "unsloth" ? "qwen4" : "local-model");
      const customModels = server.models.filter((model) => model !== defaultModelId);
      const saved = await controller.saveProviderAccount(null, {
        id: accountId,
        upsert: true,
        providerId: "api",
        name: isMesh ? machine.hostname : `${machine.hostname} · ${server.label.replace(/\s*\(local\)$/i, "")}`,
        apiKind: "openai",
        apiBaseUrl: server.baseUrl,
        defaultModelId,
        customModels,
      });
      if (saved) {
        setFleetNotice(`Connected "${saved.name}" (${server.baseUrl}) under Direct API & local models.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function perform(action: "start" | "stop" | "join" | "status" | "pair" | "set-startup", enabled?: boolean) {
    if (!client.companion || busy) return;
    setBusy(true);
    setError("");
    try {
      if (action === "pair") {
        setPairing(await client.companion<PairingCode>("POST", "/pair/start"));
      } else if (action === "set-startup") {
        const result = await client.companion<{ startOnOpen: boolean }>("POST", "/private-wifi", { action, enabled });
        setWifi((current) => current && { ...current, startOnOpen: result.startOnOpen });
      } else {
        const result = action === "status"
          ? await client.companion<WifiStatus>("GET", "/private-wifi")
          : await client.companion<WifiStatus>("POST", "/private-wifi", { action });
        const { passphrase, authentication, ...status } = result;
        setWifi(status);
        setJoinQr(action === "join" && status.ssid && passphrase
          ? "WIFI:T:" + (authentication ?? "WPA") + ";S:" + wifiField(status.ssid) + ";P:" + wifiField(passphrase) + ";;"
          : "");
        if (action === "stop") {
          setPairing(null);
          window.dispatchEvent(new Event("ancilla-hotspot-stop"));
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 space-y-4 text-sm">
      {devices.length > 0 ? <p>Paired with {devices.join(", ")}</p> : null}
      <div className="space-y-2">
        <h3 className="font-medium">Private Wi-Fi</h3>
        {typeof wifi?.startOnOpen === "boolean" ? (
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={wifi.startOnOpen} disabled={busy}
              onChange={(event) => void perform("set-startup", event.currentTarget.checked)} />
            Start hotspot when I open Ancilla
          </label>
        ) : null}
        {wifi?.state === "on" ? (
          <>
            <p>Hotspot on · {wifi.ssid}</p>
            <p className="text-muted">Scan the Wi-Fi QR with the phone’s Camera. A paired phone can then use Connect to notebook hotspot in Ancilla Settings.</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={() => joinQr ? setJoinQr("") : void perform("join")}>{joinQr ? "Hide Wi-Fi QR" : "Show Wi-Fi QR"}</Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void perform("stop")}>Stop hotspot for all devices</Button>
            </div>
            {joinQr ? <LocalQr value={joinQr} label="Private Wi-Fi join QR" /> : null}
          </>
        ) : (
          <>
            <p className="text-muted">{wifi?.reason ?? (wifi ? "Share the notebook’s internet connection with your phone over a password-protected hotspot." : "Checking hotspot availability…")}</p>
            {wifi?.state === "off" ? <Button size="sm" disabled={busy} onClick={() => void perform("start")}>Start private Wi-Fi</Button> : null}
          </>
        )}
        <Button size="sm" variant="ghost" disabled={busy || !wifi} onClick={() => void perform("status")}>Refresh hotspot status</Button>
      </div>
      <div className="space-y-2 border-t border-line pt-3">
        <p className="text-muted">To pair a new phone, join the same network or enable Tailscale remote access, then scan the pairing QR inside Ancilla.</p>
        <Button size="sm" disabled={busy} onClick={() => void perform("pair")}>{pairing ? "Generate new pairing QR" : "Pair phone"}</Button>
        {pairing ? <div className="space-y-2">
          <LocalQr value={pairing.qrPayload} label="Ancilla phone pairing QR" />
          <p>Pairing code <strong className="font-mono">{pairing.pairCode}</strong></p>
        </div> : null}
      </div>
      <div className="space-y-2 border-t border-line pt-3">
        <h3 className="font-medium">Tailscale remote access</h3>
        <p className="text-muted">
          Expose this Ancilla host over your private Tailscale network without colliding with existing HTTPS services.
        </p>
        {connectivity?.tunnelStatus === "running" && connectivity.remoteUrl ? (
          <p className="min-w-0 text-xs">
            Remote URL:{" "}
            <a className="font-mono break-all text-accent underline underline-offset-2" href={connectivity.remoteUrl} target="_blank" rel="noreferrer">
              {connectivity.remoteUrl}
            </a>
          </p>
        ) : null}
        {connectivity?.tunnelStatus === "error" && connectivity.tunnelError ? (
          <p className="text-xs text-danger-text">{connectivity.tunnelError}</p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void controlTailscaleTunnel("start")}>
            {connectivity?.tunnelStatus === "running" && connectivity.tunnelMode === "tailscale"
              ? "Reconnect Tailscale tunnel"
              : "Enable Tailscale remote access"}
          </Button>
          {connectivity?.tunnelStatus === "running" ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void controlTailscaleTunnel("stop")}>
              Stop remote tunnel
            </Button>
          ) : null}
        </div>
      </div>
      <div className="space-y-2 border-t border-line pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h3 className="font-medium">Machines on your account</h3>
            <p className="text-xs text-muted">
              {fleet?.tailscaleConnected
                ? `Tailscale account: ${fleet.accountLogin ?? fleet.accountName ?? "connected"}${fleet.tailnet ? ` · ${fleet.tailnet}` : ""}`
                : "Sign in to Tailscale to discover your other online workstations, laptops, and phones."}
            </p>
          </div>
          <Button size="sm" variant="ghost" className="shrink-0" disabled={busy} onClick={() => void refreshFleet()}>
            Refresh machines
          </Button>
        </div>
        {fleet?.machines?.length ? (
          <div className="space-y-2">
            {fleet.machines.map((machine) => (
              <div
                key={machine.id}
                className="space-y-1.5 rounded-xl border border-line/80 bg-sunken/55 p-3 shadow-[inset_0_1px_0_oklch(1_0_0/0.04)]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span
                      className={`inline-block size-2 shrink-0 rounded-full ${machine.online ? "bg-ok" : "bg-subtle"}`}
                      aria-hidden="true"
                    />
                    <span className="max-w-full truncate font-medium">{machine.hostname}</span>
                    {machine.isSelf ? <span className="rounded-md border border-line/70 bg-active px-1.5 py-0.5 text-2xs text-muted">This machine</span> : null}
                    <span className="text-xs text-muted">{machine.online ? "Online" : "Offline"}</span>
                  </div>
                  <span className="font-mono text-2xs text-muted tabular-nums">
                    {[machine.os, machine.tailscaleIp].filter(Boolean).join(" · ")}
                  </span>
                </div>
                {machine.hardware?.gpus?.length ? (
                  <div className="flex flex-wrap gap-1.5 text-2xs text-muted">
                    {machine.hardware.gpus.map((gpu) => {
                      const stats: string[] = [];
                      if (
                        typeof gpu.memoryUsedMiB === "number" &&
                        Number.isFinite(gpu.memoryUsedMiB) &&
                        typeof gpu.memoryTotalMiB === "number" &&
                        Number.isFinite(gpu.memoryTotalMiB) &&
                        gpu.memoryTotalMiB > 0
                      ) {
                        stats.push(`${formatGiB(gpu.memoryUsedMiB)}/${formatGiB(gpu.memoryTotalMiB)}`);
                      } else if (typeof gpu.memoryTotalMiB === "number" && Number.isFinite(gpu.memoryTotalMiB) && gpu.memoryTotalMiB > 0) {
                        stats.push(formatGiB(gpu.memoryTotalMiB));
                      }
                      if (typeof gpu.utilizationPct === "number" && Number.isFinite(gpu.utilizationPct)) {
                        stats.push(`${Math.round(gpu.utilizationPct)}%`);
                      }
                      if (typeof gpu.temperatureC === "number" && Number.isFinite(gpu.temperatureC)) {
                        stats.push(`${Math.round(gpu.temperatureC)}°C`);
                      }
                      return (
                        <span
                          key={gpu.index}
                          className="inline-flex max-w-full items-center rounded-md border border-line/80 bg-raised px-2 py-0.5 font-mono text-muted shadow-[inset_0_1px_0_oklch(1_0_0/0.04)] tabular-nums"
                        >
                          <span className="truncate">
                            GPU{gpu.index}: {gpu.name}
                            {stats.length > 0 ? ` · ${stats.join(" · ")}` : ""}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                ) : null}
                {(machine.ancillaUrl || machine.studioUrl || machine.modelServers.length > 0) ? (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {machine.modelServers.map((server) => (
                      <Button
                        key={server.id}
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void connectMachineServer(machine, server)}
                      >
                        {server.kind === "ancilla-mesh"
                          ? `Use ${machine.hostname} models (keyless)`
                          : `Use ${machine.isSelf ? "local" : machine.hostname} ${server.kind === "unsloth" ? "Unsloth Studio" : server.label}`}
                      </Button>
                    ))}
                    {machine.ancillaUrl ? (
                      <a
                        href={machine.ancillaUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex h-7 items-center rounded-lg border border-line px-2.5 text-xs font-medium text-fg hover:bg-hover"
                      >
                        Open remote Ancilla
                      </a>
                    ) : null}
                    {machine.studioUrl ? (
                      <a
                        href={machine.studioUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex h-7 items-center rounded-lg border border-line px-2.5 text-xs font-medium text-fg hover:bg-hover"
                      >
                        Open Unsloth Studio
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        {fleetNotice ? <p className="text-xs text-ok-text">{fleetNotice}</p> : null}
      </div>
      {error ? <p role="alert" className="text-danger-text">{error}</p> : null}
    </div>
  );
}

export function AndroidCompanion() {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="mt-6 rounded-xl border border-line/80 bg-raised p-4 text-fg shadow-[inset_0_1px_0_oklch(1_0_0/0.06),0_0_0_1px_var(--border)] transition-[border-color] duration-150 open:border-line-strong"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium select-none">Android phone</summary>
      {open ? <CompanionControls /> : null}
    </details>
  );
}
