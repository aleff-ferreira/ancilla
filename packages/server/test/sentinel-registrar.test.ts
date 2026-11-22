import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { allowed, launchScript, RUN_VALUE, standaloneSupport, taskXml, TASK_NAME, WindowsRegistrar, type Exec, type ExecResult } from "../src/sentinel/registrar.js";
import { folders } from "./sentinel-attach-fixtures.js";

/**
 * The start at sign-in. Nothing here registers anything: the commands go to a double that records them and answers as told, and
 * the files are written to a temporary folder. What Windows itself says to the task file is not tested here.
 */

const { temp, clean } = folders("sentinel-registrar-");
after(clean);

const NODE = "C:\\Users\\Aleff\\AppData\\Local\\Ancilla\\node.exe";
const BUNDLE = "C:\\Users\\Aleff\\AppData\\Local\\Ancilla\\resources\\sentinel.cjs";
const SYSTEM = "C:\\Windows";

interface Call {
  file: string;
  args: string[];
}

function rig(answers: Record<string, ExecResult | number> = {}, platform: NodeJS.Platform = "win32") {
  const dir = temp();
  const calls: Call[] = [];
  const launched: Call[] = [];
  const exec: Exec = (file, args) => {
    calls.push({ file, args });
    // Every command the registrar runs must be one it is allowed to run, whatever the double answers.
    assert.equal(allowed(file, args), true, `not allowed: ${file} ${args.join(" ")}`);
    const key = `${file.replace(/^.*[\\/]/, "")} ${args[0]}`;
    const answer = answers[key];
    if (answer === undefined) return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    return Promise.resolve(typeof answer === "number" ? { code: answer, stdout: "", stderr: answer === 0 ? "" : "ERROR: Access is denied." } : answer);
  };
  const registrar = new WindowsRegistrar({ paths: { node: NODE, bundle: BUNDLE, dir }, exec, platform, systemRoot: SYSTEM, account: "ALEFF-PC\\Aleff", launch: (file, args) => void launched.push({ file, args }) });
  const names = (): string[] => calls.map((call) => `${call.file.replace(/^.*[\\/]/, "")} ${call.args[0]}`);
  return { dir, calls, launched, registrar, names };
}

describe("the task that starts the Sentinel at sign-in", () => {
  const xml = taskXml({ user: "PC\\O'Brien & <Sons>", powershell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", launch: "C:\\Users\\A & B\\launch.ps1" });

  it("starts at this person's sign-in, with their own rights, no time limit, and is restarted if it fails", () => {
    assert.match(xml, /<LogonTrigger>[\s\S]*<UserId>PC\\O&apos;Brien &amp; &lt;Sons&gt;<\/UserId>[\s\S]*<\/LogonTrigger>/);
    assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
    assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
    assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
    assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
    assert.match(xml, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>\s*<Count>999<\/Count>/);
    assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
    assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
    assert.match(xml, /<Interval>PT5M<\/Interval>\s*<StopAtDurationEnd>false<\/StopAtDurationEnd>/, "started again every five minutes if it is not running");
    assert.ok(!/HighestAvailable|S4U|<Password>/.test(xml), "never elevated, never a stored password");
  });

  it("runs the launch script through PowerShell with no window, and escapes what it was given", () => {
    assert.match(xml, /<Command>C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe<\/Command>/);
    assert.match(xml, /<Arguments>-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File &quot;C:\\Users\\A &amp; B\\launch\.ps1&quot;<\/Arguments>/);
    assert.ok(!xml.includes("O'Brien") && !xml.includes("<Sons>"));
  });

  it("is a launch script that cannot be broken out of by a path", () => {
    const script = launchScript({ node: "C:\\O'Brien\\node.exe", bundle: "C:\\x\\sentinel.cjs'; calc; '", dir: "C:\\d" });
    assert.match(script, /\$node = 'C:\\O''Brien\\node\.exe'/);
    assert.match(script, /\$bundle = 'C:\\x\\sentinel\.cjs''; calc; '''/);
    assert.match(script, /-WindowStyle Hidden -PassThru -Wait/);
    assert.match(script, /'--parent-pid', \[string\]\$PID\)/, "the Sentinel is told which process started it, so that it ends with it");
    assert.match(script, /exit \$p\.ExitCode/);
    assert.match(script, /exit 0 \}/, "an install that is gone is not an error to restart");
    assert.ok(script.includes("\r\n"));
  });
});

describe("registering and removing the start at sign-in", () => {
  it("writes its files and asks Windows for exactly one task, and keeps a record of what it registered", async () => {
    const r = rig();
    const made = await r.registrar.install();
    assert.deepEqual(made, { via: "task", note: null });
    assert.deepEqual(r.calls, [{ file: join(SYSTEM, "System32", "schtasks.exe"), args: ["/Create", "/TN", TASK_NAME, "/XML", join(r.dir, "task.xml"), "/F"] }]);
    const launch = readFileSync(join(r.dir, "launch.ps1"));
    assert.deepEqual([...launch.subarray(0, 3)], [0xef, 0xbb, 0xbf], "a byte order mark, so that an accent in a user name survives");
    assert.ok(launch.toString("utf8").includes(`$node = '${NODE}'`));
    const task = readFileSync(join(r.dir, "task.xml"));
    assert.deepEqual([...task.subarray(0, 2)], [0xff, 0xfe], "UTF-16 with its mark, as Task Scheduler reads it most reliably");
    assert.ok(task.toString("utf16le").includes("ALEFF-PC\\Aleff"));
    assert.deepEqual(JSON.parse(readFileSync(join(r.dir, "registration.json"), "utf8")), { via: "task", node: NODE, bundle: BUNDLE, dir: r.dir, at: JSON.parse(readFileSync(join(r.dir, "registration.json"), "utf8")).at });
  });

  it("uses the person's own Run key when Windows will not let this account make a task, and says so", async () => {
    const r = rig({ "schtasks.exe /Create": 1 });
    const made = await r.registrar.install();
    assert.equal(made.via, "run-key");
    assert.match(made.note ?? "", /Run key/);
    assert.deepEqual(r.names(), ["schtasks.exe /Create", "reg.exe add"]);
    const add = r.calls[1]?.args ?? [];
    assert.deepEqual(add.slice(0, 7), ["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", RUN_VALUE, "/t", "REG_SZ", "/d"]);
    assert.ok(add[7]?.startsWith(`"${join(SYSTEM, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")}" -NoProfile`), "the command is the same launch script");
    assert.ok(add[7]?.endsWith(`launch.ps1"`));
    assert.equal(add[8], "/f");
  });

  it("refuses, with the reason, when neither way works, and leaves no file behind", async () => {
    const r = rig({ "schtasks.exe /Create": { code: 1, stdout: "", stderr: "ERROR: Access is denied.\r\n" }, "reg.exe add": 1 });
    await assert.rejects(() => r.registrar.install(), /Windows would not register the Sentinel to start at sign-in: ERROR: Access is denied\./);
    assert.deepEqual(readdirSync(r.dir), []);
  });

  it("refuses a path it could not quote safely, and off Windows", async () => {
    const bad = new WindowsRegistrar({ paths: { node: 'C:\\a"b\\node.exe', bundle: BUNDLE, dir: temp() }, exec: () => Promise.reject(new Error("must not run")), platform: "win32" });
    await assert.rejects(() => bad.install(), /not a path/);
    const relative = new WindowsRegistrar({ paths: { node: "node.exe", bundle: BUNDLE, dir: temp() }, exec: () => Promise.reject(new Error("must not run")), platform: "win32" });
    await assert.rejects(() => relative.install(), /not a path/);
    const linux = rig({}, "linux");
    await assert.rejects(() => linux.registrar.install(), /Windows only/);
    assert.deepEqual(linux.calls, []);
    assert.deepEqual(await linux.registrar.status(), { registered: false, via: null, stale: false });
  });

  it("reports what is registered: a task, or the Run key, or nothing, and whether it is for this install", async () => {
    const none = rig({ "schtasks.exe /Query": 1, "reg.exe query": 1 });
    assert.deepEqual(await none.registrar.status(), { registered: false, via: null, stale: false });
    const task = rig();
    await task.registrar.install();
    assert.deepEqual(await task.registrar.status(), { registered: true, via: "task", stale: false });
    const key = rig({ "schtasks.exe /Create": 1, "schtasks.exe /Query": 1 });
    await key.registrar.install();
    assert.deepEqual(await key.registrar.status(), { registered: true, via: "run-key", stale: false });
    // The same registration, looked at by an install that lives somewhere else.
    const moved = new WindowsRegistrar({ paths: { node: NODE, bundle: "D:\\Apps\\Ancilla\\resources\\sentinel.cjs", dir: task.dir }, exec: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }), platform: "win32" });
    assert.deepEqual(await moved.status(), { registered: true, via: "task", stale: true });
    const unknown = rig();
    assert.equal((await unknown.registrar.status()).stale, true, "registered, but with nothing on record");
  });

  it("starts the Sentinel now through the task, or directly when it was registered in the Run key", async () => {
    const task = rig();
    await task.registrar.install();
    await task.registrar.start();
    assert.deepEqual(task.names().slice(-1), ["schtasks.exe /Run"]);
    assert.equal(task.launched.length, 0);
    const key = rig({ "schtasks.exe /Create": 1, "schtasks.exe /Query": 1 });
    await key.registrar.install();
    await key.registrar.start();
    assert.equal(key.launched.length, 1);
    assert.equal(key.launched[0]?.file, join(SYSTEM, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    assert.deepEqual(key.launched[0]?.args.slice(0, 7), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File"]);
    const nothing = rig({ "schtasks.exe /Query": 1, "reg.exe query": 1 });
    await assert.rejects(() => nothing.registrar.start(), /not registered/);
    const refused = rig({ "schtasks.exe /Run": { code: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." } });
    await refused.registrar.install();
    await assert.rejects(() => refused.registrar.start(), /would not start the Sentinel's task: ERROR: The system cannot find the file specified\./);
  });

  it("removes everything, each step whatever the one before said, and every file it made", async () => {
    const r = rig({ "schtasks.exe /End": 1, "schtasks.exe /Delete": 1, "reg.exe delete": 1 });
    await r.registrar.install();
    await r.registrar.remove();
    assert.deepEqual(r.names().slice(1), ["schtasks.exe /End", "schtasks.exe /Delete", "reg.exe delete"]);
    assert.deepEqual(readdirSync(r.dir), []);
    assert.equal(existsSync(join(r.dir, "task.xml")), false);
    // Removing what is not there is not an error.
    await r.registrar.remove();
  });
});

describe("the commands the registration may run", () => {
  const tool = (name: string): string => join(SYSTEM, "System32", name);
  it("are the few it needs and nothing else", () => {
    assert.equal(allowed(tool("schtasks.exe"), ["/Create", "/TN", TASK_NAME, "/XML", "C:\\d\\task.xml", "/F"]), true);
    assert.equal(allowed(tool("schtasks.exe"), ["/Delete", "/TN", TASK_NAME, "/F"]), true);
    for (const verb of ["/Run", "/End", "/Query"]) assert.equal(allowed(tool("schtasks.exe"), [verb, "/TN", TASK_NAME]), true);
    assert.equal(allowed(tool("reg.exe"), ["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", RUN_VALUE, "/t", "REG_SZ", "/d", '"x" -File "y"', "/f"]), true);
    assert.equal(allowed(tool("reg.exe"), ["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", RUN_VALUE, "/f"]), true);
    assert.equal(allowed(tool("reg.exe"), ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", RUN_VALUE]), true);
  });

  it("refuse another task, another key, another value, another verb, another program", () => {
    assert.equal(allowed(tool("schtasks.exe"), ["/Create", "/TN", "Other", "/XML", "C:\\d\\task.xml", "/F"]), false);
    assert.equal(allowed(tool("schtasks.exe"), ["/Create", "/TN", TASK_NAME, "/XML", "C:\\d\\evil.xml", "/F"]), false);
    assert.equal(allowed(tool("schtasks.exe"), ["/Create", "/TN", TASK_NAME, "/SC", "ONLOGON", "/TR", "calc.exe"]), false);
    assert.equal(allowed(tool("schtasks.exe"), ["/Change", "/TN", TASK_NAME, "/DISABLE"]), false);
    assert.equal(allowed(tool("schtasks.exe"), ["/Delete", "/TN", "Microsoft\\Windows\\Defrag", "/F"]), false);
    assert.equal(allowed(tool("reg.exe"), ["add", "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", RUN_VALUE, "/t", "REG_SZ", "/d", "x", "/f"]), false);
    assert.equal(allowed(tool("reg.exe"), ["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "Other", "/t", "REG_SZ", "/d", "x", "/f"]), false);
    assert.equal(allowed(tool("reg.exe"), ["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", RUN_VALUE, "/t", "REG_SZ", "/d", "", "/f"]), false);
    assert.equal(allowed(tool("reg.exe"), ["export", "HKCU", "x.reg"]), false);
    assert.equal(allowed(tool("powershell.exe"), ["-Command", "calc"]), false);
    assert.equal(allowed("C:\\evil\\schtasks.exe.bat", ["/Run", "/TN", TASK_NAME]), false);
  });
});

describe("what a copy of Ancilla can offer", () => {
  const exists = (path: string): boolean => path === "C:\\Users\\Aleff\\AppData\\Local\\Ancilla\\resources\\sentinel.cjs";
  const entry = "C:\\Users\\Aleff\\AppData\\Local\\Ancilla\\resources\\server.cjs";

  it("is a registrar for the Sentinel bundled beside the server, in the installed app on Windows", () => {
    const support = standaloneSupport({ dir: "C:\\data\\sentinel", platform: "win32", entry, node: NODE, exists });
    assert.equal(support.unavailable, null);
    assert.ok(support.registrar);
  });

  it("says why not, in a sentence, everywhere else", () => {
    assert.match(standaloneSupport({ dir: "/d", platform: "linux", entry, exists }).unavailable ?? "", /Windows only/);
    assert.match(standaloneSupport({ dir: null, platform: "win32", entry, exists }).unavailable ?? "", /in memory/);
    assert.match(standaloneSupport({ dir: "C:\\d", platform: "win32", entry: "C:\\src\\packages\\server\\dist\\src\\cli.js", exists }).unavailable ?? "", /installed app/);
    assert.match(standaloneSupport({ dir: "C:\\d", platform: "win32", entry, exists: () => false }).unavailable ?? "", /no bundled Sentinel/);
    assert.equal(standaloneSupport({ dir: "C:\\d", platform: "linux", entry, exists }).registrar, null);
  });
});
