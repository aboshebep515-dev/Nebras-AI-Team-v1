import test from "node:test";
import assert from "node:assert/strict";
import worker, { TeamTask } from "../server/worker.js";

function makeEnv() {
  const env = { APP_CODE: "test-app-code", GEMINI_API_KEY: "unused" };
  const objects = new Map();
  env.TASKS = {
    idFromName: (id) => id,
    get: (id) => {
      if (!objects.has(id)) {
        const values = new Map();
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
          setAlarm: async () => {},
          deleteAlarm: async () => {},
        };
        const object = new TeamTask({ storage }, env);
        objects.set(id, { fetch: (input, init) => object.fetch(new Request(input, init)), values });
      }
      return objects.get(id);
    },
  };
  env.COUNTER = {
    idFromName: (key) => key,
    get: () => ({
      fetch: async (url) => new Response("0", { status: 200 }),
    }),
  };
  return env;
}

const appHeaders = { "content-type": "application/json", "x-app-code": "test-app-code" };

test("worker supports retry-safe task creation with a client-held private token", async () => {
  const env = makeEnv();
  const taskId = "a".repeat(32);
  const ownerToken = "c".repeat(64);
  const createRequest = () => new Request("https://nebras.test/api/tasks", {
    method: "POST",
    headers: { ...appHeaders, "x-task-token": ownerToken },
    body: JSON.stringify({ id: taskId, idea: "أنشئ تطبيقًا لإدارة المهام اليومية" }),
  });
  const created = await worker.fetch(createRequest(), env, {});
  assert.equal(created.status, 202);
  const payload = await created.json();
  assert.equal(payload.task.id, taskId);
  assert.equal("ownerToken" in payload, false);
  assert.equal("ownerTokenHash" in payload.task, false);

  const retried = await worker.fetch(createRequest(), env, {});
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).task.id, taskId);

  const conflict = await worker.fetch(new Request("https://nebras.test/api/tasks", {
    method: "POST",
    headers: { ...appHeaders, "x-task-token": "d".repeat(64) },
    body: JSON.stringify({ id: taskId, idea: "أنشئ تطبيقًا لإدارة المهام اليومية" }),
  }), env, {});
  assert.equal(conflict.status, 409);

  const url = "https://nebras.test/api/tasks/" + taskId;
  const denied = await worker.fetch(new Request(url, { headers: appHeaders }), env, {});
  assert.equal(denied.status, 403);

  const allowed = await worker.fetch(new Request(url, {
    headers: { ...appHeaders, "x-task-token": ownerToken },
  }), env, {});
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).task.id, taskId);

  const wrongCancel = await worker.fetch(new Request(url + "/cancel", {
    method: "POST",
    headers: { ...appHeaders, "x-task-token": "f".repeat(64) },
    body: "{}",
  }), env, {});
  assert.equal(wrongCancel.status, 403);

  const cancel = await worker.fetch(new Request(url + "/cancel", {
    method: "POST",
    headers: { ...appHeaders, "x-task-token": ownerToken },
    body: "{}",
  }), env, {});
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).task.status, "cancelled");
});

test("isolated test mode blocks GitHub bridge and APK build routes", async () => {
  const env = makeEnv();
  env.TEST_MODE = "true";
  const github = await worker.fetch(new Request("https://nebras.test/api/github"), env, {});
  assert.equal(github.status, 404);
  const build = await worker.fetch(new Request("https://nebras.test/api/build", {
    method: "POST",
    headers: appHeaders,
    body: JSON.stringify({ idea: "إنشاء تطبيق تجريبي لإدارة المهام" }),
  }), env, {});
  assert.equal(build.status, 404);
  const status = await worker.fetch(new Request("https://nebras.test/api/status?id=a123456789abc"), env, {});
  assert.equal(status.status, 404);
});

test("worker recreates an expired task with the same recovery identity", async () => {
  const env = makeEnv();
  const taskId = "e".repeat(32);
  const ownerToken = "c".repeat(64);
  const headers = { ...appHeaders, "x-task-token": ownerToken };
  const createRequest = () => new Request("https://nebras.test/api/tasks", {
    method: "POST", headers,
    body: JSON.stringify({ id: taskId, idea: "إعادة إنشاء مهمة انتهت صلاحيتها" }),
  });
  const first = await worker.fetch(createRequest(), env, {});
  assert.equal(first.status, 202);
  const stub = env.TASKS.get(taskId);
  const task = await stub.values.get("task");
  task.expiresAt = new Date(Date.now() - 1000).toISOString();
  await stub.values.set("task", task);
  const recreated = await worker.fetch(createRequest(), env, {});
  assert.equal(recreated.status, 202);
  assert.ok((await recreated.json()).task.expiresAt > new Date().toISOString());
});


test("global task quota is disabled by default unless explicitly configured", async () => {
  const env = makeEnv();
  const create = (id, ip) => new Request("https://nebras.test/api/tasks", {
    method: "POST",
    headers: {
      ...appHeaders,
      "x-task-token": id[0].repeat(64),
      "CF-Connecting-IP": ip,
    },
    body: JSON.stringify({ id, idea: "اختبار عدم فرض سقف إجمالي افتراضي" }),
  });
  const first = await worker.fetch(create("1".repeat(32), "192.0.2.1"), env, {});
  const second = await worker.fetch(create("2".repeat(32), "198.51.100.2"), env, {});
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
});
test("worker refunds per-IP and global task quotas when Durable Object creation throws", async () => {
  const env = makeEnv();
  env.DAILY_TASK_LIMIT = "1";
  env.DAILY_GLOBAL_TASK_LIMIT = "1";
  let refunds = 0;
  env.COUNTER = {
    idFromName: (key) => key,
    get: () => ({
      fetch: async (url) => {
        if (new URL(url).pathname === "/refund") refunds += 1;
        return new Response("0", { status: 200 });
      },
    }),
  };
  env.TASKS = {
    idFromName: (id) => id,
    get: () => ({
      fetch: async (url) => {
        if (new URL(url).pathname === "/task") return new Response(JSON.stringify({ task: null }));
        throw new Error("simulated Durable Object failure");
      },
    }),
  };
  const response = await worker.fetch(new Request("https://nebras.test/api/tasks", {
    method: "POST",
    headers: { ...appHeaders, "x-task-token": "a".repeat(64), "CF-Connecting-IP": "192.0.2.9" },
    body: JSON.stringify({ id: "a".repeat(32), idea: "اختبار استرداد الحصة عند تعطل حفظ المهمة" }),
  }), env, {});
  assert.equal(response.status, 503);
  assert.equal(refunds, 2);
});
