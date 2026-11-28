import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const SUITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = resolve(SUITE_ROOT, "../..");

export const VALID_MODES = ["contract", "live-server", "device", "tunnel", "all"];
export const VALID_TIERS = ["1", "2", "3", "4", "all"];

export const ANDROID_TOOLCHAIN = {
  sdkRoot: "D:\\android-dev\\sdk",
  userHome: "D:\\android-dev\\android-user",
  avdHome: "D:\\android-dev\\android-user\\avd",
  adbExe: "D:\\android-dev\\sdk\\platform-tools\\adb.exe",
  emulatorExe: "D:\\android-dev\\sdk\\emulator\\emulator.exe",
  androidCliExe: "D:\\android-dev\\android-user\\bin\\android-cli.exe",
  jdkHome: "D:\\android-dev\\jdk\\jdk-21.0.13.1+2",
  gradleHome: "D:\\android-dev\\gradle\\gradle-9.9.2",
  cloudflaredExe: "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
  defaultAvd: "sentinel_check",
  physicalModel: "SM-A556E",
};

export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    mode: "contract",
    tier: "all",
    target: env.ANCILLA_E2E_TARGET || env.ANCILLA_E2E_URL || null,
    adminToken: env.ANCILLA_E2E_ADMIN_TOKEN || null,
    deviceToken: env.ANCILLA_E2E_DEVICE_TOKEN || null,
    pin: env.ANCILLA_E2E_CERT_PIN_SHA256 || null,
    apk: env.ANCILLA_ANDROID_APK || null,
    serial: env.ANCILLA_ANDROID_SERIAL || null,
    requireDevice: false,
    requireTunnel: false,
    strictM5: false,
    jsonPath: null,
    mdPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i++;
      return argv[i];
    };
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--mode") {
      opts.mode = next();
    } else if (arg === "--tier") {
      opts.tier = next();
    } else if (arg === "--target") {
      opts.target = next();
    } else if (arg === "--admin-token") {
      opts.adminToken = next();
    } else if (arg === "--device-token") {
      opts.deviceToken = next();
    } else if (arg === "--pin") {
      opts.pin = next();
    } else if (arg === "--apk") {
      opts.apk = next();
    } else if (arg === "--serial") {
      opts.serial = next();
    } else if (arg === "--require-device") {
      opts.requireDevice = true;
    } else if (arg === "--require-tunnel") {
      opts.requireTunnel = true;
    } else if (arg === "--strict-m5") {
      opts.strictM5 = true;
    } else if (arg === "--json") {
      opts.jsonPath = next();
    } else if (arg === "--md") {
      opts.mdPath = next();
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!VALID_MODES.includes(opts.mode)) {
    throw new Error(`Invalid --mode "${opts.mode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }
  if (!VALID_TIERS.includes(opts.tier)) {
    throw new Error(`Invalid --tier "${opts.tier}". Expected one of: ${VALID_TIERS.join(", ")}`);
  }
  if (opts.strictM5) {
    opts.requireDevice = true;
    opts.requireTunnel = true;
  }
  return opts;
}

export function getTempBase(env = process.env) {
  return env.ANCILLA_E2E_TMP || tmpdir();
}

export function buildAndroidEnv(baseEnv = process.env) {
  const pathAdditions = [
    "D:\\android-dev\\android-user\\bin",
    "D:\\android-dev\\sdk\\platform-tools",
    "D:\\android-dev\\sdk\\emulator",
    "D:\\android-dev\\jdk\\jdk-21.0.13.1+2\\bin",
    "D:\\android-dev\\gradle\\gradle-9.9.2\\bin",
  ];
  const sep = process.platform === "win32" ? ";" : ":";
  const currentPath = baseEnv.PATH || baseEnv.Path || "";
  return {
    ...baseEnv,
    ANDROID_HOME: ANDROID_TOOLCHAIN.sdkRoot,
    ANDROID_SDK_ROOT: ANDROID_TOOLCHAIN.sdkRoot,
    ANDROID_USER_HOME: ANDROID_TOOLCHAIN.userHome,
    ANDROID_AVD_HOME: ANDROID_TOOLCHAIN.avdHome,
    JAVA_HOME: ANDROID_TOOLCHAIN.jdkHome,
    PATH: `${pathAdditions.join(sep)}${currentPath ? sep + currentPath : ""}`,
  };
}

export function windowsPathToLocal(winPath) {
  if (process.platform === "win32") return winPath;
  const match = /^([A-Za-z]):\\(.*)$/.exec(winPath);
  if (!match) return winPath;
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll("\\", "/")}`;
}

export function localPathToWsl(localPath) {
  if (process.platform !== "win32") return localPath;
  const unc = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+\\(.*)$/i.exec(localPath);
  if (unc) return `/${unc[1].replaceAll("\\", "/")}`;
  const drive = /^([A-Za-z]):\\(.*)$/.exec(localPath);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll("\\", "/")}`;
  return localPath.replaceAll("\\", "/");
}

export function localPathToWindows(localPath) {
  if (process.platform === "win32") return localPath;
  const mnt = /^\/mnt\/([a-z])\/(.*)$/i.exec(localPath);
  if (mnt) return `${mnt[1].toUpperCase()}:\\${mnt[2].replaceAll("/", "\\")}`;
  try {
    return execFileSync("wslpath", ["-w", localPath], { encoding: "utf8" }).trim();
  } catch {
    return localPath.replaceAll("/", "\\");
  }
}

export async function runWindowsPowerShell(script, timeoutMs = 20_000) {
  const psExe = process.platform === "win32"
    ? "powershell.exe"
    : existsSync("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")
      ? "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
      : "powershell.exe";
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const safeCwd = process.platform !== "win32" && existsSync("/mnt/c/Windows") ? "/mnt/c/Windows" : undefined;
  return execFileAsync(
    psExe,
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { cwd: safeCwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
  );
}

export async function runWslLoginBash(command, timeoutMs = 60_000) {
  if (process.platform === "win32") {
    return execFileAsync("wsl", ["-e", "bash", "-lc", command], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
  }
  return execFileAsync("bash", ["-lc", command], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
}

export function resolveApkPath(repoRoot = REPO_ROOT, explicitApk = null) {
  if (explicitApk) {
    const resolved = resolve(explicitApk);
    if (!existsSync(resolved)) {
      return { ok: false, path: resolved, reason: `Explicit APK path does not exist: ${resolved}` };
    }
    return { ok: true, path: resolved, reason: null };
  }
  const candidates = [
    join(repoRoot, "apps", "android", "app", "build", "outputs", "apk", "release", "app-release.apk"),
    join(repoRoot, "apps", "android", "app", "build", "outputs", "apk", "release", "app-release-unsigned.apk"),
    join(repoRoot, "apps", "android", "app", "build", "outputs", "apk", "debug", "app-debug.apk"),
    join(repoRoot, "apps", "android", "ancilla-companion.apk"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { ok: true, path: candidate, reason: null };
    }
  }
  return {
    ok: false,
    path: candidates[3],
    reason: `Android APK not found (checked ${candidates.join(", ")})`,
  };
}
