const rooms = {
  nebras: { title: "مرحبًا بك في نبراس", desc: "أنا نبراس، مدير فريقك الذكي. أخبرني ماذا تريد أن ننجز اليوم؟", placeholder: "اسأل نبراس..." },
  gpt: { title: "غرفة الباحث", desc: "المتطلبات والمزايا والبحث في الفكرة.", placeholder: "اسأل الباحث..." },
  gemini: { title: "غرفة المبرمج", desc: "كتابة الأكواد وتحليلها وتصحيحها.", placeholder: "اكتب طلب البرمجة..." },
  sana: { title: "غرفة SANA", desc: "إرشاد حول ملفات ZIP وAPK (رفع الملفات لم يُفعّل بعد).", placeholder: "اسأل سنا..." },
  designer: { title: "غرفة المصمم", desc: "تصميم الشاشات والألوان وشعار التطبيق.", placeholder: "صف الشاشة المطلوبة..." },
  reviewer: { title: "غرفة المراجع", desc: "مراجعة التطبيق واكتشاف الأخطاء.", placeholder: "اكتب ما تريد مراجعته..." },
  publisher: { title: "غرفة الناشر", desc: "وصف المتجر وخطوات النشر على Google Play.", placeholder: "اكتب اسم تطبيقك وفكرته..." },
};
const $ = (id) => document.getElementById(id);
const input = $("messageInput"), messages = $("messages"), welcome = $("welcome"), notice = $("notice");
const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
let saved = {};
try { saved = JSON.parse(read("nebras-history")) || {}; } catch {}
const histories = Object.fromEntries(Object.keys(rooms).map((k) => [k, Array.isArray(saved[k]) ? saved[k] : []]));
let current = "nebras", code = read("nebras-code") || "";
const busy = new Set();

function render() {
  const list = histories[current];
  messages.innerHTML = "";
  for (const m of list) {
    const el = document.createElement("div");
    el.className = "message " + m.kind;
    el.textContent = m.text;
    messages.appendChild(el);
  }
  welcome.hidden = list.length > 0;
  notice.textContent = busy.has(current) ? "يكتب الآن..." : "لا تكتب أسرارًا أو بيانات شخصية. الردود قد تخطئ.";
  messages.lastElementChild?.scrollIntoView({ block: "nearest" });
}

function add(room, text, kind) {
  histories[room].push({ text, kind });
  histories[room] = histories[room].slice(-60);
  write("nebras-history", JSON.stringify(histories));
  if (room === current) render();
}

function openRoom(key) {
  current = key;
  $("roomTitle").textContent = rooms[key].title;
  $("roomDescription").textContent = rooms[key].desc;
  input.placeholder = rooms[key].placeholder;
  document.querySelectorAll(".team-member").forEach((b) => {
    const on = b.dataset.room === key;
    b.classList.toggle("active", on);
    if (on) b.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  render();
}

async function send(text) {
  const room = current;
  if (busy.has(room)) return false;
  add(room, text, "user");
  busy.add(room);
  render();
  try {
    const call = () => fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code, room,
        messages: histories[room].filter((m) => m.kind === "user" || m.kind === "reply").slice(-12),
        plan: histories.nebras.findLast((m) => m.kind === "reply")?.text,
      }),
    });
    let res = await call();
    if (res.status === 401) {
      code = (prompt("اكتب رمز الدخول") || "").trim();
      if (code) res = await call();
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { code = ""; write("nebras-code", ""); }
    else if (res.ok) write("nebras-code", code);
    busy.delete(room);
    add(room, data.reply || data.error || "تعذر الوصول إلى الخادم.", data.reply ? "reply" : "system");
    if (room === current && Number.isInteger(data.remaining)) notice.textContent = `باقي لك اليوم ${data.remaining}. لا تكتب أسرارًا أو بيانات شخصية.`;
  } catch {
    busy.delete(room);
    add(room, "تعذر الاتصال. تأكد من الإنترنت.", "system");
  }
  return true;
}

document.querySelectorAll(".team-member").forEach((b) => b.addEventListener("click", () => openRoom(b.dataset.room)));
$("homeButton").addEventListener("click", () => openRoom("nebras"));
$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = input.value.trim();
  if (!v || busy.has(current)) return;
  input.value = "";
  if (!(await send(v))) input.value = v;
});
input.addEventListener("input", () => { input.style.height = "42px"; input.style.height = Math.min(input.scrollHeight, 130) + "px"; });
openRoom("nebras");
