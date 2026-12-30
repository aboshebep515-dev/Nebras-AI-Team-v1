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

const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GEMINI_TIMEOUT_MS = 7 * 60 * 1000;
const taskExpiry = (task) => Date.parse(task.expiresAt || (Date.parse(task.createdAt) + TASK_TTL_MS));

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
    expiresAt: new Date(taskExpiry(task)).toISOString(),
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
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const task = {
        id, idea, ownerTokenHash: body.ownerTokenHash, status: "queued", stageIndex: 0, currentStage: STAGES[0].label,
        completedStages: 0, outputs: {}, history: [{ stage: STAGES[0].label, status: "queued", at: now }],
        attempts: 0, error: null, createdAt: now, updatedAt: now, expiresAt: new Date(nowMs + TASK_TTL_MS).toISOString(),
      };
      const outcome = await this.storage.transaction(async (txn) => {
        const existing = await txn.get("task");
        if (existing && taskExpiry(existing) > nowMs) {
          if (existing.id !== id || existing.ownerTokenHash !== body.ownerTokenHash) {
            return { conflict: true, task: null };
          }
          return { conflict: false, task: existing, created: false };
        }
        await txn.put("task", task);
        return { conflict: false, task, created: true };
      });
      if (outcome.conflict) return json({ error: "معرّف المهمة مستخدم بالفعل." }, 409);
      if (outcome.created) await this.storage.setAlarm(Date.now() + 1000);
      return json({ task: publicTask(outcome.task) }, outcome.created ? 202 : 200);
    }

    if (request.method === "GET" && url.pathname === "/task") {
      const task = await this.storage.get("task");
      if (!task) return json({ task: null });
      if (taskExpiry(task) <= Date.now()) {
        await this.storage.delete("task");
        await this.storage.deleteAlarm();
        return json({ error: "انتهت صلاحية المهمة وتم تنظيف بياناتها." }, 410);
      }
      if (!(await ownsTask(task, request))) return json({ error: "رمز المهمة غير صحيح." }, 403);
      if (["completed", "failed", "cancelled", "needs_review"].includes(task.status)) await this.storage.setAlarm(taskExpiry(task));
      return json({ task: publicTask(task) });
    }

    if (request.method === "POST" && url.pathname === "/cancel") {
      const token = request.headers.get("x-task-token") || "";
      if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "رمز المهمة غير صحيح." }, 403);
      const digest = await tokenDigest(token);
      const result = await this.storage.transaction(async (txn) => {
        const task = await txn.get("task");
        if (!task) return { status: 404, body: { error: "المهمة غير موجودة." } };
        if (taskExpiry(task) <= Date.now()) {
          await txn.delete("task");
          return { status: 410, body: { error: "انتهت صلاحية المهمة وتم تنظيف بياناتها." } };
        }
        if (digest !== task.ownerTokenHash) return { status: 403, body: { error: "رمز المهمة غير صحيح." } };
        if (["completed", "failed", "cancelled", "needs_review"].includes(task.status)) return { status: 200, body: { task: publicTask(task) } };
        task.status = "cancelled";
        task.updatedAt = new Date().toISOString();
        task.history.push({ stage: task.currentStage, status: "cancelled", at: task.updatedAt });
        delete task.leaseId;
        delete task.leaseUntil;
        await txn.put("task", task);
        return { status: 200, body: { task: publicTask(task) } };
      });
      if (result.status === 410) await this.storage.deleteAlarm();
      if (result.body.task && ["completed", "failed", "cancelled", "needs_review"].includes(result.body.task.status)) {
        const current = await this.storage.get("task");
        if (current) await this.storage.setAlarm(taskExpiry(current));
      }
      return json(result.body, result.status);
    }
    return json({ error: "مسار غير معروف." }, 404);
  }

  async alarm() {
    const now = Date.now();
    const leaseMs = 8 * 60 * 1000;
    const claimId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, "0")).join("");

    // Claim atomically: overlapping or duplicate alarms must not start the same stage.
    const claimed = await this.storage.transaction(async (txn) => {
      const current = await txn.get("task");
      if (!current) return null;
      if (taskExpiry(current) <= now) {
        await txn.delete("task");
        return { expired: true };
      }
      if (!["queued", "running"].includes(current.status)) return null;
      if (current.status === "running" && current.leaseUntil > now) return { busyUntil: current.leaseUntil };
      if (current.status === "running" && current.leaseUntil <= now) {
        // The previous request may still be processing at Gemini even if our lease expired.
        // Never auto-submit the same stage again when its outcome is unknown.
        current.status = "needs_review";
        current.error = "انتهت مهلة حجز المرحلة دون تأكيد نتيجتها؛ أوقفنا إعادة الإرسال التلقائي لتجنب طلب Gemini مكرر.";
        current.updatedAt = new Date().toISOString();
        current.history.push({ stage: current.currentStage, status: "needs_review", at: current.updatedAt, reason: current.error });
        delete current.leaseId;
        delete current.leaseUntil;
        await txn.put("task", current);
        return { needsReview: true, task: current };
      }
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
    if (claimed.expired) {
      await this.storage.deleteAlarm();
      return;
    }
    if (claimed.completed) {
      await this.storage.deleteAlarm();
      return;
    }
    if (claimed.needsReview) {
      await this.storage.setAlarm(taskExpiry(claimed.task));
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
          signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: stage.system }] },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
          }),
        },
      );
      const data = await response.json().catch(() => ({}));
      const result = (data.candidates?.[0]?.content?.parts || [])
        .filter((part) => !part.thought).map((part) => part.text || "").join("").trim();
      if (!response.ok || !result) {
        const reason = data.error?.message || `Gemini HTTP ${response.status}`;
        if (response.status === 429) throw new Error(reason);
        if (response.status >= 500) throw Object.assign(new Error(reason), { uncertainGeminiOutcome: true });
        const failed = await this.storage.transaction(async (txn) => {
          const current = await txn.get("task");
          if (!current || current.status !== "running" || current.leaseId !== claimId) return null;
          current.status = "failed";
          current.error = reason;
          current.updatedAt = new Date().toISOString();
          current.history.push({ stage: stage.label, status: "failed", at: current.updatedAt, reason });
          delete current.leaseId;
          delete current.leaseUntil;
          await txn.put("task", current);
          return current;
        });
        if (failed) await this.storage.setAlarm(Date.parse(failed.expiresAt));
        return;
      }

      // Commit only if this exact lease still owns the running stage.
      // The check and write are one atomic transaction with cancellation.
      const committed = await this.storage.transaction(async (txn) => {
        const current = await txn.get("task");
        if (!current || current.status !== "running" || current.leaseId !== claimId) return null;
        current.outputs[stage.id] = result.slice(0, 6000);
        current.completedStages = current.stageIndex + 1;
        current.stageIndex += 1;
        current.attempts = 0;
        current.error = null;
        delete current.leaseId;
        delete current.leaseUntil;
        current.updatedAt = new Date().toISOString();
        current.history.push({ stage: stage.label, status: "completed", at: current.updatedAt });
        if (current.stageIndex >= STAGES.length) {
          current.status = "completed";
          current.currentStage = "اكتملت المهمة";
        } else {
          current.status = "queued";
          current.currentStage = STAGES[current.stageIndex].label;
        }
        await txn.put("task", current);
        return current;
      });
      if (!committed) return;
      if (committed.status === "queued") await this.storage.setAlarm(Date.now() + 1000);
      else await this.storage.setAlarm(Date.parse(committed.expiresAt));
    } catch (error) {
      const retry = await this.storage.transaction(async (txn) => {
        const current = await txn.get("task");
        if (!current || current.status !== "running" || current.leaseId !== claimId) return null;
        current.error = String(error?.message || "تعذر تنفيذ المرحلة.");
        current.updatedAt = new Date().toISOString();
        delete current.leaseId;
        delete current.leaseUntil;
        const outcomeUnknown = Boolean(error?.uncertainGeminiOutcome) ||
          error?.name === "AbortError" || error?.name === "TimeoutError" || error?.name === "TypeError";
        if (outcomeUnknown) {
          // Network/timeout/5xx failures can happen after Gemini accepted the request.
          // Keep the stage for human review instead of risking a duplicate billable request.
          current.status = "needs_review";
          current.history.push({ stage: stage.label, status: "needs_review", at: current.updatedAt, reason: current.error });
        } else {
          current.attempts = (current.attempts || 0) + 1;
          current.history.push({ stage: stage.label, status: "retry", attempt: current.attempts, at: current.updatedAt, reason: current.error });
          if (current.attempts >= 3) {
            current.status = "failed";
            current.history.push({ stage: stage.label, status: "failed", at: current.updatedAt, reason: current.error });
          } else {
            current.status = "queued";
          }
        }
        await txn.put("task", current);
        return current;
      });
      if (!retry) return;
      if (retry.status === "queued") await this.storage.setAlarm(Date.now() + [10000, 30000, 90000][retry.attempts - 1]);
      else await this.storage.setAlarm(Date.parse(retry.expiresAt));
    }
  }
}
