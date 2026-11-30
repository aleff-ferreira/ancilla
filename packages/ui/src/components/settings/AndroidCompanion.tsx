import { useEffect, useMemo, useState } from "react";
import qrcode from "qrcode-generator";
import { useController } from "../../app/context.js";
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

interface PairingCode {
  qrPayload: string;
  expiresAt: number;
  pairCode: string;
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
  const client = useController().client;
  const [wifi, setWifi] = useState<WifiStatus | null>(null);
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
    client.companion?.<WifiStatus>("GET", "/private-wifi").then(
      (status) => { if (active && !opened) setWifi(status); },
      (err: Error) => { if (active && !opened) setWifi({ state: "unavailable", reason: err.message }); },
    );
    client.companion?.<{ devices: { name: string; revokedAt?: number }[] }>("GET", "/devices").then(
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
        <p className="text-muted">To pair a new phone, join the same network and scan the pairing QR inside Ancilla.</p>
        <Button size="sm" disabled={busy} onClick={() => void perform("pair")}>{pairing ? "Generate new pairing QR" : "Pair phone"}</Button>
        {pairing ? <div className="space-y-2">
          <LocalQr value={pairing.qrPayload} label="Ancilla phone pairing QR" />
          <p>Pairing code <strong className="font-mono">{pairing.pairCode}</strong></p>
        </div> : null}
      </div>
      {error ? <p role="alert" className="text-danger-text">{error}</p> : null}
    </div>
  );
}

export function AndroidCompanion() {
  const [open, setOpen] = useState(false);
  return (
    <details className="mt-6 rounded-xl border border-line bg-surface p-4 text-fg" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">Android phone</summary>
      {open ? <CompanionControls /> : null}
    </details>
  );
}
