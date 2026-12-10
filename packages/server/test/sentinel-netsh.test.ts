import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { assess, needsReach, parseProbe, PowerShellProbe, PROBE_SCRIPT, type HealthInput, type ProbeResult } from "../src/sentinel/health.js";
import { connectArgv, defaultExec, disconnectArgv, NetshRunner, NO_ADMIN_HELPER, refusalFor, Refused, validProfile, type Exec } from "../src/sentinel/netsh.js";
import type { ReachResult } from "../src/sentinel/reach.js";
import type { SignalEvent } from "../src/sentinel/types.js";
import type { WifiView } from "../src/sentinel/wifi.js";
import { HOME, reading } from "./sentinel-order-fixtures.js";

/** The only commands the Sentinel may run, and the health check that decides whether it may run them at all. */

const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe("a profile name that may be passed to netsh", () => {
  it("accepts ordinary names, including ones with spaces, accents and punctuation a shell would treat as special", () => {
    for (const name of ["HomeNet", "Home Net 5G", "Café da Maria", "net;name", "a&b", "100%", "it's", "$(x)", "Ünïcode ネット", "x".repeat(64)]) assert.equal(validProfile(name), true, name);
  });

  it("refuses a quote, a backslash, a control character, outer spaces, a bad length, a lone surrogate and what is not text", () => {
    const refused: unknown[] = ['Home"Net', "Home\\", "Home\nNet", "Home\rNet", "Home\tNet", "Home\u0000Net", "Home\u007fNet", "Home\u0085Net", "Home Net", "Home Net", " Home", "Home ", "", "x".repeat(65), "Home\ud800Net", 5, null, undefined, ["Home"], { name: "Home" }];
    for (const name of refused) assert.equal(validProfile(name), false, JSON.stringify(name));
  });
});

describe("the command runner", () => {
  const profiles = [HOME, "Phone Net"];

  it("allows exactly two shapes: connect to a named profile, and disconnect", () => {
    assert.equal(refusalFor(connectArgv(HOME), profiles), null);
    assert.equal(refusalFor(connectArgv("Phone Net"), profiles), null);
    assert.equal(refusalFor(disconnectArgv(), profiles), null);
    assert.deepEqual(connectArgv("Phone Net"), ["wlan", "connect", "name=Phone Net"]);
    assert.deepEqual(disconnectArgv(), ["wlan", "disconnect"]);
  });

  it("refuses everything else: deleting a profile, resetting the network, changing a setting, stopping a service, extra or missing arguments", () => {
    const refused: unknown[][] = [
      [],
      ["wlan"],
      ["wlan", "connect"],
      ["wlan", "connect", "name=HomeNet", "interface=Wi-Fi"],
      ["wlan", "connect", "ssid=HomeNet"],
      ["wlan", "connect", "HomeNet"],
      ["wlan", "disconnect", "interface=Wi-Fi"],
      ["wlan", "delete", "profile", "name=HomeNet"],
      ["wlan", "delete", "profile", "name=*"],
      ["wlan", "set", "profileparameter", "name=HomeNet", "connectionmode=manual"],
      ["wlan", "set", "autoconfig", "enabled=no", "interface=Wi-Fi"],
      ["wlan", "export", "profile", "name=HomeNet", "key=clear"],
      ["wlan", "add", "profile", "filename=x.xml"],
      ["interface", "set", "interface", "name=Wi-Fi", "admin=disabled"],
      ["winsock", "reset"],
      ["int", "ip", "reset"],
      ["advfirewall", "set", "allprofiles", "state", "off"],
      ["wlan", "connect", "name=Cafe"],
      ["wlan", "connect", "name=*"],
      ["wlan", "connect", "name="],
      ["wlan", "connect", 'name=HomeNet"; netsh wlan delete profile name=*'],
      ["wlan", "connect", "name=HomeNet\nwlan delete profile name=*"],
      ["wlan", "connect", "name=HomeNet & calc"],
      ["Wlan", "connect", "name=HomeNet"],
      ["wlan", "connect", 5],
    ];
    for (const argv of refused) assert.notEqual(refusalFor(argv, profiles), null, JSON.stringify(argv));
  });

  it("refuses a profile that is not safe to pass even when the caller lists it as allowed", () => {
    for (const bad of ['Home"Net', "Home\nNet", "Home\\", "Home\u0000"]) assert.notEqual(refusalFor(["wlan", "connect", `name=${bad}`], [bad]), null, JSON.stringify(bad));
  });

  it("starts netsh.exe by its full path with the arguments as a list, and nothing for a command that is refused", async () => {
    const seen: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
    const exec: Exec = (file, args, timeoutMs) => {
      seen.push({ file, args, timeoutMs });
      return Promise.resolve({ code: 0, stdout: "ok", stderr: "", timedOut: false });
    };
    const runner = new NetshRunner({ profiles: () => profiles, exec, platform: "win32" });
    const result = await runner.run(connectArgv("Phone Net"));
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "ok");
    assert.equal(seen.length, 1);
    assert.match((seen[0] as { file: string }).file, /System32[\\/]netsh\.exe$/);
    assert.deepEqual(seen[0]?.args, ["wlan", "connect", "name=Phone Net"], "one argument per item, the profile in one piece");
    assert.ok((seen[0]?.timeoutMs ?? 0) > 0);
    await runner.run(disconnectArgv());
    assert.equal(seen.length, 2);
    for (const argv of [["wlan", "delete", "profile", "name=HomeNet"], ["interface", "set", "interface", "name=Wi-Fi", "admin=disabled"], connectArgv("Cafe")]) {
      await assert.rejects(() => runner.run(argv), Refused);
    }
    assert.equal(seen.length, 2, "a refused command starts nothing");
  });

  it("acts on Windows only, and only on the profiles it is given right now", async () => {
    const exec: Exec = () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false });
    await assert.rejects(() => new NetshRunner({ profiles: () => profiles, exec, platform: "linux" }).run(disconnectArgv()), Refused);
    let allowed: string[] = [HOME];
    const runner = new NetshRunner({ profiles: () => allowed, exec, platform: "win32" });
    await runner.run(connectArgv(HOME));
    allowed = [];
    await assert.rejects(() => runner.run(connectArgv(HOME)), Refused, "with no approved order nothing may connect");
  });

  it("passes what looks like shell syntax to the program as plain text: there is no shell", async () => {
    const text = 'x; echo injected && true | cat "$(id)" %PATH%';
    const result = await defaultExec(process.execPath, ["-e", "process.stdout.write(process.argv[1])", text], 20_000);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, text);
  });

  it("has no administrator rung in it: the helper says it is unavailable and does nothing", async () => {
    assert.equal(NO_ADMIN_HELPER.available(), false);
    assert.deepEqual(await NO_ADMIN_HELPER.restartAdapter(), { ok: false, detail: "unavailable: needs the admin helper" });
    assert.deepEqual(await NO_ADMIN_HELPER.restartWlanService(), { ok: false, detail: "unavailable: needs the admin helper" });
  });
});

describe("the health check", () => {
  const T = 1_000_000;
  const view = (state: WifiView["state"], since: number | null = T - 10 * 60_000, signal: SignalEvent | null = null): WifiView => ({ state, profile: HOME, ssid: HOME, since, signal });
  const input = (probe: ProbeResult | null, wifi: WifiView, now = T, reach: ReachResult = "untried"): HealthInput => ({ probe, reach, view: wifi, now, stuckMs: 20_000 });
  const probe = (fields: Partial<ProbeResult> = {}): ProbeResult => ({ wireless: 1, up: true, gateway: "answers", internet: "internet", ...fields });

  it("passes a link that is associated and that Windows says reaches the internet, whatever the gateway does with a ping", () => {
    assert.deepEqual(assess(input(probe(), view("connected"))), { kind: "healthy" });
    assert.deepEqual(assess(input(probe({ gateway: "silent" }), view("connected"))), { kind: "healthy" }, "a gateway that refuses pings is not a broken link");
    assert.deepEqual(assess(input(probe({ gateway: "none" }), view("connected"))), { kind: "healthy" });
    assert.deepEqual(assess(input(probe({ internet: "unknown" }), view("connected"))), { kind: "healthy" }, "when Windows cannot say, a gateway that answers is enough");
  });

  it("calls a link upstream only when Windows says the internet is out AND every plain TCP connection failed", () => {
    for (const internet of ["none", "local"] as const) {
      assert.deepEqual(assess(input(probe({ internet }), view("connected"), T, "failed")), { kind: "upstream", internet });
      // Windows can say "local network only" on a network that blocks its own probe: one connection that succeeds, or no proof at all, leaves the link alone.
      assert.deepEqual(assess(input(probe({ internet }), view("connected"), T, "connected")), { kind: "healthy" });
      assert.deepEqual(assess(input(probe({ internet }), view("connected"), T, "untried")), { kind: "healthy" });
    }
    // When Windows says the internet works, or cannot say, no TCP result makes the link anything but healthy.
    assert.deepEqual(assess(input(probe(), view("connected"), T, "failed")), { kind: "healthy" });
    assert.deepEqual(assess(input(probe({ internet: "unknown" }), view("connected"), T, "failed")), { kind: "healthy" });
  });

  it("asks for the TCP proof only when the adapter is up, its gateway answers and Windows says the internet is out", () => {
    assert.equal(needsReach(probe({ internet: "none" })), true);
    assert.equal(needsReach(probe({ internet: "local" })), true);
    for (const no of [null, probe(), probe({ internet: "unknown" }), probe({ internet: "none", up: false }), probe({ internet: "none", gateway: "silent" }), probe({ internet: "none", gateway: "none" }), probe({ internet: "none", wireless: 2 })]) {
      assert.equal(needsReach(no), false, JSON.stringify(no));
    }
  });

  it("calls an adapter that is not associated down, and says whether an attempt is stuck", () => {
    assert.deepEqual(assess(input(probe({ up: false, gateway: "none", internet: "none" }), view("disconnected"))), { kind: "down", cause: "disconnected", bounce: false });
    assert.deepEqual(assess(input(probe({ up: false, gateway: "none", internet: "none" }), view("connecting", T - 5000))), { kind: "settling", why: "a connection attempt is in progress" });
    assert.deepEqual(assess(input(probe({ up: false, gateway: "none", internet: "none" }), view("connecting", T - 20_000))), { kind: "down", cause: "stuck", bounce: true });
  });

  it("calls an associated link that has no working gateway and no internet down, once it has had the time to come up", () => {
    const quiet = probe({ gateway: "silent", internet: "none" });
    assert.deepEqual(assess(input(quiet, view("connected", T - 5000))), { kind: "settling", why: "the link has only just come up" });
    assert.deepEqual(assess(input(quiet, view("connected"))), { kind: "down", cause: "gateway-silent", bounce: true });
    assert.deepEqual(assess(input(probe({ gateway: "none", internet: "none" }, ), view("connected"))), { kind: "down", cause: "no-gateway", bounce: true });
    assert.deepEqual(assess(input(quiet, view("connecting"))), { kind: "settling", why: "the connection is still being set up" });
  });

  it("does not guess between several Wi-Fi adapters, and does nothing when it finds none", () => {
    assert.deepEqual(assess(input(probe({ wireless: 2, up: false }), view("disconnected"))), { kind: "ambiguous", adapters: 2 });
    assert.deepEqual(assess(input(probe({ wireless: 0, up: false }), view("disconnected"))), { kind: "ambiguous", adapters: 0 });
  });

  it("goes by the log and the adapter readings when no probe could be taken", () => {
    assert.deepEqual(assess(input(null, view("connected"))), { kind: "healthy" });
    assert.deepEqual(assess(input(null, view("disconnected"))), { kind: "down", cause: "disconnected", bounce: false });
    assert.deepEqual(assess(input(null, view("connected", T - 60_000, reading(T - 1000, false)))), { kind: "down", cause: "disconnected", bounce: false }, "a newer reading outranks the state");
    assert.deepEqual(assess(input(null, view("connected", T - 60_000, reading(T - 1000, true)))), { kind: "healthy" });
    assert.deepEqual(assess(input(null, view("unknown", null))), { kind: "settling", why: "nothing has been read yet" });
  });
});

describe("the probe", () => {
  const line = (fields: Record<string, unknown> = {}): string => JSON.stringify({ t: "probe", wireless: 1, up: true, gateway: "answers", internet: "internet", ...fields });

  it("reads its one JSON line field by field, and nothing else", () => {
    assert.deepEqual(parseProbe(`noise\r\n${line()}\r\n`), { wireless: 1, up: true, gateway: "answers", internet: "internet" });
    assert.deepEqual(parseProbe(line({ gateway: "silent", internet: "local", up: false })), { wireless: 1, up: false, gateway: "silent", internet: "local" });
    for (const bad of [line({ t: "other" }), line({ wireless: "1" }), line({ wireless: -1 }), line({ wireless: 1.5 }), line({ wireless: 99 }), line({ up: "yes" }), line({ gateway: "maybe" }), line({ internet: "yes" }), "{not json", "", "[]", `{"t":"probe"`, line({ junk: "x".repeat(2000) })]) {
      assert.equal(parseProbe(bad), null, bad.slice(0, 60));
    }
  });

  it("runs a read-only script of plain ASCII with a fixed command line, and is null when it cannot read the machine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-probe-"));
    folders.push(dir);
    const seen: Array<{ file: string; args: string[] }> = [];
    let reply: { code: number | null; stdout: string; stderr: string; timedOut: boolean } = { code: 0, stdout: line(), stderr: "", timedOut: false };
    const exec: Exec = (file, args) => {
      seen.push({ file, args });
      return Promise.resolve(reply);
    };
    const probe = new PowerShellProbe({ dir, exec, platform: "win32" });
    assert.deepEqual(await probe.check(), { wireless: 1, up: true, gateway: "answers", internet: "internet" });
    assert.deepEqual(seen[0]?.args, ["-NoProfile", "-NonInteractive", "-NoLogo", "-ExecutionPolicy", "RemoteSigned", "-File", join(dir, "probe.ps1")]);
    assert.equal(readFileSync(join(dir, "probe.ps1"), "utf8"), PROBE_SCRIPT);
    reply = { ...reply, timedOut: true };
    assert.equal(await probe.check(), null);
    reply = { code: 1, stdout: "Cannot find path", stderr: "", timedOut: false };
    assert.equal(await probe.check(), null);
    assert.equal(await new PowerShellProbe({ dir, exec: () => Promise.reject(new Error("no powershell")), platform: "win32" }).check(), null);
    assert.equal(await new PowerShellProbe({ dir, exec, platform: "linux" }).check(), null);
    for (const char of PROBE_SCRIPT) assert.ok(char.charCodeAt(0) < 128, "the script is ASCII, so no console code page can change it");
    assert.doesNotMatch(PROBE_SCRIPT, /\b(Set|Restart|Disable|Enable|Remove|Stop|Start|Invoke|Add|Clear|Reset|Rename|New)-(?!Object)[A-Za-z]+/, "it only reads");
    assert.doesNotMatch(PROBE_SCRIPT, /netsh|Add-Type|iex\b/i);
    // Measured live: a PC that reinstalled its Wi-Fi driver lists two "Not Present" copies of the one card, and counting them made the order refuse to act.
    assert.match(PROBE_SCRIPT, /Get-NetAdapter -Physical/);
    assert.match(PROBE_SCRIPT, /Status -ne 'Not Present'/);
  });
});
