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
      const body = `path=${entry.name}\n`;
      let totalLen = body.length + 2;
      while (String(totalLen).length + 1 + body.length !== totalLen) {
        totalLen = String(totalLen).length + 1 + body.length;
      }
      const paxPayload = Buffer.from(`${totalLen} ${body}`, "utf8");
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
});
