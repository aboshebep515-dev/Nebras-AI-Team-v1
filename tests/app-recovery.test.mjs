import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../app.js", import.meta.url), "utf8");

test("task recovery tuple is persisted before the create request", () => {
  const save = source.indexOf('write("nebras-task-recovery", recoveryRecord)');
  const request = source.indexOf('taskFetch("/api/tasks", "POST"');
  assert.ok(save >= 0);
  assert.ok(request > save);
});

test("task recovery storage failure stops submission and tells the user", () => {
  assert.match(source, /if \(!write\("nebras-task-recovery", recoveryRecord\)\)/);
  assert.match(source, /لم أرسل الطلب حتى لا نفقد إمكانية استعادته بأمان/);
});

test("page startup can resume a pending task from the recovery tuple", () => {
  assert.match(source, /readTaskRecovery\(\)/);
  assert.match(source, /storedTaskRecovery\?\.idea \|\| read\("nebras-task-pending-idea"\)/);
  assert.match(source, /if \(\(storedTaskRecovery\?\.idea \|\| read\("nebras-task-pending-idea"\)\) && activeTaskId && activeTaskToken\) startTeamTask\(\)/);
});

test("uncertain Gemini outcomes have a visible terminal status", () => {
  assert.match(source, /needs_review: "تحتاج مراجعة قبل إعادة المحاولة"/);
  assert.match(source, /"needs_review"\].includes\(task.status\)/);
});

test("starting another task cannot overwrite recovery while a prior task is active", () => {
  assert.match(source, /لن أستبدل رمز استعادتها أو أبدأ مهمة ثانية/);
  assert.match(source, /!\["completed", "failed", "cancelled", "needs_review"\]\.includes\(lastTaskStatus\)/);
});
