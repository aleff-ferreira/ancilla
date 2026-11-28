import { execFileSync, spawn } from "node:child_process";
import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { WebSocket } from "ws";
import { REPO_ROOT, getTempBase, localPathToWsl } from "./config.mjs";
import {
  computeSpkiSha256,
  decodeAudioOutFrame,
  encodeAudioInFrame,
  normalizeCertPinSha256,
  parseSseFrames,
} from "./contracts.mjs";

const activeCleanupHooks = new Set();

export function registerGlobalCleanup() {
  if (registerGlobalCleanup._done) return;
  registerGlobalCleanup._done = true;
  const runAll = () => {
    for (const fn of [...activeCleanupHooks]) {
      try {
        fn();
      } catch {
        /* best-effort synchronous cleanup */
      }
    }
  };
  process.on("exit", runAll);
  process.on("SIGINT", () => {
    runAll();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    runAll();
    process.exit(143);
  });
}

export function encodeWavPcm16(samples, sampleRate = 24_000) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }
  return buf;
}

export function generateTonePcm16(freqHz = 440, durationMs = 300, amplitude = 0.25, sampleRate = 16_000) {
  const count = Math.floor((sampleRate * durationMs) / 1000);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = Math.round(32767 * amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
  }
  return out;
}

export async function startMockSpeechAndLlmServer() {
  const requests = [];
  let nextTranscript = "Hello Ancilla, what time is it?";
  let ttsDelayMs = 10;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const urlPath = (req.url || "/").split("?")[0];
    requests.push({ method: req.method, path: urlPath, bytes: rawBody.length });

    if (req.method === "GET" && urlPath.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-voice-1" }] }));
      return;
    }

    if (req.method === "POST" && urlPath.endsWith("/audio/transcriptions")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: nextTranscript }));
      return;
    }

    if (req.method === "POST" && urlPath.endsWith("/audio/speech")) {
      if (ttsDelayMs > 0) await new Promise((r) => setTimeout(r, ttsDelayMs));
      const wav = encodeWavPcm16(generateTonePcm16(360, 450, 0.2, 24_000), 24_000);
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(wav);
      return;
    }

    if (req.method === "POST" && urlPath.endsWith("/chat/completions")) {
      let body = {};
      try {
        body = JSON.parse(rawBody.toString("utf8"));
      } catch {
        body = {};
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const historyText = messages.map((m) => String(m?.content || "")).join("\n");
      const hasLaunchToolResult = messages.some(
        (m) => m?.role === "tool" && (m?.name === "launch" || /Authorization required:/i.test(String(m?.content || ""))),
      );
      const lastUser = [...messages].reverse().find((m) => m?.role === "user");
      const prompt = String(lastUser?.content || "");

      if (!hasLaunchToolResult && /\b(?:launch|trigger approval)\b/i.test(prompt)) {
        const urlMatch = /https?:\/\/[^\s"'<>]+/i.exec(prompt);
        const launchArgs = JSON.stringify({
          url: urlMatch ? urlMatch[0] : "https://example.com/e2e-approval",
          openInBrowser: false,
        });
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        const sendChunk = (delta, finish = null) => {
          res.write(
            `data: ${JSON.stringify({
              id: "mock-chat-tool",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`,
          );
        };
        sendChunk({
          tool_calls: [{
            index: 0,
            id: "call_e2e_launch_1",
            type: "function",
            function: { name: "launch", arguments: launchArgs },
          }],
        });
        sendChunk({}, "tool_calls");
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      let replyText = hasLaunchToolResult
        ? "Authorization prompt queued for approval."
        : `Acknowledged: ${prompt.slice(0, 120)}`;
      if (!hasLaunchToolResult && /\b(recall|remember|where|key|mug|detail|coffee)\b/i.test(prompt)) {
        const mugMatch = /blue\s+[cs][eo]ramic\s+mug/i.test(historyText);
        const coffeeMatch = /dark roast coffee/i.test(historyText);
        if (mugMatch) {
          replyText = "From our conversation history, your spare studio key is in the blue ceramic mug.";
        } else if (coffeeMatch) {
          replyText = "You prefer dark roast coffee.";
        } else {
          replyText = "I do not see that detail in our conversation history yet.";
        }
      } else if (/\b(long|explain|story)\b/i.test(prompt)) {
        replyText =
          "Certainly. First, let us walk through the entire offline synchronization architecture in detail. " +
          "When you speak in airplane mode, your device saves the turn with a unique client identifier and parent sequence number. " +
          "Once connectivity returns, every turn reconciles cleanly with the desktop server.";
      }

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const sendDelta = (delta, finish = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: "mock-chat",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      };
      const words = replyText.split(/(?<=\s)/);
      for (let i = 0; i < words.length; i += 3) {
        if (res.destroyed || res.writableEnded) return;
        sendDelta({ content: words.slice(i, i + 3).join("") });
        await new Promise((r) => setTimeout(r, 8));
      }
      sendDelta({}, "stop");
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 64, completion_tokens: 24 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "mock endpoint not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  return {
    baseUrl,
    requests,
    setTranscript(t) {
      nextTranscript = t;
    },
    setTtsDelayMs(ms) {
      ttsDelayMs = ms;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

let cachedWslIp;
function resolveWslHostIp() {
  if (cachedWslIp !== undefined) return cachedWslIp;
  try {
    const out = execFileSync("wsl", ["hostname", "-I"], { encoding: "utf8", timeout: 5000 }).trim();
    const ip = out.split(/\s+/).find((tok) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(tok)) || null;
    cachedWslIp = ip;
  } catch {
    cachedWslIp = null;
  }
  return cachedWslIp;
}

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(items) {
  return derTag(0x30, Buffer.concat(items));
}

function derOid(oid) {
  const parts = oid.split(".").map((n) => Number.parseInt(n, 10));
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>>= 7;
    }
    for (let j = 0; j < enc.length - 1; j += 1) enc[j] |= 0x80;
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtc(d) {
  const p = (n) => String(n).padStart(2, "0");
  return derTag(
    0x17,
    Buffer.from(
      `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`,
      "ascii",
    ),
  );
}

export async function createEphemeralSelfSignedTlsServer() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const sigAlg = derSeq([derOid("1.2.840.10045.4.3.2")]);
  const name = derSeq([derTag(0x31, derSeq([derOid("2.5.4.3"), derTag(0x0c, Buffer.from("Ancilla E2E TLS", "utf8"))]))]);
  const serial = randomBytes(8);
  serial[0] = (serial[0] & 0x7f) || 1;
  const now = Date.now();
  const san = derSeq([
    derOid("2.5.29.17"),
    derTag(0x04, derSeq([derTag(0x82, Buffer.from("localhost", "ascii")), derTag(0x87, Buffer.from([127, 0, 0, 1]))])),
  ]);
  const tbs = derSeq([
    derTag(0xa0, derTag(0x02, Buffer.from([2]))),
    derTag(0x02, serial),
    sigAlg,
    name,
    derSeq([derUtc(new Date(now - 60_000)), derUtc(new Date(now + 86_400_000))]),
    name,
    spkiDer,
    derTag(0xa3, derSeq([san])),
  ]);
  const signer = createSign("sha256");
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derSeq([tbs, sigAlg, derTag(0x03, Buffer.concat([Buffer.from([0]), sig]))]);
  const b64 = certDer.toString("base64").match(/.{1,64}/g).join("\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const spkiPinSha256 = computeSpkiSha256(certDer);

  const server = https.createServer({ key: keyPem, cert: certPem }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    url: `https://127.0.0.1:${addr.port}`,
    spkiPinSha256,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function spawnIsolatedServer(options = {}) {
  registerGlobalCleanup();
  const cliPath = join(REPO_ROOT, "packages", "server", "dist", "src", "cli.js");
  if (!existsSync(cliPath)) {
    throw new Error(`Built server CLI missing at ${cliPath}. Run: npm run build --workspace @ancilla/daemon --workspace @ancilla/server`);
  }

  const ownedTemp = !options.dataDir;
  const tempRoot = options.tempRoot || (ownedTemp ? await mkdtemp(join(getTempBase(), "ancilla-e2e-")) : null);
  const dataDir = options.dataDir || join(tempRoot, "data");
  await mkdir(dataDir, { recursive: true });

  const token = options.token === undefined ? randomBytes(18).toString("hex") : options.token;
  const cliSource = readFileSync(cliPath, "utf8");
  const supportsCompanionTls = cliSource.includes("--companion-tls");
  const winWslBridge = process.platform === "win32" && REPO_ROOT.startsWith("\\\\wsl");
  const wslConnectIp = winWslBridge && !options.host ? resolveWslHostIp() : null;
  const host = options.host || (wslConnectIp ? "0.0.0.0" : "127.0.0.1");

  let child = null;
  let syncKill = null;
  let baseUrl = null;
  let stdoutBuf = "";
  let stderrBuf = "";

  const startChild = async () => {
    stdoutBuf = "";
    stderrBuf = "";
    const effectiveDataDir = winWslBridge ? localPathToWsl(dataDir) : dataDir;
    const args = ["--port", "0", "--host", host, "--data-dir", effectiveDataDir, "--close-on-stdin-eof"];
    if (token) args.push("--token", token);
    if (supportsCompanionTls && options.companionTls !== false) {
      args.push("--companion-tls", "--no-mdns");
    }
    const effectiveAllowHosts = [...(options.allowHosts || [])];
    if (wslConnectIp && !effectiveAllowHosts.includes(wslConnectIp)) {
      effectiveAllowHosts.push(wslConnectIp);
    }
    for (const ah of effectiveAllowHosts) args.push("--allow-host", ah);
    if (options.musePath) args.push("--muse", options.musePath);

    const cleanEnv = { ...process.env, ...(options.extraEnv || {}) };
    delete cleanEnv.ANCILLA_SERVER_TOKEN;

    if (winWslBridge) {
      const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
      const wslRepo = localPathToWsl(REPO_ROOT);
      const wslCli = localPathToWsl(cliPath);
      const bashCmd = `cd ${q(wslRepo)} && exec node ${q(wslCli)} ${args.map(q).join(" ")}`;
      child = spawn("wsl", ["-e", "bash", "-lc", bashCmd], {
        env: cleanEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } else {
      child = spawn(process.execPath, [cliPath, ...args], {
        cwd: REPO_ROOT,
        env: cleanEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }

    syncKill = () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    };
    activeCleanupHooks.add(syncKill);

    baseUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ancilla-server readiness. stdout=${stdoutBuf} stderr=${stderrBuf}`));
      }, options.waitMs || 20_000);
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        const m = /listening on (http:\/\/\S+)/.exec(stdoutBuf);
        if (m) {
          clearTimeout(timer);
          let resolvedUrl = m[1];
          if (wslConnectIp && host === "0.0.0.0") {
            const parsed = new URL(resolvedUrl);
            resolvedUrl = `http://${wslConnectIp}:${parsed.port}`;
          }
          resolve(resolvedUrl);
        }
      });
      child.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString("utf8");
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (syncKill) activeCleanupHooks.delete(syncKill);
        if (!baseUrl) {
          reject(new Error(`ancilla-server exited early (code=${code}, signal=${signal}). stderr=${stderrBuf}`));
        }
      });
    });

    return { baseUrl, child };
  };

  const stopChild = async () => {
    if (syncKill) {
      activeCleanupHooks.delete(syncKill);
      syncKill = null;
    }
    if (!child) return;
    const proc = child;
    child = null;
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise((resolve) => proc.once("close", resolve));
      try {
        proc.stdin?.end();
      } catch {
        /* ignore */
      }
      proc.kill("SIGTERM");
      const raced = await Promise.race([
        exited.then(() => true),
        new Promise((r) => setTimeout(() => r(false), 5000)),
      ]);
      if (!raced && proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
        await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
      }
    }
    baseUrl = null;
  };

  try {
    await startChild();
  } catch (err) {
    await stopChild().catch(() => undefined);
    if (ownedTemp && tempRoot) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    throw err;
  }

  return {
    get baseUrl() {
      return baseUrl;
    },
    get pid() {
      return child?.pid ?? null;
    },
    token,
    dataDir,
    tempRoot,
    stdout: () => stdoutBuf,
    stderr: () => stderrBuf,
    async restart() {
      await stopChild();
      await startChild();
      return baseUrl;
    },
    async stop({ keepFiles = false } = {}) {
      await stopChild();
      if (ownedTemp && tempRoot && !keepFiles) {
        await rm(tempRoot, { recursive: true, force: true });
      }
    },
  };
}

export class TargetClient {
  constructor(baseUrl, { token = null, expectedPinSha256 = null } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.expectedPinSha256 = expectedPinSha256;
  }

  async request(path, { method = "GET", token = this.token, headers = {}, body = undefined, hostHeader = null, expectedPinSha256 = this.expectedPinSha256, timeoutMs = 15_000 } = {}) {
    const target = new URL(path.startsWith("http") ? path : `${this.baseUrl}${path}`);
    const isHttps = target.protocol === "https:";
    const reqHeaders = { ...headers };
    if (token !== null && token !== undefined && !("authorization" in reqHeaders) && !("Authorization" in reqHeaders)) {
      reqHeaders.Authorization = `Bearer ${token}`;
    }
    if (hostHeader) reqHeaders.Host = hostHeader;

    let payload = null;
    if (body !== undefined) {
      payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      if (!("content-type" in reqHeaders) && !("Content-Type" in reqHeaders)) {
        reqHeaders["Content-Type"] = "application/json";
      }
      reqHeaders["Content-Length"] = String(Buffer.byteLength(payload));
    }

    return new Promise((resolve, reject) => {
      const mod = isHttps ? https : http;
      const reqOptions = {
        method,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        headers: reqHeaders,
        timeout: timeoutMs,
      };
      if (isHttps && expectedPinSha256) {
        reqOptions.rejectUnauthorized = false;
        reqOptions.checkServerIdentity = () => undefined;
      }

      const req = mod.request(reqOptions, (res) => {
        if (isHttps && expectedPinSha256) {
          const cert = res.socket?.getPeerCertificate?.(true);
          if (!cert || !cert.raw) {
            res.destroy();
            reject(new Error("TLS peer certificate unavailable for SPKI pin check"));
            return;
          }
          const actualPin = computeSpkiSha256(cert.raw);
          if (actualPin !== normalizeCertPinSha256(expectedPinSha256)) {
            res.destroy();
            reject(new Error(`SPKI pin mismatch: expected ${expectedPinSha256}, got ${actualPin}`));
            return;
          }
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, text: raw, json });
        });
      });
      req.on("timeout", () => {
        req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms: ${method} ${path}`));
      });
      req.on("error", reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async rawHttpRequest(rawText) {
    const target = new URL(this.baseUrl);
    const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    return new Promise((resolve, reject) => {
      const sock = net.connect(port, target.hostname, () => {
        sock.write(rawText);
      });
      const chunks = [];
      sock.setTimeout(5000, () => sock.destroy(new Error("raw socket timeout")));
      sock.on("data", (d) => chunks.push(d));
      sock.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(text);
        resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, raw: text });
      });
      sock.on("error", reject);
    });
  }

  async openSse({ path = "/api/events", token = this.token, lastEventId = null, timeoutMs = 10_000 } = {}) {
    const target = new URL(`${this.baseUrl}${path}`);
    const isHttps = target.protocol === "https:";
    const mod = isHttps ? https : http;
    const headers = { Accept: "text/event-stream" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (lastEventId !== null && lastEventId !== undefined) headers["Last-Event-ID"] = String(lastEventId);

    const frames = [];
    let buffer = "";
    let reqRef = null;
    let resRef = null;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening SSE stream")), timeoutMs);
      reqRef = mod.request(
        {
          method: "GET",
          hostname: target.hostname,
          port: target.port || (isHttps ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          headers,
          ...(isHttps && this.expectedPinSha256 ? { rejectUnauthorized: false, checkServerIdentity: () => undefined } : {}),
        },
        (res) => {
          clearTimeout(timer);
          resRef = res;
          if (res.statusCode !== 200) {
            reject(new Error(`SSE returned status ${res.statusCode}`));
            return;
          }
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            buffer += chunk;
            const normalized = buffer.replace(/\r\n/g, "\n");
            const lastSep = normalized.lastIndexOf("\n\n");
            if (lastSep >= 0) {
              const readyPart = normalized.slice(0, lastSep + 2);
              buffer = normalized.slice(lastSep + 2);
              frames.push(...parseSseFrames(readyPart));
            }
          });
          resolve();
        },
      );
      reqRef.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      reqRef.end();
    });

    return {
      frames,
      async waitFor(predicate, waitMs = 6000) {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          const hit = frames.find(predicate);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`Timed out waiting for SSE event; saw ${JSON.stringify(frames.map((f) => f.event))}`);
      },
      close() {
        resRef?.destroy();
        reqRef?.destroy();
      },
    };
  }

  async connectVoiceWs({ token = this.token, hostHeader = null, expectedPinSha256 = this.expectedPinSha256, hello = null, sendHello = true, autoAckPlayback = true } = {}) {
    const base = new URL(this.baseUrl);
    const wsProto = base.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProto}//${base.host}/api/voice/ws`;
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (hostHeader) headers.Host = hostHeader;

    const wsOptions = { headers };
    if (wsProto === "wss:" && expectedPinSha256) {
      wsOptions.rejectUnauthorized = false;
      wsOptions.checkServerIdentity = () => undefined;
    }

    const ws = new WebSocket(wsUrl, wsOptions);
    const messages = [];
    const audioChunks = [];
    const playedSamplesByUtterance = new Map();
    let firstAudioAt = null;
    let closedInfo = null;

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const decoded = decodeAudioOutFrame(Buffer.from(data));
        if (decoded) {
          if (firstAudioAt === null) firstAudioAt = Date.now();
          audioChunks.push(decoded);
          if (autoAckPlayback && ws.readyState === WebSocket.OPEN) {
            const totalSamples = (playedSamplesByUtterance.get(decoded.utterance) || 0) + decoded.pcm.length;
            playedSamplesByUtterance.set(decoded.utterance, totalSamples);
            ws.send(JSON.stringify({ type: "playback", utterance: decoded.utterance, samples: totalSamples }));
          }
        }
        return;
      }
      try {
        messages.push(JSON.parse(String(data)));
      } catch {
        /* ignore non-JSON */
      }
    });
    ws.on("close", (code, reason) => {
      closedInfo = { code, reason: reason.toString("utf8") };
    });

    await new Promise((resolve, reject) => {
      ws.once("open", () => {
        if (wsProto === "wss:" && expectedPinSha256) {
          const cert = ws._socket?.getPeerCertificate?.(true);
          if (!cert || !cert.raw) {
            ws.terminate();
            reject(new Error("WSS peer certificate unavailable for SPKI pin check"));
            return;
          }
          const actual = computeSpkiSha256(cert.raw);
          if (actual !== normalizeCertPinSha256(expectedPinSha256)) {
            ws.terminate();
            reject(new Error(`WSS SPKI pin mismatch: expected ${expectedPinSha256}, got ${actual}`));
            return;
          }
        }
        resolve();
      });
      ws.once("unexpected-response", (_req, res) => {
        const err = new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode}`);
        err.statusCode = res.statusCode;
        reject(err);
      });
      ws.once("error", reject);
    });

    if (sendHello) {
      ws.send(
        JSON.stringify(
          hello || {
            type: "hello",
            v: 1,
            mode: "hands-free",
            lang: "en-US",
            echoCancelled: true,
            resume: null,
            thread: null,
          },
        ),
      );
    }

    return {
      ws,
      messages,
      audioChunks,
      get firstAudioAt() {
        return firstAudioAt;
      },
      get closedInfo() {
        return closedInfo;
      },
      resetAudioTimer() {
        firstAudioAt = null;
      },
      sendJson(obj) {
        ws.send(JSON.stringify(obj));
      },
      sendAudio(pcm) {
        ws.send(encodeAudioInFrame(pcm), { binary: true });
      },
      async waitForMessage(pred, timeoutMs = 8000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const hit = messages.find(pred);
          if (hit) return hit;
          if (closedInfo) throw new Error(`WebSocket closed (${closedInfo.code}: ${closedInfo.reason}) while waiting`);
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`Timed out waiting for WS message; saw ${JSON.stringify(messages.map((m) => m.type))}`);
      },
      async waitForClose(timeoutMs = 5000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (closedInfo) return closedInfo;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error("Timed out waiting for WebSocket close");
      },
      async close() {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
          await Promise.race([
            new Promise((r) => ws.once("close", r)),
            new Promise((r) => setTimeout(r, 2000)),
          ]);
        }
      },
    };
  }
}
