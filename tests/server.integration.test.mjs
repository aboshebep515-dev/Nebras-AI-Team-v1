import test from "node:test";
import assert from "node:assert/strict";
import worker, { TeamTask, Counter } from "../server/worker.js";

function durableStorage() {
  const values = new Map();
  let alarm = null;
  let tail = Promise.resolve();
  return {
    values,
    get: async (key) => values.get(key),
    put: async (key, value) => { if (value === undefined && key && typeof key === "object") { for (const [k, v] of Object.entries(key)) values.set(k, structuredClone(v)); } else values.set(key, structuredClone(value)); },
    delete: async (key) => values.delete(key),
    transaction: async (callback) => {
      let release;
      const previous = tail;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback({
          get: async (key) => values.get(key),
          put: async (key, value) => values.set(key, structuredClone(value)),
          delete: async (key) => values.delete(key),
        });
      } finally { release(); }
    },
    setAlarm: async (when) => { alarm = when; },
    deleteAlarm: async () => { alarm = null; },
    getAlarm: async () => alarm,
  };
}

function integrationEnv() {
  const env = { APP_CODE: "integration-code", GEMINI_API_KEY: "fake-key", GEMINI_MODEL: "test-model" };
  const taskObjects = new Map();
  env.TASKS = {
    idFromName: (id) => id,
    get: (id) => {
      if (!taskObjects.has(id)) {
        const storage = durableStorage();
        const object = new TeamTask({ storage }, env);
        taskObjects.set(id, { object, storage, fetch: (input, init) => object.fetch(new Request(input, init)) });
      }
      return taskObjects.get(id);
    },
  };
  const counters = new Map();
  env.COUNTER = {
    idFromName: (id) => id,
    get: (id) => {
      if (!counters.has(id)) {
        const storage = durableStorage();
        const counter = new Counter({ storage });
        counters.set(id, { fetch: (url) => counter.fetch(new Request(url)) });
      }
      return counters.get(id);
    },
  };
  return { env, taskObjects };
}

test("server integration: create, authorize, execute, persist and retrieve a task", async () => {
  const { env, taskObjects } = integrationEnv();
  const originalFetch = globalThis.fetch;
  let geminiCalls = 0;
  globalThis.fetch = async () => {
    geminiCalls += 1;
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "نتيجة اختبار الخادم" }] } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const taskId = "a".repeat(32);
    const ownerToken = "c".repeat(64);
    const createRequest = () => new Request("https://nebras.test/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-code": env.APP_CODE, "x-task-token": ownerToken },
      body: JSON.stringify({ id: taskId, idea: "اختبار تكامل خادم فريق نبراس" }),
    });
    const created = await worker.fetch(createRequest(), env, {});
    assert.equal(created.status, 202);
    const payload = await created.json();
    assert.equal(payload.task.id, taskId);
    assert.equal("ownerToken" in payload, false);

    // Repeating the same create request after a lost response returns the same task.
    const retried = await worker.fetch(createRequest(), env, {});
    assert.equal(retried.status, 200);
    assert.equal((await retried.json()).task.id, taskId);

    const wrongOwner = await worker.fetch(new Request("https://nebras.test/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-code": env.APP_CODE, "x-task-token": "d".repeat(64) },
      body: JSON.stringify({ id: taskId, idea: "اختبار تكامل خادم فريق نبراس" }),
    }), env, {});
    assert.equal(wrongOwner.status, 409);

    const taskUrl = "https://nebras.test/api/tasks/" + payload.task.id;
    const forbidden = await worker.fetch(new Request(taskUrl, {
      headers: { "x-app-code": env.APP_CODE },
    }), env, {});
    assert.equal(forbidden.status, 403);

    const stored = taskObjects.get(payload.task.id);
    await stored.object.alarm();

    const read = await worker.fetch(new Request(taskUrl, {
      headers: { "x-app-code": env.APP_CODE, "x-task-token": ownerToken },
    }), env, {});
    assert.equal(read.status, 200);
    const current = (await read.json()).task;
    assert.equal(current.completedStages, 1);
    assert.equal(current.outputs.research, "نتيجة اختبار الخادم");
    assert.equal(current.history.filter((entry) => entry.status === "completed").length, 1);
    assert.equal(current.status, "queued");
    assert.equal(geminiCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("daily quota claims are atomic under concurrent requests", async () => {
  const storage = durableStorage();
  const counter = new Counter({ storage });
  const requests = Array.from({ length: 20 }, () =>
    counter.fetch(new Request("https://counter/take?limit=1")));
  const responses = await Promise.all(requests);
  assert.equal(responses.filter((response) => response.status === 200).length, 1);
  assert.equal(responses.filter((response) => response.status === 429).length, 19);
});

test("daily quota refund releases exactly one claimed slot", async () => {
  const storage = durableStorage();
  const counter = new Counter({ storage });
  const first = await counter.fetch(new Request("https://counter/take?limit=1"));
  assert.equal(first.status, 200);
  const blocked = await counter.fetch(new Request("https://counter/take?limit=1"));
  assert.equal(blocked.status, 429);
  const refund = await counter.fetch(new Request("https://counter/refund?limit=1"));
  assert.equal(refund.status, 200);
  const available = await counter.fetch(new Request("https://counter/take?limit=1"));
  assert.equal(available.status, 200);
});


test("daily quota allows exactly the configured number of concurrent claims", async () => {
  const storage = durableStorage();
  const counter = new Counter({ storage });
  const responses = await Promise.all(Array.from({ length: 20 }, () =>
    counter.fetch(new Request("https://counter/take?limit=2"))));
  assert.equal(responses.filter((response) => response.status === 200).length, 2);
  assert.equal(responses.filter((response) => response.status === 429).length, 18);
});

test("global task quota cannot be bypassed by changing IP addresses", async () => {
  const { env } = integrationEnv();
  env.DAILY_GLOBAL_TASK_LIMIT = "1";
  const makeRequest = (id, ip) => new Request("https://nebras.test/api/tasks", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-app-code": env.APP_CODE,
      "x-task-token": id[0].repeat(64),
      "CF-Connecting-IP": ip,
    },
    body: JSON.stringify({ id, idea: "اختبار الحد الإجمالي اليومي للمهام" }),
  });
  const firstId = "a".repeat(32);
  const secondId = "b".repeat(32);
  const first = await worker.fetch(makeRequest(firstId, "192.0.2.1"), env, {});
  assert.equal(first.status, 202);
  const second = await worker.fetch(makeRequest(secondId, "198.51.100.2"), env, {});
  assert.equal(second.status, 429);
});

test("global chat quota cannot be bypassed by changing IP addresses", async () => {
  const { env } = integrationEnv();
  env.DAILY_LIMIT = "1";
  env.DAILY_GLOBAL_LIMIT = "1";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: "رد تجريبي" }] } }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  const request = (ip) => new Request("https://nebras.test/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "x-app-code": env.APP_CODE, "CF-Connecting-IP": ip },
    body: JSON.stringify({ room: "nebras", messages: [{ kind: "user", text: "اختبار الحد الإجمالي للرسائل" }] }),
  });
  try {
    const first = await worker.fetch(request("192.0.2.10"), env, {});
    assert.equal(first.status, 200);
    const second = await worker.fetch(request("198.51.100.20"), env, {});
    assert.equal(second.status, 429);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
