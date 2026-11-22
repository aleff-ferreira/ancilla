import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { basename, dirname, join, resolve, sep } from "node:path";
import { after, describe, it } from "node:test";
import { AttachServer, ATTACH_PROTOCOL, ensureToken, EventHub, readToken, RemoteGone, RemoteSentinel, TOKEN_FILE, type DesktopEvent } from "../src/sentinel/attach.js";
import { InstanceLock, STALE_MS, type LockInfo } from "../src/sentinel/lock.js";
import type { SentinelService } from "../src/sentinel/service.js";
import { StandaloneSentinel } from "../src/sentinel/standalone.js";
import { folders, get, holderOf, PATH, quietService, send, until } from "./sentinel-attach-fixtures.js";

/**
 * The standalone Sentinel: the server the app attaches to (token, host check, events, stop), the process that takes the lock and
 * waits for it, a real child process running the compiled entry, and the check that the entry runs on node built-ins only.
 */

const { temp, clean } = folders("sentinel-standalone-");
after(clean);
interface Attach {
  dir: string;
  service: SentinelService;
  server: AttachServer;
  hub: EventHub;
  port: number;
  token: string;
  stops: number;
  close(): Promise<void>;
}

async function attachRig(): Promise<Attach> {
  const dir = temp();
  const hub = new EventHub();
  const service = quietService(null, (event) => hub.emit(event));
  const token = ensureToken(dir);
  const rig = { stops: 0 } as Attach;
  const server = new AttachServer({ service, token, hub, onStop: () => void rig.stops++ });
  const port = await server.listen();
  Object.assign(rig, { dir, service, server, hub, port, token, close: () => server.close() });
  return rig;
}

function raw(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
  return new Promise((resolveRaw, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      res.on("end", () => resolveRaw({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the attach server", () => {
  it("says it is there to anyone on this machine, and answers nothing else without the token", async () => {
    const r = await attachRig();
    try {
      const ping = await raw(r.port, "/ping", { host: `127.0.0.1:${r.port}` });
      assert.equal(ping.status, 200);
      assert.deepEqual(JSON.parse(ping.text), { kind: "ancilla-sentinel", protocol: ATTACH_PROTOCOL, pid: process.pid });
      assert.equal((await raw(r.port, PATH, { host: `127.0.0.1:${r.port}` })).status, 401);
      assert.equal((await raw(r.port, PATH, { host: `127.0.0.1:${r.port}`, authorization: "Bearer nope" })).status, 401);
      assert.equal((await raw(r.port, PATH, { host: `127.0.0.1:${r.port}`, authorization: `Bearer ${r.token}x` })).status, 401);
      assert.equal((await raw(r.port, "/events", { host: `127.0.0.1:${r.port}` })).status, 401);
      const ok = await raw(r.port, PATH, { host: `127.0.0.1:${r.port}`, authorization: `Bearer ${r.token}` });
      assert.equal(ok.status, 200);
      assert.equal((JSON.parse(ok.text) as { supported: boolean }).supported, true);
      assert.equal((await raw(r.port, "/elsewhere", { host: `127.0.0.1:${r.port}`, authorization: `Bearer ${r.token}` })).status, 404);
    } finally {
      await r.close();
    }
  });

  it("refuses a request that names any host but the loopback address and its own port (a web page cannot reach it by a name)", async () => {
    const r = await attachRig();
    try {
      for (const host of ["evil.example", `evil.example:${r.port}`, `127.0.0.1:${r.port + 1}`, "127.0.0.1", `127.0.0.1.evil.example:${r.port}`]) {
        const reply = await raw(r.port, "/ping", { host });
        assert.equal(reply.status, 403, `Host: ${host}`);
      }
      assert.equal((await raw(r.port, "/ping", { host: `localhost:${r.port}` })).status, 200);
      // No Host header at all (an HTTP/1.0 request) is refused too: it takes a socket, because an HTTP client always sends one.
      const answer = await new Promise<string>((resolveSocket, reject) => {
        const socket = connect({ host: "127.0.0.1", port: r.port }, () => socket.write("GET /ping HTTP/1.0\r\n\r\n"));
        let text = "";
        socket.on("data", (chunk: Buffer) => (text += chunk.toString("latin1")));
        socket.on("end", () => resolveSocket(text));
        socket.on("error", reject);
      });
      assert.match(answer, /^HTTP\/1\.1 403/);
    } finally {
      await r.close();
    }
  });

  it("passes the Sentinel's requests through, with their statuses and bodies, and refuses a bad one", async () => {
    const r = await attachRig();
    const remote = await RemoteSentinel.connect({ dir: r.dir, holder: holderOf(r.port), emit: () => undefined, log: () => undefined });
    assert.ok(remote);
    try {
      const patched = await remote.request(send("PATCH", `${PATH}/settings`, { act: true }));
      assert.equal(patched.status, 200);
      assert.equal(r.service.settings().act, true, "the setting reached the Sentinel on the other side");
      const bad = await remote.request(send("PATCH", `${PATH}/settings`, { nonsense: true }));
      assert.equal(bad.status, 400);
      assert.equal((bad.body as { kind: string }).kind, "invalid");
      const status = await remote.request(get());
      assert.equal((status.body as { settings: { act: boolean } }).settings.act, true);
      assert.equal((await remote.request({ method: "GET", path: `${PATH}/findings`, query: new URLSearchParams("limit=3&open=1"), body: async () => ({}) })).status, 200);
    } finally {
      remote.close();
      await r.close();
    }
  });

  it("relays what changed to the app, and stops when the app says so", async () => {
    const r = await attachRig();
    const seen: DesktopEvent[] = [];
    const remote = await RemoteSentinel.connect({ dir: r.dir, holder: holderOf(r.port), emit: (event) => void seen.push(event), log: () => undefined });
    assert.ok(remote);
    try {
      // The stream is open once the first change has a listener.
      await until("the event stream", () => {
        r.service.setSettings({ dryRun: !r.service.settings().dryRun });
        return seen.some((event) => event.reason === "settings");
      });
      r.hub.emit({ type: "desktop", reason: "finding", id: "f1" });
      await until("a finding event", () => seen.some((event) => event.id === "f1"));
      assert.equal(r.stops, 0);
      await remote.stop();
      await until("the stop request", () => r.stops === 1);
    } finally {
      remote.close();
      await r.close();
    }
  });

  it("is not attached to when the token is missing, the process is not the one the lock names, or nobody listens", async () => {
    const r = await attachRig();
    const opts = (holder: LockInfo, dir = r.dir) => ({ dir, holder, emit: () => undefined, log: () => undefined });
    try {
      assert.equal(await RemoteSentinel.connect(opts({ ...holderOf(r.port), mode: "server" })), null, "a server is not a standalone Sentinel");
      assert.equal(await RemoteSentinel.connect(opts({ ...holderOf(r.port), port: null as unknown as number })), null);
      assert.equal(await RemoteSentinel.connect(opts(holderOf(r.port, process.pid + 1))), null, "another process answered on that port");
      assert.equal(await RemoteSentinel.connect(opts(holderOf(r.port), temp())), null, "no token in that folder");
    } finally {
      await r.close();
    }
    assert.equal(await RemoteSentinel.connect(opts(holderOf(r.port))), null, "closed");
  });

  it("says the Sentinel is gone when a request cannot be delivered", async () => {
    const r = await attachRig();
    const remote = await RemoteSentinel.connect({ dir: r.dir, holder: holderOf(r.port), emit: () => undefined, log: () => undefined });
    assert.ok(remote);
    await r.close();
    await assert.rejects(() => remote.request(get()), RemoteGone);
    remote.close();
  });

  it("keeps its token in a file of the Sentinel's folder, a new one only when there is none", () => {
    const dir = temp();
    assert.equal(readToken(dir), null);
    const token = ensureToken(dir);
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(ensureToken(dir), token);
    assert.equal(readFileSync(join(dir, TOKEN_FILE), "utf8"), token);
  });
});

// -------------------------------------------------------------------------------------------------------------- the process

/** Runs `body`, and stops the standalone Sentinel whatever happens: a test that fails must not leave a timer or a server that keeps the run alive. */
async function whileRunning(standalone: StandaloneSentinel, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } finally {
    await standalone.stop();
  }
}

describe("the standalone Sentinel", () => {
  it("takes the lock, says where it listens, and lets go when it stops", async () => {
    const dir = temp();
    const standalone = new StandaloneSentinel({ dir, makeService: (emit) => quietService(dir, emit), standbyMs: 20 });
    await whileRunning(standalone, async () => {
      await standalone.start();
      assert.equal(standalone.state(), "running");
      const holder = new InstanceLock({ dir, mode: "server" }).holder();
      assert.equal(holder?.mode, "standalone");
      assert.ok((holder?.port ?? 0) > 0);
      const remote = await RemoteSentinel.connect({ dir, holder: holder as LockInfo, emit: () => undefined, log: () => undefined });
      assert.ok(remote, "the app can attach to what the lock describes");
      remote.close();
      await standalone.stop();
      assert.equal(standalone.state(), "stopped");
      assert.equal(new InstanceLock({ dir, mode: "server" }).holder(), null);
    });
  });

  it("waits while the app's own Sentinel runs, and takes over the moment the app lets go", async () => {
    const dir = temp();
    const app = new InstanceLock({ dir, mode: "server" });
    assert.equal(app.tryAcquire().ok, true);
    const standalone = new StandaloneSentinel({ dir, makeService: (emit) => quietService(dir, emit), standbyMs: 15 });
    await whileRunning(standalone, async () => {
      await standalone.start();
      assert.equal(standalone.state(), "standby");
      await new Promise((resolveWait) => setTimeout(resolveWait, 80));
      assert.equal(standalone.state(), "standby", "it does not take what is held");
      app.release();
      await until("the take-over", () => standalone.state() === "running");
      assert.equal(new InstanceLock({ dir, mode: "server" }).holder()?.mode, "standalone");
    });
  });

  it("stops acting at once when another process takes the lock over, and waits to have it back", async () => {
    const dir = temp();
    const clock = { t: Date.UTC(2026, 10, 21, 12) };
    const lock = new InstanceLock({ dir, mode: "standalone", pid: 111, now: () => clock.t, alive: () => true });
    const closed: number[] = [];
    const standalone = new StandaloneSentinel({
      dir,
      lock,
      beatMs: 10,
      standbyMs: 15,
      makeService: (emit) => {
        const service = quietService(dir, emit);
        const close = service.close.bind(service);
        service.close = () => {
          closed.push(1);
          close();
        };
        return service;
      },
    });
    await whileRunning(standalone, async () => {
      await standalone.start();
      assert.equal(standalone.state(), "running");
      // The machine slept for longer than the lock allows, and another process found the lock stale.
      clock.t += STALE_MS + 1;
      const thief = new InstanceLock({ dir, mode: "server", pid: 222, now: () => clock.t, alive: () => true });
      assert.equal(thief.tryAcquire().ok, true);
      await until("the Sentinel to stop", () => standalone.state() === "standby" && closed.length === 1);
      thief.release();
      await until("the Sentinel to start again", () => standalone.state() === "running");
    });
  });

  it("does not start twice, and a start that cannot finish is cleaned up and tried again", async () => {
    const dir = temp();
    let attempts = 0;
    const standalone = new StandaloneSentinel({
      dir,
      standbyMs: 15,
      makeService: (emit) => {
        if (++attempts === 1) throw new Error("the history cannot be opened");
        return quietService(dir, emit);
      },
    });
    await whileRunning(standalone, async () => {
      await standalone.start();
      assert.equal(standalone.state(), "standby", "the first attempt failed");
      assert.equal(new InstanceLock({ dir, mode: "server" }).holder(), null, "and left no lock behind");
      await until("the second attempt", () => standalone.state() === "running");
      await standalone.start();
      assert.equal(attempts, 2);
    });
  });
});
describe("the standalone entry as a process of its own", () => {
  it("takes the lock, serves the app on the loopback address, and exits cleanly when asked", async () => {
    const dir = temp();
    const entry = join(__dirname, "..", "src", "sentinel", "main.js");
    const child = spawn(process.execPath, [entry, "--dir", dir], { stdio: "ignore" });
    const exited = new Promise<number | null>((resolveExit) => child.on("exit", (code) => resolveExit(code)));
    try {
      let holder: LockInfo | null = null;
      await until("the process to hold the lock", () => {
        holder = new InstanceLock({ dir, mode: "server" }).holder();
        return holder !== null && holder.port !== null;
      }, 20_000);
      assert.equal((holder as unknown as LockInfo).mode, "standalone");
      assert.equal((holder as unknown as LockInfo).pid, child.pid);
      const remote = await RemoteSentinel.connect({ dir, holder: holder as unknown as LockInfo, emit: () => undefined, log: () => undefined });
      assert.ok(remote, "the app can attach to it");
      const status = await remote.request(get());
      assert.equal(status.status, 200);
      assert.equal((status.body as { settings: { watch: boolean } }).settings.watch, false, "nothing is watched until the person says so");
      await remote.stop();
      remote.close();
      // A process that ignores the request must fail this test, not hang it.
      assert.equal(await Promise.race([exited, new Promise<string>((resolveWait) => setTimeout(() => resolveWait("it did not exit"), 15_000).unref())]), 0);
      assert.equal(new InstanceLock({ dir, mode: "server" }).holder(), null, "the lock is let go");
      assert.ok(existsSync(join(dir, "standalone.log")));
    } finally {
      child.kill();
    }
  });

  it("ends by itself, cleanly, when the process that started it is gone", async () => {
    const dir = temp();
    const entry = join(__dirname, "..", "src", "sentinel", "main.js");
    // Stands in for the launch script: a process that lives until the test ends it.
    const launcher = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 120000)"], { stdio: "ignore" });
    const child = spawn(process.execPath, [entry, "--dir", dir, "--parent-pid", String(launcher.pid)], { stdio: "ignore" });
    const exited = new Promise<number | null>((resolveExit) => child.on("exit", (code) => resolveExit(code)));
    try {
      await until("the process to hold the lock", () => new InstanceLock({ dir, mode: "server" }).holder()?.pid === child.pid, 20_000);
      await new Promise((resolveWait) => setTimeout(resolveWait, 2_600));
      assert.equal(child.exitCode, null, "it goes on while the process that started it is there");
      launcher.kill();
      // A Sentinel that does not notice must fail this test, not hang it.
      assert.equal(await Promise.race([exited, new Promise<string>((resolveWait) => setTimeout(() => resolveWait("it did not exit"), 15_000).unref())]), 0);
      assert.equal(new InstanceLock({ dir, mode: "server" }).holder(), null, "and lets the lock go");
    } finally {
      launcher.kill();
      child.kill();
    }
  });

  it("refuses to start without a folder", async () => {
    const child = spawn(process.execPath, [join(__dirname, "..", "src", "sentinel", "main.js")], { stdio: "ignore" });
    assert.equal(await new Promise<number | null>((resolveExit) => child.on("exit", (code) => resolveExit(code))), 2);
  });
});

// ------------------------------------------------------------------------------------------------------------ node built-ins only

/** What `require()` loads when the compiled entry runs: every module reachable from it, found by reading the compiled files. */
function requiredBy(entry: string): { builtins: Set<string>; bare: Set<string>; files: Set<string> } {
  const files = new Set<string>();
  const builtins = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(/\brequire\("([^"]+)"\)/g)) {
      const specifier = match[1] as string;
      if (specifier.startsWith("node:")) builtins.add(specifier);
      else if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
      else bare.add(specifier);
    }
  };
  visit(entry);
  return { builtins, bare, files };
}

describe("the standalone entry's imports", () => {
  it("are node's built-in modules and the Sentinel's own files, so one bundled file is all the process needs", () => {
    const src = join(__dirname, "..", "src");
    const { builtins, bare, files } = requiredBy(join(src, "sentinel", "main.js"));
    assert.deepEqual([...bare], [], "no package from node_modules");
    const allowed = new Set([join(src, "canonical.js"), join(src, "errors.js")]);
    const outside = [...files].filter((file) => !file.startsWith(join(src, "sentinel") + sep) && !allowed.has(file));
    assert.deepEqual(
      outside.map((file) => basename(file)),
      [],
      "nothing of the assistant, the connectors or the server itself",
    );
    assert.ok(builtins.has("node:sqlite") && builtins.has("node:http") && builtins.has("node:crypto"));
    assert.ok(files.size > 10, "the whole Sentinel is in the walk");
  });
});
