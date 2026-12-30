import test from "node:test";
import assert from "node:assert/strict";
import { handleGithubRequest } from "../server/github.js";

const env = { APP_CODE: "test-code", PUBLIC_ACCESS: "no" };
const request = (body, method = "POST") => new Request("https://worker/api/github", {
  method,
  headers: { "content-type": "application/json" },
  body: method === "POST" ? JSON.stringify(body) : undefined,
});
const mockFetch = async (fn, run) => {
  const original = globalThis.fetch;
  globalThis.fetch = fn;
  try { await run(); } finally { globalThis.fetch = original; }
};

test("bridge requires POST and a valid app code", async () => {
  const wrongMethod = await handleGithubRequest(request({}, "GET"), env);
  assert.equal(wrongMethod.status, 405);
  const denied = await handleGithubRequest(request({ action: "branches", code: "wrong" }), env);
  assert.equal(denied.status, 401);
});

test("bridge rejects refs outside the allowlist before contacting GitHub", async () => {
  await mockFetch(async () => { throw new Error("fetch must not run"); }, async () => {
    const response = await handleGithubRequest(request({
      action: "commits", code: "test-code", ref: "refs/pull/1/head",
    }), env);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /الفرع غير مسموح/);
  });
});

test("branches action returns only branch names and commit SHAs", async () => {
  await mockFetch(async (url) => {
    assert.match(String(url), /\/branches\?per_page=100$/);
    return Response.json([
      { name: "main", commit: { sha: "abc" }, protected: true },
      { name: "work/demo", commit: { sha: "def" } },
    ]);
  }, async () => {
    const response = await handleGithubRequest(request({ action: "branches", code: "test-code" }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { branches: [
      { name: "main", sha: "abc" }, { name: "work/demo", sha: "def" },
    ] });
  });
});

test("commits action bounds the limit and binds the requested ref", async () => {
  await mockFetch(async (url) => {
    assert.match(String(url), /\/commits\?sha=work%2Fnebras-agent-foundation&per_page=30$/);
    return Response.json([{ sha: "123", commit: { message: "test", committer: { date: "2026-12-30" } }, html_url: "https://github.com/example/commit/123" }]);
  }, async () => {
    const response = await handleGithubRequest(request({
      action: "commits", code: "test-code", ref: "work/nebras-agent-foundation", limit: 999,
    }), env);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.commits[0].sha, "123");
    assert.equal(data.commits[0].message, "test");
  });
});

test("file action decodes UTF-8 and rejects traversal and secret paths", async () => {
  let calls = 0;
  await mockFetch(async (url) => {
    calls += 1;
    assert.match(String(url), /\/contents\/docs\/guide\.txt\?ref=main$/);
    return Response.json({
      type: "file", path: "docs/guide.txt", name: "guide.txt", sha: "blob",
      size: 5, content: Buffer.from("مرحبا").toString("base64"),
    });
  }, async () => {
    const good = await handleGithubRequest(request({
      action: "file", code: "test-code", path: "docs/guide.txt",
    }), env);
    assert.equal(good.status, 200);
    assert.equal((await good.json()).content, "مرحبا");

    const traversal = await handleGithubRequest(request({
      action: "file", code: "test-code", path: "../.env",
    }), env);
    assert.equal(traversal.status, 400);
    const secret = await handleGithubRequest(request({
      action: "file", code: "test-code", path: "config/secrets/token.txt",
    }), env);
    assert.equal(secret.status, 400);
    assert.equal(calls, 1);
  });
});

test("GitHub 404 stays 404 while upstream failures become 502", async () => {
  await mockFetch(async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }), async () => {
    const response = await handleGithubRequest(request({
      action: "commits", code: "test-code",
    }), env);
    assert.equal(response.status, 404);
  });
  await mockFetch(async () => new Response(JSON.stringify({ message: "rate limited" }), { status: 403 }), async () => {
    const response = await handleGithubRequest(request({
      action: "commits", code: "test-code",
    }), env);
    assert.equal(response.status, 502);
  });
});
