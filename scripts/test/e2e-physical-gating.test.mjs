import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseAdbDevicesOutput } from "../e2e-companion/drivers/adb.mjs";
import { createReportCollector } from "../e2e-companion/lib/report.mjs";
import { GateError, createRunnerContext } from "../e2e-companion/lib/test-kit.mjs";
import { TIER1_TESTS } from "../e2e-companion/tiers/tier1-isolated.test.mjs";

const EMULATOR_DEVICE = {
  serial: "emulator-5554",
  state: "device",
  model: "sdk_gphone64_x86_64",
  product: "sdk_gphone64_x86_64",
  device: "emu64xa",
  isEmulator: true,
  isPhysicalA55: false,
  targetLabel: "sentinel_check",
};

const PHYSICAL_A55_DEVICE = {
  serial: "R5CX123456A",
  state: "device",
  model: "SM-A556E",
  product: "a55xnsxx",
  device: "a55x",
  isEmulator: false,
  isPhysicalA55: true,
  targetLabel: "SM-A556E",
};

function makeDeps(devices, extra = {}) {
  return {
    listConnectedDevices: async () => devices,
    resolveApkPath: () => ({ ok: true, path: "/fake/app-debug.apk", reason: null }),
    hasInstrumentationRunner: async () => ({ installed: true, runner: "com.ancilla.companion.test/androidx.test.runner.AndroidJUnitRunner", raw: "" }),
    installApk: async () => "Success",
    clearDeviceTelemetry: async () => undefined,
    existsSync: () => true,
    ...extra,
  };
}

describe("e2e-companion physical SM-A556E fail-closed gating", () => {
  test("requireDeviceReady and requireInstrumentationReady reject --serial emulator-5554 when requirePhysical or preferPhysical is true", async () => {
    const report = createReportCollector({ mode: "device", tier: "1" });
    const ctx = await createRunnerContext(
      { mode: "device", tier: "1", serial: "emulator-5554" },
      report,
      makeDeps([EMULATOR_DEVICE]),
    );
    try {
      for (const flag of [{ requirePhysical: true }, { preferPhysical: true }]) {
        ctx.resetLastDeviceTarget();
        await assert.rejects(
          () => ctx.requireDeviceReady(flag),
          (err) => {
            assert.equal(err instanceof GateError, true);
            assert.equal(err.targetDevice, "SM-A556E");
            assert.match(err.reason, /Physical SM-A556E not attached via ADB/);
            return true;
          },
        );
        assert.equal(ctx.consumeLastDeviceTarget(), null);

        ctx.resetLastDeviceTarget();
        await assert.rejects(
          () => ctx.requireInstrumentationReady(flag),
          (err) => {
            assert.equal(err instanceof GateError, true);
            assert.equal(err.targetDevice, "SM-A556E");
            assert.match(err.reason, /Physical SM-A556E not attached via ADB/);
            return true;
          },
        );
        assert.equal(ctx.consumeLastDeviceTarget(), null);
      }
    } finally {
      await ctx.dispose();
    }
  });

  test("F14-T1-4 with --serial emulator-5554 records GATED_UNVERIFIED under SM-A556E instead of PASS", async () => {
    const f14t14 = TIER1_TESTS.find((t) => t.id === "F14-T1-4");
    assert.ok(f14t14, "Expected F14-T1-4 in TIER1_TESTS");

    const report = createReportCollector({ mode: "device", tier: "1" });
    const ctx = await createRunnerContext(
      { mode: "device", tier: "1", serial: "emulator-5554" },
      report,
      makeDeps([EMULATOR_DEVICE]),
    );
    try {
      ctx.resetLastDeviceTarget();
      let recordedStatus = null;
      let recordedTarget = null;
      try {
        await f14t14.run(ctx);
        recordedStatus = "PASS";
      } catch (err) {
        if (err instanceof GateError) {
          recordedStatus = "GATED_UNVERIFIED";
          recordedTarget = err.targetDevice;
          report.record({
            id: f14t14.id,
            feature: "F14",
            tier: 1,
            mode: "device",
            status: "GATED_UNVERIFIED",
            targetDevice: err.targetDevice,
            reason: err.reason,
            durationMs: 1,
          });
        } else {
          throw err;
        }
      }
      assert.equal(recordedStatus, "GATED_UNVERIFIED");
      assert.equal(recordedTarget, "SM-A556E");
      const summary = report.summarize();
      assert.equal(summary.byDevice["SM-A556E"]?.GATED_UNVERIFIED, 1);
      assert.equal(summary.byDevice["sentinel_check"], undefined);
    } finally {
      await ctx.dispose();
    }
  });

  test("even when both emulator-5554 and SM-A556E are attached, --serial emulator-5554 fails closed for requirePhysical while --serial SM-A556E succeeds", async () => {
    const report = createReportCollector({ mode: "device", tier: "1" });
    const ctxEmuSerial = await createRunnerContext(
      { mode: "device", tier: "1", serial: "emulator-5554" },
      report,
      makeDeps([EMULATOR_DEVICE, PHYSICAL_A55_DEVICE]),
    );
    try {
      await assert.rejects(
        () => ctxEmuSerial.requireDeviceReady({ requirePhysical: true }),
        (err) => err instanceof GateError && err.targetDevice === "SM-A556E",
      );
      const emuReady = await ctxEmuSerial.requireDeviceReady();
      assert.equal(emuReady.device.serial, "emulator-5554");
      assert.equal(emuReady.device.targetLabel, "sentinel_check");
    } finally {
      await ctxEmuSerial.dispose();
    }

    const ctxPhysSerial = await createRunnerContext(
      { mode: "device", tier: "1", serial: PHYSICAL_A55_DEVICE.serial },
      report,
      makeDeps([EMULATOR_DEVICE, PHYSICAL_A55_DEVICE]),
    );
    try {
      const physReady = await ctxPhysSerial.requireDeviceReady({ preferPhysical: true, requirePhysical: true });
      assert.equal(physReady.device.serial, PHYSICAL_A55_DEVICE.serial);
      assert.equal(physReady.device.isPhysicalA55, true);
      assert.equal(physReady.device.targetLabel, "SM-A556E");
    } finally {
      await ctxPhysSerial.dispose();
    }
  });

  test("contract mode and missing APK attribute requirePhysical gates to SM-A556E and reject unknown --serial", async () => {
    const report = createReportCollector({ mode: "contract", tier: "1" });
    const ctxContract = await createRunnerContext(
      { mode: "contract", tier: "1" },
      report,
      makeDeps([EMULATOR_DEVICE]),
    );
    try {
      await assert.rejects(
        () => ctxContract.requireDeviceReady({ requirePhysical: true }),
        (err) => err instanceof GateError && err.targetDevice === "SM-A556E",
      );
    } finally {
      await ctxContract.dispose();
    }

    const ctxMissingApk = await createRunnerContext(
      { mode: "device", tier: "1", serial: "missing-serial" },
      report,
      makeDeps([EMULATOR_DEVICE], { resolveApkPath: () => ({ ok: false, path: "/none", reason: "APK missing" }) }),
    );
    try {
      await assert.rejects(
        () => ctxMissingApk.requireDeviceReady({ requirePhysical: true }),
        (err) => err instanceof GateError && err.targetDevice === "SM-A556E",
      );
    } finally {
      await ctxMissingApk.dispose();
    }

    const ctxUnknownSerial = await createRunnerContext(
      { mode: "device", tier: "1", serial: "missing-serial" },
      report,
      makeDeps([EMULATOR_DEVICE]),
    );
    try {
      await assert.rejects(
        () => ctxUnknownSerial.requireDeviceReady(),
        (err) => err instanceof GateError && err.targetDevice === "missing-serial" && /not attached/.test(err.reason),
      );
    } finally {
      await ctxUnknownSerial.dispose();
    }
  });

  test("parseAdbDevicesOutput rejects spoofed emulator advertising SM-A556E while recognizing physical SM-A556E", () => {
    const out = [
      "List of devices attached",
      "emulator-5554          device product:a55xnsxx model:SM_A556E device:a55x transport_id:1",
      "R5CX999999B            device usb:1-2 product:a55xnsxx model:SM_A556E device:a55x transport_id:2",
    ].join("\n");
    const devices = parseAdbDevicesOutput(out);
    assert.equal(devices.length, 2);
    assert.equal(devices[0].isEmulator, true);
    assert.equal(devices[0].isPhysicalA55, false);
    assert.equal(devices[0].targetLabel, "sentinel_check");

    assert.equal(devices[1].isEmulator, false);
    assert.equal(devices[1].isPhysicalA55, true);
    assert.equal(devices[1].targetLabel, "SM-A556E");
  });
});
