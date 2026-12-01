import { strict as assert } from "node:assert";
import { it } from "node:test";
import { FakeConnection, start } from "./harness.js";

it("routes English from the desktop task form without opening a call", async () => {
  const runtime = await start(new FakeConnection());
  async function request<T>(method: string, route: string, body?: unknown) {
    const res = await fetch(runtime.base + route, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, value: await res.json() as T };
  }
  type Created = { task: { id: string; goal: string } };
  type Details = Created & { steps: { worker: { modelId: string; accountId: string } }[] };
  const model = "ancilla-qwen38-nariq-25";
  try {
    const account = await request<{ account: { id: string } }>("POST", "/api/providers/accounts", {
      name: "NariQ", providerId: "api", apiKind: "openai", apiBaseUrl: runtime.base + "/v1", defaultModelId: model, customModels: [model],
    });
    assert.equal(account.status, 200);
    assert.equal((await request("PATCH", "/api/assistant/profile", { enabled: true })).status, 200);
    const form = { goal: "Ask Nari to name a fruit.", cwd: null, general: true, requestId: "typed-1" };
    const first = await request<Created>("POST", "/api/assistant/tasks", form);
    assert.ok(first.status < 300, JSON.stringify(first.value));
    const second = await request<Created>("POST", "/api/assistant/tasks", form);
    assert.equal(second.value.task.id, first.value.task.id);
    const detail = await request<Details>("GET", "/api/assistant/tasks/" + first.value.task.id);
    assert.equal(detail.value.steps[0]?.worker.modelId, model);
    assert.equal(detail.value.steps[0]?.worker.accountId, account.value.account.id);
    assert.equal(detail.value.task.goal, "name a fruit");
    assert.equal((await request("POST", "/api/assistant/tasks", { ...form, requestId: "typed-2", goal: "Ask Unknown to choose two colors" })).status, 400);
    assert.equal((await request("POST", "/api/assistant/tasks", { ...form, requestId: "typed-3", allowWrites: true })).status, 400);
  } finally {
    await runtime.server.close();
  }
});
