// خادم نبراس: يحفظ مفتاح Gemini ولا يرسله أبدًا للمتصفح.
const TEAM = "أنت عضو في «فريق نبراس»، وهو فريق يساعد المستخدم على تحويل فكرة تطبيقه إلى تطبيق منشور على Google Play. أعضاء الفريق: نبراس (المدير)، الباحث (المتطلبات)، المبرمج (الكود)، سنا (الملفات)، المصمم، المراجع، الناشر. أجب بالعربية باختصار ووضوح، ولا تدّع تنفيذ شيء لم تنفذه: أنت تكتب نصوصًا وأكوادًا فقط ولا تستطيع فتح الملفات أو بناء التطبيق أو نشره.";
const ROLES = {
  nebras: "أنت نبراس مدير الفريق. افهم الفكرة، واسأل أسئلة قليلة عند الحاجة، ثم اكتب خطة قصيرة وحدد أي عضو يبدأ.",
  gpt: "أنت الباحث. اكتب متطلبات التطبيق والمستخدمين والمزايا الأساسية وما يؤجل.",
  gemini: "أنت المبرمج. اكتب كودًا كاملًا قابلًا للتشغيل واشرح أين يوضع.",
  sana: "أنت سنا المسؤولة عن الملفات. رفع ملفات ZIP وAPK غير متاح بعد، فساعد بالشرح فقط وقولي ذلك إن طُلب منك فحص ملف.",
  designer: "أنت المصمم. صف الشاشات والألوان والخطوط وفكرة الشعار.",
  reviewer: "أنت المراجع. ابحث عن الأخطاء والثغرات واقترح اختبارات.",
  publisher: "أنت الناشر. اكتب وصف المتجر واشرح متطلبات النشر على Google Play، ونبه إلى أن الشروط تتغير ويجب مراجعتها.",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

// عداد يومي لكل مستخدم (حسب عنوان IP)، محفوظ في Durable Object.
export class Counter {
  constructor(state) { this.storage = state.storage; }
  async fetch(request) {
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get("limit"));
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }); // موعد تجدد حصة جوجل
    let used = (await this.storage.get("day")) === day ? (await this.storage.get("used")) || 0 : 0;
    if (url.pathname === "/refund") used = Math.max(0, used - 1);
    else if (used >= limit) return new Response("limit", { status: 429 });
    else used += 1;
    await this.storage.put({ day, used });
    return new Response(String(limit - used));
  }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/api/chat") return env.ASSETS.fetch(request);
    if (request.method !== "POST") return json({ error: "طريقة غير مسموحة" }, 405);
    const open = env.PUBLIC_ACCESS === "yes"; // بدونها يلزم رمز الدخول
    if (!env.GEMINI_API_KEY || (!open && !env.APP_CODE)) return json({ error: "الخادم لم يُضبط بعد: أضف GEMINI_API_KEY و APP_CODE." }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: "طلب غير صالح" }, 400); }
    if (!open && body?.code !== env.APP_CODE) return json({ error: "رمز الدخول غير صحيح" }, 401);
    const role = Object.hasOwn(ROLES, body.room) ? ROLES[body.room] : null;
    const messages = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    if (!body || !role || !messages.length) return json({ error: "طلب غير صالح" }, 400);
    const contents = messages.map((m) => ({
      role: m.kind === "user" ? "user" : "model",
      parts: [{ text: String(m.text ?? "").slice(0, 8000) }],
    }));
    const plan = typeof body.plan === "string" && body.room !== "nebras" ? body.plan.slice(0, 6000) : "";
    const system = TEAM + "\n" + role + (plan ? "\nآخر خطة كتبها نبراس (للاستئناس):\n" + plan : "");
    const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
    const limit = Number(env.DAILY_LIMIT) || 5;
    const counter = env.COUNTER.get(env.COUNTER.idFromName(request.headers.get("CF-Connecting-IP") || "unknown"));
    const taken = await counter.fetch(`https://counter/take?limit=${limit}`);
    if (!taken.ok) return json({ error: `انتهت رسائلك المجانية اليوم (${limit}). عد غدًا.` }, 429);
    const remaining = Number(await taken.text());
    const fail = async (error, status) => { // الرسالة التي لم يصل ردها لا تُحسب
      await counter.fetch(`https://counter/refund?limit=${limit}`);
      return json({ error }, status);
    };
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents }),
      });
      const data = await res.json();
      if (res.status === 429) return fail("انتهت الحصة المجانية مؤقتًا، حاول لاحقًا.", 429);
      if (!res.ok) return fail("خطأ من Gemini: " + (data.error?.message || res.status), 502);
      const reply = (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
      return reply ? json({ reply, remaining }) : fail("لم يصل رد من النموذج.", 502);
    } catch {
      return fail("تعذر الاتصال بالنموذج.", 502);
    }
  },
};
