import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ANDROID_TOOLCHAIN, REPO_ROOT, getTempBase, localPathToWsl, resolveApkPath, runWslLoginBash } from "./config.mjs";
import {
  clearDeviceTelemetry,
  hasInstrumentationRunner,
  installApk,
  listConnectedDevices,
  probeAndroidToolchain,
  removeReverseDevicePort,
  reverseDevicePort,
} from "../drivers/adb.mjs";
import { probeCloudflared, startQuickTunnel } from "../drivers/tunnel.mjs";
import {
  TargetClient,
  spawnIsolatedServer,
  startMockSpeechAndLlmServer,
} from "./server-harness.mjs";

const execFileAsync = promisify(execFile);

export class GateError extends Error {
  constructor(reason, targetDevice = "server/contract") {
    super(reason);
    this.name = "GateError";
    this.reason = reason;
    this.targetDevice = targetDevice;
  }
}

export function isServerMode(mode) {
  return mode === "live-server" || mode === "all";
}

export function isDeviceMode(mode) {
  return mode === "device" || mode === "all";
}

export function isTunnelMode(mode) {
  return mode === "tunnel" || mode === "all";
}

export async function runWithDeviceRestore({
  runBody,
  restoreModels,
  forceStop,
  requireInstrumentation,
  logger = console,
}) {
  let primaryError = null;
  try {
    return await runBody();
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    const cleanupErrors = [];
    try {
      await restoreModels();
    } catch (err) {
      cleanupErrors.push(err);
    }
    if (forceStop) {
      try {
        await forceStop();
      } catch {
        // force-stop is best-effort cleanup
      }
    }
    try {
      await requireInstrumentation();
    } catch (err) {
      cleanupErrors.push(err);
    }
    if (cleanupErrors.length > 0) {
      if (primaryError) {
        if (typeof primaryError === "object" && primaryError !== null) {
          primaryError.suppressedCleanupErrors = cleanupErrors;
        }
        for (const err of cleanupErrors) {
          logger?.error?.(`[cleanup] Suppressed cleanup error after primary failure: ${err?.message || err}`);
        }
      } else if (cleanupErrors.length === 1) {
        throw cleanupErrors[0];
      } else {
        const combined = new Error(
          `Multiple cleanup failures: ${cleanupErrors.map((e) => e?.message || String(e)).join("; ")}`,
        );
        combined.cleanupErrors = cleanupErrors;
        throw combined;
      }
    }
  }
}

export function generateSelfSignedCertPemPlaceholder() {
  // Generates an ephemeral RSA/EC SPKI keypair for pure cryptographic SPKI SHA-256 contract tests.
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return publicKey.export({ type: "spki", format: "der" });
}

export async function createRunnerContext(opts, report, deps = {}) {
  const listDevicesFn = deps.listConnectedDevices || deps.listDevices || listConnectedDevices;
  const resolveApkFn = deps.resolveApkPath || deps.resolveApk || resolveApkPath;
  const hasInstFn = deps.hasInstrumentationRunner || hasInstrumentationRunner;
  const installApkFn = deps.installApk || installApk;
  const clearTelFn = deps.clearDeviceTelemetry || clearDeviceTelemetry;
  const existsSyncFn = deps.existsSync || existsSync;

  let sharedServer = null;
  let sharedMock = null;
  let sharedClient = null;
  let sharedTunnelState = null;
  let cachedEnvProbe = null;
  let cachedDevices = null;
  let cachedCloudflared = null;
  const reinstalledTestApkSerials = new Set();
  const clearedTelemetrySerials = new Set();
  let lastDeviceTarget = null;

  const resetLastDeviceTarget = () => {
    lastDeviceTarget = null;
  };

  const consumeLastDeviceTarget = () => {
    const target = lastDeviceTarget;
    lastDeviceTarget = null;
    return target;
  };

  const recordDeviceTarget = (label) => {
    if (label) lastDeviceTarget = label;
  };

  const ensureSharedTarget = async () => {
    if (sharedClient) {
      return { server: sharedServer, mock: sharedMock, client: sharedClient };
    }
    if (opts.target) {
      sharedClient = new TargetClient(opts.target, {
        token: opts.adminToken || opts.deviceToken || null,
        expectedPinSha256: opts.pin || null,
      });
      return { server: null, mock: null, client: sharedClient };
    }
    sharedMock = await startMockSpeechAndLlmServer();
    sharedServer = await spawnIsolatedServer();
    sharedClient = new TargetClient(sharedServer.baseUrl, { token: sharedServer.token });
    return { server: sharedServer, mock: sharedMock, client: sharedClient };
  };

  const getEnvProbe = async () => {
    if (!cachedEnvProbe) cachedEnvProbe = await probeAndroidToolchain();
    return cachedEnvProbe;
  };

  const getDevices = async () => {
    if (!cachedDevices) {
      try {
        cachedDevices = await listDevicesFn();
      } catch {
        cachedDevices = [];
      }
    }
    return cachedDevices;
  };

  const getCloudflared = async () => {
    if (!cachedCloudflared) cachedCloudflared = await probeCloudflared();
    return cachedCloudflared;
  };

  const requireLiveServerMode = (featureReason) => {
    if (!isServerMode(opts.mode)) {
      throw new GateError(`Requires --mode live-server (${featureReason})`);
    }
  };

  const requireDeviceReady = async ({ preferPhysical = false, requirePhysical = false } = {}) => {
    const mustBePhysical = Boolean(requirePhysical || preferPhysical);
    const gateTarget = mustBePhysical ? ANDROID_TOOLCHAIN.physicalModel : ANDROID_TOOLCHAIN.defaultAvd;
    if (!isDeviceMode(opts.mode)) {
      throw new GateError("Requires --mode device or --mode all", gateTarget);
    }
    const apk = resolveApkFn(REPO_ROOT, opts.apk);
    if (!apk.ok) {
      throw new GateError(apk.reason, gateTarget);
    }
    const devices = await getDevices();
    if (devices.length === 0) {
      throw new GateError("No ADB device or emulator attached (adb devices -l empty)", gateTarget);
    }
    if (opts.serial) {
      const hit = devices.find((d) => d.serial === opts.serial);
      if (!hit) {
        if (mustBePhysical) {
          throw new GateError(
            `Physical SM-A556E not attached via ADB (requested --serial ${opts.serial} not found)`,
            ANDROID_TOOLCHAIN.physicalModel,
          );
        }
        throw new GateError(`Requested --serial ${opts.serial} not attached`, opts.serial);
      }
      if (mustBePhysical && !hit.isPhysicalA55) {
        throw new GateError(
          `Physical SM-A556E not attached via ADB (requested --serial ${opts.serial} is ${hit.targetLabel}, not SM-A556E)`,
          ANDROID_TOOLCHAIN.physicalModel,
        );
      }
      recordDeviceTarget(hit.targetLabel);
      return { apkPath: apk.path, device: hit, allDevices: devices };
    }
    if (mustBePhysical) {
      const phys = devices.find((d) => d.isPhysicalA55);
      if (!phys) throw new GateError("Physical SM-A556E not attached via ADB", ANDROID_TOOLCHAIN.physicalModel);
      recordDeviceTarget(phys.targetLabel);
      return { apkPath: apk.path, device: phys, allDevices: devices };
    }
    const chosen = devices.find((d) => d.isPhysicalA55) || devices[0];
    recordDeviceTarget(chosen.targetLabel);
    return { apkPath: apk.path, device: chosen, allDevices: devices };
  };

  const invalidateInstrumentationCache = (serial) => {
    if (serial) {
      reinstalledTestApkSerials.delete(serial);
    } else {
      reinstalledTestApkSerials.clear();
    }
  };

  const requireInstrumentationReady = async ({ preferPhysical = false, requirePhysical = false } = {}) => {
    const ready = await requireDeviceReady({ preferPhysical, requirePhysical });
    const testApk = join(
      REPO_ROOT,
      "apps",
      "android",
      "app",
      "build",
      "outputs",
      "apk",
      "androidTest",
      "debug",
      "app-debug-androidTest.apk",
    );
    let inst = await hasInstFn(ready.device.serial, "com.ancilla.companion.test");
    if ((!inst.installed || !reinstalledTestApkSerials.has(ready.device.serial)) && existsSyncFn(testApk)) {
      await installApkFn(ready.device.serial, testApk);
      reinstalledTestApkSerials.add(ready.device.serial);
      inst = await hasInstFn(ready.device.serial, "com.ancilla.companion.test");
    }
    if (!inst.installed) {
      throw new GateError(
        "Android instrumentation runner com.ancilla.companion.test not installed on device (M2/M3 instrumentation pending)",
        ready.device.targetLabel,
      );
    }
    if (!clearedTelemetrySerials.has(ready.device.serial)) {
      await clearTelFn(ready.device.serial);
      clearedTelemetrySerials.add(ready.device.serial);
    }
    return { ...ready, instrumentationRunner: inst.runner };
  };

  const requireTunnelReady = async () => {
    if (!isTunnelMode(opts.mode)) {
      throw new GateError("Requires --mode tunnel or --mode all");
    }
    const cf = await getCloudflared();
    if (!cf.present) {
      throw new GateError(`cloudflared.exe missing at ${cf.path}`);
    }
    return cf;
  };

  const ensureSharedTunnel = async () => {
    await requireTunnelReady();
    if (sharedTunnelState) return sharedTunnelState;
    const mock = await startMockSpeechAndLlmServer();
    const server = await spawnIsolatedServer();
    let tunnel = null;
    try {
      const adminClient = new TargetClient(server.baseUrl, { token: server.token });
      await adminClient.request("/api/voice/settings", {
        method: "PATCH",
        body: {
          speech: { kind: "http", baseUrl: mock.baseUrl, sttModel: "whisper-1", ttsModel: "kokoro", local: true, apiKeyEnv: null },
          brain: { kind: "openai", baseUrl: mock.baseUrl, model: "mock-voice-1", local: false, label: "Mock", apiKeyEnv: null },
          apiKey: "mock-e2e-key",
        },
      });
      tunnel = await startQuickTunnel(server.baseUrl);
      const startRes = await adminClient.request("/api/companion/connectivity/tunnel", {
        method: "POST",
        body: { action: "start", mode: "external", remoteUrl: tunnel.url },
      });
      if (startRes.status !== 200) {
        throw new Error(`Failed to register external tunnel URL on server: HTTP ${startRes.status} ${startRes.text}`);
      }
      const remoteClient = new TargetClient(tunnel.url, { token: server.token });
      sharedTunnelState = { server, mock, tunnel, adminClient, remoteClient };
      return sharedTunnelState;
    } catch (err) {
      await tunnel?.stop().catch(() => undefined);
      await server.stop().catch(() => undefined);
      await mock.close().catch(() => undefined);
      throw err;
    }
  };

  const formatExecFailure = (err) => {
    const stdout = String(err?.stdout || "");
    const notOk = stdout
      .split(/\r?\n/)
      .filter((l) => /^\s*not ok\b|AssertionError|ERR_ASSERTION/i.test(l))
      .slice(0, 20)
      .join("\n");
    const tail = stdout.slice(-1800).trim();
    const extra = [notOk ? `Failed tests:\n${notOk}` : "", tail ? `Stdout tail:\n${tail}` : ""]
      .filter(Boolean)
      .join("\n");
    return new Error(extra ? `${err?.message || err}\n${extra}` : String(err?.message || err));
  };

  const runRepoScript = async (args, { timeoutMs = 120_000, cwd = REPO_ROOT } = {}) => {
    try {
      if (process.platform === "win32" && REPO_ROOT.startsWith("\\\\wsl")) {
        const wslCwd = localPathToWsl(cwd);
        const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
        const cmd = `cd ${q(wslCwd)} && node ${args.map(q).join(" ")}`;
        return await runWslLoginBash(cmd, timeoutMs);
      }
      return await execFileAsync(process.execPath, args, {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (err) {
      throw formatExecFailure(err);
    }
  };

  const runRepoNpm = async (args, { timeoutMs = 240_000, cwd = REPO_ROOT } = {}) => {
    try {
      if (process.platform === "win32" && REPO_ROOT.startsWith("\\\\wsl")) {
        const wslCwd = localPathToWsl(cwd);
        const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
        const cmd = `cd ${q(wslCwd)} && npm ${args.map(q).join(" ")}`;
        return await runWslLoginBash(cmd, timeoutMs);
      }
      const npmExe = process.platform === "win32" ? "npm.cmd" : "npm";
      return await execFileAsync(npmExe, args, {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 24 * 1024 * 1024,
      });
    } catch (err) {
      throw formatExecFailure(err);
    }
  };

  const makeTempDir = async (prefix = "ancilla-e2e-work-") => {
    return mkdtemp(join(getTempBase(), prefix));
  };

  const openSqlite = (dbPath) => {
    return new DatabaseSync(dbPath);
  };

  const pairDevice = async (client, adminToken, { name = "E2E-Android", platform = "android" } = {}) => {
    const startRes = await client.request("/api/companion/pair/start", {
      method: "POST",
      token: adminToken,
      body: {},
    });
    if (startRes.status !== 200 && startRes.status !== 201) {
      throw new Error(`POST /api/companion/pair/start failed with HTTP ${startRes.status}: ${startRes.text}`);
    }
    const completeRes = await client.request("/api/companion/pair/complete", {
      method: "POST",
      token: null,
      body: { pairCode: startRes.json?.pairCode, name, platform },
    });
    if (completeRes.status !== 200 && completeRes.status !== 201) {
      throw new Error(`POST /api/companion/pair/complete failed with HTTP ${completeRes.status}: ${completeRes.text}`);
    }
    return { start: startRes.json, complete: completeRes.json };
  };

  const bindDeviceToServer = async (serial, baseUrl) => {
    const parsed = new URL(baseUrl);
    const serverPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    let proxy = null;
    let hostPort = serverPort;

    if (process.platform === "win32" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      proxy = net.createServer((clientSock) => {
        const upstream = net.connect(serverPort, parsed.hostname);
        clientSock.pipe(upstream);
        upstream.pipe(clientSock);
        clientSock.on("error", () => upstream.destroy());
        upstream.on("error", () => clientSock.destroy());
      });
      await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      hostPort = proxy.address().port;
    } else if (process.platform !== "win32" && parsed.hostname === "127.0.0.1") {
      // Allow WSL2 localhost forwarding to register the ephemeral socket before adb reverse connects.
      await new Promise((r) => setTimeout(r, 350));
    }

    await reverseDevicePort(serial, serverPort, hostPort);
    return {
      deviceBaseUrl: `${parsed.protocol}//127.0.0.1:${serverPort}`,
      port: serverPort,
      async cleanup() {
        await removeReverseDevicePort(serial, serverPort);
        if (proxy) {
          proxy.closeAllConnections?.();
          await new Promise((resolve) => proxy.close(resolve));
        }
      },
    };
  };

  const disposeSharedServers = async () => {
    if (sharedTunnelState) {
      await sharedTunnelState.tunnel.stop().catch(() => undefined);
      await sharedTunnelState.server.stop().catch(() => undefined);
      await sharedTunnelState.mock.close().catch(() => undefined);
      sharedTunnelState = null;
    }
    if (sharedServer) {
      await sharedServer.stop().catch(() => undefined);
      sharedServer = null;
    }
    if (sharedMock) {
      await sharedMock.close().catch(() => undefined);
      sharedMock = null;
    }
    sharedClient = null;
  };

  return {
    opts,
    report,
    repoRoot: REPO_ROOT,
    ensureSharedTarget,
    getEnvProbe,
    getDevices,
    getCloudflared,
    requireLiveServerMode,
    requireDeviceReady,
    invalidateInstrumentationCache,
    requireInstrumentationReady,
    clearDeviceTelemetry,
    requireTunnelReady,
    ensureSharedTunnel,
    bindDeviceToServer,
    resetLastDeviceTarget,
    consumeLastDeviceTarget,
    recordDeviceTarget,
    disposeSharedServers,
    runRepoScript,
    runRepoNpm,
    makeTempDir,
    openSqlite,
    pairDevice,
    existsSync,
    readFile,
    writeFile,
    rm,
    async dispose() {
      await disposeSharedServers();
    },
  };
}
