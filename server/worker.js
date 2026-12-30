import { runTeam, buildStatus } from "./build.js";
import { handleGithubRequest } from "./github.js";
import { TeamTask } from "./tasks.js";

export { TeamTask };

// خادم نبراس: يحفظ مفتاح Gemini ولا يرسله أبدًا للمتصفح.
const TEAM = "أنت عضو في «فريق نبراس»، وهو فريق يساعد المستخدم على تحويل فكرة تطبيقه إلى تطبيق منشور على Google Play. أعضاء الفريق: نبراس (المدير)، الباحث (المتطلبات)، المبرمج (الكود)، سنا (الملفات)، المصمم، المراجع، الناشر. أجب بالعربية باختصار ووضوح، ولا تدّع تنفيذ شيء لم تنفذه: أنت تكتب نصوصًا وأكوادًا فقط ولا تستطيع فتح الملفات أو بناء التطبيق أو نشره.";
const ROLES = {
  nebras: "أنت نبراس مدير الفريق. افهم الفكرة، واسأل أسئلة قليلة عند الحاجة، ثم اكتب خطة قصيرة وحدد أي عضو يبدأ.",
  gpt: "أنت الباحث. اكتب متطلبات التطبيق والمستخدمين والمزايا الأساسية وما يؤجل.",
  gemini: "أنت المبرمج. اكتب كودًا كاملًا قابلًا للتشغيل واشرح أين يوضع.",
  sana: "أنت سنا المسؤولة عن الملفات. رفع ملفات ZIP وAPK غير متاح بعد، فساعد بالشرح فقط وقولي ذلك إن طُلب منك فحص ملف.",
  designer: "أنت المصمم. صف الشاشات والألوان والأيقونات النصية وفكرة الشعار.",
  reviewer: "أنت المراجع. ابحث عن الأخطاء والثغرات واقترح اختبارات.",
  publisher: "أنت الناشر. اكتب وصف المتجر واشرح متطلبات النشر على Google Play، ونبه إلى أن الشروط تتغير ويجب مراجعتها.",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function authorized(request, env, body = {}) {
  return env.PUBLIC_ACCESS === "yes" || (!!env.APP_CODE && (body.code === env.APP_CODE || request.headers.get("x-app-code") === env.APP_CODE));
}

async function tasks(request, env) {
  const url = new URL(request.url);
  if (!env.TASKS) return json({ error: "خدمة المهام غير مربوطة في إعدادات Cloudflare بعد." }, 503);
  let body = {};
  if (request.method === "POST") {
    body = await request.json().catch(() => null);
    if (!body) return json({ error: "طلب غير صالح." }, 400);
  }
  if (!authorized(request, env, body)) return json({ error: "رمز الدخول غير صحيح." }, 401);

  const match = url.pathname.match(/^\/api\/tasks\/([a-f0-9]{32})(?:\/(cancel))?$/);
  if (request.method === "POST" && url.pathname === "/api/tasks") {
    const idea = String(body.idea || "").trim();
    if (idea.length < 10 || idea.length > 4000) return json({ error: "اكتب فكرة من 10 إلى 4000 حرف." }, 400);
    const id = String(body.id || "");
    const ownerToken = request.headers.get("x-task-token") || "";
    if (!/^[a-f0-9]{32}$/.test(id) || !/^[a-f0-9]{64}$/.test(ownerToken)) {
      return json({ error: "بيانات استعادة المهمة غير صالحة." }, 400);
    }
    const tokenBytes = new TextEncoder().encode(ownerToken);
    const tokenDigest = await crypto.subtle.digest("SHA-256", tokenBytes);
    const ownerTokenHash = Array.from(new Uint8Array(tokenDigest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const stub = env.TASKS.get(env.TASKS.idFromName(id));

    // First make the task creation idempotent. A retry with the same identity
    // returns the existing task without consuming another daily quota slot.
    const existing = await stub.fetch("https://task/task", {
      headers: { "x-task-token": ownerToken },
    });
    if (existing.ok) {
      const payload = await existing.json();
      if (payload.task) return json(payload, 200);
    } else if (existing.status === 403) {
      return json({ error: "معرّف المهمة مستخدم برمز استعادة مختلف." }, 409);
    } else if (existing.status !== 410) {
      return new Response(existing.body, { status: existing.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }

    // Enforce a shared daily ceiling as well as the per-IP allowance.
    // This prevents rotating IP addresses from bypassing the isolated test cap.
    // A global cap is opt-in for production; the isolated test config sets it explicitly.
    const globalLimit = Number(env.DAILY_GLOBAL_TASK_LIMIT) || 0;
    const globalQuota = globalLimit > 0 ? await take(env, "task:global", globalLimit) : null;
    if (globalQuota && !globalQuota.ok) return json({ error: "وصلت بيئة الاختبار إلى الحد اليومي الإجمالي للمهام." }, 429);

    const limit = Number(env.DAILY_TASK_LIMIT) || 1;
    const quota = await take(env, "task:" + (request.headers.get("CF-Connecting-IP") || "unknown"), limit);
    if (!quota.ok) {
      if (globalQuota) await globalQuota.refund();
      return json({ error: `انتهت مهام الفريق المجانية اليوم (${limit}). حاول غدًا.` }, 429);
    }
    let created;
    try {
      created = await stub.fetch("https://task/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, idea, ownerTokenHash }),
      });
    } catch {
      // A failed Durable Object request must not consume either daily allowance.
      await Promise.all([quota.refund(), ...(globalQuota ? [globalQuota.refund()] : [])]);
      return json({ error: "تعذر حفظ المهمة على الخادم؛ لم نؤكد إنشاءها. أعد المحاولة بنفس بيانات الاستعادة." }, 503);
    }
    if (!created.ok) {
      await Promise.all([quota.refund(), ...(globalQuota ? [globalQuota.refund()] : [])]);
      return new Response(created.body, { status: created.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    const payload = await created.json().catch(() => ({}));
    if (created.status === 200) await Promise.all([quota.refund(), ...(globalQuota ? [globalQuota.refund()] : [])]);
    return json(payload, created.status);
  }
  if (!match) return json({ error: "المهمة غير موجودة." }, 404);
  const taskToken = request.headers.get("x-task-token") || "";
  if (!/^[a-f0-9]{64}$/.test(taskToken)) return json({ error: "رمز المهمة مفقود أو غير صالح." }, 403);
  const stub = env.TASKS.get(env.TASKS.idFromName(match[1]));
  const headers = { "x-task-token": taskToken };
  if (match[2] && request.method === "POST") return stub.fetch("https://task/cancel", { method: "POST", headers });
  if (request.method === "GET") return stub.fetch("https://task/task", { headers });
  return json({ error: "طريقة غير مسموحة." }, 405);
}

// عداد يومي لكل مستخدم (حسب عنوان IP)، محفوظ في Durable Object.
export class Counter {
  constructor(state) { this.storage = state.storage; }
  async fetch(request) {
    const url = new URL(request.url);
    const limit = Math.max(1, Number(url.searchParams.get("limit")) || 1);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const day = `${values.year}-${values.month}-${values.day}`;
    const refund = url.pathname === "/refund";

    // Serialize quota claims/refunds so simultaneous requests cannot overspend the daily allowance.
    const result = await this.storage.transaction(async (txn) => {
      const storedDay = await txn.get("day");
      let used = storedDay === day ? Number(await txn.get("used")) || 0 : 0;
      if (refund) {
        used = Math.max(0, used - 1);
      } else {
        if (used >= limit) return { limited: true, remaining: 0 };
        used += 1;
      }
      await txn.put("day", day);
      await txn.put("used", used);
      return { limited: false, remaining: Math.max(0, limit - used) };
    });

    if (result.limited) return new Response("limit", { status: 429 });
    return new Response(String(result.remaining));
  }
}

const DEFAULT_MODEL = "gemini-3.5-flash-lite";

async function gemini(env, system, contents) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL || DEFAULT_MODEL}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents }),
  });
  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
  return { res, data, text };
}

async function take(env, key, limit) {
  const counter = env.COUNTER.get(env.COUNTER.idFromName(key));
  const res = await counter.fetch(`https://counter/take?limit=${limit}`);
  return { ok: res.ok, remaining: res.ok ? Number(await res.text()) : 0, refund: () => counter.fetch(`https://counter/refund?limit=${limit}`) };
}

async function build(request, env, ctx) {
  if (!env.GEMINI_API_KEY || !env.GH_TOKEN) return json({ error: "الخادم لم يُضبط للبناء: أضف GEMINI_API_KEY و GH_TOKEN." }, 503);
  let body;
  try { body = await request.json(); } catch { return json({ error: "طلب غير صالح" }, 400); }
  if (!authorized(request, env, body)) return json({ error: "رمز الدخول غير صحيح" }, 401);
  const idea = String(body?.idea ?? "").trim().slice(0, 4000);
  if (idea.length < 10) return json({ error: "اكتب فكرة التطبيق بتفصيل أكثر." }, 400);
  const limit = Number(env.DAILY_BUILD_LIMIT) || 2;
  const quota = await take(env, "build:" + (request.headers.get("CF-Connecting-IP") || "unknown"), limit);
  if (!quota.ok) return json({ error: `انتهت تطبيقاتك المجانية اليوم (${limit}). عد غدًا.` }, 429);
  const ask = async (system, text) => {
    const { res, text: reply } = await gemini(env, system, [{ role: "user", parts: [{ text }] }]);
    if (res.status === 429) throw new Error("انتهت الحصة المجانية مؤقتًا، حاول لاحقًا.");
    if (!res.ok || !reply) throw new Error("النموذج لم يرد. حاول مرة أخرى.");
    return reply;
  };
  const { readable, done } = runTeam(env, idea, ask, quota.refund);
  ctx.waitUntil(done);
  return new Response(readable, { headers: { "content-type": "application/x-ndjson; charset=utf-8" } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Test-only deployments must not trigger GitHub Actions or APK builds.
    if (env.TEST_MODE === "true" && (url.pathname === "/api/github" || url.pathname === "/api/build" || url.pathname === "/api/status")) {
      return json({ error: "هذه الخدمة معطلة في بيئة الاختبار المعزولة." }, 404);
    }
    if (url.pathname === "/api/github") return handleGithubRequest(request, env);
    if (url.pathname === "/api/status") return json(await buildStatus(env, url.searchParams.get("id") || ""));
    if (url.pathname === "/api/build" && request.method === "POST") return build(request, env, ctx);
    if (url.pathname === "/api/tasks" || url.pathname.startsWith("/api/tasks/")) return tasks(request, env);
    if (url.pathname !== "/api/chat") return env.ASSETS.fetch(request);
    if (request.method !== "POST") return json({ error: "طريقة غير مسموحة" }, 405);
    const open = env.PUBLIC_ACCESS === "yes";
    if (!env.GEMINI_API_KEY || (!open && !env.APP_CODE)) return json({ error: "الخادم لم يُضبط بعد: أضف GEMINI_API_KEY و APP_CODE." }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: "طلب غير صالح" }, 400); }
    if (!authorized(request, env, body)) return json({ error: "رمز الدخول غير صحيح" }, 401);
    const role = Object.hasOwn(ROLES, body.room) ? ROLES[body.room] : null;
    const messages = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    if (!body || !role || !messages.length) return json({ error: "طلب غير صالح" }, 400);
    const contents = messages.map((m) => ({
      role: m.kind === "user" ? "user" : "model",
      parts: [{ text: String(m.text ?? "").slice(0, 8000) }],
    }));
    const plan = typeof body.plan === "string" && body.room !== "nebras" ? body.plan.slice(0, 6000) : "";
    const system = TEAM + "\n" + role + (plan ? "\nآخر خطة كتبها نبراس (للاستئناس):\n" + plan : "");
    const limit = Number(env.DAILY_LIMIT) || 5;
    const quota = await take(env, request.headers.get("CF-Connecting-IP") || "unknown", limit);
    if (!quota.ok) return json({ error: `انتهت رسائلك المجانية اليوم (${limit}). عد غدًا.` }, 429);
    const globalLimit = Number(env.DAILY_GLOBAL_LIMIT) || 0;
    let globalQuota = null;
    if (globalLimit > 0) {
      globalQuota = await take(env, "chat:global", globalLimit);
      if (!globalQuota.ok) {
        await quota.refund();
        return json({ error: "وصلت الخدمة إلى الحد اليومي الإجمالي للرسائل." }, 429);
      }
    }
    const { remaining } = quota;
    const fail = async (error, status) => {
      await Promise.all([quota.refund(), ...(globalQuota ? [globalQuota.refund()] : [])]);
      return json({ error }, status);
    };
    try {
      const { res, data, text: reply } = await gemini(env, system, contents);
      if (res.status === 429) return fail("انتهت الحصة المجانية مؤقتًا، حاول لاحقًا.", 429);
      if (!res.ok) return fail("خطأ من Gemini: " + (data.error?.message || res.status), 502);
      return reply ? json({ reply, remaining }) : fail("لم يصل رد من النموذج.", 502);
    } catch {
      return fail("تعذر الاتصال بالنموذج.", 502);
    }
  },
};
