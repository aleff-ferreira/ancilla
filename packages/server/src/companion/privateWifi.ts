import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

export type PrivateWifiAction = "status" | "start" | "stop" | "join";

export class HotspotStartupPreference {
  private readonly file: string | null;
  private inMemory = false;
  readyAt?: number;
  private restoringUsb?: Promise<void>;

  constructor(dataDir: string, readonly supported = process.platform === "win32") {
    this.file = dataDir === ":memory:" ? null : join(dataDir, "companion", "start-hotspot-on-open");
  }

  get enabled(): boolean {
    return this.supported && (this.file ? existsSync(this.file) : this.inMemory);
  }

  set(enabled: boolean): void {
    if (!this.supported) throw new Error("Automatic hotspot startup requires Windows.");
    if (!enabled) this.readyAt = undefined;
    if (!this.file) { this.inMemory = enabled; return; }
    if (enabled) {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(this.file, "", { mode: 0o600 });
    } else {
      rmSync(this.file, { force: true });
    }
  }

  /** Some phones reset their Wi-Fi selection policy on reboot. Enrollment is local to this notebook. */
  async restoreUsbSelection(): Promise<void> {
    if (process.platform !== "win32" || !this.file || !this.enabled) return;
    if (!this.restoringUsb) {
      this.restoringUsb = restoreEnrolledPhone(dirname(this.file)).catch(() => {}).finally(() => {
        this.restoringUsb = undefined;
      });
    }
    await this.restoringUsb;
  }
}

export interface PrivateWifiStatus {
  state: "on" | "off" | "intransition" | "unavailable" | "unknown";
  clients?: number;
  ssid?: string;
  passphrase?: string;
  authentication?: "WPA" | "SAE";
  reason?: string;
}

const name = "windows-private-wifi.ps1";
const sidecarDigest = "ea5f7b1bb04cd1d586d378aaa9a701835b85a41c9a8d073af2c3b3d535f72efb";
const run = promisify(execFile);
let previous = Promise.resolve();

/**
 * Strips a trailing PowerShell Authenticode signature comment block (`# SIG # Begin signature block` ...
 * `# SIG # End signature block`) so SHA-256 verification validates the script body whether signed or unsigned.
 * Non-comment trailing bytes after the block are left intact so tampering still fails the digest check.
 */
export function stripAuthenticodeSignatureBlock(source: string): string {
  const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = /\n\n?# SIG # Begin signature block\n(?:# [A-Za-z0-9+/=]+\n)+# SIG # End signature block\n?$/.exec(
    normalized,
  );
  if (!match) return normalized;
  return `${normalized.slice(0, match.index)}\n`;
}

async function restoreEnrolledPhone(directory: string): Promise<void> {
  const enrollment = join(directory, "hotspot-usb-phone.json");
  if (!existsSync(enrollment)) return;
  const config = JSON.parse((await readFile(enrollment, "utf8")).replace(/^\uFEFF/, ""));
  if (typeof config.adbPath !== "string" || !isAbsolute(config.adbPath) ||
      basename(config.adbPath).toLowerCase() !== "adb.exe" ||
      typeof config.serial !== "string" || !/^[a-z\d_-]{4,64}$/i.test(config.serial) ||
      typeof config.sha256 !== "string" || !/^[a-f\d]{64}$/i.test(config.sha256)) return;
  const checksum = createHash("sha256").update(await readFile(config.adbPath)).digest("hex");
  if (checksum !== config.sha256.toLowerCase()) return;
  async function adb(args: string[]): Promise<string> {
    const result = await run(String(config.adbPath), ["-H", "127.0.0.1", "-P", "5037", ...args], {
      windowsHide: true, encoding: "utf8", timeout: 3500, maxBuffer: 4096,
    });
    return result.stdout.trim();
  }
  if (await adb(["-d", "get-serialno"]) !== config.serial) return;
  const device = ["-s", String(config.serial), "shell"];
  const boot = await adb([...device, "settings", "get", "global", "boot_count"]);
  if (!/^\d+$/.test(boot)) return;
  const record = "1/" + config.serial + "/" + boot;
  const saved = join(directory, "hotspot-usb-last-boot");
  if ((await readFile(saved, "utf8").catch(() => "")) === record) return;
  const result = await adb([...device, "cmd", "wifi", "set-network-selection-config", "enabled", "enabled", "-a", "1"]);
  if (result && !/^success$/i.test(result)) return;
  const launch = await adb([...device, "am", "start", "--activity-single-top", "-a", "android.intent.action.MAIN",
    "-c", "android.intent.category.LAUNCHER", "-n", "com.ancilla.companion/.MainActivity"]);
  if (/Error|Exception/i.test(launch)) return;
  await writeFile(saved, record, { mode: 0o600 });
}

async function runPrivateWifi(action: PrivateWifiAction): Promise<PrivateWifiStatus> {
  if (process.platform !== "win32") {
    if (action === "status") return { state: "unavailable", reason: "Private Wi-Fi hosting requires Windows." };
    throw new Error("Private Wi-Fi hosting requires Windows.");
  }
  const entryDir = dirname(process.argv[1] ?? "");
  const bundled = join(entryDir, name);
  const script = existsSync(bundled) ? bundled : join(entryDir, "..", "..", "sidecars", name);
  const source = stripAuthenticodeSignatureBlock(await readFile(script, "utf8"));
  if (createHash("sha256").update(source).digest("hex") !== sidecarDigest) {
    throw new Error("The installed private Wi-Fi helper failed its integrity check.");
  }
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let stdout: string;
  try {
    ({ stdout } = await run(
      powershell,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", script, "-Action", action],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 16_384,
      },
    ));
  } catch {
    throw new Error("Windows could not complete the hotspot request. Check Mobile hotspot in Windows Settings and refresh.");
  }
  const result: PrivateWifiStatus = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
  if (!["on", "off", "intransition", "unavailable", "unknown"].includes(result.state)) {
    throw new Error("Windows returned an unknown hotspot status.");
  }
  return result;
}

export function managePrivateWifi(action: PrivateWifiAction): Promise<PrivateWifiStatus> {
  const result = previous.then(() => runPrivateWifi(action));
  previous = result.then(() => undefined, () => undefined);
  return result;
}
