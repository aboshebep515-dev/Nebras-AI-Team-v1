const OWNER = "aboshebep515-dev";
const REPO = "Nebras-AI-Team-v1";
const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
const ALLOWED_REFS = new Set(["main", "feature/sana-github-bridge", "work/nebras-agent-foundation"]);

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

async function github(path) {
  const response = await fetch(API + path, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "nebras-sana-github-bridge",
      "x-github-api-version": "2022-11-28",
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || `GitHub returned ${response.status}`);
    error.status = response.status === 404 ? 404 : 502;
    throw error;
  }
  return data;
}

function decodeText(base64) {
  const binary = atob(String(base64 || "").replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export async function handleGithubRequest(request, env) {
  if (request.method !== "POST") return json({ error: "استخدم POST." }, 405);

  let body;
  try { body = await request.json(); }
  catch { return json({ error: "طلب غير صالح." }, 400); }

  if (env.PUBLIC_ACCESS !== "yes" && (!env.APP_CODE || body?.code !== env.APP_CODE)) {
    return json({ error: "رمز الدخول غير صحيح." }, 401);
  }

  const action = String(body?.action || "");
  const ref = String(body?.ref || "main");
  if (!ALLOWED_REFS.has(ref)) return json({ error: "الفرع غير مسموح." }, 400);

  try {
    if (action === "branches") {
      const data = await github("/branches?per_page=100");
      return json({ branches: data.map((b) => ({ name: b.name, sha: b.commit?.sha })) });
    }

    if (action === "commits") {
      const limit = Math.min(30, Math.max(1, Number(body?.limit) || 15));
      const data = await github(`/commits?sha=${encodeURIComponent(ref)}&per_page=${limit}`);
      return json({ commits: data.map((c) => ({
        sha: c.sha,
        message: c.commit?.message || "",
        date: c.commit?.committer?.date || c.commit?.author?.date || null,
        url: c.html_url || null,
      })) });
    }

    if (action === "tree") {
      const data = await github(`/git/trees/${encodeURIComponent(ref)}?recursive=1`);
      if (data.truncated) return json({ error: "قائمة الملفات أكبر من حد GitHub لهذا الطلب." }, 502);
      return json({ ref, files: (data.tree || [])
        .filter((item) => item.type === "blob")
        .map((item) => ({ path: item.path, size: item.size || 0, sha: item.sha })) });
    }

    if (action === "file") {
      const path = String(body?.path || "").replace(/^\/+/, "");
      if (!path || path.split("/").some((part) => !part || part === "." || part === "..") ||
          /(^|\/)(\.env|secrets?)(\/|$)/i.test(path)) {
        return json({ error: "مسار الملف غير صالح." }, 400);
      }
      const data = await github(`/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`);
      if (Array.isArray(data) || data.type !== "file") return json({ error: "المسار ليس ملفًا نصيًا." }, 400);
      if ((data.size || 0) > 150000) return json({ error: "الملف أكبر من الحد المسموح للقراءة." }, 413);
      let content;
      try { content = decodeText(data.content); }
      catch { return json({ error: "تعذر قراءة الملف كنص UTF-8." }, 415); }
      return json({ path: data.path, name: data.name, sha: data.sha, size: data.size, content });
    }

    return json({ error: "عملية GitHub غير معروفة." }, 400);
  } catch (error) {
    return json({ error: error.message || "تعذر الاتصال بـ GitHub." }, error.status || 502);
  }
}
