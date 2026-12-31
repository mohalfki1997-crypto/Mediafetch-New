# دليل نشر النسخة المؤمّنة — MediaFetch Build 19

هذا الدليل يغطي نشر النسخة التي روجعت أمنياً. نفّذ الخطوات بالترتيب.
**لا تنشر قبل الخطوة 8 (التحقق).**

النسخة الأصلية محفوظة دون تعديل، فالنشر عملية قابلة للتراجع في أي وقت.

---

## 0. المتطلبات

| المتطلب | التفاصيل |
|---|---|
| Node.js 22 | لتشغيل اختبارات الـ Functions |
| Python 3.12 | للمحرك واختباراته |
| حساب Cloudflare | مشروع Pages + قاعدة D1 |
| حساب Render | لخدمة المحرك (أو أي Docker host) |
| GitHub | مستودع المشروع |
| `wrangler` | `npm i -g wrangler` أو `npx wrangler` |

تحقّق من البيئة قبل البدء:

```bash
node --version && python3 --version && npx wrangler --version
```

---

## 1. نسخة احتياطية قبل أي تغيير

```bash
cp -a mediafetch-secured mediafetch-secured.backup-$(date +%Y%m%d-%H%M)
```

---

## 2. توليد الأسرار

```bash
# سر القناة بين الـ Worker والمحرك
openssl rand -base64 48
# رمز الإدارة (إن لم تستخدم Cloudflare Access)
openssl rand -base64 48
```

احفظهما في مدير كلماتك. **لا تضعهما في المستودع ولا في wrangler.toml ولا في الدردشة.**

يجب أن تستعمل **كلا الطرفين** الكلمة المفتاحية `ENGINE_SHARED_SECRET` **بنفس القيمة بالضبط**: واحدة على Pages وأخرى على Render.

---

## 3. قاعدة بيانات D1

```bash
npx wrangler login
npx wrangler d1 migrations apply mediafetch-analytics --remote
```

تأكّد أن الترحيلات الثلاثة ظهرت `applied`:
`0001_analytics.sql` · `0002_analytics_dimensions.sql` · **`0003_rate_limits.sql`**

> `0003_rate_limits.sql` مطلوب للحدّ الدائم للمعدّل. إن لم يُطبَّق، يعمل المحدّد الذاكرة فقط ويستمر كل شيء بالعمل (فشل ليّن)، لكن الحدّ لن يكون عالمياً.

ربط الـ Pages: **Workers & Pages → مشروعك → Settings → Functions → D1 database bindings**
أضف اسم المتغيّر `DB` واختر `mediafetch-analytics` لبيئة الإنتاج.

---

## 4. أسرار Cloudflare Pages

```bash
npx wrangler pages secret put ENGINE_SHARED_SECRET --project-name mediafetch
npx wrangler pages secret put ADMIN_API_TOKEN      --project-name mediafetch
```

وبديلاً عن `ADMIN_API_TOKEN` (الموصى به):
```bash
npx wrangler pages secret put CF_ACCESS_TEAM_DOMAIN --project-name mediafetch
npx wrangler pages secret put CF_ACCESS_AUD        --project-name mediafetch
```

أضف `MEDIA_ENGINE_URL` بعد نشر المحرك (الخطوة 6).

> الأسرار لا تظهر في `wrangler.toml` ولا في سجلّات النشر. تأكّد من ضبطها لبيئة الإنتاج، واضبطها لبيئة المعاينة (preview) يدوياً من لوحة Cloudflare إن كانت مستخدمة.

---

## 5. Cloudflare Access (موصى به بشدة)

إن اخترت هذه الآلية، اضبطها **قبل** النشر:

1. Zero Trust → Access → Applications → Add self-hosted application، باسم نطاق موقعك.
2. Paths: `/admin/*` و `/api/stats`.
3. Policy: **Allow** → Include → **Emails: بريدك الإداري فقط**. لا توجد سياسة عامة إطلاقاً.
4. احفظ Application Audience (AUD) — ستحتاجه في `CF_ACCESS_AUD`.

عندها سيضيف Cloudflare ترويسة `CF-Access-Jwt-Assertion` إلى الطلبات المصادَق عليها، ويتحقق منها الكود عبر `lib/security.js` (توقيع RS256 + issuer + audience + صلاحية).

> الطبقتان متكاملتان: Cloudflare Access يمنح تجربة الدخول المألوفة، وكود المشروع يمنع الوصول حتى لو سُقط إعداد Access.

---

## 6. نشر محرك التنزيل على Render

### 6.1 إنشاء خدمة Docker

Render → New → Web Service → اختر المستودع، نوع **Docker**، واترك `--port` كما هو (يقرأ `PORT`).

### 6.2 متغيّرات بيئة الخدمة (Environment)

| المفتاح | القيمة |
|---|---|
| `ENGINE_SHARED_SECRET` | **نفس قيمة** Pages تماماً |
| `MAX_DOWNLOAD_BYTES` | `524288000` (500 MB) |
| `MAX_DURATION_SECONDS` | `3600` |
| `RATE_LIMIT_INSPECT` | `30` |
| `RATE_LIMIT_DOWNLOAD` | `10` |
| `MAX_CONCURRENT_DOWNLOADS` | `2` |

### 6.3Health Check

- Health Check Path: `/health`
- لا تتغيّر — هذا المسار عام عمداً ولا يسرّب أي إصدار.

### 6.4 بعد النشر

```bash
curl -s https://<your-engine>.onrender.com/health
# Expected: {"ok":true}

curl -s -X POST https://<your-engine>.onrender.com/inspect \
  -H 'content-type: application/json' \
  -d '{"url":"https://youtu.be/x","authorized":true}'
# Expected: 401  ← صحيح! المحرك يرفض الطلب بلا سر.
```

### 6.5 مهم: لا تجعل المحرك عاماً

- لا تضعه خلف نطاق عام بلا حماية إضافية؛ السر كافٍ كطبقة أولى.
- إن أمكن، اربطه بجدار ناري يسمح فقط بعناوين Cloudflare... (نطاقات Cloudflare تتغيّر، لذا يُفضّل الاعتماد على السر + Rate Limiting).
- فعّل **Cloudflare Rate Limiting** أو جداراً نارياً على مستوى Render لطلبات `/download`.

---

## 7. النشر على Cloudflare Pages

```bash
npx wrangler pages deploy public --project-name mediafetch --branch=main
```

> Project settings → Build output directory: `public` — كما في `wrangler.toml`.
> مجلد `functions/` يُكتشف تلقائياً، ومجلد `lib/` يُضمَّن ضمن الحزمة عبر الاستيرادات النسبية.

---

## 8. التحقق — لا تنشر قبل اجتياز هذه القائمة

### 8.1 التحقق من الواجهات العامة

```bash
BASE=https://<your-site>

# الحالة العامة
curl -s $BASE/api/health

# البيان العام يجب ألا يسرّب تفاصيل داخلية
curl -s $BASE/api/capabilities
# Expected: "admin_authentication": true، ولا يوجد admin_access_note ولا social_platform_engine
```

### 8.2 التحقق من حماية الإدارة

```bash
# زائر عادي — يجب أن يُرفض
curl -s -o /dev/null -w '%{http_code}\n' $BASE/api/stats
# Expected: 401 أو 503   (وليس 200)

# مع الرمز الصحيح
curl -s -H "X-Admin-Token: $ADMIN_API_TOKEN" $BASE/api/stats | head -c 200
# Expected: JSON فيه totals

# صفحة الإدارة لزائر
curl -s -o /dev/null -w '%{http_code}\n' $BASE/admin/
# Expected: 401 أو 503
```

### 8.3 التحقق من حماية CSRF

```bash
curl -s -X POST $BASE/api/event \
  -H 'content-type: application/json' \
  -H 'origin: https://attacker.example' \
  -d '{"type":"page_view","platform":"other"}'
# Expected: 403 cross_site_request_blocked
```

### 8.4 التحقق من حماية SSRF

```bash
curl -s -X POST $BASE/api/download \
  -H 'content-type: application/json' \
  -d '{"url":"https://localtest.me/clip.mp4","format":"mp4"}'
# Expected: 400 blocked_host   (localtest.me يشير إلى 127.0.0.1)
```

### 8.5 التحقق من ترويسات الأمان

```bash
curl -sI $BASE/ | grep -iE 'x-frame-options|content-security-policy|strict-transport'
```

### 8.6 التحقق من قناة المحرك

```bash
# بلا سر — يجب أن يُرفض
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  https://<your-engine>.onrender.com/download \
  -H 'content-type: application/json' \
  -d '{"url":"https://youtu.be/x","authorized":true}'
# Expected: 401
```

### 8.7 التحقق من المعاينة المحلّية (اختياري)

```bash
cd mediafetch-secured
npm test
cd engine && python -m pytest tests -q && cd ..
node tools/verify-browser.mjs
```

---

## 9. قواعد WAF Rate Limiting (مكمّلة للكود)

الكود يطبّق حدّاً داخل الذاكرة لكل عزل Cloudflare. ولحصة **عالمية** أضف قواعداً من لوحة Cloudflare → Security → WAF → Rate limiting rules:

| القاعدة | المسار | الحدّ المقترح |
|---|---|---|
| فحص الروابط | `*/api/inspect*` | 30 طلب/دقيقة لكل IP |
| التنزيل | `*/api/download*` | 20 طلب/دقيقة لكل IP |
| الأحداث | `*/api/event*` | 60 طلب/دقيقة لكل IP |
| المحرك مباشرة | `*/download*` على نطاق Render | 10 طلب/دقيقة لكل IP |

---

## 10. إعدادات GitHub

| الإعداد | القيمة الموصى بها |
|---|---|
| حماية الفرع | `main` محمي، يلزم PR + مراجعة واحدة على الأقل |
| Require reviews | تفعيل |
| 2FA | إلزامي لكل المتعاونين |
| Secret scanning + Push protection | تفعيل (Settings → Code security) |
| Dependabot | تفعيل لـ GitHub Actions و (إن كان هناك ملف npm) |
| Private repository | **مفعّل** — المستودع يحتوي `database_id` |
| CI | `.github/workflows/tests.yml` يعمل Actions مثبّتة بـ commit SHA |

> `wrangler.toml` يحتوي `database_id` الحقيقي. ليس بيانات اعتماد بحد ذاته (يحتاج Cloudflare API token للوصول)، لكنه معرّف داخلي. إن كان المستودع علنياً في أي وقت، فاستبدل قاعدة D1 واستدرِج API token.

---

## 11. التراجع عن النشر

```bash
npx wrangler pages deployments list --project-name mediafetch
npx wrangler pages deployments rollback <deployment-id> --project-name mediafetch
```

وللتراجع عن المحرك: أوقف الخدمة على Render أو أعد نشر النسخة السابقة من `mediafetch-secured.backup-*`.

---

## 12. صيانة دورية

| الوتيرة | المهمة |
|---|---|
| أسبوعياً | `pip index versions yt-dlp` — حدّث الإصدار المثبّت إن كان إصداراً جديداً، ثم شغّل اختبارات المحرك قبل الترقية |
| شهرياً | راجع Cloudflare Access:Policy والأعضاء |
| شهرياً | راجع سجلّات WAF والطلبات المرفوضة |
| كل 3 أشهر | غيّر `ENGINE_SHARED_SECRET` و `ADMIN_API_TOKEN` (حدّثهما في المكانين معاً) |
| سنوياً | راجع سياسات الخصوصية والشروط ومحتوى صفحات `/help/ /faq/ /contact/` |