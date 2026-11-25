/**
 * What the desktop shell and the server agree on, read from the shell's source: the exit code of a refused data
 * folder, the stdin watchdog flag, the grace the shell gives a closing sidecar (the server's deadline and the exit),
 * and the handshake it waits for the ready line (longer than the boot budget). The shell is written apart from the
 * server; until its side is in, this is skipped rather than failed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMasterKeyFromFd } from "../src/connectors/secrets.js";
import { EXIT_DATA_DIR_OWNED } from "../src/exitCodes.js";
import { SHUTDOWN_DEADLINE_MS, STDIN_EOF_FLAG } from "../src/shutdown.js";

const TAURI_SRC_DIR = join(__dirname, "..", "..", "..", "..", "apps", "desktop", "src-tauri", "src");
const MAIN_RS = join(TAURI_SRC_DIR, "main.rs");
const ACTIVITY_RS = join(TAURI_SRC_DIR, "activity.rs");

function shellSource(): string {
  try {
    return readFileSync(MAIN_RS, "utf8");
  } catch {
    return "";
  }
}

function activityShellSource(): string {
  try {
    return readFileSync(ACTIVITY_RS, "utf8");
  } catch {
    return "";
  }
}

const source = shellSource();
const activitySource = activityShellSource();
const NOT_MERGED = source.includes("EXIT_DATA_DIR_OWNED") ? false : "WP7B shell not merged yet";

describe("the desktop shell's side of the contract", () => {
  it("refuses a data folder with the same exit code", { skip: NOT_MERGED }, () => {
    assert.match(source, new RegExp(`const EXIT_DATA_DIR_OWNED: i32 = ${EXIT_DATA_DIR_OWNED};`));
  });

  it("passes the stdin watchdog flag, spelled as the server reads it", { skip: NOT_MERGED }, () => {
    assert.ok(source.includes(`"${STDIN_EOF_FLAG}"`), `main.rs does not pass ${STDIN_EOF_FLAG}`);
  });

  it("gives a closing sidecar the server's deadline and five seconds to exit before it kills it", { skip: NOT_MERGED }, () => {
    assert.equal(SHUTDOWN_DEADLINE_MS, 20_000, "the shell's grace is written from this number");
    assert.match(source, /20_000 \+ 5_000/);
  });

  it("waits 45 seconds for the ready line, which the boot budget stays under", { skip: NOT_MERGED }, () => {
    assert.match(source, /from_secs\(45\)/);
  });

  it("passes the boot token via ANCILLA_SERVER_TOKEN and keeps --data-dir <data> --close-on-stdin-eof last", { skip: NOT_MERGED }, () => {
    assert.match(source, /\.env\("ANCILLA_SERVER_TOKEN",\s*token\)/);
    const argsFn = source.match(/fn server_args_secured\([\s\S]*?\n\}/);
    assert.ok(argsFn, "server_args_secured must exist in main.rs");
    const dataIdx = argsFn[0].indexOf('"--data-dir"');
    const mkFdIdx = argsFn[0].indexOf('"--master-key-fd"');
    const mkFileIdx = argsFn[0].indexOf('"--master-key-file"');
    const tokIdx = argsFn[0].indexOf('"--token"');
    const watchdogIdx = argsFn[0].indexOf("STDIN_WATCHDOG_FLAG");
    assert.ok(tokIdx > 0 && mkFdIdx > 0 && mkFileIdx > 0 && dataIdx > 0 && watchdogIdx > dataIdx);
    assert.ok(tokIdx < dataIdx && mkFdIdx < dataIdx && mkFileIdx < dataIdx, "--data-dir <data> --close-on-stdin-eof must be the final arguments");
  });

  it("creates the Unix master-key stream via safe std UnixStream::pair without C-variadic FFI", { skip: NOT_MERGED }, () => {
    const fnMatch = activitySource.match(
      /#\[cfg\(unix\)\]\s*#\[forbid\(unsafe_code\)\]\s*pub fn create_master_key_pipe\([\s\S]*?\n\}/,
    );
    assert.ok(fnMatch, "create_master_key_pipe must be gated with #[cfg(unix)] and #[forbid(unsafe_code)]");
    const fnBody = fnMatch[0];
    assert.match(fnBody, /UnixStream::pair\(\)/);
    assert.match(fnBody, /reader\.as_raw_fd\(\)\s*<\s*3/);
    assert.match(fnBody, /std::fs::File::from\(OwnedFd::from\(reader\)\)/);
    assert.doesNotMatch(fnBody, /\bunsafe\b/);
    assert.doesNotMatch(fnBody, /\bextern\b/);

    const mkFileFnMatch = activitySource.match(/pub fn write_one_time_master_key_file\([\s\S]*?\n\}/);
    assert.ok(mkFileFnMatch, "write_one_time_master_key_file must exist in activity.rs");
    assert.match(mkFileFnMatch[0], /\.create_new\(true\)/);
    assert.doesNotMatch(mkFileFnMatch[0], /std::fs::write\(/);

    assert.match(source, /dup\(pipe_fd\)/);
    assert.match(source, /dup2\(tmp_fd,\s*pipe_fd\)/);
    assert.doesNotMatch(source, /dup2\(pipe_fd,\s*3\)/);
    assert.match(source, /wipe_and_remove_master_key_file/);

    for (const [name, rustText] of [
      ["main.rs", source],
      ["activity.rs", activitySource],
    ] as const) {
      assert.doesNotMatch(
        rustText,
        /\bfn\s+(fcntl|ioctl|open|syscall)\s*\(/,
        `${name} must not declare C-variadic POSIX functions via non-variadic extern "C"`,
      );
    }
  });

  it("delivers and closes --master-key-fd across boundary keys and error paths", async () => {
    assert.throws(() => readMasterKeyFromFd(-1), /file descriptor >= 3/);
    assert.throws(() => readMasterKeyFromFd(0), /file descriptor >= 3/);
    assert.throws(() => readMasterKeyFromFd(1), /file descriptor >= 3/);
    assert.throws(() => readMasterKeyFromFd(2), /file descriptor >= 3/);
    assert.throws(() => readMasterKeyFromFd(3.5), /file descriptor >= 3/);

    const dir = mkdtempSync(join(tmpdir(), "ancilla-mkfd-"));
    try {
      const hexZeroPath = join(dir, "zero.hex");
      writeFileSync(hexZeroPath, `${"00".repeat(32)}\n`, "utf8");
      const zeroFd = openSync(hexZeroPath, "r");
      assert.equal(readMasterKeyFromFd(zeroFd).toString("hex"), "00".repeat(32));
      assert.throws(() => fstatSync(zeroFd), { code: "EBADF" });

      const rawKeyPath = join(dir, "raw.bin");
      const rawBytes = Buffer.alloc(32, 0xa5);
      writeFileSync(rawKeyPath, rawBytes);
      const rawFd = openSync(rawKeyPath, "r");
      assert.deepEqual(readMasterKeyFromFd(rawFd), rawBytes);
      assert.throws(() => fstatSync(rawFd), { code: "EBADF" });

      for (const [label, badPayload] of [
        ["empty", Buffer.alloc(0)],
        ["short", Buffer.from("deadbeef", "ascii")],
      ] as const) {
        const badPath = join(dir, `${label}.bin`);
        writeFileSync(badPath, badPayload);
        const badFd = openSync(badPath, "r");
        assert.throws(() => readMasterKeyFromFd(badFd), /at least 16 bytes/);
        assert.throws(() => fstatSync(badFd), { code: "EBADF" });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    if (process.platform !== "win32") {
      const secretsModule = join(__dirname, "..", "src", "connectors", "secrets.js");
      for (const targetFd of [3, 4] as const) {
        for (const expectedHex of ["00".repeat(32), "ff".repeat(32), "0123456789abcdef".repeat(4)]) {
          const stdio: Array<"pipe" | "ignore"> = targetFd === 3 ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "ignore", "pipe"];
          const child = spawn(
            process.execPath,
            [
              "-e",
              `const assert = require("node:assert/strict");
               const { fstatSync } = require("node:fs");
               const { readMasterKeyFromFd } = require(process.argv[1]);
               const fd = Number(process.argv[2]);
               const key = readMasterKeyFromFd(fd);
               assert.throws(() => fstatSync(fd), { code: "EBADF" });
               process.stdout.write(key.toString("hex"));`,
              secretsModule,
              String(targetFd),
            ],
            { stdio },
          );
          const fdStream = child.stdio[targetFd] as NodeJS.WritableStream;
          fdStream.end(Buffer.from(expectedHex, "ascii"));
          const [stdout, stderr, code] = await new Promise<[string, string, number | null]>((resolve, reject) => {
            let out = "";
            let err = "";
            child.stdout?.setEncoding("utf8");
            child.stderr?.setEncoding("utf8");
            child.stdout?.on("data", (chunk: string) => {
              out += chunk;
            });
            child.stderr?.on("data", (chunk: string) => {
              err += chunk;
            });
            child.on("error", reject);
            child.on("close", (exitCode) => resolve([out, err, exitCode]));
          });
          assert.equal(code, 0, stderr);
          assert.equal(stdout, expectedHex);
        }
      }

      for (const badStreamPayload of [Buffer.alloc(0), Buffer.from("short", "ascii")]) {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `const assert = require("node:assert/strict");
             const { fstatSync } = require("node:fs");
             const { readMasterKeyFromFd } = require(process.argv[1]);
             assert.throws(() => readMasterKeyFromFd(3), /at least 16 bytes/);
             assert.throws(() => fstatSync(3), { code: "EBADF" });
             process.stdout.write("closed-ok");`,
            secretsModule,
          ],
          { stdio: ["pipe", "pipe", "pipe", "pipe"] },
        );
        const fd3 = child.stdio[3] as NodeJS.WritableStream;
        fd3.end(badStreamPayload);
        const [stdout, stderr, code] = await new Promise<[string, string, number | null]>((resolve, reject) => {
          let out = "";
          let err = "";
          child.stdout?.setEncoding("utf8");
          child.stderr?.setEncoding("utf8");
          child.stdout?.on("data", (chunk: string) => {
            out += chunk;
          });
          child.stderr?.on("data", (chunk: string) => {
            err += chunk;
          });
          child.on("error", reject);
          child.on("close", (exitCode) => resolve([out, err, exitCode]));
        });
        assert.equal(code, 0, stderr);
        assert.equal(stdout, "closed-ok");
      }
    }
  });

  it("boots cli.js with ANCILLA_SERVER_TOKEN, answers public minimal /api/health, mints HttpOnly session cookie on GET /?token=, and exits on stdin EOF", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ancilla-sidecar-smoke-"));
    const dataDir = join(dir, "data");
    const staticDir = join(dir, "frontend");
    mkdirSync(join(staticDir, "assets"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><script type=module src=/assets/app.js></script>", "utf8");
    writeFileSync(join(staticDir, "assets", "app.js"), "console.log('ready');", "utf8");

    const cliEntry = join(__dirname, "..", "src", "cli.js");
    const bootToken = "0123456789abcdef".repeat(4);
    const child = spawn(
      process.execPath,
      [cliEntry, "--port", "0", "--static", staticDir, "--data-dir", dataDir, STDIN_EOF_FLAG],
      {
        env: { ...process.env, ANCILLA_SERVER_TOKEN: bootToken },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let stderrText = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrText += chunk;
    });

    try {
      const listeningUrl = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error(`timed out waiting for cli ready line: ${stderrText}`)), 15_000);
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          buf += chunk;
          const m = buf.match(/^ancilla-server listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/m);
          if (m?.[1]) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`cli exited early (${code}): ${stderrText}`));
        });
      });

      const pubHealthRes = await fetch(`${listeningUrl}/api/health`);
      assert.equal(pubHealthRes.status, 200);
      const pubHealth = (await pubHealthRes.json()) as Record<string, unknown>;
      assert.equal(pubHealth["ok"], true);
      assert.equal(typeof pubHealth["version"], "string");
      assert.equal(typeof pubHealth["instanceId"], "string");
      assert.equal(pubHealth["hosts"], undefined, "unauthenticated desktop health must not leak hosts or diagnostics");

      assert.equal((await fetch(`${listeningUrl}/api/sessions`)).status, 401);
      assert.equal((await fetch(`${listeningUrl}/assets/app.js`)).status, 401);

      const navRes = await fetch(`${listeningUrl}/?token=${bootToken}`);
      assert.equal(navRes.status, 200);
      const setCookie = navRes.headers.get("set-cookie") ?? "";
      assert.match(setCookie, /ancilla_session=/);
      assert.match(setCookie, /HttpOnly/);
      const cookiePair = setCookie.split(";")[0] ?? "";

      const assetRes = await fetch(`${listeningUrl}/assets/app.js`, { headers: { cookie: cookiePair } });
      assert.equal(assetRes.status, 200);
      assert.match(await assetRes.text(), /ready/);

      const authHealthRes = await fetch(`${listeningUrl}/api/health`, { headers: { cookie: cookiePair } });
      assert.equal(authHealthRes.status, 200);
      const authHealth = (await authHealthRes.json()) as Record<string, unknown>;
      assert.ok(Array.isArray(authHealth["hosts"]));

      assert.doesNotMatch(stderrText, new RegExp(bootToken), "boot token must never be logged to stderr");

      child.stdin?.end();
      const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
      assert.equal(exitCode, 0, stderrText);
      assert.match(stderrText, /stdin EOF received/);
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gates desktop hide-to-tray on an active backend URL and auto-serves sibling frontend in --resident mode", async () => {
    assert.match(source, /fn should_hide_main_to_tray\(&self,\s*quit:\s*&Quit\)\s*->\s*bool/);
    assert.match(source, /self\.is_tray_ready\(\)\s*&&\s*self\.has_active_backend\(\)/);
    assert.match(source, /if resident\.should_hide_main_to_tray\(&quit\)/);

    const dir = mkdtempSync(join(tmpdir(), "ancilla-resident-smoke-"));
    const dataDir = join(dir, "data");
    const appDir = join(dir, "resources");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(appDir, "frontend"), { recursive: true });
    writeFileSync(join(appDir, "frontend", "index.html"), "<!doctype html><title>Ancilla Resident UI</title>", "utf8");

    const cliReal = join(__dirname, "..", "src", "cli.js");
    const shimEntry = join(appDir, "server-shim.mjs");
    writeFileSync(shimEntry, `await import(${JSON.stringify(`file://${cliReal.replace(/\\/g, "/")}`)});\n`, "utf8");

    const residentToken = "fedcba9876543210".repeat(4);
    const tokenFile = join(dataDir, "resident.token");
    writeFileSync(tokenFile, `${residentToken}\n`, "utf8");

    const child = spawn(
      process.execPath,
      [shimEntry, "--host", "127.0.0.1", "--port", "0", "--data-dir", dataDir, "--token-file", tokenFile, "--resident"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let stderrText = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrText += chunk;
    });

    try {
      const listeningUrl = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error(`timed out waiting for resident cli: ${stderrText}`)), 15_000);
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          buf += chunk;
          const m = buf.match(/^ancilla-server listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/m);
          if (m?.[1]) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`resident cli exited early (${code}): ${stderrText}`));
        });
      });

      const healthRes = await fetch(`${listeningUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(healthBody["ok"], true);
      assert.equal(healthBody["hosts"], undefined);

      const attachRes = await fetch(`${listeningUrl}/?token=${residentToken}`);
      assert.equal(attachRes.status, 200);
      assert.match(attachRes.headers.get("set-cookie") ?? "", /ancilla_session=/);
      assert.match(await attachRes.text(), /Ancilla Resident UI/);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.on("close", () => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
