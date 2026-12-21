# حزمة دار الشباب — Cloudflare Pages + Functions (جسر Supabase)

## محتويات المجلد
- `index.html`: واجهة إدارة دار الشباب (تتصل بالجسر `/api/bridge`).
- `public.html`: واجهة الجمهور العام.
- `functions/api/bridge.js`: جسر Cloudflare Pages Functions للربط مع **Supabase (`core-hub`)** و **Google Gemini API**.
- `robots.txt`: ملف توجيه محركات البحث.
- `assets/`: مجلد لوضع شعار المؤسسة (`sub_d-logo.png`) وصورة الخلفية.

## طريقة النشر السريعة
1. ارفع محتويات هذا المجلد إلى مستودع **GitHub**.
2. في لوحة **Cloudflare** اذهب إلى **Workers & Pages > Create > Pages > Connect to Git**.
3. اختر المستودع وانشره (لا تحتاج أمر بناء / Build command).
4. من إعدادات المشروع (**Settings > Variables and Secrets**) أضف المتغيرات:
   - `SUPABASE_URL`: رابط مشروعك في Supabase.
   - `SUPABASE_ANON_KEY`: المفتاح العام (Anon / Publishable Key).
   - `GEMINI_API_KEY`: مفتاح Gemini API.
5. أعد النشر (**Redeploy**)، ثم افتح رابط:
   `https://YOUR-PROJECT.pages.dev/api/bridge?action=posts`
