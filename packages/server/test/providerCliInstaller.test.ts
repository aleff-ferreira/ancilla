import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  MANAGED_CLI_MANIFEST_FILE,
  planProviderCli,
  planProviderServe,
  probeProviderBinary,
  resolveManagedProviderCli,
} from "@ancilla/daemon";
import {
  extractTarBuffer,
  matchesPlatformOptionalDep,
  parseIntegrity,
  parseNpmAliasSpec,
  ProviderCliInstaller,
  resolveSimpleSemver,
  selectPlatformOptionalDeps,
  verifyIntegrity,
} from "../src/providers/cliInstaller.js";

/** Builds a minimal POSIX/USTAR tar buffer (with optional PAX / GNU LongLink entries) for hermetic testing. */
function makeTar(
  entries: Array<{
    name: string;
    content?: string | Uint8Array;
    typeFlag?: string;
    mode?: number;
    linkName?: string;
    usePaxPath?: boolean;
    useGnuLongName?: boolean;
  }>,
): Buffer {
  const blocks: Buffer[] = [];

  const emitHeader = (opts: {
    name: string;
    size: number;
    typeFlag: string;
    mode: number;
    linkName?: string;
  }) => {
    const header = Buffer.alloc(512, 0);
    header.write(opts.name.slice(0, 100), 0, "utf8");
    header.write(`${opts.mode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${opts.size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.fill(0x20, 148, 156); // checksum placeholder
    header.write(opts.typeFlag, 156, 1, "ascii");
    if (opts.linkName) {
      header.write(opts.linkName.slice(0, 100), 157, "utf8");
    }
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i += 1) {
      sum += header[i]!;
    }
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header);
  };

  const emitPayload = (data: Uint8Array) => {
    const buf = Buffer.from(data);
    blocks.push(buf);
    const rem = buf.length % 512;
    if (rem !== 0) {
      blocks.push(Buffer.alloc(512 - rem, 0));
    }
  };

  for (const entry of entries) {
    const content =
      entry.content === undefined
        ? Buffer.alloc(0)
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : Buffer.from(entry.content);
    const typeFlag = entry.typeFlag ?? "0";
    const mode = entry.mode ?? (typeFlag === "5" ? 0o755 : 0o644);

    if (entry.usePaxPath) {
      const bodyBytes = Buffer.from(`path=${entry.name}\n`, "utf8");
      const extraBytes = Buffer.from("mtime=1700000000\n", "utf8");
      const encodePax = (b: Buffer) => {
        let totalLen = b.length + 2;
        while (String(totalLen).length + 1 + b.length !== totalLen) {
          totalLen = String(totalLen).length + 1 + b.length;
        }
        return Buffer.concat([Buffer.from(`${totalLen} `, "ascii"), b]);
      };
      const paxPayload = Buffer.concat([encodePax(bodyBytes), encodePax(extraBytes)]);
      emitHeader({ name: "PaxHeader/entry", size: paxPayload.length, typeFlag: "x", mode: 0o644 });
      emitPayload(paxPayload);
      emitHeader({ name: "truncated", size: content.length, typeFlag, mode, linkName: entry.linkName });
    } else if (entry.useGnuLongName) {
      const longPayload = Buffer.from(`${entry.name}\0`, "utf8");
      emitHeader({ name: "././@LongLink", size: longPayload.length, typeFlag: "L", mode: 0o644 });
      emitPayload(longPayload);
      emitHeader({ name: "truncated", size: content.length, typeFlag, mode, linkName: entry.linkName });
    } else {
      emitHeader({ name: entry.name, size: content.length, typeFlag, mode, linkName: entry.linkName });
    }

    if (content.length > 0) {
      emitPayload(content);
    }
  }

  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

describe("ProviderCliInstaller pure helpers (integrity, tar security, platform matching)", () => {
  it("parses and verifies SHA-512 SRI, SHA-256 SRI, and SHA-1 shasum and rejects tampered payloads", () => {
    const payload = Buffer.from("official-vendor-cli-tarball-bytes");
    const sha512 = `sha512-${createHash("sha512").update(payload).digest("base64")}`;
    const sha256 = `sha256-${createHash("sha256").update(payload).digest("base64")}`;
    const sha1 = createHash("sha1").update(payload).digest("hex");

    assert.equal(parseIntegrity(sha512)?.algorithm, "sha512");
    assert.equal(parseIntegrity(sha256)?.algorithm, "sha256");
    assert.equal(parseIntegrity(undefined, sha1)?.algorithm, "sha1");
    assert.equal(parseIntegrity("", ""), null);

    assert.doesNotThrow(() => verifyIntegrity(payload, sha512));
    assert.doesNotThrow(() => verifyIntegrity(payload, sha256));
    assert.doesNotThrow(() => verifyIntegrity(payload, undefined, sha1));

    const tampered = Buffer.from("tampered-bytes");
    assert.throws(() => verifyIntegrity(tampered, sha512), /integrity verification/i);
    assert.throws(() => verifyIntegrity(payload, undefined, undefined), /missing a supported integrity checksum/i);
  });

  it("parses npm alias specs and matches platform optionalDependencies accurately", () => {
    assert.deepEqual(
      parseNpmAliasSpec("@openai/codex-linux-x64", "npm:@openai/codex@0.177.4-linux-x64"),
      {
        installName: "@openai/codex-linux-x64",
        fetchPkg: "@openai/codex",
        versionSpec: "0.177.4-linux-x64",
      },
    );
    assert.deepEqual(parseNpmAliasSpec("@github/copilot-win32-x64", "1.0.125"), {
      installName: "@github/copilot-win32-x64",
      fetchPkg: "@github/copilot-win32-x64",
      versionSpec: "1.0.125",
    });

    assert.equal(matchesPlatformOptionalDep("@openai/codex-linux-x64", "linux", "x64", false), true);
    assert.equal(matchesPlatformOptionalDep("@openai/codex-win32-x64", "linux", "x64", false), false);
    assert.equal(matchesPlatformOptionalDep("@openai/codex-linux-arm64", "linux", "x64", false), false);
    assert.equal(matchesPlatformOptionalDep("@anthropic-ai/claude-code-linux-x64-musl", "linux", "x64", false), false);
    assert.equal(matchesPlatformOptionalDep("@anthropic-ai/claude-code-linux-x64-musl", "linux", "x64", true), true);
    assert.equal(matchesPlatformOptionalDep("opencode-windows-x64", "win32", "x64", false), true);
    assert.equal(matchesPlatformOptionalDep("opencode-linux-x64-baseline", "linux", "x64", false), false);
    assert.equal(matchesPlatformOptionalDep("node-pty", "linux", "x64", false), false);
    assert.equal(matchesPlatformOptionalDep("@github/keytar", "linux", "x64", false), false);
  });

  it("extracts USTAR, PAX long paths, and GNU LongLink paths while blocking traversal and escaping symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-tar-test-"));
    try {
      const longPaxName = `package/bundle/${"a".repeat(60)}/${"b".repeat(60)}/pax-entry.js`;
      const longGnuName = `package/bundle/${"c".repeat(60)}/${"d".repeat(60)}/gnu-entry.js`;
      const goodTar = makeTar([
        { name: "package/package.json", content: JSON.stringify({ name: "demo", version: "1.0.0" }) },
        { name: longPaxName, content: "console.log('pax');\n", mode: 0o755, usePaxPath: true },
        { name: longGnuName, content: "console.log('gnu');\n", useGnuLongName: true },
      ]);

      const out = join(dir, "good");
      await extractTarBuffer(goodTar, out);
      assert.equal(readFileSync(join(out, "package.json"), "utf8"), '{"name":"demo","version":"1.0.0"}');
      assert.equal(
        readFileSync(join(out, "bundle", "a".repeat(60), "b".repeat(60), "pax-entry.js"), "utf8"),
        "console.log('pax');\n",
      );
      assert.equal(
        readFileSync(join(out, "bundle", "c".repeat(60), "d".repeat(60), "gnu-entry.js"), "utf8"),
        "console.log('gnu');\n",
      );

      // Traversal guard
      const evilTraversal = makeTar([{ name: "package/../../evil.txt", content: "nope" }]);
      await assert.rejects(() => extractTarBuffer(evilTraversal, join(dir, "evil1")), /directory traversal/i);

      // Windows drive prefix guard
      const evilDrive = makeTar([{ name: "C:/Windows/evil.txt", content: "nope" }]);
      await assert.rejects(() => extractTarBuffer(evilDrive, join(dir, "evil2")), /drive prefix/i);

      // Escaping symlink guard
      const evilSymlink = makeTar([
        { name: "package/link", typeFlag: "2", linkName: "../../../../etc/passwd" },
      ]);
      await assert.rejects(() => extractTarBuffer(evilSymlink, join(dir, "evil3")), /escapes destination/i);

      // Decompression bomb size guard
      const bigTar = makeTar([{ name: "package/huge.bin", content: Buffer.alloc(2048, 0x41) }]);
      await assert.rejects(
        () => extractTarBuffer(bigTar, join(dir, "evil4"), { maxTotalBytes: 1024 }),
        /exceeds maximum allowed size/i,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("ProviderCliInstaller end-to-end auto-provisioning and daemon managed discovery", () => {
  it("downloads, verifies SHA-512, extracts, deduplicates concurrent calls, probes, and plans direct Node execution", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-cli-inst-"));
    try {
      const managedRoot = join(dir, "provider-clis");
      const tgz = gzipSync(
        makeTar([
          {
            name: "package/package.json",
            content: JSON.stringify({
              name: "@google/gemini-cli",
              version: "0.73.0",
              bin: { gemini: "bundle/gemini.js" },
            }),
          },
          {
            name: "package/bundle/gemini.js",
            content: "#!/usr/bin/env node\nconsole.log('gemini-ok');\n",
            mode: 0o755,
          },
        ]),
      );
      const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;

      let tarballFetches = 0;
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith("/latest")) {
          return new Response(
            JSON.stringify({
              name: "@google/gemini-cli",
              version: "0.73.0",
              bin: { gemini: "bundle/gemini.js" },
              dependencies: {},
              dist: {
                tarball: "https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-0.73.0.tgz",
                integrity,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith(".tgz")) {
          tarballFetches += 1;
          await new Promise((r) => setTimeout(r, 25));
          return new Response(tgz, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const installer = new ProviderCliInstaller({
        managedCliRoot: managedRoot,
        fetch: fakeFetch,
        npmRunner: null,
      });

      assert.equal(installer.canInstall("gemini"), true);
      assert.equal(installer.canInstall("codex"), true);
      assert.equal(installer.canInstall("claude"), true);
      assert.equal(installer.canInstall("acp-custom"), false);
      assert.equal(installer.resolveInstalled("gemini"), null);

      const progressMessages: string[] = [];
      // Launch two concurrent installs — must deduplicate to a single tarball download.
      const [first, second] = await Promise.all([
        installer.ensureInstalled("gemini", { onProgress: (m) => progressMessages.push(m) }),
        installer.ensureInstalled("gemini"),
      ]);
      assert.equal(tarballFetches, 1, "concurrent ensureInstalled calls must deduplicate");
      assert.equal(first.version, "0.73.0");
      assert.equal(first.entryKind, "node-script");
      assert.equal(first.entryPath, second.entryPath);
      assert.ok(existsSync(first.entryPath));
      assert.ok(existsSync(first.binPath));
      assert.ok(progressMessages.length > 0);

      // Probe discovers managed install when system PATH does not have gemini.
      const probe = await probeProviderBinary("gemini", {
        managedCliRoot: managedRoot,
        platform: "linux",
        exec: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
      });
      assert.equal(probe.available, true);
      assert.equal(probe.managed, true);
      assert.equal(probe.version, "0.73.0");
      assert.equal(probe.nodeEntryPath, first.entryPath);

      // Direct Node execution avoids stale AppImage mount paths & Windows cmd.exe.
      const servePlan = planProviderServe({
        providerId: "gemini",
        platform: "win32",
        runtime: "native",
        binaryPath: probe.binaryPath,
        nodeEntryPath: probe.nodeEntryPath,
        nodeExecPath: "C:\\Ancilla\\node.exe",
        cwd: dir,
      });
      assert.equal(servePlan.command, "C:\\Ancilla\\node.exe");
      assert.deepEqual(servePlan.args, [first.entryPath, "--acp"]);
      assert.equal(servePlan.viaWsl, false);

      const cliPlan = planProviderCli({
        providerId: "gemini",
        platform: "linux",
        runtime: "posix",
        binaryPath: probe.binaryPath,
        nodeEntryPath: probe.nodeEntryPath,
        nodeExecPath: "/app/resources/node",
        args: ["--acp"],
      });
      assert.equal(cliPlan.command, "/app/resources/node");
      assert.deepEqual(cliPlan.args, [first.entryPath, "--acp"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses tampered tarballs and rejects manifests attempting path traversal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-cli-sec-"));
    try {
      const managedRoot = join(dir, "provider-clis");
      const tgz = gzipSync(
        makeTar([{ name: "package/package.json", content: '{"name":"@google/gemini-cli","version":"0.73.0"}' }]),
      );
      const wrongIntegrity = `sha512-${createHash("sha512").update("different").digest("base64")}`;

      const installer = new ProviderCliInstaller({
        managedCliRoot: managedRoot,
        npmRunner: null,
        fetch: async (input) => {
          if (String(input).endsWith("/latest")) {
            return new Response(
              JSON.stringify({
                name: "@google/gemini-cli",
                version: "0.73.0",
                bin: { gemini: "bundle/gemini.js" },
                dist: {
                  tarball: "https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-0.73.0.tgz",
                  integrity: wrongIntegrity,
                },
              }),
              { status: 200 },
            );
          }
          return new Response(tgz, { status: 200 });
        },
      });

      await assert.rejects(() => installer.ensureInstalled("gemini"), /integrity verification/i);
      assert.equal(installer.resolveInstalled("gemini"), null);

      // Poisoned manifest attempting path escape
      const poisonedDir = join(managedRoot, "gemini");
      mkdirSync(poisonedDir, { recursive: true });
      writeFileSync(join(dir, "outside.js"), "console.log('outside');\n");
      writeFileSync(
        join(poisonedDir, MANAGED_CLI_MANIFEST_FILE),
        JSON.stringify({
          providerId: "gemini",
          packageName: "@google/gemini-cli",
          version: "0.73.0",
          entryKind: "node-script",
          entryPath: "../../outside.js",
          binPath: "../../outside.js",
        }),
      );
      assert.equal(resolveManagedProviderCli(managedRoot, "gemini"), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles UTF-8 PAX byte lengths, semver ranges, musl fallback, native-binary direct execution, optionalDep errors, npm script env, and partial waiter abort", async () => {
    // 1. Semver caret/tilde/gte/wildcard resolution must pick latest matching version, not oldest exact match
    const vers = ["1.0.0", "2.0.0", "2.0.5", "2.1.2", "3.0.0"];
    assert.equal(resolveSimpleSemver("^2.0.0", vers), "2.1.2");
    assert.equal(resolveSimpleSemver("~2.0.0", vers), "2.0.5");
    assert.equal(resolveSimpleSemver(">=2.0.0", vers), "3.0.0");
    assert.equal(resolveSimpleSemver("2.x", vers), "2.1.2");
    assert.equal(resolveSimpleSemver("=2.0.0", vers), "2.0.0");

    // 2. Linux musl fallback selects unified static binary when no -musl variant exists (e.g. @openai/codex)
    const codexOpt = {
      "@openai/codex-linux-x64": "npm:@openai/codex@0.177.4-linux-x64",
      "@openai/codex-win32-x64": "npm:@openai/codex@0.177.4-win32-x64",
    };
    assert.deepEqual(
      selectPlatformOptionalDeps(codexOpt, "linux", "x64", true).map(([k]) => k),
      ["@openai/codex-linux-x64"],
    );
    const claudeOpt = {
      "@anthropic-ai/claude-code-linux-x64": "2.1.346",
      "@anthropic-ai/claude-code-linux-x64-musl": "2.1.346",
    };
    assert.deepEqual(
      selectPlatformOptionalDeps(claudeOpt, "linux", "x64", true).map(([k]) => k),
      ["@anthropic-ai/claude-code-linux-x64-musl"],
    );

    const dir = await mkdtemp(join(tmpdir(), "ancilla-cli-hardening-"));
    try {
      // 3. UTF-8 multi-byte PAX path followed by another PAX record must parse byte lengths accurately
      const utf8Tar = makeTar([
        { name: "package/café/日本語/entry.js", content: "ok-utf8", usePaxPath: true },
      ]);
      const utf8Out = join(dir, "utf8");
      await extractTarBuffer(utf8Tar, utf8Out);
      assert.equal(readFileSync(join(utf8Out, "café", "日本語", "entry.js"), "utf8"), "ok-utf8");

      // 4. Native-binary managed CLIs execute entryPath directly (no cmd.exe / sh wrapper!)
      const nativeRoot = join(dir, "native-clis");
      const elfStub = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
      const nativeTgz = gzipSync(
        makeTar([
          {
            name: "package/package.json",
            content: JSON.stringify({
              name: "@anthropic-ai/claude-code",
              version: "2.1.346",
              bin: { claude: "bin/claude.exe" },
            }),
          },
          { name: "package/bin/claude.exe", content: elfStub, mode: 0o755 },
        ]),
      );
      const nativeIntegrity = `sha512-${createHash("sha512").update(nativeTgz).digest("base64")}`;
      const nativeInstaller = new ProviderCliInstaller({
        managedCliRoot: nativeRoot,
        npmRunner: null,
        platform: "win32",
        arch: "x64",
        fetch: async (input) => {
          if (String(input).endsWith("/latest")) {
            return new Response(
              JSON.stringify({
                name: "@anthropic-ai/claude-code",
                version: "2.1.346",
                bin: { claude: "bin/claude.exe" },
                dist: { tarball: "https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-2.1.346.tgz", integrity: nativeIntegrity },
              }),
              { status: 200 },
            );
          }
          return new Response(nativeTgz, { status: 200 });
        },
      });
      const installedNative = await nativeInstaller.ensureInstalled("claude");
      assert.equal(installedNative.entryKind, "native-binary");
      const probedNative = await probeProviderBinary("claude", {
        managedCliRoot: nativeRoot,
        platform: "win32",
        preference: "native",
        exec: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
      });
      assert.equal(probedNative.available, true);
      assert.equal(probedNative.binaryPath, installedNative.entryPath, "native-binary must point directly to entryPath");
      assert.equal(probedNative.nodeEntryPath, null);
      const winPlan = planProviderServe({
        providerId: "claude",
        platform: "win32",
        runtime: "native",
        binaryPath: probedNative.binaryPath,
        nodeEntryPath: probedNative.nodeEntryPath,
        cwd: dir,
      });
      assert.equal(winPlan.command, installedNative.entryPath, "must execute native binary directly without cmd.exe");

      // 5. Failed platform optionalDependency must fail install instead of silently succeeding
      const failOptRoot = join(dir, "fail-opt");
      const codexRootTgz = gzipSync(
        makeTar([
          {
            name: "package/package.json",
            content: JSON.stringify({
              name: "@openai/codex",
              version: "0.177.4",
              bin: { codex: "bin/codex.js" },
              optionalDependencies: { "@openai/codex-linux-x64": "npm:@openai/codex@0.177.4-linux-x64" },
            }),
          },
          { name: "package/bin/codex.js", content: "#!/usr/bin/env node\n" },
        ]),
      );
      const codexRootIntegrity = `sha512-${createHash("sha512").update(codexRootTgz).digest("base64")}`;
      const failOptInstaller = new ProviderCliInstaller({
        managedCliRoot: failOptRoot,
        npmRunner: null,
        platform: "linux",
        arch: "x64",
        isMusl: false,
        fetch: async (input) => {
          const u = String(input);
          if (u.endsWith("/latest")) {
            return new Response(
              JSON.stringify({
                name: "@openai/codex",
                version: "0.177.4",
                bin: { codex: "bin/codex.js" },
                optionalDependencies: { "@openai/codex-linux-x64": "npm:@openai/codex@0.177.4-linux-x64" },
                dist: { tarball: "https://registry.npmjs.org/@openai/codex/-/codex-0.177.4.tgz", integrity: codexRootIntegrity },
              }),
              { status: 200 },
            );
          }
          if (u.endsWith(".tgz")) {
            return new Response(codexRootTgz, { status: 200 });
          }
          return new Response("upstream failure", { status: 503 });
        },
      });
      await assert.rejects(() => failOptInstaller.ensureInstalled("codex"), /HTTP 503|Could not/i);
      assert.equal(failOptInstaller.resolveInstalled("codex"), null);

      // 6. Concurrent waiter abort rejects immediately while remaining waiter completes and gets progress updates
      const concRoot = join(dir, "conc-clis");
      let releaseDownload!: () => void;
      const downloadGate = new Promise<void>((r) => { releaseDownload = r; });
      const gemTgz = gzipSync(
        makeTar([
          { name: "package/package.json", content: JSON.stringify({ name: "@google/gemini-cli", version: "0.73.0", bin: { gemini: "bundle/gemini.js" } }) },
          { name: "package/bundle/gemini.js", content: "#!/usr/bin/env node\n" },
        ]),
      );
      const gemInt = `sha512-${createHash("sha512").update(gemTgz).digest("base64")}`;
      const concInstaller = new ProviderCliInstaller({
        managedCliRoot: concRoot,
        npmRunner: null,
        fetch: async (input) => {
          if (String(input).endsWith("/latest")) {
            return new Response(
              JSON.stringify({
                name: "@google/gemini-cli",
                version: "0.73.0",
                bin: { gemini: "bundle/gemini.js" },
                dist: { tarball: "https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-0.73.0.tgz", integrity: gemInt },
              }),
              { status: 200 },
            );
          }
          await downloadGate;
          return new Response(gemTgz, { status: 200 });
        },
      });
      const abort1 = new AbortController();
      const waiter2Progress: string[] = [];
      const p1 = concInstaller.ensureInstalled("gemini", { signal: abort1.signal });
      const p2 = concInstaller.ensureInstalled("gemini", { onProgress: (m) => waiter2Progress.push(m) });
      abort1.abort(new Error("caller1-cancelled"));
      await assert.rejects(p1, /caller1-cancelled/);
      releaseDownload();
      const res2 = await p2;
      assert.equal(res2.version, "0.73.0");
      assert.ok(waiter2Progress.length > 0, "joining waiter must receive progress updates");

      // 7. npmRunner receives isolated package.json + npm_config_ignore_scripts=false
      const npmRoot = join(dir, "npm-env");
      let seenIgnoreScripts: string | undefined;
      let seenPrivatePkg = false;
      const npmInstaller = new ProviderCliInstaller({
        managedCliRoot: npmRoot,
        npmRunner: async ({ stagingDir, env }) => {
          seenIgnoreScripts = env["npm_config_ignore_scripts"];
          seenPrivatePkg = existsSync(join(stagingDir, "package.json"));
          const pkgDir = join(stagingDir, "node_modules", "opencode-ai", "bin");
          mkdirSync(pkgDir, { recursive: true });
          writeFileSync(
            join(stagingDir, "node_modules", "opencode-ai", "package.json"),
            JSON.stringify({ name: "opencode-ai", version: "1.19.6", bin: { opencode: "bin/opencode.exe" } }),
          );
          writeFileSync(join(pkgDir, "opencode.exe"), elfStub);
        },
      });
      const npmRes = await npmInstaller.ensureInstalled("opencode");
      assert.equal(npmRes.version, "1.19.6");
      assert.equal(seenIgnoreScripts, "false");
      assert.equal(seenPrivatePkg, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
