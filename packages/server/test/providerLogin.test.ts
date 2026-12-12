import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  CanonicalSessionRuntime,
  capabilitiesForProvider,
  MANAGED_CLI_MANIFEST_FILE,
  resolveBinaryInDistro,
} from "@ancilla/daemon";
import { ProviderCliInstaller } from "../src/providers/cliInstaller.js";
import { extractLoginFailureMessage, parseProviderLoginOutput } from "../src/providers/loginParser.js";
import type { LoginChild } from "../src/server.js";
import { FakeConnection, get, send, start } from "./harness.js";

function makeInteractiveLoginChild() {
  const events = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let killed = false;
  const child: LoginChild & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: () => boolean;
    finish: (exitCode: number) => void;
  } = {
    stdin,
    stdout,
    stderr,
    on(event, listener) {
      events.on(event, listener);
    },
    kill() {
      killed = true;
      events.emit("close", 143);
    },
    killed: () => killed,
    finish(exitCode: number) {
      events.emit("close", exitCode);
    },
  };
  return child;
}

describe("parseProviderLoginOutput & WSL CLI binary discovery", () => {
  it("preserves full Claude Code OAuth URL with query params, rejects ?code=true as a device code, and detects paste-code prompt", () => {
    const claudeUrl =
      "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&code_challenge=abc_123&code_challenge_method=S256&state=xyz-789";
    const output = `Opening browser to sign in…\nIf the browser didn't open, visit: ${claudeUrl}\nPaste code here if prompted > `;

    const parsed = parseProviderLoginOutput(output);
    assert.equal(parsed.url, claudeUrl);
    assert.equal(parsed.code, null);
    assert.equal(parsed.needsCodeInput, true);
    assert.equal(parsed.urlComplete, true);
  });

  it("extracts OpenAI Codex OAuth authorize URL while skipping http://localhost:1455 banner and keeping code null", () => {
    const codexUrl =
      "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=acwD19p&code_challenge_method=S256&state=GGiH6p";
    const output = [
      "Starting local login server on http://localhost:1455.",
      "If your browser did not open, navigate to this URL to authenticate:",
      "",
      codexUrl,
      "",
      "On a remote or headless machine? Use `codex login --device-auth` instead.",
      "",
    ].join("\n");

    const parsed = parseProviderLoginOutput(output);
    assert.equal(parsed.url, codexUrl);
    assert.equal(parsed.code, null);
    assert.equal(parsed.needsCodeInput, false);
    assert.equal(parsed.urlComplete, true);
  });

  it("extracts genuine GitHub Copilot / OAuth device codes from standalone output and user_code query params", () => {
    const copilotOut =
      "\x1b[32m!\x1b[0m First copy your one-time code: \x1b[1mABCD-1234\x1b[0m\nOpen https://github.com/login/device in your browser.\n";
    const parsedCopilot = parseProviderLoginOutput(copilotOut);
    assert.equal(parsedCopilot.url, "https://github.com/login/device");
    assert.equal(parsedCopilot.code, "ABCD-1234");
    assert.equal(parsedCopilot.needsCodeInput, false);

    const queryCodeOut = "Visit https://example.com/device?user_code=WXYZ-9876&client_id=test\n";
    const parsedQuery = parseProviderLoginOutput(queryCodeOut);
    assert.equal(parsedQuery.url, "https://example.com/device?user_code=WXYZ-9876&client_id=test");
    assert.equal(parsedQuery.code, "WXYZ-9876");

    const codexDeviceOut =
      "\nWelcome to Codex [v\x1b[90m0.164.0\x1b[0m]\n1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mDIT0-WD3VA\x1b[0m\n";
    const parsedCodexDevice = parseProviderLoginOutput(codexDeviceOut);
    assert.equal(parsedCodexDevice.url, "https://auth.openai.com/codex/device");
    assert.equal(parsedCodexDevice.code, "DIT0-WD3VA");
    assert.equal(parsedCodexDevice.needsCodeInput, false);
  });

  it("extracts actionable failure diagnostics from failed login output and ignores benign Gemini startup stderr", () => {
    const msg = extractLoginFailureMessage(
      "Opening browser to sign in…\nPaste code here if prompted > \n\x1b[31mOAuth error: Invalid or expired authorization code.\x1b[0m\n",
    );
    assert.equal(msg, "OAuth error: Invalid or expired authorization code.");

    const benign = extractLoginFailureMessage(
      "Skipping project agents due to untrusted folder.\nRipgrep is not available.\nError accessing installation ID file, generating ephemeral ID: Error: ENOENT\n    at Module.readFileSync (node:fs:440:20)\n",
    );
    assert.equal(benign, null);
  });

  it("parses Google Gemini codeassist OAuth URL and prefers the newest retry URL when re-prompted", () => {
    const url1 =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=state_1&response_type=code";
    const url2 =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=state_2&response_type=code";
    const firstOut = `Please visit the following URL to authorize the application:\n\n${url1}\n\nEnter the authorization code: `;
    const parsed1 = parseProviderLoginOutput(firstOut);
    assert.equal(parsed1.url, url1);
    assert.equal(parsed1.code, null);
    assert.equal(parsed1.needsCodeInput, true);
    assert.equal(parsed1.urlComplete, true);

    const retryOut = `${firstOut}bad\nFailed to authenticate with authorization code:invalid_grant\nPlease visit the following URL to authorize the application:\n\n${url2}\n\nEnter the authorization code: `;
    const parsed2 = parseProviderLoginOutput(retryOut);
    assert.equal(parsed2.url, url2);
    assert.equal(parsed2.needsCodeInput, true);
  });

  it("prepends ~/.local/bin and ~/.nvm node bin directories when probing WSL binaries", async () => {
    let seenCommand = "";
    const resolved = await resolveBinaryInDistro(
      async (_cmd, args) => {
        seenCommand = args.join(" ");
        return { stdout: "/home/aleff/.local/bin/claude\n", stderr: "", exitCode: 0 };
      },
      "ubuntu",
      "claude",
    );
    assert.equal(resolved, "/home/aleff/.local/bin/claude");
    assert.ok(seenCommand.includes("$HOME/.local/bin"));
    assert.ok(seenCommand.includes(".nvm/versions/node"));
    assert.ok(seenCommand.includes("command -v claude"));
  });
});

describe("CLI provider sign-in routes (/api/providers/:id/login and /login/code)", () => {
  it("completes Claude Code WSL sign-in via pasted authorization code and refreshes live subscription models", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-claude-login-"));
    const connection = new FakeConnection();
    let authed = false;
    const captured: { env?: Record<string, string> } = {};
    let pastedStdin = "";

    const claudeUrl =
      "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=state_xyz";

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(connection, {
        dataDir,
        platform: "win32",
        runtime: "wsl",
        distro: "ubuntu",
        exec: async (_cmd, args) => {
          const joined = args.join(" ");
          if (joined.includes("-l -v")) {
            return { stdout: "  NAME      STATE           VERSION\n* ubuntu    Running         2\n", stderr: "", exitCode: 0 };
          }
          if (joined.includes("command -v claude")) {
            return { stdout: "/home/aleff/.local/bin/claude\n", stderr: "", exitCode: 0 };
          }
          if (joined.includes("auth status")) {
            return {
              stdout: JSON.stringify(
                authed
                  ? { loggedIn: true, authMethod: "claude.ai", email: "user@example.com", subscriptionType: "max" }
                  : { loggedIn: false },
              ),
              stderr: "",
              exitCode: authed ? 0 : 1,
            };
          }
          return { stdout: "", stderr: "", exitCode: 1 };
        },
        loginSpawn: (_cmd, _args, opts) => {
          captured.env = opts.env;
          const child = makeInteractiveLoginChild();
          child.stdin.on("data", (chunk: Buffer) => {
            const line = chunk.toString("utf8");
            pastedStdin += line;
            if (line === "valid_code_123#state_xyz\n") {
              authed = true;
              child.finish(0);
            } else {
              // Real Claude Code 2.1.x writes to stderr and stays open so the user can retry pasting.
              child.stderr.write("Invalid code. Please make sure the full code was copied.\n");
            }
          });
          setImmediate(() => {
            child.stdout.write(`Opening browser to sign in…\nIf the browser didn't open, visit: ${claudeUrl}\nPaste code here if prompted > `);
          });
          return child;
        },
        providerHostFactory: (spec) => {
          if (spec.providerId !== "claude") return null;
          const runtime = new CanonicalSessionRuntime({
            providerId: "claude",
            capabilities: capabilitiesForProvider("claude"),
            onStartSession: async (o) => ({ externalSessionId: "ext-1", modelId: o.modelId ?? "opus" }),
            onRunTurn: async () => {},
            onListModels: async () =>
              authed
                ? {
                    source: "providerCatalog",
                    models: [
                      { modelId: "opus", displayLabel: "Opus", description: "Opus 5.5", isDefault: true },
                      { modelId: "fable[1m]", displayLabel: "Fable", description: "Fable 5.1", contextLimit: 1_000_000 },
                      { modelId: "sonnet", displayLabel: "Sonnet", description: "Sonnet 5.5" },
                      { modelId: "haiku", displayLabel: "Haiku", description: "Haiku 5.5" },
                    ],
                  }
                : {
                    source: "bundledCatalog",
                    models: [{ modelId: "claude-sonnet-4-6", displayLabel: "Claude Sonnet 4.6", isDefault: true }],
                  },
          });
          return {
            connection: runtime,
            recentStderr: "",
            onExit() {},
            start: async () => ({
              initializeResult: { serverInfo: { name: "claude-stream-json", version: "2.1.310" } },
              fingerprintWarning: null,
            }),
            close: async () => ({ code: 0, signal: null }),
          };
        },
      });
      srvRef = server;

      const loginRes = await send(base, "/api/providers/claude/login", {});
      assert.equal(loginRes.status, 200);
      assert.equal(loginRes.json.status, "waiting");
      assert.equal(loginRes.json.url, claudeUrl);
      assert.equal(loginRes.json.code, null);
      assert.equal(loginRes.json.needsCodeInput, true);
      assert.ok(typeof loginRes.json.loginId === "string" && loginRes.json.loginId.length > 0);
      assert.equal(captured.env?.["BROWSER"], "/bin/true");
      assert.ok(captured.env?.["WSLENV"]?.split(":").includes("BROWSER"));

      const pollRes = await get(base, `/api/providers/claude/login?loginId=${encodeURIComponent(loginRes.json.loginId)}`);
      assert.equal(pollRes.status, "waiting");
      assert.equal(pollRes.url, claudeUrl);
      assert.equal(pollRes.needsCodeInput, true);

      const invalidRes = await send(base, "/api/providers/claude/login/code", {
        loginId: loginRes.json.loginId,
        code: "partial_wrong_code",
      });
      assert.equal(invalidRes.status, 200);
      assert.equal(invalidRes.json.status, "waiting");
      assert.equal(invalidRes.json.message, "Invalid code. Please make sure the full code was copied.");

      const submitRes = await send(base, "/api/providers/claude/login/code", {
        loginId: loginRes.json.loginId,
        code: "  valid_code_123#state_xyz  ",
      });
      assert.equal(submitRes.status, 200);
      assert.equal(submitRes.json.status, "done");
      assert.equal(pastedStdin, "partial_wrong_code\nvalid_code_123#state_xyz\n");

      const modelsRes = await get(base, "/api/models?providerId=claude&refresh=1");
      const catalog = modelsRes.models as { source?: string; models?: { modelId: string }[] };
      assert.equal(catalog?.source, "providerCatalog");
      assert.deepEqual(
        (catalog?.models ?? []).map((m) => m.modelId),
        ["opus", "fable[1m]", "sonnet", "haiku"],
      );
    } finally {
      await srvRef?.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps Codex localhost callback server alive and reports completion once browser redirect finishes", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-codex-login-"));
    const connection = new FakeConnection();
    const codexUrl =
      "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st_1";
    const codexCaptured: { child?: ReturnType<typeof makeInteractiveLoginChild> } = {};

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(connection, {
        dataDir,
        platform: "linux",
        exec: async (_cmd, args) => {
          if (args.join(" ").includes("command -v codex")) {
            return { stdout: "/home/aleff/.local/bin/codex\n", stderr: "", exitCode: 0 };
          }
          return { stdout: "0.164.0\n", stderr: "", exitCode: 0 };
        },
        loginSpawn: () => {
          const child = makeInteractiveLoginChild();
          codexCaptured.child = child;
          setImmediate(() => {
            child.stderr.write(`Starting local login server on http://localhost:1455.\n\n${codexUrl}\n`);
          });
          return child;
        },
      });
      srvRef = server;

      const loginRes = await send(base, "/api/providers/codex/login", {});
      assert.equal(loginRes.status, 200);
      assert.equal(loginRes.json.status, "waiting");
      assert.equal(loginRes.json.url, codexUrl);
      assert.equal(loginRes.json.code, null);
      assert.equal(loginRes.json.needsCodeInput, false);
      assert.equal(codexCaptured.child?.killed(), false);

      codexCaptured.child!.finish(0);
      const afterCallback = await get(base, `/api/providers/codex/login?loginId=${encodeURIComponent(loginRes.json.loginId)}`);
      assert.equal(afterCallback.status, "done");
    } finally {
      await srvRef?.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("auto-provisions missing Gemini CLI seamlessly on login, completes Google ACP OAuth with code retry, and refreshes models", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-gemini-autoprovision-"));
    const managedRoot = join(dataDir, "provider-clis");
    const connection = new FakeConnection();
    let authed = false;
    const spawnedCalls: { cmd: string; args: string[]; env: Record<string, string> }[] = [];

    const googleUrl1 =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=g_state_1&response_type=code";
    const googleUrl2 =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=g_state_2&response_type=code";

    // Build a tiny valid .tgz containing @google/gemini-cli for the fake registry.
    const makeSingleFileTar = (files: Array<{ name: string; content: string }>) => {
      const blocks: Buffer[] = [];
      for (const f of files) {
        const data = Buffer.from(f.content, "utf8");
        const hdr = Buffer.alloc(512, 0);
        hdr.write(f.name, 0, "utf8");
        hdr.write("0000755\0", 100, "ascii");
        hdr.write("0000000\0", 108, "ascii");
        hdr.write("0000000\0", 116, "ascii");
        hdr.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
        hdr.write("00000000000\0", 136, "ascii");
        hdr.fill(0x20, 148, 156);
        hdr.write("0", 156, 1, "ascii");
        hdr.write("ustar\0", 257, "ascii");
        hdr.write("00", 263, "ascii");
        let sum = 0;
        for (let i = 0; i < 512; i += 1) sum += hdr[i]!;
        hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
        blocks.push(hdr, data);
        const rem = data.length % 512;
        if (rem) blocks.push(Buffer.alloc(512 - rem, 0));
      }
      blocks.push(Buffer.alloc(1024, 0));
      return Buffer.concat(blocks);
    };

    const tgz = gzipSync(
      makeSingleFileTar([
        {
          name: "package/package.json",
          content: JSON.stringify({ name: "@google/gemini-cli", version: "0.73.0", bin: { gemini: "bundle/gemini.js" } }),
        },
        { name: "package/bundle/gemini.js", content: "#!/usr/bin/env node\n" },
      ]),
    );
    const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;

    const installer = new ProviderCliInstaller({
      managedCliRoot: managedRoot,
      npmRunner: null,
      fetch: async (input) => {
        const u = String(input);
        if (u.endsWith("/latest")) {
          return new Response(
            JSON.stringify({
              name: "@google/gemini-cli",
              version: "0.73.0",
              bin: { gemini: "bundle/gemini.js" },
              dist: { tarball: "https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-0.73.0.tgz", integrity },
            }),
            { status: 200 },
          );
        }
        return new Response(tgz, { status: 200 });
      },
    });

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(connection, {
        dataDir,
        platform: "linux",
        providerCliInstaller: installer,
        exec: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
        loginSpawn: (cmd, args, opts) => {
          spawnedCalls.push({ cmd, args, env: opts.env });
          const child = makeInteractiveLoginChild();
          let buf = "";
          let awaitingCode = false;
          child.stdin.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              if (awaitingCode) {
                if (trimmed === "good_google_code") {
                  authed = true;
                  const gHome = opts.env["GEMINI_CLI_HOME"];
                  if (gHome) {
                    mkdirSync(join(gHome, ".gemini"), { recursive: true });
                    writeFileSync(
                      join(gHome, ".gemini", "settings.json"),
                      JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
                    );
                  }
                  child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: null }) + "\n");
                } else {
                  child.stderr.write("Failed to authenticate with authorization code:invalid_grant\n");
                  setTimeout(() => {
                    child.stdout.write(
                      `Please visit the following URL to authorize the application:\n\n${googleUrl2}\n\nEnter the authorization code: `,
                    );
                  }, 15);
                }
                continue;
              }
              const parsed = JSON.parse(trimmed) as { id?: number; method?: string; params?: Record<string, unknown> };
              if (parsed.method === "initialize") {
                child.stdout.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: {
                      protocolVersion: 1,
                      authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
                    },
                  }) + "\n",
                );
              } else if (parsed.method === "authenticate") {
                assert.equal(parsed.params?.["methodId"], "oauth-personal");
                awaitingCode = true;
                child.stdout.write(
                  `Please visit the following URL to authorize the application:\n\n${googleUrl1}\n\nEnter the authorization code: `,
                );
              }
            }
          });
          return child;
        },
        providerHostFactory: (spec) => {
          if (spec.providerId !== "gemini") return null;
          const runtime = new CanonicalSessionRuntime({
            providerId: "gemini",
            capabilities: capabilitiesForProvider("gemini"),
            onStartSession: async (o) => ({ externalSessionId: "gem-1", modelId: o.modelId ?? "gemini-2.5-pro" }),
            onRunTurn: async () => {},
            onListModels: async () => ({
              source: authed ? "providerCatalog" : "bundledCatalog",
              models: authed
                ? [
                    { modelId: "gemini-2.5-pro", displayLabel: "Gemini 2.5 Pro", isDefault: true },
                    { modelId: "gemini-3.5-flash", displayLabel: "Gemini 3.5 Flash" },
                  ]
                : [],
            }),
          });
          return {
            connection: runtime,
            recentStderr: "",
            onExit() {},
            start: async () => ({
              initializeResult: { serverInfo: { name: "gemini-cli", version: "0.73.0" } },
              fingerprintWarning: null,
            }),
            close: async () => ({ code: 0, signal: null }),
          };
        },
      });
      srvRef = server;

      // Before connect: gemini is not yet installed, but reports autoProvision + supportsInAppLogin.
      const before = await get(base, "/api/providers?refresh=1");
      const gemBefore = (before.providers as Array<Record<string, unknown>>).find((p) => p["id"] === "gemini")!;
      assert.equal((gemBefore["binary"] as Record<string, unknown>)["available"], false);
      assert.equal(gemBefore["autoProvision"], true);
      assert.equal(gemBefore["supportsInAppLogin"], true);

      // Create an isolated named profile so settings.json writes stay inside dataDir (never touching ~/.gemini).
      const createdAcct = await send(base, "/api/providers/accounts", {
        id: "gemini-ultra",
        providerId: "gemini",
        name: "AI Ultra",
      });
      assert.equal(createdAcct.status, 200);

      // Clicking Connect starts preparing immediately without blocking!
      const startRes = await send(base, "/api/providers/gemini/login", { accountId: "gemini-ultra", codeFlow: true });
      assert.equal(startRes.status, 200);
      assert.equal(startRes.json.status, "preparing");
      assert.ok(typeof startRes.json.loginId === "string" && startRes.json.loginId.length > 0);

      // Poll until auto-provision finishes and transitions seamlessly into Google OAuth waiting state.
      let progress: Record<string, unknown> = { status: "preparing" };
      for (let i = 0; i < 40; i += 1) {
        progress = await get(
          base,
          `/api/providers/gemini/login?loginId=${encodeURIComponent(startRes.json.loginId)}&accountId=gemini-ultra`,
        );
        if (progress["status"] === "waiting" && progress["url"]) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(progress["status"], "waiting");
      assert.equal(progress["url"], googleUrl1);
      assert.equal(progress["needsCodeInput"], true);
      assert.equal(spawnedCalls[0]?.env["NO_BROWSER"], "true");
      assert.equal(spawnedCalls[0]?.args[1], "--acp");

      // Invalid code returns BOTH the diagnostic error and the brand-new retry OAuth URL!
      const badCodeRes = await send(base, "/api/providers/gemini/login/code", {
        loginId: startRes.json.loginId,
        accountId: "gemini-ultra",
        code: "bad_code",
      });
      assert.equal(badCodeRes.status, 200);
      assert.equal(badCodeRes.json.status, "waiting");
      assert.match(String(badCodeRes.json.message), /invalid_grant/i);
      assert.equal(badCodeRes.json.url, googleUrl2);

      // Valid code completes ACP authenticate and triggers live model refresh!
      const goodCodeRes = await send(base, "/api/providers/gemini/login/code", {
        loginId: startRes.json.loginId,
        accountId: "gemini-ultra",
        code: "good_google_code",
      });
      assert.equal(goodCodeRes.status, 200);
      assert.equal(goodCodeRes.json.status, "done");

      const after = await get(base, "/api/providers?refresh=1");
      const gemAfter = (after.providers as Array<Record<string, unknown>>).find((p) => p["id"] === "gemini")!;
      assert.equal((gemAfter["binary"] as Record<string, unknown>)["available"], true);
      assert.equal((gemAfter["binary"] as Record<string, unknown>)["managed"], true);
      const ultraAcct = (gemAfter["accounts"] as Array<Record<string, unknown>>).find((a) => a["id"] === "gemini-ultra")!;
      assert.equal((ultraAcct["auth"] as Record<string, unknown>)["state"], "authenticated");

      const modelsRes = await get(base, "/api/models?providerId=gemini&accountId=gemini-ultra&refresh=1");
      const catalog = modelsRes.models as { source?: string; models?: { modelId: string }[] };
      assert.equal(catalog?.source, "providerCatalog");
      assert.deepEqual(
        (catalog?.models ?? []).map((m) => m.modelId),
        ["gemini-2.5-pro", "gemini-3.5-flash"],
      );
    } finally {
      await srvRef?.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

async function withSimulatedDesktopDisplay<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {
    DISPLAY: process.env["DISPLAY"],
    CI: process.env["CI"],
    DEBIAN_FRONTEND: process.env["DEBIAN_FRONTEND"],
    BROWSER: process.env["BROWSER"],
    SSH_CONNECTION: process.env["SSH_CONNECTION"],
  };
  process.env["DISPLAY"] = ":1";
  delete process.env["CI"];
  delete process.env["DEBIAN_FRONTEND"];
  delete process.env["BROWSER"];
  delete process.env["SSH_CONNECTION"];
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

  it("auto-falls back from local browser OAuth to code flow when Gemini CLI cannot open a browser", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-gemini-fallback-"));
    const managedRoot = join(dataDir, "provider-clis");
    const gemDir = join(managedRoot, "gemini");
    mkdirSync(join(gemDir, "bundle"), { recursive: true });
    writeFileSync(join(gemDir, "bundle", "gemini.js"), "#!/usr/bin/env node\n");
    writeFileSync(
      join(gemDir, MANAGED_CLI_MANIFEST_FILE),
      JSON.stringify({
        providerId: "gemini",
        packageName: "@google/gemini-cli",
        version: "0.73.0",
        entryKind: "node-script",
        entryPath: "bundle/gemini.js",
        binPath: "bundle/gemini.js",
      }),
    );

    const connection = new FakeConnection();
    const envHistory: Array<Record<string, string>> = [];
    const fallbackUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=fb_1&response_type=code";

    await withSimulatedDesktopDisplay(async () => {
      let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
      try {
      const { base, server } = await start(connection, {
        dataDir,
        platform: "linux",
        exec: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
        loginSpawn: (_cmd, _args, opts) => {
          envHistory.push(opts.env);
          const child = makeInteractiveLoginChild();
          let buf = "";
          child.stdin.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const parsed = JSON.parse(trimmed) as { id?: number; method?: string };
              if (parsed.method === "initialize") {
                child.stdout.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal" }] },
                  }) + "\n",
                );
              } else if (parsed.method === "authenticate") {
                if (opts.env["NO_BROWSER"] !== "true") {
                  child.stdout.write(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: parsed.id,
                      error: { code: -32000, message: "Failed to open browser: spawn xdg-open ENOENT" },
                    }) + "\n",
                  );
                } else {
                  child.stdout.write(
                    `Please visit the following URL to authorize the application:\n\n${fallbackUrl}\n\nEnter the authorization code: `,
                  );
                }
              }
            }
          });
          return child;
        },
      });
      srvRef = server;

      const loginRes = await send(base, "/api/providers/gemini/login", {});
      assert.equal(loginRes.status, 200);
      assert.equal(loginRes.json.status, "waiting");
      assert.equal(loginRes.json.url, fallbackUrl);
      assert.equal(loginRes.json.needsCodeInput, true);
      assert.equal(envHistory.length, 2, "must try local browser first, then fall back to NO_BROWSER=true");
      assert.equal(envHistory[0]?.["NO_BROWSER"], undefined);
      assert.equal(envHistory[1]?.["NO_BROWSER"], "true");
      } finally {
        await srvRef?.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    });
  });

  it("aborts in-flight automatic CLI setup cleanly when DELETE /api/providers/:id/login is called during preparing", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-gemini-cancel-prep-"));
    const managedRoot = join(dataDir, "provider-clis");
    const connection = new FakeConnection();
    let aborted = false;
    let resolveFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((r) => { resolveFetchStarted = r; });

    const installer = new ProviderCliInstaller({
      managedCliRoot: managedRoot,
      npmRunner: null,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          resolveFetchStarted();
          if (init?.signal?.aborted) {
            aborted = true;
            reject(new Error("aborted"));
            return;
          }
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }, { once: true });
        }),
    });

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(connection, {
        dataDir,
        platform: "linux",
        providerCliInstaller: installer,
        exec: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
      });
      srvRef = server;

      const startRes = await send(base, "/api/providers/gemini/login", {});
      assert.equal(startRes.status, 200);
      assert.equal(startRes.json.status, "preparing");
      await fetchStarted;

      const cancelRes = await fetch(
        `${base}/api/providers/gemini/login?loginId=${encodeURIComponent(startRes.json.loginId)}`,
        { method: "DELETE" },
      );
      assert.equal(cancelRes.status, 200);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(aborted, true, "cancelling during preparing must abort the background download");

      const afterCancel = await get(
        base,
        `/api/providers/gemini/login?loginId=${encodeURIComponent(startRes.json.loginId)}`,
      );
      assert.equal(afterCancel.status, "error");
    } finally {
      await srvRef?.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("forces code-flow OAuth for remote/tunneled HTTP clients on a desktop loopback server and reads Gemini email/logout state", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-gemini-remote-"));
    const managedRoot = join(dataDir, "provider-clis");
    const gemDir = join(managedRoot, "gemini");
    mkdirSync(join(gemDir, "bundle"), { recursive: true });
    writeFileSync(join(gemDir, "bundle", "gemini.js"), "#!/usr/bin/env node\n");
    writeFileSync(
      join(gemDir, MANAGED_CLI_MANIFEST_FILE),
      JSON.stringify({
        providerId: "gemini",
        packageName: "@google/gemini-cli",
        version: "0.73.0",
        entryKind: "node-script",
        entryPath: "bundle/gemini.js",
        binPath: "bundle/gemini.js",
      }),
    );

    const connection = new FakeConnection();
    const envHistory: Array<Record<string, string>> = [];
    const remoteUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=rem_1&response_type=code";

    await withSimulatedDesktopDisplay(async () => {
      let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
      try {
      const { base, server } = await start(connection, {
        dataDir,
        platform: "linux",
        token: "test-remote-tok",
        allowHosts: ["workstation.tail123.ts.net"],
        exec: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
        loginSpawn: (_cmd, _args, opts) => {
          envHistory.push(opts.env);
          const child = makeInteractiveLoginChild();
          let buf = "";
          child.stdin.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const parsed = JSON.parse(trimmed) as { id?: number; method?: string };
              if (parsed.method === "initialize") {
                child.stdout.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal" }] },
                  }) + "\n",
                );
              } else if (parsed.method === "authenticate") {
                child.stdout.write(
                  `Please visit the following URL to authorize the application:\n\n${remoteUrl}\n\nEnter the authorization code: `,
                );
              }
            }
          });
          return child;
        },
      });
      srvRef = server;

      // Simulate a remote Tailscale/reverse-proxy client hitting the loopback-bound workstation server.
      const res = await fetch(`${base}/api/providers/gemini/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-remote-tok",
          "x-forwarded-host": "workstation.tail123.ts.net",
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body["status"], "waiting");
      assert.equal(body["url"], remoteUrl);
      assert.equal(body["needsCodeInput"], true);
      assert.equal(envHistory[0]?.["NO_BROWSER"], "true", "remote tunneled client must trigger NO_BROWSER=true even with DISPLAY set");

      // Verify Gemini profile email detection & explicit logout detection via plain google_accounts.json.
      const acctRes = await fetch(`${base}/api/providers/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-remote-tok" },
        body: JSON.stringify({ id: "gemini-ultra-email", providerId: "gemini", name: "Ultra Email" }),
      });
      assert.equal(acctRes.status, 200);
      const profileGemDir = join(dataDir, "profiles", "gemini", "gemini-ultra-email", ".gemini");
      mkdirSync(profileGemDir, { recursive: true });
      writeFileSync(
        join(profileGemDir, "settings.json"),
        JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
      );
      writeFileSync(
        join(profileGemDir, "google_accounts.json"),
        JSON.stringify({ active: "ultra@example.com", old: [] }),
      );
      const prov1Res = await fetch(`${base}/api/providers?refresh=1`, {
        headers: { authorization: "Bearer test-remote-tok" },
      });
      const prov1 = (await prov1Res.json()) as { providers: Array<Record<string, unknown>> };
      const gem1 = prov1.providers.find((p) => p["id"] === "gemini")!;
      const acct1 = (gem1["accounts"] as Array<Record<string, unknown>>).find((a) => a["id"] === "gemini-ultra-email")!;
      assert.equal((acct1["auth"] as Record<string, unknown>)["state"], "authenticated");
      assert.equal((acct1["auth"] as Record<string, unknown>)["email"], "ultra@example.com");

      // Explicit logout writes active: null to google_accounts.json; badge must revert to unauthenticated.
      writeFileSync(
        join(profileGemDir, "google_accounts.json"),
        JSON.stringify({ active: null, old: ["ultra@example.com"] }),
      );
      const prov2Res = await fetch(`${base}/api/providers?refresh=1`, {
        headers: { authorization: "Bearer test-remote-tok" },
      });
      const prov2 = (await prov2Res.json()) as { providers: Array<Record<string, unknown>> };
      const gem2 = prov2.providers.find((p) => p["id"] === "gemini")!;
      const acct2 = (gem2["accounts"] as Array<Record<string, unknown>>).find((a) => a["id"] === "gemini-ultra-email")!;
      assert.equal((acct2["auth"] as Record<string, unknown>)["state"], "unauthenticated");
      } finally {
        await srvRef?.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    });
  });
});
