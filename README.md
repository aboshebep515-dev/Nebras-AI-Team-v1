# فريق نبراس AI

واجهة عربية + خادم Cloudflare Worker يربط سبعة أدوار بنموذج Gemini.

## النشر
1. Cloudflare ← Workers & Pages ← Create application ← Import a repository ← هذا المستودع ← Save and Deploy.
2. Settings ← Variables and Secrets: أضف سرّين (Secret): `GEMINI_API_KEY` و `APP_CODE` (رمز دخول تختاره).
3. اختياري: `GEMINI_MODEL` (الافتراضي `gemini-3.5-flash-lite`).

4. اختياري: `DAILY_LIMIT` رسائل كل مستخدم يوميًا (الافتراضي 5، ويُحسب حسب عنوان IP).
5. اختياري: `PUBLIC_ACCESS=yes` لفتح التطبيق للناس بدون رمز دخول.

## بناء APK
أضف سرًّا `GH_TOKEN`: مفتاح GitHub من نوع Fine-grained لهذا المستودع فقط بصلاحية Actions: Read and write.
يجب أن يكون `build-apk.yml` على فرع main. التطبيقات المبنية تُنشر في Releases وهي **علنية**. الحد `DAILY_BUILD_LIMIT` (الافتراضي 2).

لا تضع المفاتيح في المستودع.

## غير منفذ بعد
رفع وفحص ملفات ZIP/APK، التسليم التلقائي بين الأعضاء، بناء التطبيق ونشره، حسابات المستخدمين والدفع.
