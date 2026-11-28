import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEVICE_MODELS_BACKUP_DIR,
  DEVICE_MODELS_DIR,
  backupDeviceModels,
  buildModelBackupCommandArgs,
  buildModelRestoreCommandArgs,
  hasCompleteMarker,
  parseAdbDirectoryEntries,
  restoreDeviceModels,
} from "../e2e-companion/drivers/adb.mjs";
import { createReportCollector } from "../e2e-companion/lib/report.mjs";
import { GateError, createRunnerContext, runWithDeviceRestore } from "../e2e-companion/lib/test-kit.mjs";

describe("e2e-companion adb model backup and restore helpers", () => {
  test("buildModelBackupCommandArgs and buildModelRestoreCommandArgs emit quote-free args with trailing /.", () => {
    const backupCmds = buildModelBackupCommandArgs("emulator-5554");
    const restoreCmds = buildModelRestoreCommandArgs("emulator-5554");

    assert.deepEqual(backupCmds, [
      ["-s", "emulator-5554", "shell", "rm", "-rf", DEVICE_MODELS_BACKUP_DIR],
      ["-s", "emulator-5554", "shell", "mkdir", "-p", DEVICE_MODELS_BACKUP_DIR],
      ["-s", "emulator-5554", "shell", "cp", "-r", `${DEVICE_MODELS_DIR}/.`, `${DEVICE_MODELS_BACKUP_DIR}/`],
    ]);

    assert.deepEqual(restoreCmds, [
      ["-s", "emulator-5554", "shell", "mkdir", "-p", DEVICE_MODELS_DIR],
      ["-s", "emulator-5554", "shell", "cp", "-r", `${DEVICE_MODELS_BACKUP_DIR}/.`, `${DEVICE_MODELS_DIR}/`],
      ["-s", "emulator-5554", "shell", "sync"],
    ]);

    for (const args of [...backupCmds, ...restoreCmds]) {
      if (args[3] === "cp") {
        assert.ok(!args.includes("-a") && !args.includes("-p"), `Forbidden FUSE flag in ${JSON.stringify(args)}`);
      }
      for (const token of args) {
        assert.doesNotMatch(token, /['"`$()]/, `Unexpected shell quoting/expansion character in ${token}`);
      }
    }
  });

  test("parseAdbDirectoryEntries ignores blank lines and ls error lines", () => {
    assert.deepEqual(parseAdbDirectoryEntries(""), []);
    assert.deepEqual(parseAdbDirectoryEntries("ls: /sdcard/missing: No such file or directory\n"), []);
    assert.deepEqual(
      parseAdbDirectoryEntries("silero-vad\r\nqwen3-0.6b-litertlm\r\n\r\n"),
      ["silero-vad", "qwen3-0.6b-litertlm"],
    );
  });

  test("backupDeviceModels skips copy when models directory is empty and restoreDeviceModels handles no-backup cleanly", async () => {
    const calls = [];
    const fakeAdb = async (args) => {
      calls.push(args);
      if (args[3] === "ls") {
        throw new Error("No such file or directory");
      }
      return { stdout: "", stderr: "" };
    };

    const backup = await backupDeviceModels("emulator-5554", { runAdb: fakeAdb });
    assert.deepEqual(backup, { backedUp: false, entries: [], completeDirs: [] });
    assert.equal(calls.some((a) => a.includes("cp")), false);

    const restored = await restoreDeviceModels("emulator-5554", { backupInfo: backup, runAdb: fakeAdb });
    assert.deepEqual(restored, { restored: false, entries: [], verifiedCompleteDirs: [] });
    assert.equal(calls.some((a) => a.includes("cp")), false);
  });

  test("backupDeviceModels and restoreDeviceModels preserve .complete markers across simulated wipe", async () => {
    const fsState = new Map([
      [`${DEVICE_MODELS_DIR}/silero-vad`, { complete: true }],
      [`${DEVICE_MODELS_DIR}/qwen3-0.6b-litertlm`, { complete: true }],
    ]);
    const timeouts = [];

    const fakeAdb = async (args, timeoutMs) => {
      timeouts.push({ args, timeoutMs });
      const op = args[3];
      if (op === "ls" && args[4] === "-A") {
        const dir = args[5];
        const prefix = `${dir}/`;
        const children = [];
        for (const key of fsState.keys()) {
          if (key.startsWith(prefix)) {
            const name = key.slice(prefix.length).split("/")[0];
            if (!children.includes(name)) children.push(name);
          }
        }
        return { stdout: children.join("\n"), stderr: "" };
      }
      if (op === "ls") {
        const markerPath = args[4];
        const dirPath = markerPath.replace(/\/\.complete$/, "");
        if (!fsState.get(dirPath)?.complete) {
          throw new Error(`ls: ${markerPath}: No such file or directory`);
        }
        return { stdout: markerPath, stderr: "" };
      }
      if (op === "rm") {
        const target = args[5];
        for (const key of [...fsState.keys()]) {
          if (key === target || key.startsWith(`${target}/`)) fsState.delete(key);
        }
        return { stdout: "", stderr: "" };
      }
      if (op === "mkdir" || op === "sync") {
        return { stdout: "", stderr: "" };
      }
      if (op === "cp") {
        const src = args[5].replace(/\/\.$/, "");
        const dst = args[6].replace(/\/$/, "");
        for (const [key, val] of [...fsState.entries()]) {
          if (key.startsWith(`${src}/`)) {
            const rel = key.slice(src.length + 1);
            fsState.set(`${dst}/${rel}`, { ...val });
          }
        }
        return { stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected ADB command: ${JSON.stringify(args)}`);
    };

    const backup = await backupDeviceModels("emulator-5554", { runAdb: fakeAdb });
    assert.equal(backup.backedUp, true);
    assert.deepEqual(backup.completeDirs, ["silero-vad", "qwen3-0.6b-litertlm"]);

    // Simulate adb uninstall / pm clear deleting external app storage.
    for (const key of [...fsState.keys()]) {
      if (key.startsWith(`${DEVICE_MODELS_DIR}/`)) fsState.delete(key);
    }

    const restored = await restoreDeviceModels("emulator-5554", { backupInfo: backup, runAdb: fakeAdb });
    assert.equal(restored.restored, true);
    assert.deepEqual(restored.verifiedCompleteDirs, ["silero-vad", "qwen3-0.6b-litertlm"]);
    assert.equal(fsState.get(`${DEVICE_MODELS_DIR}/silero-vad`)?.complete, true);
    assert.equal(fsState.has(`${DEVICE_MODELS_BACKUP_DIR}/silero-vad`), false);

    const cpCalls = timeouts.filter((c) => c.args[3] === "cp");
    assert.equal(cpCalls.length, 2);
    for (const c of cpCalls) {
      assert.equal(c.timeoutMs, 120_000);
    }
  });

  test("restoreDeviceModels throws if backup was captured but missing or .complete marker is absent after copy", async () => {
    const emptyAdb = async () => ({ stdout: "", stderr: "" });
    await assert.rejects(
      () => restoreDeviceModels("emulator-5554", { backupInfo: { backedUp: true, completeDirs: ["silero-vad"] }, runAdb: emptyAdb }),
      /backup directory was empty or missing/i,
    );

    let removedBackup = false;
    const missingMarkerAdb = async (args) => {
      const op = args[3];
      if (op === "ls" && args[4] === "-A") {
        return { stdout: "silero-vad\n", stderr: "" };
      }
      if (op === "ls" && String(args[4]).startsWith(DEVICE_MODELS_DIR)) {
        throw new Error("missing .complete after restore");
      }
      if (op === "ls") {
        return { stdout: args[4], stderr: "" };
      }
      if (op === "rm") {
        removedBackup = true;
      }
      return { stdout: "", stderr: "" };
    };

    await assert.rejects(
      () => restoreDeviceModels("emulator-5554", { backupInfo: { backedUp: true, completeDirs: ["silero-vad"] }, runAdb: missingMarkerAdb }),
      /missing .*silero-vad\/\.complete/i,
    );
    assert.equal(removedBackup, false, "Backup directory must be preserved when restore verification fails");
  });

  test("createRunnerContext exposes invalidateInstrumentationCache", async () => {
    const report = createReportCollector({ mode: "contract", tier: "2" });
    const ctx = await createRunnerContext({ mode: "contract", tier: "2" }, report);
    try {
      assert.equal(typeof ctx.invalidateInstrumentationCache, "function");
      assert.doesNotThrow(() => ctx.invalidateInstrumentationCache("emulator-5554"));
      assert.doesNotThrow(() => ctx.invalidateInstrumentationCache());
    } finally {
      await ctx.dispose();
    }
  });

  test("hasCompleteMarker rejects ls error lines on stdout and only accepts real marker paths", () => {
    assert.equal(hasCompleteMarker("", "silero-vad", DEVICE_MODELS_DIR), false);
    assert.equal(hasCompleteMarker(null, "silero-vad", DEVICE_MODELS_DIR), false);
    assert.equal(
      hasCompleteMarker(
        `ls: ${DEVICE_MODELS_DIR}/silero-vad/.complete: No such file or directory\n`,
        "silero-vad",
        DEVICE_MODELS_DIR,
      ),
      false,
    );
    assert.equal(
      hasCompleteMarker(`${DEVICE_MODELS_DIR}/silero-vad/.complete: Permission denied\r\n`, "silero-vad", DEVICE_MODELS_DIR),
      false,
    );
    assert.equal(
      hasCompleteMarker(`${DEVICE_MODELS_DIR}/silero-vad/.complete not found\n`, "silero-vad", DEVICE_MODELS_DIR),
      false,
    );
    assert.equal(
      hasCompleteMarker(`${DEVICE_MODELS_DIR}/other-silero-vad/.complete\n`, "silero-vad", DEVICE_MODELS_DIR),
      false,
    );
    assert.equal(
      hasCompleteMarker(`${DEVICE_MODELS_DIR}/silero-vad/.complete\r\n`, "silero-vad", DEVICE_MODELS_DIR),
      true,
    );
    assert.equal(
      hasCompleteMarker(`/storage/emulated/0/Android/data/com.ancilla.companion/files/models/silero-vad/.complete\n`, "silero-vad", DEVICE_MODELS_DIR),
      true,
    );
  });

  test("backupDeviceModels and restoreDeviceModels reject exit-0 ls stdout errors and preserve backup", async () => {
    let rmBackupCalled = false;
    const stdoutErrorRestoreAdb = async (args) => {
      const op = args[3];
      if (op === "ls" && args[4] === "-A") {
        return { stdout: "silero-vad\n", stderr: "" };
      }
      if (op === "ls" && String(args[4]).startsWith(DEVICE_MODELS_DIR)) {
        return {
          stdout: `ls: ${DEVICE_MODELS_DIR}/silero-vad/.complete: No such file or directory\n`,
          stderr: "",
        };
      }
      if (op === "ls") {
        return { stdout: `${args[4]}\n`, stderr: "" };
      }
      if (op === "rm") {
        rmBackupCalled = true;
      }
      return { stdout: "", stderr: "" };
    };

    await assert.rejects(
      () =>
        restoreDeviceModels("emulator-5554", {
          backupInfo: { backedUp: true, completeDirs: ["silero-vad"] },
          runAdb: stdoutErrorRestoreAdb,
        }),
      /missing .*silero-vad\/\.complete/i,
    );
    assert.equal(rmBackupCalled, false, "Backup directory must not be deleted when ls returns stdout error");

    const stdoutErrorBackupAdb = async (args) => {
      const op = args[3];
      if (op === "ls" && args[4] === "-A") {
        return { stdout: "silero-vad\n", stderr: "" };
      }
      if (op === "ls" && String(args[4]).startsWith(DEVICE_MODELS_DIR)) {
        return { stdout: `${DEVICE_MODELS_DIR}/silero-vad/.complete\n`, stderr: "" };
      }
      if (op === "ls" && String(args[4]).startsWith(DEVICE_MODELS_BACKUP_DIR)) {
        return {
          stdout: `ls: ${DEVICE_MODELS_BACKUP_DIR}/silero-vad/.complete: No such file or directory\n`,
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };

    await assert.rejects(
      () => backupDeviceModels("emulator-5554", { runAdb: stdoutErrorBackupAdb }),
      /Model backup missing silero-vad\/\.complete/i,
    );
  });

  test("runWithDeviceRestore preserves primary error when finally cleanup throws and propagates cleanup errors when try passes", async () => {
    class PrimaryTestError extends Error {}
    const primaryErr = new PrimaryTestError("ORIGINAL_APP_INSTALL_FAILED");
    const logged = [];
    const steps = [];

    await assert.rejects(
      () =>
        runWithDeviceRestore({
          runBody: async () => {
            steps.push("try");
            throw primaryErr;
          },
          restoreModels: async () => {
            steps.push("restoreModels");
            throw new Error("FINALLY_RESTORE_FAILED");
          },
          forceStop: async () => {
            steps.push("forceStop");
          },
          requireInstrumentation: async () => {
            steps.push("requireInstrumentation");
            throw new GateError("FINALLY_TEST_APK_INSTALL_FAILED", "sentinel_check");
          },
          logger: { error: (msg) => logged.push(msg) },
        }),
      (err) => {
        assert.equal(err, primaryErr);
        assert.equal(err instanceof PrimaryTestError, true);
        assert.equal(err instanceof GateError, false);
        assert.equal(err.suppressedCleanupErrors?.length, 2);
        return true;
      },
    );
    assert.deepEqual(steps, ["try", "restoreModels", "forceStop", "requireInstrumentation"]);
    assert.equal(logged.length, 2);

    const cleanupSteps = [];
    const singleCleanupErr = new GateError("FINALLY_TEST_APK_MISSING", "sentinel_check");
    await assert.rejects(
      () =>
        runWithDeviceRestore({
          runBody: async () => {
            cleanupSteps.push("try");
          },
          restoreModels: async () => {
            cleanupSteps.push("restoreModels");
          },
          forceStop: async () => {
            cleanupSteps.push("forceStop");
          },
          requireInstrumentation: async () => {
            cleanupSteps.push("requireInstrumentation");
            throw singleCleanupErr;
          },
        }),
      (err) => err === singleCleanupErr,
    );
    assert.deepEqual(cleanupSteps, ["try", "restoreModels", "forceStop", "requireInstrumentation"]);

    await assert.rejects(
      () =>
        runWithDeviceRestore({
          runBody: async () => {},
          restoreModels: async () => {
            throw new Error("restore boom");
          },
          forceStop: async () => {},
          requireInstrumentation: async () => {
            throw new GateError("inst boom", "sentinel_check");
          },
        }),
      /Multiple cleanup failures: restore boom; inst boom/,
    );
  });

  test("restoreDeviceModels adopts restored directories under app UID when run-as is available and skips non-directories", async () => {
    const calls = [];
    const fakeAdb = async (args) => {
      calls.push(args);
      if (args[3] === "ls" && args[4] === "-A") {
        return { stdout: "silero-vad\nstray.txt\n", stderr: "" };
      }
      if (args[3] === "ls") {
        return { stdout: `${DEVICE_MODELS_DIR}/silero-vad/.complete\n`, stderr: "" };
      }
      if (args[3] === "sh" && String(args[5] || "").includes("_adopt_probe")) {
        return { stdout: "ADOPT_OK\n", stderr: "" };
      }
      if (args[3] === "sh" && String(args[5] || "").includes("test -d")) {
        const isStray = String(args[5]).includes("stray.txt");
        return { stdout: isStray ? "NOT_DIR\n" : "IS_DIR\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const res = await restoreDeviceModels("RXCX500CDRY", {
      backupInfo: { backedUp: true, entries: ["silero-vad", "stray.txt"], completeDirs: ["silero-vad"] },
      runAdb: fakeAdb,
    });
    assert.equal(res.restored, true);
    assert.deepEqual(res.verifiedCompleteDirs, ["silero-vad"]);
    assert.equal(
      calls.some(
        (a) =>
          a[3] === "run-as" &&
          a[4] === "com.ancilla.companion" &&
          a[5] === "cp" &&
          a[6] === "-r" &&
          a[7] === `${DEVICE_MODELS_DIR}_shell_bak/silero-vad/.`,
      ),
      true,
    );
    assert.equal(
      calls.some(
        (a) =>
          a[3] === "run-as" &&
          a.some((token) => String(token).includes("stray.txt")),
      ),
      false,
    );
  });

  test("restoreDeviceModels rolls back shellBakDir if run-as cp fails mid-adoption", async () => {
    const calls = [];
    const shellBakDir = `${DEVICE_MODELS_DIR}_shell_bak`;
    const fakeAdb = async (args) => {
      calls.push(args);
      if (args[3] === "ls" && args[4] === "-A") {
        return { stdout: "silero-vad\nqwen3-0.6b-litertlm\n", stderr: "" };
      }
      if (args[3] === "ls") {
        return { stdout: `${args[4]}\n`, stderr: "" };
      }
      if (args[3] === "sh" && String(args[5] || "").includes("_adopt_probe")) {
        return { stdout: "ADOPT_OK\n", stderr: "" };
      }
      if (args[3] === "sh" && String(args[5] || "").includes("test -d")) {
        return { stdout: "IS_DIR\n", stderr: "" };
      }
      if (
        args[3] === "run-as" &&
        args[5] === "cp" &&
        String(args[7] || "").includes("qwen3-0.6b-litertlm")
      ) {
        throw new Error("device disconnected mid-copy");
      }
      return { stdout: "", stderr: "" };
    };

    await assert.rejects(
      () =>
        restoreDeviceModels("RXCX500CDRY", {
          backupInfo: {
            backedUp: true,
            entries: ["silero-vad", "qwen3-0.6b-litertlm"],
            completeDirs: ["silero-vad", "qwen3-0.6b-litertlm"],
          },
          runAdb: fakeAdb,
        }),
      /device disconnected mid-copy/,
    );

    const rmModelsIdx = calls.findIndex(
      (a) => a[3] === "rm" && a[4] === "-rf" && a[5] === DEVICE_MODELS_DIR,
    );
    const rollbackMvIdx = calls.findIndex(
      (a) => a[3] === "mv" && a[4] === shellBakDir && a[5] === DEVICE_MODELS_DIR,
    );
    assert.ok(rmModelsIdx >= 0, "Expected rollback rm -rf modelsDir");
    assert.ok(rollbackMvIdx > rmModelsIdx, "Expected rollback mv shellBakDir modelsDir after rm -rf");
    assert.equal(
      calls.some((a) => a[3] === "rm" && a[4] === "-rf" && a[5] === DEVICE_MODELS_BACKUP_DIR),
      false,
      "Backup directory must be preserved on adoption rollback",
    );
  });
});
