import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createCleanLoopbackEnv, getTempBase, scrubLoopbackProxyEnv } from "./config.mjs";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const KEYS = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Escape: { code: "Escape", vk: 27 },
  Tab: { code: "Tab", vk: 9 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  Backspace: { code: "Backspace", vk: 8 },
};

export function findHeadlessChromium() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), ".cache/ms-playwright");
  if (existsSync(cache)) {
    const shellBuilds = readdirSync(cache)
      .filter((d) => d.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
    for (const build of shellBuilds) {
      const bin = join(cache, build, "chrome-headless-shell-linux64", "chrome-headless-shell");
      if (existsSync(bin)) return bin;
    }
    const fullBuilds = readdirSync(cache)
      .filter((d) => d.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const build of fullBuilds) {
      const bin = join(cache, build, "chrome-linux64", "chrome");
      if (existsSync(bin)) return bin;
    }
  }
  throw new Error("No headless Chromium binary found. Set CHROME_BIN or install Playwright chromium-headless-shell.");
}

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export async function launchCdp({
  width = 1280,
  height = 840,
  dpr = 1,
  scheme = "dark",
  reduce = false,
} = {}) {
  scrubLoopbackProxyEnv(process.env);
  const bin = findHeadlessChromium();
  const port = await allocateFreePort();
  const profile = mkdtempSync(join(getTempBase(), "ancilla-cdp-"));

  const isHeadlessShell = bin.endsWith("chrome-headless-shell");
  const args = [
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--no-sandbox",
    "--disable-gpu",
    "--no-proxy-server",
    "--hide-scrollbars",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    "about:blank",
  ];

  const proc = spawn(bin, args, {
    stdio: ["ignore", "ignore", "pipe"],
    env: createCleanLoopbackEnv(),
  });

  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  let targets = null;
  for (let i = 0; i < 80; i += 1) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      targets = await resp.json();
      if (Array.isArray(targets) && targets.length > 0) break;
    } catch {
      /* browser still booting */
    }
    await sleep(100);
  }
  if (!targets?.length) {
    proc.kill("SIGKILL");
    rmSync(profile, { recursive: true, force: true });
    throw new Error(`No CDP debugging target available on port ${port}: ${stderr.slice(0, 400)}`);
  }

  const target = targets.find((t) => t.type === "page") ?? targets[0];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let counter = 0;
  const waiting = new Map();
  const listeners = new Map();

  const consoleErrors = [];
  const pageExceptions = [];
  const http5xxErrors = [];
  const pendingRequests = new Map();
  const httpResponses = [];
  const responseWaiters = [];

  ws.addEventListener("message", (message) => {
    const data = JSON.parse(message.data);
    if (data.id !== undefined && waiting.has(data.id)) {
      const { resolve, reject } = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error) reject(new Error(`${data.error.message}`));
      else resolve(data.result);
    } else if (data.method) {
      for (const fn of listeners.get(data.method) ?? []) {
        fn(data.params);
      }
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++counter;
      waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const once = (method) =>
    new Promise((resolve) => {
      const fn = (params) => {
        listeners.set(method, (listeners.get(method) ?? []).filter((f) => f !== fn));
        resolve(params);
      };
      listeners.set(method, [...(listeners.get(method) ?? []), fn]);
    });

  const on = (method, fn) => {
    listeners.set(method, [...(listeners.get(method) ?? []), fn]);
  };

  on("Runtime.consoleAPICalled", (params) => {
    if (params?.type === "error") {
      const msg = (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      consoleErrors.push({ text: msg, timestamp: params.timestamp });
    }
  });

  on("Runtime.exceptionThrown", (params) => {
    const det = params?.exceptionDetails;
    const msg = det?.exception?.description ?? det?.text ?? "Uncaught page exception";
    pageExceptions.push({ text: msg });
  });

  on("Network.requestWillBeSent", (params) => {
    const reqId = params?.requestId;
    const req = params?.request;
    if (reqId && req) {
      pendingRequests.set(reqId, { method: req.method || "GET", url: req.url || "" });
    }
  });

  on("Network.responseReceived", (params) => {
    const resp = params?.response;
    if (resp) {
      const meta = params?.requestId ? pendingRequests.get(params.requestId) : null;
      if (params?.requestId) pendingRequests.delete(params.requestId);
      const entry = {
        url: resp.url,
        status: resp.status,
        statusText: resp.statusText,
        method: meta?.method || "GET",
      };
      httpResponses.push(entry);
      for (let i = responseWaiters.length - 1; i >= 0; i -= 1) {
        const w = responseWaiters[i];
        try {
          if (w.predicate(entry)) {
            responseWaiters.splice(i, 1);
            w.resolve(entry);
          }
        } catch (err) {
          responseWaiters.splice(i, 1);
          w.reject(err);
        }
      }
      if (resp.status >= 500) {
        http5xxErrors.push({ url: resp.url, status: resp.status, statusText: resp.statusText });
      }
    }
  });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
  await send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: scheme },
      { name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" },
    ],
  });

  const api = {
    send,
    on,
    sleep,
    get consoleErrors() {
      return [...consoleErrors];
    },
    get pageExceptions() {
      return [...pageExceptions];
    },
    get http5xxErrors() {
      return [...http5xxErrors];
    },
    clearErrors() {
      consoleErrors.length = 0;
      pageExceptions.length = 0;
      http5xxErrors.length = 0;
      pendingRequests.clear();
      httpResponses.length = 0;
    },
    waitForResponse(predicate, timeoutMs = 30_000, { fromIndex = httpResponses.length } = {}) {
      for (let i = fromIndex; i < httpResponses.length; i += 1) {
        if (predicate(httpResponses[i])) {
          return Promise.resolve(httpResponses[i]);
        }
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = responseWaiters.indexOf(waiter);
          if (idx >= 0) responseWaiters.splice(idx, 1);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for matching HTTP response`));
        }, timeoutMs);
        const waiter = {
          predicate,
          resolve(val) {
            clearTimeout(timer);
            resolve(val);
          },
          reject(err) {
            clearTimeout(timer);
            reject(err);
          },
        };
        responseWaiters.push(waiter);
      });
    },
    assertNoErrors(label = "UI check") {
      if (consoleErrors.length > 0 || pageExceptions.length > 0 || http5xxErrors.length > 0) {
        throw new Error(
          `${label} observed browser errors: consoleErrors=${JSON.stringify(consoleErrors)}, pageExceptions=${JSON.stringify(pageExceptions)}, http5xx=${JSON.stringify(http5xxErrors)}`,
        );
      }
    },
    async goto(url, settleMs = 600) {
      const loaded = once("Page.loadEventFired");
      await send("Page.navigate", { url });
      await Promise.race([loaded, sleep(8_000)]);
      await sleep(settleMs);
    },
    async gotoAuthed(baseUrl, token, settleMs = 1_000) {
      const cleanBase = baseUrl.replace(/\/+$/, "");
      const targetUrl = token ? `${cleanBase}/?token=${encodeURIComponent(token)}` : `${cleanBase}/`;
      await api.goto(targetUrl, settleMs);
      await api.waitForSelector("textarea, #daemon-address-input, main, #root > *", 10_000);
    },
    async eval(expression) {
      const out = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (out.exceptionDetails) {
        throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text);
      }
      return out.result?.value;
    },
    async rect(selector) {
      return api.eval(
        `(() => {
          const e = document.querySelector(${JSON.stringify(selector)});
          if (!e) return null;
          const r = e.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        })()`,
      );
    },
    async waitForSelector(selector, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = await api.eval(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        if (found) return true;
        await sleep(100);
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for selector: ${selector}`);
    },
    async waitForText(needle, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      const isRegex = needle instanceof RegExp;
      while (Date.now() < deadline) {
        const bodyText = await api.eval(`document.body ? document.body.innerText : ""`);
        if (isRegex ? needle.test(bodyText) : bodyText.includes(String(needle))) {
          return bodyText;
        }
        await sleep(150);
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for text: ${String(needle)}`);
    },
    async click(x, y) {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    },
    async clickSelector(selector) {
      await api.waitForSelector(selector, 10_000);
      const r = await api.rect(selector);
      if (!r || r.width === 0 || r.height === 0) {
        const ok = await api.eval(
          `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
        );
        if (!ok) throw new Error(`Element not clickable: ${selector}`);
        return;
      }
      await api.click(r.x + r.width / 2, r.y + r.height / 2);
    },
    async typeText(text) {
      await send("Input.insertText", { text: String(text) });
    },
    async pressKey(key) {
      const k = KEYS[key] ?? {
        code: key,
        vk: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
      };
      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key,
        code: k.code,
        windowsVirtualKeyCode: k.vk,
        ...(k.text ? { text: k.text } : {}),
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code: k.code,
        windowsVirtualKeyCode: k.vk,
      });
    },
    async shot(file, clip) {
      const out = await send("Page.captureScreenshot", {
        format: "png",
        ...(clip ? { clip: { ...clip, scale: 1 }, captureBeyondViewport: true } : {}),
      });
      writeFileSync(file, Buffer.from(out.data, "base64"));
      return file;
    },
    async close() {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
      }
      await sleep(150);
      rmSync(profile, { recursive: true, force: true });
    },
  };

  return api;
}
