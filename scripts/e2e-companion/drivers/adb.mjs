import { existsSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ANDROID_TOOLCHAIN,
  buildAndroidEnv,
  localPathToWindows,
  runWindowsPowerShell,
  windowsPathToLocal,
} from "../lib/config.mjs";

const execFileAsync = promisify(execFile);

export function parseAdbDevicesOutput(stdout) {
  const devices = [];
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state) continue;
    const kv = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(":");
      if (idx > 0) kv[token.slice(0, idx)] = token.slice(idx + 1);
    }
    const model = kv.model || null;
    const isEmulator = serial.startsWith("emulator-") || /sdk_gphone|emu64|ranchu/i.test(model || "");
    const isPhysicalA55 = !isEmulator && /SM[-_]?A556E|a55x/i.test(`${model || ""} ${kv.device || ""} ${kv.product || ""}`);
    devices.push({
      serial,
      state,
      model,
      product: kv.product || null,
      device: kv.device || null,
      isEmulator,
      isPhysicalA55,
      targetLabel: isPhysicalA55 ? ANDROID_TOOLCHAIN.physicalModel : isEmulator ? ANDROID_TOOLCHAIN.defaultAvd : model || serial,
    });
  }
  return devices;
}

export async function runAdbCommand(args, timeoutMs = 30_000) {
  if (process.platform === "win32") {
    return execFileAsync(ANDROID_TOOLCHAIN.adbExe, args, {
      env: buildAndroidEnv(process.env),
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
  }
  const escapedArgs = args.map((a) => `'${String(a).replace(/'/g, "''")}'`).join(" ");
  const script = `
$env:ANDROID_HOME = '${ANDROID_TOOLCHAIN.sdkRoot}'
$env:ANDROID_SDK_ROOT = '${ANDROID_TOOLCHAIN.sdkRoot}'
$env:ANDROID_USER_HOME = '${ANDROID_TOOLCHAIN.userHome}'
$env:ANDROID_AVD_HOME = '${ANDROID_TOOLCHAIN.avdHome}'
& '${ANDROID_TOOLCHAIN.adbExe}' ${escapedArgs}
`;
  return runWindowsPowerShell(script, timeoutMs);
}

export async function probeAndroidToolchain() {
  const checkExists = async (winPath) => {
    if (process.platform === "win32") return existsSync(winPath);
    const wslMounted = windowsPathToLocal(winPath);
    if (existsSync(wslMounted)) return true;
    try {
      const { stdout } = await runWindowsPowerShell(`Test-Path '${winPath}'`);
      return stdout.trim().toLowerCase() === "true";
    } catch {
      return false;
    }
  };

  const [sdkPresent, adbPresent, emulatorPresent, androidCliPresent, jdkPresent, gradlePresent] = await Promise.all([
    checkExists(ANDROID_TOOLCHAIN.sdkRoot),
    checkExists(ANDROID_TOOLCHAIN.adbExe),
    checkExists(ANDROID_TOOLCHAIN.emulatorExe),
    checkExists(ANDROID_TOOLCHAIN.androidCliExe),
    checkExists(ANDROID_TOOLCHAIN.jdkHome),
    checkExists(ANDROID_TOOLCHAIN.gradleHome),
  ]);

  let avds = [];
  if (emulatorPresent) {
    try {
      const script = `
$env:ANDROID_HOME = '${ANDROID_TOOLCHAIN.sdkRoot}'
$env:ANDROID_SDK_ROOT = '${ANDROID_TOOLCHAIN.sdkRoot}'
$env:ANDROID_USER_HOME = '${ANDROID_TOOLCHAIN.userHome}'
$env:ANDROID_AVD_HOME = '${ANDROID_TOOLCHAIN.avdHome}'
& '${ANDROID_TOOLCHAIN.emulatorExe}' -list-avds
`;
      const { stdout } = await runWindowsPowerShell(script, 15_000);
      avds = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } catch {
      avds = [];
    }
  }

  let adbVersion = null;
  if (adbPresent) {
    try {
      const { stdout } = await runAdbCommand(["version"], 10_000);
      adbVersion = stdout.trim().split(/\r?\n/)[0] || null;
    } catch {
      adbVersion = null;
    }
  }

  let androidCliVersion = null;
  if (androidCliPresent) {
    try {
      const { stdout } = await runWindowsPowerShell(`& '${ANDROID_TOOLCHAIN.androidCliExe}' --version`, 10_000);
      androidCliVersion = stdout.trim();
    } catch {
      androidCliVersion = null;
    }
  }

  return {
    sdkPresent,
    adbPresent,
    adbVersion,
    emulatorPresent,
    androidCliPresent,
    androidCliVersion,
    jdkPresent,
    gradlePresent,
    avds,
    hasSentinelAvd: avds.includes(ANDROID_TOOLCHAIN.defaultAvd),
  };
}

export async function listConnectedDevices() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { stdout } = await runAdbCommand(["devices", "-l"], 15_000);
    const parsed = parseAdbDevicesOutput(stdout);
    const ready = parsed.filter((d) => d.state === "device");
    if (ready.length > 0 || !parsed.some((d) => d.state === "offline") || attempt === 3) {
      return ready;
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  return [];
}

export async function inspectApkMetadata(apkPath) {
  const st = statSync(apkPath);
  if (!st.isFile() || st.size === 0) {
    throw new Error(`APK is empty or not a file: ${apkPath}`);
  }
  const winApk = localPathToWindows(apkPath);
  const escapedWinApk = winApk.replace(/'/g, "''");
  const script = `
$env:JAVA_HOME = '${ANDROID_TOOLCHAIN.jdkHome}'
$env:PATH = '${ANDROID_TOOLCHAIN.jdkHome}\\bin;' + $env:PATH
$aapt2 = Get-ChildItem '${ANDROID_TOOLCHAIN.sdkRoot}\\build-tools' -Recurse -Filter 'aapt2.exe' | Select-Object -First 1 -ExpandProperty FullName
$apksigner = Get-ChildItem '${ANDROID_TOOLCHAIN.sdkRoot}\\build-tools' -Recurse -Filter 'apksigner.bat' | Select-Object -First 1 -ExpandProperty FullName
$badging = & $aapt2 dump badging '${escapedWinApk}' 2>&1 | Out-String
$verifyOut = & $apksigner verify --print-certs '${escapedWinApk}' 2>&1 | Out-String
$verifyCode = $LASTEXITCODE
@{ badging = $badging; verifyCode = $verifyCode; verifyOut = $verifyOut } | ConvertTo-Json -Compress
`;
  const { stdout } = await runWindowsPowerShell(script, 30_000);
  const parsed = JSON.parse(stdout.trim());
  const badging = String(parsed.badging || "");
  const sdkMatch = /(?:minS|s)dkVersion:'(\d+)'/.exec(badging);
  const targetMatch = /targetSdkVersion:'(\d+)'/.exec(badging);
  const abiMatch = /native-code:\s*(.+)/.exec(badging);
  return {
    sizeBytes: st.size,
    minSdk: sdkMatch ? Number(sdkMatch[1]) : null,
    targetSdk: targetMatch ? Number(targetMatch[1]) : null,
    abis: abiMatch ? abiMatch[1].replaceAll("'", "").trim().split(/\s+/) : [],
    signatureValid: parsed.verifyCode === 0,
    verifyOut: String(parsed.verifyOut || "").trim(),
    badging,
  };
}

export async function installApk(serial, apkPath) {
  const winApk = localPathToWindows(apkPath);
  const { stdout, stderr } = await runAdbCommand(["-s", serial, "install", "-r", winApk], 120_000);
  const combined = `${stdout}\n${stderr}`;
  if (!/Success/i.test(combined)) {
    throw new Error(`adb install failed on ${serial}: ${combined}`);
  }
  return combined.trim();
}

export async function uninstallApp(serial, packageName = "com.ancilla.companion") {
  const { stdout, stderr } = await runAdbCommand(["-s", serial, "uninstall", packageName], 30_000).catch((err) => ({
    stdout: String(err?.stdout || ""),
    stderr: String(err?.stderr || err?.message || ""),
  }));
  const combined = `${stdout}\n${stderr}`.trim();
  return {
    uninstalled: /Success/i.test(combined) || /DELETE_FAILED_INTERNAL_ERROR|Unknown package/i.test(combined),
    output: combined,
  };
}

export async function clearAppData(serial, packageName = "com.ancilla.companion") {
  const { stdout, stderr } = await runAdbCommand(["-s", serial, "shell", "pm", "clear", packageName], 20_000);
  return `${stdout}\n${stderr}`.trim();
}

export async function hasInstrumentationRunner(serial, runnerPkg = "com.ancilla.companion.test") {
  const { stdout } = await runAdbCommand(["-s", serial, "shell", "pm", "list", "instrumentation"], 15_000).catch(() => ({
    stdout: "",
  }));
  const lines = String(stdout)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const match = lines.find((l) => l.includes(`instrumentation:${runnerPkg}/`));
  return {
    installed: Boolean(match),
    runner: match ? match.replace(/^instrumentation:/, "").split(/\s+/)[0] : null,
    raw: stdout,
  };
}

export async function runInstrumentationTest(
  serial,
  testClassOrMethod,
  {
    runner = "com.ancilla.companion.test/androidx.test.runner.AndroidJUnitRunner",
    extras = {},
    timeoutMs = 120_000,
  } = {},
) {
  const args = ["-s", serial, "shell", "am", "instrument", "-w", "-r"];
  if (testClassOrMethod) {
    args.push("-e", "class", testClassOrMethod);
  }
  for (const [k, v] of Object.entries(extras)) {
    if (v !== undefined && v !== null) {
      args.push("-e", k, String(v));
    }
  }
  args.push(runner);
  const { stdout, stderr } = await runAdbCommand(args, timeoutMs);
  const combined = `${stdout}\n${stderr}`.trim();
  if (/INSTRUMENTATION_FAILED|Unable to find instrumentation info|FAILURES!!!|Process crashed/i.test(combined)) {
    throw new Error(`Instrumentation ${testClassOrMethod} failed on ${serial}:\n${combined.slice(-1500)}`);
  }
  const okMatch = /OK \((\d+) tests?\)/i.exec(combined);
  if (!okMatch) {
    throw new Error(`Instrumentation ${testClassOrMethod} did not report OK on ${serial}:\n${combined.slice(-1500)}`);
  }
  return {
    ok: true,
    passedCount: Number(okMatch[1]),
    output: combined,
  };
}

export async function setAirplaneMode(serial, enabled) {
  const val = enabled ? "enable" : "disable";
  await runAdbCommand(["-s", serial, "shell", "cmd", "connectivity", "airplane-mode", val], 15_000);
  const { stdout } = await runAdbCommand(["-s", serial, "shell", "settings", "get", "global", "airplane_mode_on"], 10_000);
  return stdout.trim() === (enabled ? "1" : "0");
}

export async function launchCompanionApp(
  serial,
  packageName = "com.ancilla.companion",
  activityName = ".MainActivity",
  { timeoutMs = 45_000 } = {},
) {
  const { stdout } = await runAdbCommand(["-s", serial, "shell", "am", "start", "-W", "-n", `${packageName}/${activityName}`], timeoutMs);
  return stdout;
}

export async function forceStopCompanionApp(serial, packageName = "com.ancilla.companion") {
  await runAdbCommand(["-s", serial, "shell", "am", "force-stop", packageName], 10_000);
}

export async function reverseDevicePort(serial, devicePort, hostPort = devicePort) {
  await runAdbCommand(["-s", serial, "reverse", `tcp:${devicePort}`, `tcp:${hostPort}`], 15_000);
}

export async function removeReverseDevicePort(serial, devicePort) {
  await runAdbCommand(["-s", serial, "reverse", "--remove", `tcp:${devicePort}`], 10_000).catch(() => undefined);
}

export async function scanLogcatSafety(serial, { secretTokens = [], packageName = "com.ancilla.companion" } = {}) {
  const pidRes = await runAdbCommand(["-s", serial, "shell", "pidof", "-s", packageName], 10_000).catch(() => ({
    stdout: "",
  }));
  const activePid = /^\d+$/.test((pidRes.stdout || "").trim()) ? (pidRes.stdout || "").trim() : null;
  const { stdout } = await runAdbCommand(["-s", serial, "logcat", "-d", "-t", "1500"], 15_000);
  const lines = String(stdout).split(/\r?\n/);

  const lineMatchesPid = (line) => {
    if (!activePid) return false;
    // threadtime: "11-26 16:00:00.123  1234  5678 E Tag: msg" or brief: "E/Tag( 1234): msg"
    return (
      new RegExp(`^\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}:\\d{2}\\.\\d+\\s+${activePid}\\s+\\d+\\s`).test(line) ||
      new RegExp(`\\(\\s*${activePid}\\):`).test(line)
    );
  };
  const lineMentionsAncilla = (line) => line.includes(packageName) || /\bancilla\b/i.test(line);

  const scopedLines = [];
  let crashLine = null;
  const fatalRe = /(FATAL EXCEPTION|ANR in|Fatal signal \d+ \(SIGSEGV\))/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inScope = lineMatchesPid(line) || lineMentionsAncilla(line);
    if (inScope) scopedLines.push(line);

    if (!crashLine && fatalRe.test(line)) {
      const windowText = lines.slice(i, Math.min(lines.length, i + 8)).join("\n");
      if (inScope || windowText.includes(packageName) || /\bProcess:\s*com\.ancilla\.companion\b/.test(windowText)) {
        crashLine = line.trim();
      }
    }
  }

  const scopedText = scopedLines.join("\n");
  const leakedSecrets = secretTokens.filter((tok) => tok && tok.length >= 6 && scopedText.includes(tok));
  return {
    ok: !crashLine && leakedSecrets.length === 0,
    pid: activePid,
    scopedLineCount: scopedLines.length,
    crashLine,
    leakedSecretsCount: leakedSecrets.length,
  };
}

export const DEVICE_MODELS_DIR = "/sdcard/Android/data/com.ancilla.companion/files/models";
export const DEVICE_MODELS_BACKUP_DIR = "/data/local/tmp/ancilla-e2e-models-bak";

export function parseAdbDirectoryEntries(stdout) {
  return String(stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("ls:"));
}

export function hasCompleteMarker(stdout, dir, baseDir = DEVICE_MODELS_DIR) {
  const normalizedDir = String(dir || "").trim().replace(/^\/+|\/+$/g, "");
  if (!normalizedDir) return false;
  const normalizedBase = String(baseDir || "").trim().replace(/\/+$/g, "");
  const expectedExact = normalizedBase ? `${normalizedBase}/${normalizedDir}/.complete` : `${normalizedDir}/.complete`;
  const expectedSuffix = `/${normalizedDir}/.complete`;
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let matched = false;
  for (const line of lines) {
    if (line.startsWith("ls:") || /No such file|not found|Permission denied/i.test(line)) {
      return false;
    }
    if (line === expectedExact || line.endsWith(expectedSuffix)) {
      matched = true;
    }
  }
  return matched;
}

export function buildModelBackupCommandArgs(
  serial,
  modelsDir = DEVICE_MODELS_DIR,
  backupDir = DEVICE_MODELS_BACKUP_DIR,
) {
  return [
    ["-s", serial, "shell", "rm", "-rf", backupDir],
    ["-s", serial, "shell", "mkdir", "-p", backupDir],
    ["-s", serial, "shell", "cp", "-r", `${modelsDir}/.`, `${backupDir}/`],
  ];
}

export function buildModelRestoreCommandArgs(
  serial,
  modelsDir = DEVICE_MODELS_DIR,
  backupDir = DEVICE_MODELS_BACKUP_DIR,
) {
  return [
    ["-s", serial, "shell", "mkdir", "-p", modelsDir],
    ["-s", serial, "shell", "cp", "-r", `${backupDir}/.`, `${modelsDir}/`],
    ["-s", serial, "shell", "sync"],
  ];
}

export async function backupDeviceModels(
  serial,
  {
    runAdb = runAdbCommand,
    modelsDir = DEVICE_MODELS_DIR,
    backupDir = DEVICE_MODELS_BACKUP_DIR,
  } = {},
) {
  const listRes = await runAdb(["-s", serial, "shell", "ls", "-A", modelsDir], 15_000).catch(() => ({
    stdout: "",
  }));
  const entries = parseAdbDirectoryEntries(listRes.stdout);
  if (entries.length === 0) {
    return { backedUp: false, entries: [], completeDirs: [] };
  }

  const completeDirs = [];
  for (const entry of entries) {
    const markerRes = await runAdb(["-s", serial, "shell", "ls", `${modelsDir}/${entry}/.complete`], 10_000).catch(
      () => null,
    );
    if (markerRes && hasCompleteMarker(markerRes.stdout, entry, modelsDir)) {
      completeDirs.push(entry);
    }
  }

  const [rmArgs, mkdirArgs, cpArgs] = buildModelBackupCommandArgs(serial, modelsDir, backupDir);
  await runAdb(rmArgs, 30_000);
  await runAdb(mkdirArgs, 15_000);
  await runAdb(cpArgs, 120_000);

  const verifyRes = await runAdb(["-s", serial, "shell", "ls", "-A", backupDir], 15_000).catch(() => ({
    stdout: "",
  }));
  const backedEntries = parseAdbDirectoryEntries(verifyRes.stdout);
  if (backedEntries.length === 0) {
    throw new Error(`Model backup to ${backupDir} produced empty directory on ${serial}`);
  }
  for (const dir of completeDirs) {
    const bakMarker = await runAdb(["-s", serial, "shell", "ls", `${backupDir}/${dir}/.complete`], 10_000).catch(
      () => null,
    );
    if (!bakMarker || !hasCompleteMarker(bakMarker.stdout, dir, backupDir)) {
      throw new Error(`Model backup missing ${dir}/.complete in ${backupDir} on ${serial}`);
    }
  }

  return { backedUp: true, entries: backedEntries, completeDirs };
}

export async function restoreDeviceModels(
  serial,
  {
    backupInfo = null,
    runAdb = runAdbCommand,
    modelsDir = DEVICE_MODELS_DIR,
    backupDir = DEVICE_MODELS_BACKUP_DIR,
  } = {},
) {
  const bakRes = await runAdb(["-s", serial, "shell", "ls", "-A", backupDir], 15_000).catch(() => ({
    stdout: "",
  }));
  const bakEntries = parseAdbDirectoryEntries(bakRes.stdout);
  if (bakEntries.length === 0) {
    if (backupInfo?.backedUp) {
      throw new Error(`Expected model backup at ${backupDir} on ${serial}, but backup directory was empty or missing`);
    }
    await runAdb(["-s", serial, "shell", "rm", "-rf", backupDir], 15_000).catch(() => undefined);
    return { restored: false, entries: [], verifiedCompleteDirs: [] };
  }

  let expectedCompleteDirs = Array.isArray(backupInfo?.completeDirs) ? [...backupInfo.completeDirs] : [];
  if (expectedCompleteDirs.length === 0) {
    for (const entry of bakEntries) {
      const markerRes = await runAdb(["-s", serial, "shell", "ls", `${backupDir}/${entry}/.complete`], 10_000).catch(
        () => null,
      );
      if (markerRes && hasCompleteMarker(markerRes.stdout, entry, backupDir)) {
        expectedCompleteDirs.push(entry);
      }
    }
  }

  const [mkdirArgs, cpArgs, syncArgs] = buildModelRestoreCommandArgs(serial, modelsDir, backupDir);
  await runAdb(mkdirArgs, 15_000);
  await runAdb(cpArgs, 120_000);
  await runAdb(syncArgs, 30_000);

  // On Android 16 physical devices (FUSE), shell-created subdirs under Android/data are unreadable by the app UID.
  // Probe whether run-as can create directories inside modelsDir; if so, adopt restored subdirs under app UID.
  const adoptProbeDir = `${modelsDir}/_adopt_probe`;
  const runAsProbe = await runAdb(
    ["-s", serial, "shell", "sh", "-c", `run-as com.ancilla.companion mkdir -p '${adoptProbeDir}' && echo ADOPT_OK`],
    10_000,
  ).catch(() => null);
  if (runAsProbe && /\bADOPT_OK\b/.test(String(runAsProbe.stdout || ""))) {
    await runAdb(["-s", serial, "shell", "rm", "-rf", adoptProbeDir], 10_000).catch(() => undefined);
    const shellBakDir = `${modelsDir}_shell_bak`;
    await runAdb(["-s", serial, "shell", "rm", "-rf", shellBakDir], 30_000);
    await runAdb(["-s", serial, "shell", "mv", modelsDir, shellBakDir], 30_000);
    try {
      await runAdb(["-s", serial, "shell", "mkdir", "-p", modelsDir], 15_000);
      for (const dir of bakEntries) {
        const dirCheck = await runAdb(
          ["-s", serial, "shell", "sh", "-c", `if test -d '${shellBakDir}/${dir}'; then echo IS_DIR; else echo NOT_DIR; fi`],
          10_000,
        );
        const dirOut = String(dirCheck?.stdout || "");
        if (/\bNOT_DIR\b/.test(dirOut)) {
          continue;
        }
        if (!/\bIS_DIR\b/.test(dirOut)) {
          throw new Error(`Unexpected directory check output for ${shellBakDir}/${dir}: ${dirOut}`);
        }
        await runAdb(
          ["-s", serial, "shell", "run-as", "com.ancilla.companion", "mkdir", "-p", `${modelsDir}/${dir}`],
          15_000,
        );
        await runAdb(
          [
            "-s",
            serial,
            "shell",
            "run-as",
            "com.ancilla.companion",
            "cp",
            "-r",
            `${shellBakDir}/${dir}/.`,
            `${modelsDir}/${dir}/`,
          ],
          120_000,
        );
      }
      await runAdb(["-s", serial, "shell", "rm", "-rf", shellBakDir], 30_000);
      await runAdb(syncArgs, 30_000);
    } catch (err) {
      await runAdb(["-s", serial, "shell", "rm", "-rf", modelsDir], 30_000)
        .then(() => runAdb(["-s", serial, "shell", "mv", shellBakDir, modelsDir], 30_000))
        .catch(() => undefined);
      throw err;
    }
  }

  const restoredRes = await runAdb(["-s", serial, "shell", "ls", "-A", modelsDir], 15_000).catch(() => ({
    stdout: "",
  }));
  const restoredEntries = parseAdbDirectoryEntries(restoredRes.stdout);
  if (restoredEntries.length === 0) {
    throw new Error(`Model restore to ${modelsDir} failed: destination directory empty on ${serial}`);
  }

  const markersToVerify =
    expectedCompleteDirs.length > 0
      ? expectedCompleteDirs
      : bakEntries.includes("silero-vad")
        ? ["silero-vad"]
        : [];
  const verifiedCompleteDirs = [];
  for (const dir of markersToVerify) {
    const markerRes = await runAdb(["-s", serial, "shell", "ls", `${modelsDir}/${dir}/.complete`], 10_000).catch(
      () => null,
    );
    if (!markerRes || !hasCompleteMarker(markerRes.stdout, dir, modelsDir)) {
      throw new Error(`Model restore verification failed: missing ${modelsDir}/${dir}/.complete on ${serial}`);
    }
    verifiedCompleteDirs.push(dir);
  }

  await runAdb(["-s", serial, "shell", "rm", "-rf", backupDir], 30_000);
  return { restored: true, entries: restoredEntries, verifiedCompleteDirs };
}

export async function clearDeviceTelemetry(serial, packageName = "com.ancilla.companion") {
  await runAdbCommand(
    ["-s", serial, "shell", "run-as", packageName, "rm", "-f", "files/e2e_telemetry.json"],
    10_000,
  ).catch(() => undefined);
}

export async function extractCompanionTelemetry(serial) {
  const { stdout } = await runAdbCommand(
    ["-s", serial, "shell", "run-as", "com.ancilla.companion", "cat", "files/e2e_telemetry.json"],
    10_000,
  ).catch(() => ({ stdout: "" }));
  if (!stdout || !stdout.trim().startsWith("{")) return null;
  try {
    return JSON.parse(stdout.trim());
  } catch {
    return null;
  }
}
