// خط الشغل: الباحث ← المصمم ← المبرمج ← المراجع ← سنا (بناء APK على GitHub).
const repoApi = (env) => `https://api.github.com/repos/${env.GITHUB_REPO || "aboshebep515-dev/Nebras-AI-Team-v1"}`;
const gh = (env, path, init = {}) => fetch(repoApi(env) + path, {
  ...init,
  headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "nebras-team" },
});

const HTML_RULES = "التطبيق ملف index.html واحد كامل بالعربية (CSS و JavaScript داخله)، يعمل دون إنترنت داخل WebView، بلا أي روابط أو مكتبات خارجية، ويحفظ البيانات في localStorage، ومناسب لشاشة الموبايل. أعد الملف فقط بدون أي شرح.";

export function extractHtml(text) {
  const start = text.search(/<!doctype html|<html/i);
  const end = text.toLowerCase().lastIndexOf("</html>");
  return start >= 0 && end > start ? text.slice(start, end + 7) : null;
}

async function pack(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// يبث سطر JSON عند كل خطوة حتى يرى المستخدم من يعمل الآن.
export function runTeam(env, idea, ask, onFail) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const say = (obj) => writer.write(enc.encode(JSON.stringify(obj) + "\n")).catch(() => {});
  const done = (async () => {
    try {
      say({ step: "الباحث يحدد المتطلبات..." });
      const specs = await ask("أنت باحث متطلبات. اكتب في السطر الأول اسمًا قصيرًا للتطبيق فقط، ثم متطلبات نسخة أولى بسيطة جدًا. ما لا يمكن تنفيذه دون إنترنت أو خادم احذفه واذكر ذلك.", idea);
      say({ step: "المصمم يصمم الشاشات..." });
      const design = await ask("أنت مصمم تطبيقات. صف باختصار الشاشات والألوان والأيقونات النصية.", specs);
      say({ step: "المبرمج يكتب التطبيق..." });
      const first = extractHtml(await ask("أنت مبرمج. " + HTML_RULES, `الفكرة:\n${idea}\n\nالمتطلبات:\n${specs}\n\nالتصميم:\n${design}`));
      if (!first) throw new Error("المبرمج لم يكتب تطبيقًا كاملًا. جرّب فكرة أبسط.");
      say({ step: "المراجع يفحص الكود..." });
      const html = extractHtml(await ask("أنت مراجع كود. أصلح الأخطاء والأزرار التي لا تعمل. " + HTML_RULES, `المتطلبات:\n${specs}\n\nالكود:\n${first}`)) || first;
      say({ step: "سنا تبني ملف APK..." });
      const packed = await pack(html);
      if (packed.length > 60000) throw new Error("التطبيق أكبر من الحد. جرّب فكرة أبسط.");
      const id = "a" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      const name = specs.split("\n")[0].replace(/[^\p{L}\p{M}\p{N} ]/gu, "").trim().slice(0, 30) || "تطبيق نبراس";
      const res = await gh(env, "/actions/workflows/build-apk.yml/dispatches", {
        method: "POST", body: JSON.stringify({ ref: "main", inputs: { id, name, html: packed } }),
      });
      if (!res.ok) throw new Error(`تعذر بدء البناء (GitHub ${res.status}).`);
      await say({ id, name });
    } catch (e) {
      await onFail();
      await say({ error: e.message || "حدث خطأ." });
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  return { readable, done };
}

export async function buildStatus(env, id) {
  if (!/^a[0-9a-f]{12}$/.test(id)) return { state: "failed" };
  const rel = await gh(env, `/releases/tags/app-${id}`);
  if (rel.ok) {
    const url = (await rel.json()).assets?.[0]?.browser_download_url;
    if (url) return { state: "ready", url };
  }
  const runs = await gh(env, "/actions/workflows/build-apk.yml/runs?per_page=50&event=workflow_dispatch");
  const run = runs.ok && (await runs.json()).workflow_runs?.find((r) => r.display_title === `build ${id}`);
  return { state: run && run.status === "completed" && run.conclusion !== "success" ? "failed" : "building" };
}
