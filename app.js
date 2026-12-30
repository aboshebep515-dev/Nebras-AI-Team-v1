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
const write = (k, v) => { try { localStorage.setItem(k, v); return true; } catch { return false; } };
const remove = (k) => { try { localStorage.removeItem(k); } catch {} };
function readTaskRecovery() {
  try {
    const value = JSON.parse(read("nebras-task-recovery") || "null");
    if (value && /^[a-f0-9]{32}$/.test(value.id) && /^[a-f0-9]{64}$/.test(value.token)) return value;
  } catch {}
  return null;
}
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
    if (m.url?.startsWith("https://github.com/")) {
      const a = document.createElement("a");
      a.href = m.url;
      a.textContent = "⬇️ حمّل APK";
      el.append(document.createElement("br"), a);
    }
    messages.appendChild(el);
  }
  welcome.hidden = list.length > 0;
  notice.textContent = busy.has(current) ? "يكتب الآن..." : "لا تكتب أسرارًا أو بيانات شخصية. الردود قد تخطئ.";
  messages.lastElementChild?.scrollIntoView({ block: "nearest" });
}

function add(room, text, kind, url) {
  histories[room].push({ text, kind, url });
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
  $("buildButton").hidden = key !== "nebras";
  $("teamTaskButton").hidden = key !== "nebras";
  $("taskPanel").hidden = key !== "nebras" || !read("nebras-task-id") || !read("nebras-task-token");
  render();
}

// ينتظر انتهاء البناء على GitHub ثم يسلّم رابط التحميل.
async function watchBuild(id) {
  write("nebras-pending", id);
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 15000));
    const s = await fetch("/api/status?id=" + id).then((r) => r.json()).catch(() => ({}));
    if (s.state === "ready") { write("nebras-pending", ""); return add("nebras", "تطبيقك جاهز 🎉 (نسخة تجريبية)", "system", s.url); }
    if (s.state === "failed") { write("nebras-pending", ""); return add("nebras", "فشل بناء التطبيق. حاول مرة أخرى.", "system"); }
  }
  add("nebras", "البناء تأخر. أعد فتح الصفحة لاحقًا للمتابعة.", "system");
}

async function buildApp() {
  const idea = input.value.trim() || histories.nebras.findLast((m) => m.kind === "user")?.text || "";
  if (idea.length < 10) return add("nebras", "اكتب فكرة تطبيقك في الخانة أولًا ثم اضغط الزر.", "system");
  const button = $("buildButton");
  button.disabled = true;
  input.value = "";
  add("nebras", idea, "user");
  try {
    const call = () => fetch("/api/build", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, idea }) });
    let res = await call();
    if (res.status === 401) {
      code = (prompt("اكتب رمز الدخول") || "").trim();
      if (code) res = await call();
    }
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "تعذر الوصول إلى الخادم.");
    write("nebras-code", code);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "", id = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const event = JSON.parse(line);
        if (event.error) throw new Error(event.error);
        if (event.step) add("nebras", event.step, "system");
        if (event.id) id = event.id;
      }
    }
    if (!id) throw new Error("انقطع الاتصال قبل بدء البناء.");
    await watchBuild(id);
  } catch (e) {
    add("nebras", e.message, "system");
  } finally {
    button.disabled = false;
  }
}


const taskLabels = ["الباحث", "المصمم", "المبرمج", "المراجع", "الناشر"];
let taskPolling = false;
let storedTaskRecovery = readTaskRecovery();
let activeTaskId = storedTaskRecovery?.id || read("nebras-task-id") || "";
let activeTaskToken = storedTaskRecovery?.token || read("nebras-task-token") || "";
if (!activeTaskToken || !/^[a-f0-9]{64}$/.test(activeTaskToken)) {
  activeTaskId = "";
  activeTaskToken = "";
  write("nebras-task-id", "");
  write("nebras-task-token", "");
  write("nebras-task-pending-idea", "");
  remove("nebras-task-recovery");
}

function renderTask(task) {
  if (!task) return;
  lastTaskStatus = task.status;
  $("taskPanel").hidden = false;
  $("taskTitle").textContent = "مهمة فريق نبراس";
  const statusNames = { queued: "قيد الانتظار", running: "قيد التنفيذ", completed: "اكتملت المهمة", failed: "تعذرت المهمة", cancelled: "أُلغيت المهمة", needs_review: "تحتاج مراجعة قبل إعادة المحاولة" };
  $("taskStatus").textContent = (statusNames[task.status] || task.status) +
    (task.currentStage ? " — يعمل الآن: " + task.currentStage : "") +
    (task.error ? " — " + task.error : "");
  const total = task.totalStages || taskLabels.length;
  const done = Math.min(task.completedStages || 0, total);
  $("taskProgressBar").style.width = Math.round(done / total * 100) + "%";
  const results = $("taskResults");
  results.replaceChildren();
  for (const [key, label] of [["research","الباحث"],["design","المصمم"],["implementation","المبرمج"],["review","المراجع"],["delivery","الناشر"]]) {
    if (!task.outputs?.[key]) continue;
    const details = document.createElement("details");
    details.className = "task-output";
    const summary = document.createElement("summary");
    summary.textContent = label + " — اكتمل";
    const pre = document.createElement("pre");
    pre.textContent = task.outputs[key];
    details.append(summary, pre);
    results.append(details);
  }
  $("cancelTaskButton").hidden = ["completed","failed","cancelled","needs_review"].includes(task.status);
}

async function taskFetch(path, method = "GET", body) {
  const call = () => fetch(path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-app-code": code,
      ...(activeTaskToken ? { "x-task-token": activeTaskToken } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let response = await call();
  if (response.status === 401) {
    code = (prompt("اكتب رمز الدخول") || "").trim();
    if (code) response = await call();
    else throw new Error("يلزم رمز الدخول لتشغيل مهام الفريق.");
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || "تعذر الاتصال بخدمة المهام.");
  }
  write("nebras-code", code);
  return response.json();
}

async function pollTeamTask() {
  if (taskPolling || !activeTaskId || !activeTaskToken) return;
  taskPolling = true;
  let networkFailures = 0;
  try {
    while (activeTaskId) {
      try {
        const data = await taskFetch("/api/tasks/" + activeTaskId);
        const task = data.task;
        if (!task) throw new Error("المهمة غير موجودة.");
        networkFailures = 0;
        renderTask(task);
        if (["completed","failed","cancelled","needs_review"].includes(task.status)) return;
        await new Promise((resolve) => setTimeout(resolve, 12000));
      } catch (error) {
        const permanent = /رمز المهمة|المهمة غير موجودة|انتهت صلاحية|غير صالح/.test(error.message);
        if (permanent) {
          $("taskStatus").textContent = error.message + " — تعذر استعادة هذه المهمة.";
          if (/انتهت صلاحية|المهمة غير موجودة|رمز المهمة/.test(error.message)) {
            activeTaskId = ""; activeTaskToken = ""; storedTaskRecovery = null;
            write("nebras-task-id", ""); write("nebras-task-token", "");
            write("nebras-task-pending-idea", ""); remove("nebras-task-recovery");
          }
          return;
        }
        networkFailures += 1;
        const delay = Math.min(60000, 5000 * (2 ** Math.min(networkFailures - 1, 4)));
        $("taskStatus").textContent = "انقطع الاتصال؛ سأحاول استعادة متابعة المهمة تلقائيًا خلال " +
          Math.ceil(delay / 1000) + " ثانية. لا تبدأ مهمة أخرى الآن.";
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  } finally {
    taskPolling = false;
  }
}

function randomHex(bytes) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function startTeamTask() {
  const pendingIdea = storedTaskRecovery?.idea || read("nebras-task-pending-idea") || "";
  const resumingCreate = Boolean(pendingIdea && activeTaskId && activeTaskToken);
  if (activeTaskId && activeTaskToken && !resumingCreate &&
      !["completed", "failed", "cancelled", "needs_review"].includes(lastTaskStatus)) {
    add("nebras", "هناك مهمة سابقة لم يصلنا تأكيد انتهائها بعد. لن أستبدل رمز استعادتها أو أبدأ مهمة ثانية؛ سأتحقق من حالتها أولًا.", "system");
    pollTeamTask();
    return;
  }
  const idea = pendingIdea || input.value.trim() || histories.nebras.findLast((m) => m.kind === "user")?.text || "";
  if (idea.length < 10) return add("nebras", "اكتب وصف المهمة في خانة الرسالة أولًا.", "system");
  if (!crypto?.getRandomValues) return add("nebras", "هذا المتصفح لا يدعم إنشاء رمز استعادة آمن؛ حدّث المتصفح أولًا.", "system");
  const button = $("teamTaskButton");
  button.disabled = true;
  input.value = "";
  if (!resumingCreate) add("nebras", idea, "user");

  // Persist the complete recovery tuple before the first network request.
  // After a lost response or page reload, retry with the exact same ID/token/idea.
  if (!resumingCreate) {
    lastTaskStatus = "";
    activeTaskId = randomHex(16);
    activeTaskToken = randomHex(32);
    write("nebras-task-id", activeTaskId);
    write("nebras-task-token", activeTaskToken);
  }
  const recoveryRecord = JSON.stringify({ id: activeTaskId, token: activeTaskToken, idea });
  if (!write("nebras-task-recovery", recoveryRecord)) {
    activeTaskId = ""; activeTaskToken = "";
    write("nebras-task-id", ""); write("nebras-task-token", "");
    add("nebras", "تعذر حفظ بيانات استعادة المهمة على هذا الهاتف؛ لم أرسل الطلب حتى لا نفقد إمكانية استعادته بأمان. تحقق من مساحة التخزين أو إعدادات المتصفح ثم أعد المحاولة.", "system");
    button.disabled = false;
    return;
  }
  storedTaskRecovery = { id: activeTaskId, token: activeTaskToken, idea };
  write("nebras-task-id", activeTaskId);
  write("nebras-task-token", activeTaskToken);
  write("nebras-task-pending-idea", idea);

  try {
    let data;
    let lastError;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        data = await taskFetch("/api/tasks", "POST", { idea, id: activeTaskId });
        break;
      } catch (error) {
        lastError = error;
        if (/رمز الدخول|انتهت مهام الفريق|فكرة من 10/.test(error.message)) throw error;
        if (attempt === 4) throw error;
        const delay = Math.min(30000, 3000 * (2 ** attempt));
        $("taskStatus").textContent = "نتحقق من إنشاء المهمة بأمان؛ سأعيد المحاولة بنفس رمز الاستعادة خلال " +
          Math.ceil(delay / 1000) + " ثانية.";
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    if (!data?.task?.id || data.task.id !== activeTaskId) {
      throw lastError || new Error("لم يؤكد الخادم إنشاء المهمة.");
    }
    storedTaskRecovery = { id: activeTaskId, token: activeTaskToken, idea: "" };
    write("nebras-task-recovery", JSON.stringify(storedTaskRecovery));
    write("nebras-task-pending-idea", "");
    renderTask(data.task);
    pollTeamTask();
  } catch (error) {
    add("nebras", error.message + " احتفظت ببيانات الاستعادة؛ يمكنك إعادة المحاولة دون إنشاء مهمة مكررة.", "system");
  } finally {
    button.disabled = false;
  }
}

async function cancelTeamTask() {
  if (!activeTaskId) return;
  try {
    const data = await taskFetch("/api/tasks/" + activeTaskId + "/cancel", "POST", {});
    renderTask(data.task);
  } catch (error) {
    $("taskStatus").textContent = error.message;
  }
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
$("buildButton").addEventListener("click", buildApp);
$("teamTaskButton").addEventListener("click", startTeamTask);
$("cancelTaskButton").addEventListener("click", cancelTeamTask);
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
if (read("nebras-pending")) watchBuild(read("nebras-pending"));
if ((storedTaskRecovery?.idea || read("nebras-task-pending-idea")) && activeTaskId && activeTaskToken) startTeamTask();
else if (activeTaskId) pollTeamTask();
window.addEventListener("online", () => { if (activeTaskId) pollTeamTask(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && activeTaskId) pollTeamTask();
});
