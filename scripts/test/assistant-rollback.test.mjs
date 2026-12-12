// assistant-rollback.mjs on a real assistant.db: it writes a copy first, steps the schema back one version at a time,
// keeps what the older version holds, and refuses what it cannot do. It needs the server built (npm test builds it).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

const script = fileURLToPath(new URL("../assistant-rollback.mjs", import.meta.url));
const dist = new URL("../../packages/server/dist/src/assistant/store.js", import.meta.url);
const built = existsSync(fileURLToPath(dist));
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

async function makeData() {
  const { MemoryStore } = await import(dist.href);
  const dir = mkdtempSync(join(tmpdir(), "ancilla-rollback-"));
  dirs.push(dir);
  const store = MemoryStore.open(join(dir, "assistant.db"));
  store.saveProfile({ enabled: true, name: "Jarvis" });
  store.remember({ text: "release notes go in docs/NOTES.md" });
  store.close();
  return dir;
}

const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
const tables = (dir) => {
  const db = new DatabaseSync(join(dir, "assistant.db"));
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  const version = db.prepare("PRAGMA user_version").get().user_version;
  db.close();
  return { names, version };
};

describe("rolling the assistant's database back", { skip: built ? false : "the server is not built" }, () => {
  test("says which version the file is at and what the steps are", async () => {
    const dir = await makeData();
    const out = run(dir, "--status");
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /schema version 12/);
    assert.match(out.stdout, /1: memory and profile/);
    assert.match(out.stdout, /2: tasks and schedules/);
    assert.match(out.stdout, /3: conversations/);
    assert.match(out.stdout, /4: the Muse thread of a conversation/);
    assert.match(out.stdout, /5: notes by meaning/);
    assert.match(out.stdout, /6: saved avatars/);
    assert.match(out.stdout, /7: resident sleep and cursors/);
    assert.match(out.stdout, /8: cls bi-temporal graph and user model/);
    assert.match(out.stdout, /9: camel dag executive stigmergy and skills/);
    assert.match(out.stdout, /10: companion devices and bidirectional sync/);
    assert.match(out.stdout, /11: voice task assignments/);
    assert.match(out.stdout, /12: orchestrator verified skill provenance/);
  });

  test("steps back cleanly across v12 -> v11 -> v10 -> v9 -> v8 -> v7 -> v6 under foreign_keys = ON while preserving notes and exports", async () => {
    const dir = await makeData();
    assert.equal(tables(dir).version, 12);
    const db12 = new DatabaseSync(join(dir, "assistant.db"));
    const cols12 = db12.prepare("PRAGMA table_info(procedural_skills)").all().map((c) => c.name);
    db12.close();
    assert.ok(cols12.includes("source_run_id") && cols12.includes("harbor_digest") && cols12.includes("isolation_tier"));
    assert.equal(run(dir, "11").status, 0);
    const eleven = tables(dir);
    assert.equal(eleven.version, 11);
    const db11 = new DatabaseSync(join(dir, "assistant.db"));
    const cols11 = db11.prepare("PRAGMA table_info(procedural_skills)").all().map((c) => c.name);
    db11.close();
    assert.ok(!cols11.includes("source_run_id") && !cols11.includes("harbor_digest") && !cols11.includes("isolation_tier"));
    assert.equal(run(dir, "10").status, 0);
    const ten = tables(dir);
    assert.equal(ten.version, 10);
    assert.ok(ten.names.includes("paired_devices") && ten.names.includes("utterance_sync") && ten.names.includes("companion_sync_log"));
    assert.equal(run(dir, "9").status, 0);
    const nine = tables(dir);
    assert.equal(nine.version, 9);
    assert.ok(!nine.names.includes("paired_devices") && !nine.names.includes("utterance_sync") && !nine.names.includes("companion_sync_log"));
    assert.ok(nine.names.includes("procedural_skills") && nine.names.includes("pro_events") && nine.names.includes("pulse_briefings"));
    assert.equal(run(dir, "8").status, 0);
    const eight = tables(dir);
    assert.equal(eight.version, 8);
    assert.ok(!eight.names.includes("procedural_skills") && !eight.names.includes("pro_events") && !eight.names.includes("pulse_briefings"));
    assert.ok(eight.names.includes("episodic_events") && eight.names.includes("memory_nodes") && eight.names.includes("user_model_blocks"));
    assert.equal(run(dir, "7").status, 0);
    const seven = tables(dir);
    assert.equal(seven.version, 7);
    assert.ok(!seven.names.includes("episodic_events") && !seven.names.includes("episodic_fts") && !seven.names.includes("user_model_blocks"));
    assert.ok(seven.names.includes("ingest_cursors") && seven.names.includes("consolidation_queue"));
    assert.equal(run(dir, "6").status, 0);
    const six = tables(dir);
    assert.equal(six.version, 6);
    assert.ok(!six.names.includes("ingest_cursors") && !six.names.includes("consolidation_queue"));
    assert.ok(six.names.includes("avatar_packs") && six.names.includes("memory_items"));
  });

  test("steps back over the saved avatars and keeps everything else", async () => {
    const dir = await makeData();
    assert.ok(tables(dir).names.includes("avatar_packs"));
    assert.equal(run(dir, "5").status, 0);
    const five = tables(dir);
    assert.equal(five.version, 5);
    assert.ok(!five.names.includes("avatar_packs"), "the saved avatars are gone, which the export written first holds");
    assert.ok(five.names.includes("memory_vectors") && five.names.includes("memory_items"), "the notes and their meaning stay");
  });

  test("steps back over the meaning of the notes and keeps the notes and the conversations", async () => {
    const dir = await makeData();
    assert.ok(tables(dir).names.includes("memory_vectors"));
    assert.equal(run(dir, "4").status, 0);
    const four = tables(dir);
    assert.equal(four.version, 4);
    assert.ok(!four.names.includes("avatar_packs"), "going back to 4 passes 6 on the way");
    assert.ok(!four.names.includes("memory_vectors"), "the vectors are gone: they are derived from the notes, which are not");
    assert.ok(four.names.includes("memory_items") && four.names.includes("conversations"));
    const db = new DatabaseSync(join(dir, "assistant.db"));
    const notes = db.prepare("SELECT COUNT(*) AS n FROM memory_items").get().n;
    const columns = db.prepare("PRAGMA table_info(conversations)").all().map((c) => c.name);
    db.close();
    assert.equal(notes, 1, "the note is still there");
    assert.ok(columns.includes("muse_session"), "and the Muse thread column, which is version 4");
  });

  test("steps back over the voice's conversations and keeps the tasks", async () => {
    const dir = await makeData();
    const before = tables(dir);
    assert.ok(before.names.includes("conversations") && before.names.includes("utterances"));
    assert.equal(run(dir, "3").status, 0);
    const three = tables(dir);
    assert.equal(three.version, 3);
    assert.ok(!three.names.includes("memory_vectors"), "going back to 3 passes 4 and 5 on the way");
    assert.ok(three.names.includes("conversations"), "version 3 still has conversations");
    const db = new DatabaseSync(join(dir, "assistant.db"));
    const columns = db.prepare("PRAGMA table_info(conversations)").all().map((c) => c.name);
    db.close();
    assert.ok(!columns.includes("muse_session"), "but not the thread column added after it");
    assert.equal(run(dir, "2").status, 0);
    const two = tables(dir);
    assert.equal(two.version, 2);
    assert.ok(two.names.includes("tasks") && !two.names.includes("conversations") && !two.names.includes("utterances"));
  });

  test("writes a copy of the memories first, then drops only what the newer version added", async () => {
    const dir = await makeData();
    const out = run(dir, "1");
    assert.equal(out.status, 0, out.stderr);
    const copy = readdirSync(dir).find((f) => f.startsWith("assistant-export-before-rollback-"));
    assert.ok(copy, "an export was written beside the file");
    const exported = JSON.parse(readFileSync(join(dir, copy), "utf8"));
    assert.equal(exported.format, "ancilla.assistant.export");
    assert.equal(exported.items[0].text, "release notes go in docs/NOTES.md");
    assert.equal(exported.profile.name, "Jarvis");
    const now = tables(dir);
    assert.equal(now.version, 1);
    assert.ok(now.names.includes("memory_items") && !now.names.includes("tasks") && !now.names.includes("schedules") && !now.names.includes("conversations"));
  });

  test("goes all the way back to nothing when asked, and then there is nothing of the assistant left", async () => {
    const dir = await makeData();
    assert.equal(run(dir, "0").status, 0);
    const now = tables(dir);
    assert.equal(now.version, 0);
    assert.deepEqual(now.names.filter((n) => /^(memory_|assistant_|tasks|task_|schedules|capture_log|ingest_|consolidation_|episodic_|mem_scenes|scene_|derived_|artifact_|user_model_|working_|procedural_|pro_events|pulse_|paired_devices|utterance_sync|companion_)/.test(n)), []);
  });

  test("refuses a version it is not at or above, a missing file and a missing argument", async () => {
    const dir = await makeData();
    assert.equal(run(dir, "13").status, 2);
    assert.equal(run(dir, "12").status, 2);
    assert.equal(run(dir, "x").status, 2);
    assert.equal(run(dir).status, 2);
    const empty = mkdtempSync(join(tmpdir(), "ancilla-rollback-empty-"));
    dirs.push(empty);
    assert.equal(run(empty, "0").status, 1);
    assert.equal(tables(dir).version, 12, "nothing was changed by the refusals");
  });
});
