import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AncillaStore } from "../src/store.js";

describe("AncillaStore companion delta helpers", () => {
  it("lists session_events after a rowid while filtering research-worker sessions and exposes deleted_sessions", () => {
    const store = new AncillaStore(":memory:");
    const proj = store.upsertProject("/work/demo");
    store.recordSession({ id: "s_main", projectId: proj.id, origin: "ancilla", title: "Main" });
    store.recordSession({ id: "s_worker", projectId: proj.id, origin: "research-worker", title: "Worker" });
    store.recordSession({ id: "s_gone", projectId: proj.id, origin: "ancilla", title: "Gone" });

    store.appendSessionEvent("s_main", "item/completed", { n: 1 });
    store.appendSessionEvent("s_worker", "item/completed", { n: 99 });
    store.appendSessionEvent("s_main", "item/completed", { n: 2 });
    store.appendSessionEvent("s_gone", "item/completed", { n: 3 });

    const page1 = store.listSessionEventsAfter(0, 1);
    assert.equal(page1.length, 1);
    assert.equal(page1[0]?.sessionId, "s_main");
    assert.equal(page1[0]?.params["n"], 1);

    const page2 = store.listSessionEventsAfter(page1[0]!.rowid, 10);
    assert.equal(page2.length, 2);
    assert.deepEqual(
      page2.map((e) => [e.sessionId, e.params["n"]]),
      [
        ["s_main", 2],
        ["s_gone", 3],
      ],
    );

    assert.equal(store.deleteSession("s_gone"), true);
    assert.deepEqual(store.listDeletedSessionIds(), ["s_gone"]);

    const afterDelete = store.listSessionEventsAfter(0, 10);
    assert.deepEqual(
      afterDelete.map((e) => [e.sessionId, e.params["n"]]),
      [
        ["s_main", 1],
        ["s_main", 2],
      ],
    );
    store.close();
  });
});
