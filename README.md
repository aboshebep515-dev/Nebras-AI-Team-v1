# فريق نبراس AI

واجهة عربية + خادم Cloudflare Worker يربط سبعة أدوار بنموذج Gemini.

## النشر
1. Cloudflare ← Workers & Pages ← Create application ← Import a repository ← هذا المستودع ← Save and Deploy.
2. Settings ← Variables and Secrets: أضف سرّين (Secret): `GEMINI_API_KEY` و `APP_CODE` (رمز دخول تختاره).
3. اختياري: `GEMINI_MODEL` (الافتراضي `gemini-3.5-flash-lite`).

لا تضع المفاتيح في المستودع.

## غير منفذ بعد
رفع وفحص ملفات ZIP/APK، التسليم التلقائي بين الأعضاء، بناء التطبيق ونشره، حسابات المستخدمين والدفع.
