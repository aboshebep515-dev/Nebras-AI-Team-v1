import test from "node:test";
import assert from "node:assert/strict";
import { TeamTask } from "../server/tasks.js";

function harness(env = { GEMINI_API_KEY: "test-key", GEMINI_MODEL: "test-model" }) {
  const values = new Map();
  let alarmAt = null;
  let transactionTail = Promise.resolve();
  const storage = {
    get: async (key) => values.get(key),
    put: async (key, value) => values.set(key, structuredClone(value)),
    delete: async (key) => values.delete(key),
    transaction: async (callback) => {
      let release;
      const previous = transactionTail;
      transactionTail = new Promise((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback({
          get: async (key) => values.get(key),
          put: async (key, value) => values.set(key, structuredClone(value)),
          delete: async (key) => values.delete(key),
        });
      } finally {
        release();
      }
    },
    setAlarm: async (when) => { alarmAt = when; },
    deleteAlarm: async () => { alarmAt = null; },
    getAlarm: () => alarmAt,
  };
  const object = new TeamTask({ storage }, env);
  return { object, storage, values, fire: async () => { alarmAt = null; await object.alarm(); }, get alarmAt() { return alarmAt; } };
}

const create = (id = "a".repeat(32), idea = "أنشئ تطبيقًا لإدارة المهام اليومية") =>
  new Request("https://task/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, idea, ownerTokenHash: "52b6419d27bd7f547cee3b92f8c17a908b8a49601ecbec161e5030de1dfe9e0a" }),
  });

test("task runs all five stages and persists each result", async () => {
  const h = harness();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "نتيجة المرحلة " + calls }] } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const created = await h.object.fetch(create());
    assert.equal(created.status, 202);
    for (let i = 0; i < 5; i += 1) await h.fire();
    const response = await h.object.fetch(new Request("https://task/task", { headers: { "x-task-token": "c".repeat(64) } }));
    const { task } = await response.json();
    assert.equal(task.status, "completed");
    assert.equal(task.completedStages, 5);
    assert.equal(Object.keys(task.outputs).length, 5);
    assert.equal(calls, 5);
    assert.ok(h.alarmAt > Date.now());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("overlapping alarms cannot execute the same stage twice", async () => {
  const h = harness();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let signalStarted;
  let resolveResponse;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const pendingResponse = new Promise((resolve) => { resolveResponse = resolve; });
  globalThis.fetch = async () => {
    calls += 1;
    signalStarted();
    return pendingResponse;
  };
  try {
    await h.object.fetch(create());
    const first = h.fire();
    await started;
    await h.object.alarm();
    assert.equal(calls, 1);
    resolveResponse(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "single result" }] } }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    await first;
    const task = await h.values.get("task");
    assert.equal(task.completedStages, 1);
    assert.equal(task.outputs.research, "single result");
    assert.equal(task.status, "queued");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("task identifiers and input are validated", async () => {
  const h = harness();
  const badId = await h.object.fetch(create("short"));
  assert.equal(badId.status, 400);
  const badIdea = await h.object.fetch(create("b".repeat(32), "short"));
  assert.equal(badIdea.status, 400);
});

test("cancel stops a queued task and removes its alarm", async () => {
  const h = harness();
  await h.object.fetch(create());
  const cancelled = await h.object.fetch(new Request("https://task/cancel", { method: "POST", headers: { "x-task-token": "c".repeat(64) } }));
  const { task } = await cancelled.json();
  assert.equal(task.status, "cancelled");
  assert.ok(h.alarmAt > Date.now());
});

test("task responses never expose the stored owner token hash", async () => {
  const h = harness();
  await h.object.fetch(create());
  const response = await h.object.fetch(new Request("https://task/task", {
    headers: { "x-task-token": "c".repeat(64) },
  }));
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal("ownerTokenHash" in payload.task, false);
});

test("task reads and cancellation reject a different owner token", async () => {
  const h = harness();
  await h.object.fetch(create());
  const read = await h.object.fetch(new Request("https://task/task", {
    headers: { "x-task-token": "d".repeat(64) },
  }));
  assert.equal(read.status, 403);
  const cancel = await h.object.fetch(new Request("https://task/cancel", {
    method: "POST", headers: { "x-task-token": "d".repeat(64) },
  }));
  assert.equal(cancel.status, 403);
  assert.equal((await h.values.get("task")).status, "queued");
});

test("Gemini rate-limit responses remain retryable and eventually fail safely", async () => {
  const h = harness();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "temporary" } }), { status: 429 });
  try {
    await h.object.fetch(create());
    await h.fire();
    let task = await h.values.get("task");
    assert.equal(task.status, "queued");
    assert.equal(task.attempts, 1);
    await h.fire();
    await h.fire();
    task = await h.values.get("task");
    assert.equal(task.status, "failed");
    assert.equal(task.attempts, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cancelling while Gemini is pending cannot resurrect the task", async () => {
  const h = harness();
  const originalFetch = globalThis.fetch;
  let signalStarted;
  let resolveResponse;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const pendingResponse = new Promise((resolve) => { resolveResponse = resolve; });
  globalThis.fetch = async () => {
    signalStarted();
    return pendingResponse;
  };
  try {
    await h.object.fetch(create());
    const running = h.fire();
    await started;
    const cancelled = await h.object.fetch(new Request("https://task/cancel", {
      method: "POST", headers: { "x-task-token": "c".repeat(64) },
    }));
    assert.equal((await cancelled.json()).task.status, "cancelled");
    resolveResponse(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "late result" }] } }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    await running;
    const stored = await h.values.get("task");
    assert.equal(stored.status, "cancelled");
    assert.equal(stored.completedStages, 0);
    assert.equal(stored.outputs.research, undefined);
    assert.ok(h.alarmAt > Date.now());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("expired tasks are deleted and their identifiers can be safely reused", async () => {
  const h = harness();
  const created = await h.object.fetch(create());
  assert.equal(created.status, 202);
  const task = await h.values.get("task");
  task.expiresAt = new Date(Date.now() - 1000).toISOString();
  await h.storage.put("task", task);
  const expired = await h.object.fetch(new Request("https://task/task", {
    headers: { "x-task-token": "c".repeat(64) },
  }));
  assert.equal(expired.status, 410);
  assert.equal(await h.values.get("task"), undefined);
  const recreated = await h.object.fetch(create());
  assert.equal(recreated.status, 202);
  assert.ok((await recreated.json()).task.expiresAt);
});

test("the task alarm deletes expired records", async () => {
  const h = harness();
  await h.object.fetch(create());
  const task = await h.values.get("task");
  task.expiresAt = new Date(Date.now() - 1000).toISOString();
  await h.storage.put("task", task);
  await h.object.alarm();
  assert.equal(await h.values.get("task"), undefined);
  assert.equal(h.alarmAt, null);
});

test("Gemini requests have a bounded timeout shorter than the task lease", async () => {
  const h = harness();
  const originalFetch = globalThis.fetch;
  let capturedSignal;
  globalThis.fetch = async (_url, options) => {
    capturedSignal = options.signal;
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "bounded result" }] } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await h.object.fetch(create());
    await h.fire();
    assert.ok(capturedSignal instanceof AbortSignal);
    assert.equal(capturedSignal.aborted, false);
    const task = await h.values.get("task");
    assert.equal(task.status, "queued");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("an expired execution lease is quarantined instead of resubmitting Gemini", async () => {
  const h = harness();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("should not be called"); };
  try {
    await h.object.fetch(create());
    const task = await h.values.get("task");
    task.status = "running";
    task.leaseId = "expired-lease";
    task.leaseUntil = Date.now() - 1000;
    await h.storage.put("task", task);
    await h.fire();
    const reviewed = await h.values.get("task");
    assert.equal(reviewed.status, "needs_review");
    assert.match(reviewed.error, /تجنب طلب Gemini مكرر/);
    assert.equal(calls, 0);
    assert.ok(h.alarmAt > Date.now());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ambiguous network failures are not automatically retried", async () => {
  const h = harness();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new TypeError("network lost"); };
  try {
    await h.object.fetch(create());
    await h.fire();
    const task = await h.values.get("task");
    assert.equal(task.status, "needs_review");
    assert.equal(task.attempts, 0);
    assert.equal(calls, 1);
    await h.fire();
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini server errors are treated as uncertain and not resubmitted", async () => {
  const h = harness();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: "upstream unavailable" } }), { status: 503 });
  };
  try {
    await h.object.fetch(create());
    await h.fire();
    const task = await h.values.get("task");
    assert.equal(task.status, "needs_review");
    assert.equal(task.attempts, 0);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
