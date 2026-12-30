const STAGES = [
  {
    id: "research",
    label: "الباحث",
    system: "أنت الباحث في فريق نبراس. حلل الطلب إلى هدف ومستخدمين ومتطلبات أساسية وقيود ومخاطر. لا تخترع حقائق. أخرج تقريرًا عمليًا بالعربية.",
  },
  {
    id: "design",
    label: "المصمم",
    system: "أنت مصمم المنتج في فريق نبراس. حوّل متطلبات الباحث إلى تجربة استخدام وشاشات وتدفق تنقل ومبادئ تصميم متناسقة. اذكر الحالات الفارغة والأخطاء وإمكانية الوصول.",
  },
  {
    id: "implementation",
    label: "المبرمج",
    system: "أنت مهندس البرمجيات في فريق نبراس. ضع خطة تنفيذ تقنية واضحة، بنية ملفات، واجهات، نماذج بيانات، وأجزاء كود نموذجية عند الحاجة. لا تدّع إنشاء ملفات أو تشغيل كود.",
  },
  {
    id: "review",
    label: "المراجع",
    system: "أنت مراجع أمني وتقني مستقل. راجع مخرجات الباحث والمصمم والمبرمج. استخرج العيوب والتناقضات ومخاطر الأمان والخصوصية، واكتب اختبارات قبول قابلة للتحقق. لا تقل إنك شغلت الاختبارات.",
  },
  {
    id: "delivery",
    label: "الناشر",
    system: "أنت مسؤول التسليم في فريق نبراس. اجمع المخرجات في خطة تسليم مرتبة، افصل المنجز المقترح عن الذي يحتاج تنفيذًا واختبارًا حقيقيًا، وحدد الخطوات التالية.",
  },
];

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

async function tokenDigest(token) {
  const bytes = new TextEncoder().encode(String(token || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function ownsTask(task, request) {
  const token = request.headers.get("x-task-token") || "";
  if (!task?.ownerTokenHash || !/^[a-f0-9]{64}$/.test(token)) return false;
  return (await tokenDigest(token)) === task.ownerTokenHash;
}

function publicTask(task) {
  if (!task) return null;
  return {
    id: task.id,
    idea: task.idea,
    status: task.status,
    currentStage: task.currentStage,
    completedStages: task.completedStages,
    totalStages: STAGES.length,
    outputs: task.outputs,
    history: task.history,
    error: task.error || null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

export class TeamTask {
  constructor(state, env) {
    this.state = state;
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/create") {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id || "");
      const idea = String(body.idea || "").trim();
      if (!/^[a-f0-9]{32}$/.test(id) || idea.length < 10 || idea.length > 4000 ||
          !/^[a-f0-9]{64}$/.test(String(body.ownerTokenHash || ""))) {
        return json({ error: "بيانات المهمة غير صالحة." }, 400);
      }
      const existing = await this.storage.get("task");
      if (existing) return json({ task: publicTask(existing) }, 200);
      const now = new Date().toISOString();
      const task = {
        id, idea, ownerTokenHash: body.ownerTokenHash, status: "queued", stageIndex: 0, currentStage: STAGES[0].label,
        completedStages: 0, outputs: {}, history: [{ stage: STAGES[0].label, status: "queued", at: now }],
        attempts: 0, error: null, createdAt: now, updatedAt: now,
      };
      await this.storage.put("task", task);
      await this.storage.setAlarm(Date.now() + 1000);
      return json({ task: publicTask(task) }, 202);
    }

    if (request.method === "GET" && url.pathname === "/task") {
      const task = await this.storage.get("task");
      if (!task) return json({ task: null });
      if (!(await ownsTask(task, request))) return json({ error: "رمز المهمة غير صحيح." }, 403);
      return json({ task: publicTask(task) });
    }

    if (request.method === "POST" && url.pathname === "/cancel") {
      const task = await this.storage.get("task");
      if (!task) return json({ error: "المهمة غير موجودة." }, 404);
      if (!(await ownsTask(task, request))) return json({ error: "رمز المهمة غير صحيح." }, 403);
      if (task.status === "completed" || task.status === "failed") return json({ task: publicTask(task) });
      task.status = "cancelled";
      task.updatedAt = new Date().toISOString();
      task.history.push({ stage: task.currentStage, status: "cancelled", at: task.updatedAt });
      await this.storage.put("task", task);
      await this.storage.deleteAlarm();
      return json({ task: publicTask(task) });
    }
    return json({ error: "مسار غير معروف." }, 404);
  }

  async alarm() {
    const now = Date.now();
    const leaseMs = 10 * 60 * 1000;
    const claimId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, "0")).join("");

    // Claim atomically: overlapping or duplicate alarms must not start the same stage.
    const claimed = await this.storage.transaction(async (txn) => {
      const current = await txn.get("task");
      if (!current || !["queued", "running"].includes(current.status)) return null;
      if (current.status === "running" && current.leaseUntil > now) return { busyUntil: current.leaseUntil };
      const stage = STAGES[current.stageIndex];
      if (!stage) {
        current.status = "completed";
        current.currentStage = "اكتملت المهمة";
        current.updatedAt = new Date().toISOString();
        delete current.leaseId;
        delete current.leaseUntil;
        await txn.put("task", current);
        return { completed: true };
      }
      current.status = "running";
      current.currentStage = stage.label;
      current.leaseId = claimId;
      current.leaseUntil = now + leaseMs;
      current.updatedAt = new Date().toISOString();
      current.history.push({ stage: stage.label, status: "running", at: current.updatedAt });
      await txn.put("task", current);
      return { task: current, stage };
    });

    if (!claimed) return;
    if (claimed.completed) {
      await this.storage.deleteAlarm();
      return;
    }
    if (claimed.busyUntil) {
      await this.storage.setAlarm(claimed.busyUntil);
      return;
    }

    const task = claimed.task;
    const stage = claimed.stage;
    // A lease alarm recovers a stage if the isolate dies before it commits a result.
    await this.storage.setAlarm(task.leaseUntil);
    const prior = STAGES.slice(0, task.stageIndex)
      .map((item) => "### " + item.label + "\n" + (task.outputs[item.id] || ""))
      .join("\n\n");
    const prompt = "طلب المستخدم:\n" + task.idea +
      (prior ? "\n\nمخرجات المراحل السابقة (اعتبرها مدخلات تحتاج مراجعة):\n" + prior : "") +
      "\n\nأخرج نتيجة هذه المرحلة فقط، بدقة وبالعربية. لا تدّع تنفيذ أدوات أو فحوص لم تحدث.";
    try {
      if (!this.env.GEMINI_API_KEY) throw new Error("مفتاح Gemini غير مضبوط على الخادم.");
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${this.env.GEMINI_MODEL || "gemini-3.5-flash-lite"}:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": this.env.GEMINI_API_KEY },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: stage.system }] },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
          }),
        },
      );
      const data = await response.json().catch(() => ({}));
      const latest = await this.storage.get("task");
      // Ignore stale responses, including results arriving after cancellation or lease takeover.
      if (!latest || latest.status !== "running" || latest.leaseId !== claimId) return;

      const result = (data.candidates?.[0]?.content?.parts || [])
        .filter((part) => !part.thought).map((part) => part.text || "").join("").trim();
      if (!response.ok || !result) {
        const reason = data.error?.message || `Gemini HTTP ${response.status}`;
        if (response.status === 429 || response.status >= 500) throw new Error(reason);
        task.status = "failed";
        task.error = reason;
        task.updatedAt = new Date().toISOString();
        task.history.push({ stage: stage.label, status: "failed", at: task.updatedAt, reason });
        delete task.leaseId;
        delete task.leaseUntil;
        await this.storage.put("task", task);
        await this.storage.deleteAlarm();
        return;
      }

      task.outputs[stage.id] = result.slice(0, 6000);
      task.completedStages = task.stageIndex + 1;
      task.stageIndex += 1;
      task.attempts = 0;
      task.error = null;
      delete task.leaseId;
      delete task.leaseUntil;
      task.updatedAt = new Date().toISOString();
      task.history.push({ stage: stage.label, status: "completed", at: task.updatedAt });
      if (task.stageIndex >= STAGES.length) {
        task.status = "completed";
        task.currentStage = "اكتملت المهمة";
      } else {
        task.status = "queued";
        task.currentStage = STAGES[task.stageIndex].label;
      }
      await this.storage.put("task", task);
      if (task.status === "queued") await this.storage.setAlarm(Date.now() + 1000);
      else await this.storage.deleteAlarm();
    } catch (error) {
      const latest = await this.storage.get("task");
      if (!latest || latest.status !== "running" || latest.leaseId !== claimId) return;
      task.attempts = (task.attempts || 0) + 1;
      task.error = String(error?.message || "تعذر تنفيذ المرحلة.");
      task.updatedAt = new Date().toISOString();
      task.history.push({ stage: stage.label, status: "retry", attempt: task.attempts, at: task.updatedAt, reason: task.error });
      delete task.leaseId;
      delete task.leaseUntil;
      if (task.attempts >= 3) {
        task.status = "failed";
        task.history.push({ stage: stage.label, status: "failed", at: task.updatedAt, reason: task.error });
      } else {
        task.status = "queued";
      }
      await this.storage.put("task", task);
      if (task.status === "queued") await this.storage.setAlarm(Date.now() + [10000, 30000, 90000][task.attempts - 1]);
      else await this.storage.deleteAlarm();
    }
  }
}
