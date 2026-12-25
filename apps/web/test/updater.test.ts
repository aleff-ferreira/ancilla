import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as settle } from "node:timers/promises";
import { emit } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { desktopUpdater } from "../src/updater.js";

const globals = globalThis as Record<string, unknown>;
const originalWindow = globals["window"];
afterEach(() => { globals["window"] = originalWindow; });

/** A desktop window whose shell gives these answers; returns every command the page sends, in order. */
function shell(answers: Record<string, () => unknown>): string[] {
  const sent: string[] = [];
  globals["window"] = { crypto: globalThis.crypto };
  mockWindows("main");
  mockIPC((command) => { sent.push(command); return answers[command]?.(); }, { shouldMockEvents: true });
  return sent;
}

/** Delivers a close request to the page as Tauri does, and records what the page then does. */
async function close(sent: string[]): Promise<string[]> {
  const updater = desktopUpdater();
  assert.ok(updater);
  updater.onClose(async () => { sent.push("onClose handler"); });
  await settle();
  await emit("tauri://close-requested");
  await settle();
  return sent;
}

describe("closing the desktop window", () => {
  // Left to itself, the page's close listener destroys the window after it, and a destroyed main window ends the app.
  it("installs nothing and keeps the window when the close only hides it", async () => {
    const sent = shell({ close_hides_window: () => true });
    assert.deepEqual(await close(sent), ["close_hides_window"]);
  });

  it("runs the close handler, then lets the window go, when the close quits", async () => {
    const sent = shell({ close_hides_window: () => false });
    assert.deepEqual(await close(sent), ["close_hides_window", "onClose handler", "plugin:window|destroy"]);
  });

  // The shell has told its server to close by now, so a window that went at once would end the app mid-install.
  it("holds the window for a second close request until the first one's work is over, and lets it go if that fails", async () => {
    const sent = shell({ close_hides_window: () => false });
    const updater = desktopUpdater();
    assert.ok(updater);
    let fail: () => void = () => assert.fail("the close handler was not called");
    updater.onClose(() => {
      sent.push("onClose handler");
      return new Promise<void>((_resolve, reject) => { fail = () => reject(new Error("the install failed")); });
    });
    await settle();
    await emit("tauri://close-requested");
    await emit("tauri://close-requested");
    await settle();
    assert.ok(!sent.includes("plugin:window|destroy"), "the window went before the work was over");
    fail();
    await settle();
    await settle();
    assert.equal(sent.filter((command) => command === "onClose handler").length, 1);
    assert.ok(sent.includes("plugin:window|destroy"), sent.join(", "));
  });

  it("still closes under a shell that cannot say which close it is", async () => {
    const sent = shell({ close_hides_window: () => { throw new Error("Command close_hides_window not allowed by ACL"); } });
    assert.deepEqual(await close(sent), ["close_hides_window", "onClose handler", "plugin:window|destroy"]);
  });

  it("asks the shell to keep the window's page once an update is downloaded", async () => {
    const sent = shell({
      "plugin:updater|check": () => ({ rid: 1, currentVersion: "1.0.0", version: "1.0.1", rawJson: {} }),
      "plugin:updater|download": () => 2,
    });
    const updater = desktopUpdater();
    assert.ok(updater);
    await updater.check();
    await updater.download(() => {});
    assert.deepEqual(sent, ["plugin:updater|check", "plugin:updater|download", "keep_window_for_update"]);
  });

  // The page falls back to closing as before when the shell refuses a command, so a missing permission says nothing.
  it("is granted every command of the shell's own that it sends", () => {
    const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
    const granted = (JSON.parse(read("../desktop/src-tauri/capabilities/main.json")) as { permissions: string[] }).permissions;
    const permissions = read("../desktop/src-tauri/permissions/close-to-tray.toml");
    const commands = [...read("src/updater.ts").matchAll(/\binvoke(?:<\w+>)?\("(\w+)"\)/g)].map((match) => match[1]);
    assert.deepEqual(commands, ["keep_window_for_update", "close_hides_window"]);
    for (const command of commands) {
      const identifier = new RegExp(`identifier = "([\\w-]+)"[^\\[]*commands\\.allow = \\["${command}"\\]`).exec(permissions)?.[1];
      assert.ok(identifier && granted.includes(identifier), `${command} is not granted to the page`);
    }
  });
});
