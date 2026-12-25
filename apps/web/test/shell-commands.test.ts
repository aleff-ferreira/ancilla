import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The UI comes from the local server, which Tauri counts as a remote page: there a command of the shell's own is refused
// unless a permission grants it, and the page swallows most refusals. So every command is granted, or left out here.

/** Commands the page is deliberately not granted, and why. */
const LEFT_OUT: Record<string, string> = {
  set_linux_camera_consent: "Nothing calls it, and it would let the page turn the camera on.",
  desktop_activity_snapshot: "Reads how long the user has been idle. Ask the user before granting it.",
  capture_active_window_context: "Reads what window the user is in. Ask the user before granting it.",
};

const path = (relative: string) => fileURLToPath(new URL(`../../${relative}`, import.meta.url));
const files = (folder: string, ending: RegExp) => readdirSync(path(folder), { recursive: true, encoding: "utf8" })
  .filter((name) => ending.test(name))
  .map((name) => readFileSync(join(path(folder), name), "utf8"));

/** The commands in the shell's `generate_handler!` lists, one per platform. */
function registered(): string[] {
  const shell = readFileSync(path("../desktop/src-tauri/src/main.rs"), "utf8");
  const lists = [...shell.matchAll(/generate_handler!\[([^\]]*)\]/g)];
  return [...new Set(lists.flatMap(([, list]) => list!.split(",").map((entry) => entry.trim().split("::").at(-1)!).filter(Boolean)))];
}

/** The commands the capability grants through the shell's own permissions. */
function granted(): string[] {
  const capability = JSON.parse(readFileSync(path("../desktop/src-tauri/capabilities/main.json"), "utf8")) as { permissions: string[] };
  return files("../desktop/src-tauri/permissions", /\.toml$/)
    .flatMap((file) => file.split("[[permission]]").slice(1))
    .filter((block) => capability.permissions.includes(/identifier = "([\w-]+)"/.exec(block)?.[1] ?? ""))
    .flatMap((block) => [...(/commands\.allow = \[([^\]]*)\]/.exec(block)?.[1] ?? "").matchAll(/"(\w+)"/g)].map(([, command]) => command!));
}

/** The commands the page names in a call. A plugin's ("plugin:name|command") is granted by the plugin's permissions. */
function invoked(): string[] {
  const sources = ["src", "../../packages/ui/src"].flatMap((folder) => files(folder, /\.tsx?$/));
  return [...new Set(sources.flatMap((source) => [...source.matchAll(/\binvoke(?:Tauri)?(?:<[^()]*>)?\(\s*["'`](\w+)["'`]/g)].map(([, command]) => command!)))];
}

describe("the shell's own commands", () => {
  it("are each granted to the page or deliberately left out", () => {
    const allowed = granted();
    for (const command of registered()) {
      assert.notEqual(allowed.includes(command), command in LEFT_OUT, `${command} must be either granted or left out`);
    }
    for (const command of Object.keys(LEFT_OUT)) assert.ok(registered().includes(command), `${command} is left out but not registered`);
  });

  it("are registered when the page calls them", () => {
    for (const command of invoked()) assert.ok(registered().includes(command), `the page calls ${command}, which the shell does not register`);
  });

  it("are called by the page when granted to it", () => {
    for (const command of granted()) assert.ok(invoked().includes(command), `${command} is granted, but the page never calls it`);
  });
});
