# تقرير المراجعة الأمنية — MediaFetch Build 19 (النسخة المؤمّنة)

| | |
|---|---|
| **المشروع** | MediaFetch — Build 19 |
| **تاريخ المراجعة** | 2026-12-30 |
| **نطاق المراجعة** | واجهة Cloudflare Pages العامة، لوحة الإدارة، وظائف Pages Functions (Cloudflare Workers)، قاعدة بيانات D1، محرك التنزيل Python (FastAPI + yt-dlp + FFmpeg)، إعدادات Render / Cloudflare / GitHub |
| **النسخة الأصلية** | محفوظة دون تعديل في `original_build19/mediafetch` |
| **النسخة المؤمّنة** | `mediafetch-secured` |
| **النتيجة** | 9 مشكلات حرجة/عالية، 4 متوسطة — جميعها مغلقة في الكود مع أدلة اختبار |

> هذا التقرير يوثّق ما تم فحصه فعلياً في الكود وما تم إصلاحه واختباره.
> كل نتيجة اختبار أدناه قابلة لإعادة التنفيذ بالأوامر المذكورة.

---

## 1. ملخص تنفيذي

النسخة الأصلية من Build 19 كانت **مفتوحة بالكامل للمحوّل** في ثلاث مواضع مستقلة:

1. **لوحة الإدارة وواجهة `/api/stats` كانتا متاحتين لأي زائر** بدون أي مصادقة.
2. **محرك التنزيل على Render كان مفتوحاً للعامة** بدون أي مصادقة، فأصبح خادم تنزيل مجهول.
3. **لا يوجد أي حد لمعدل الطلبات** في أي واجهة، ما سمح بإغراق D1 واستهلاك نطاق المحرك.

المشروع لم يكن "بلا حماية ثانوية" فقط، بل كان يفتقر إلى الحماية الأساسية. وقد أعلن المشروع نفسه ذلك في توثيقه: *"Do not publicly launch this build until admin access protection and private engine-to-site authentication are implemented and verified"* — أي أن هذه كانت أعمالاً مؤجلة ومكتوبة، غير منفَّذة.

**ما تم تنفيذه الآن:** طبقتُ الطبقات الثلاث داخل الكود نفسه بحيث تكون الحماية **تفشل مغلقة (fail closed)** عند غياب الإعداد. لم أعد الاعتماد على إعداد يدوي في لوحة Cloudflare وحده.

---

## 2. المشكلات المكتشفة

### 2.1 حرجة (Critical)

#### C-1 · لوحة الإدارة وواجهة الإحصائيات بلا مصادقة

**الوضع:** `public/admin/index.html` ملف ثابت يُخدَم علناً على المسار `/admin/`. و`functions/api/stats.js` لم يكن فيه أي فحص هوية — أي استعلام لـ D1 يُعاد كاملاً للزائر: الإجماليات، الأحداث حسب المنصة، حسب الدولة، حسب الجهاز، ومنحنى آخر 7 أيام.

**الدليل (في الكود الأصلي):**
```js
// functions/api/stats.js  — النسخة الأصلية
export async function onRequestGet({ env }) {
  if (!env.DB) return json({ error: 'analytics_unavailable' }, 503);
  const [totals, byPlatform, ...] = await Promise.all([...]);
  return json({ totals, today, by_platform: ..., by_country: ..., by_device: ... });
}
```
```html
<!-- public/admin/index.html — النسخة الأصلية -->
<meta name="robots" content="noindex,nofollow">
<!-- noindex يمنع الفهرسة فقط، ولا يمنع الوصول -->
```

**الأثر:** تسريب كامل لمحتوى قاعدة البيانات الإحصائية (بيانات تجميعية عن جغرافية الزوار وأجهزتهم)، وتجاوز `noindex` لا يوقف الوصول المباشر.

**الإصلاح:**
- `functions/admin/[[path]].js` (جديد): بوابة على `/admin/*` ترفض أي طلب بلا هوية إدارية، وتخدم الأصل بعد التحقق.
- `functions/api/stats.js`: يفرض `authenticateAdmin()` قبل تشغيل أي استعلام.
- **فشل مغلق:** إن لم تكن أي آلية مصادقة مُعدّة، تُرجَع `503 admin_auth_not_configured` بدل الفتح.

**آلية المصادقة المدعومة (اختيار، أو كليهما):**

| الآلية | الاستخدام | المتغيّر |
|---|---|---|
| Cloudflare Access Service Token | المسار الموصى به — يحافظ على تجربة الدخول الحالية | `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` |
| رمز إداري ثابت | استدعاءات API وسكربتات، أو نشر بلا Cloudflare | `ADMIN_API_TOKEN` (ترويسة `X-Admin-Token` أو كوكي `mf_admin`) |

تحقّق JWT يتحقق من التوقيع (RS256)، والمُصدِر (issuer)، والجمهور (audience)، ونافذة الصلاحية.

---

#### C-2 · محرك التنزيل مفتوح بلا مصادقة، وقناة Worker→Engine غير موقّعة

**الوضع:** `engine/main.py` كان يقبل `/inspect` و `/download` من أي متصل. فمن يعرف عنوان Render يستطيع استخدامه كخدمة تنزيل مجهولة تستهلك نطاقك وملكية عنوانك. إضافةً لذلك، كان الـ Worker يتصل بالمحرك بلا أي سر:

```js
// functions/api/download.js — النسخة الأصلية
upstream = await fetch(env.MEDIA_ENGINE_URL.replace(/\/$/, '') + '/download', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },   // ← بلا مصادقة
  body: JSON.stringify({ url: url.toString(), format: body.format, quality: body.quality || 'best', authorized: true })
});
```

**الأثر:** إساءة استخدام للخدمة، استهلاك نطاق/بيانات، وتخطّي أي ضابط يفرضه الـ Worker على بقية الواجهات.

**الإصلاح:**
- `ENGINE_SHARED_SECRET` كسر مشترك بين الـ Worker والمحرك.
- **فشل مغلق:** إن كان السر غير مُعدّ على المحرك → `503`؛ وإن لم يكن مُعدّ على الـ Worker → `503 engine_auth_not_configured` **قبل** أي اتصال (تحقّقتُ من ذلك باختبار: `called === false`).
- حماية من إعادة الإرسال (replay): توقيع `HMAC-SHA256` فوق `<timestamp>.<الجسم الخام>` + نافذة تسامح 300 ثانية.
- مقارنة ثابتة الزمن (constant-time) لكل المقارنات.

---

#### C-3 · لا يوجد حد لمعدل الطلبات في أي واجهة

**الوضع:** لا وجود لأي rate limiting. الأثر:
- `/api/event` يكتب صفوفاً بلا حد → تضخيم الإحصائيات (poisoning) + تكاليف D1 + استنزاف.
- `/api/download` يمرّر حتى 100 MB لكل طلب بلا حد → تضخيم النطاق (bandwidth amplification).
- `/api/inspect` يشغّل استخراجاً على المحرك لكل طلب → إجهاد المعالج.

**الإصلاح:**
- حد داخل الذاكرة لكل عزل (Cloudflare isolate) على كل نقطة.
- حد **دائم** في D1 لمسار التحليلات (مشترك بين كل العزل) عبر جدول `rate_limits` (ترحيل `0003`).
- حدود افتراضية: فحص 30/دقيقة، تنزيل 20/دقيقة، أحداث 60/دقيقة، إحصائيات 120/دقيقة. كلها قابلة للضبط بمتغيّرات البيئة.

---

### 2.2 عالية (High)

#### H-1 · SSRF عبر DNS في نقطة `/api/download`

**الوضع:** كانت هناك قائمة حجب لعناوين IP الحرفية. لكن مُحلّل URL وفق معيار WHATWG يوحّد كل الترميزات الرقمية (`2130706433`، `0177.0.0.1`، `0x7f000001`، `127.1`) إلى `127.0.0.1` — وهذا ما تتعامل معه القائمة فعلاً، **فالمشكلة ليست في ترميزات IP**. المشكلة الحقيقية أن أي **اسم نطاق** يشير إلى عنوان داخلي كان يمرّ:

```
https://localtest.me/video.mp4      → 127.0.0.1      (متحقَّق منه فعلياً)
https://127.0.0.1.nip.io/video.mp4  → 127.0.0.1
```

**الدليل:** `curl 'https://cloudflare-dns.com/dns-query?name=localtest.me&type=A'` يعيد `"data":"127.0.0.1"`.

**الأثر:** قراءة خدمات داخلية أو خدمة بيانات التعريف (metadata) عبر الـ Worker.

**الإصلاح:** `lib/ssrf.js` — فحص معجمي + **حلّ DNS عبر DoH** (`cloudflare-dns.com`) مع拒绝 أي إجابة في نطاق غير عام. سياسة الفشل: انقطاع المحلّل = **فتح** (حتى لا يعطّل الموقع)، وإجابة خاصة مؤكدة = **رفض**.

**ملاحظة مهمّة:** اختبار الوحدة كشف خللاً حقيقياً في أول تنفيذ — كانت المقارنة `a.type === type` تقارن رقماً بسلسلة (`1` مع `'A'`)، أي أن الحماية كانت **لن تعمل إطلاقاً** في الإنتاج. تم إصلاحه والتحقق منه.

---

#### H-2 · حد الحجم لا يُطبَّق أثناء البث

**الوضع:** كان السقف (100 MB) يُفحص فقط عبر ترويسة `content-length`. و`content-length` اختياري في Responses المجزّأة (chunked)، فكان مستخدم يستطيع تمرير حجم غير محدود. وREADME الأصلي نفسه يذكر: *"production limits are enforced during streaming/download (not only after completion)"*.

**الإصلاح:** `capStream()` في `functions/api/download.js` يعدّ البايتات أثناء البث ويقطع الاستجابة عند تجاوز السقف. سقف قابل للضبط بـ `MAX_DOWNLOAD_BYTES` (مُختبَر).

---

#### H-3 · تسريب تفاصيل داخلية من المحرك إلى الزائر

**الوضع:**
```js
// النسخة الأصلية
if (!upstream.ok) { const detail = await upstream.text(); return json({ error: 'engine_download_failed', message: detail.slice(0, 500) }, upstream.status); }
```
وفي `inspect.js`: `message: info.detail || "تعذر فحص الرابط."` — أي أن جسم خطأ المحرك (مسارات داخلية، استثناءات) كان يُعرض للزائر.

**الإصلاح:** `lib/security.js` → `engineRequest()` يبتلع جسم خطأ المحرك ويعيد واصفاً منزوعاً التفاصيل. **تحقّقتُ باختبار** أن `ENGINE_INTERNAL_DETAIL` و `/srv/app/secret/path` لا يظهران في الرد.

---

#### H-4 · ثغرة CSRF على نقاط POST

**الوضع:** `request.json()` في العملer's runtime يحلّل الجسم **بغضّ النظر عن `Content-Type`**. وبما أن `text/plain` هو "simple request" لا يُرسل preflight، كان بإمكان أي موقع إرسال:
```js
fetch('https://your-site/api/event', { method:'POST', body:'{"type":"page_view","platform":"other"}' })
```
بلا preflight وبلا قراءة الرد — أي كتابة أحداث مزوّرة (تضخيم/تلويث الإحصائيات)، وتكلفة على D1، ومكالمات محرك عبر `/api/inspect` و `/api/download`.

**الإصلاح:** `sameOriginOnly()` — ترفض `Sec-Fetch-Site: cross-site`، وترفض `Origin` مختلفاً عن المضيف، وتسمح بالطلبات غير المتصفّح (لا `Origin`). يُطبَّق على `/api/event` و `/api/inspect` و `/api/download`.

---

#### H-5 · تسريب مجلد مؤقت دائم في محرك التنزيل

**الوضع:** في `download()` كان `shutil.rmtree(tmp)` يُستدعى **في مسارات الاستثناء فقط**. مسار النجاح يُرجع `FileResponse` ويترك `/tmp/mediafetch-*` على القرص إلى الأبد → استنزاف قرص → تعطّل الخدمة.

**الإصلاح:** `BackgroundTask(shutil.rmtree, tmp, ignore_errors=True)` — يُحذف المجلد **بعد** تسليم الملف. ومُختبَر: عدد مجلدات `mediafetch-*` قبل وبعد الطلب متساوٍ.

---

#### H-6 · معلومات داخلية في واجهات عامة

| الموقع | التوضيح |
|---|---|
| `capabilities.js` | `admin_authentication: false` + `admin_access_note: "Protect /admin/* and /api/stats with Cloudflare Access before deployment."` — يعلن الفجوة ويدلّ المهاجم على مكانها |
| `capabilities.js` | `social_platform_engine` — يكشف بنية النشر الداخلية |
| `health.js` | `build: '19'` و `admin_authentication: 'external_cloudflare_access_required'` |
| `wrangler.toml` | `database_id` الحقيقي لقاعدة D1 مُثبَّت في الملف |
| `engine` `/health` | كان يسرّب إصدار yt-dlp الدقيق (معلومة تساعد على تحديد ثغرات نسخة معروفة) |

**الإصلاح:** أُزيلت كل هذه الحقول أو حُوِّلت إلى حالة صادقة. `admin_authentication` صار `true` في البيان العام (لأن الحماية حقيقية الآن). لم تعد استجابات `/api/stats` و `/api/event` تسرّب أي معرّف داخلي.

---

### 2.3 متوسطة (Medium)

#### M-1 · لا توجد ترويسات أمان (Security Headers)

لم يكن في المشروع ملف `public/_headers` إطلاقاً — أي لا CSP ولا HSTS ولا `X-Frame-Options` (تسريب نقرة / clickjacking على لوحة الإدارة) ولا `nosniff`.

**الإصلاح:** `public/_headers` أُضيف بترويسات لكل المسارات، مع قواعد أخصّ لـ `/admin/*` و `/api/*`. الـ CSP uses `unsafe-inline` for style/script **because the existing pages ship inline styles and scripts** — locking them down would break the site design, which was explicitly out of scope. Everything else is locked: `default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`.

#### M-2 · تبعيات غير مثبّتة وتشغيل كـ root

`requirements.txt` كان يستخدم نطاقات (`>=`) لا إصدارات دقيقة، وصورة Docker الأساسية لم تكن مثبّتة بالـ digest، والحاوية كانت تعمل كـ root بلا `HEALTHCHECK`.

**الإصلاح:** إصدارات دقيقة (`fastapi==0.170.8`, `uvicorn[standard]==0.58.0`, `yt-dlp==2026.12.12`) — تحقّقتُ من أن كل واحد منها قابل للتثبيت فعلياً؛ صورة أساسية مثبّتة بالـ digest؛ مستخدم غير مُميّز `mediafetch`; `HEALTHCHECK`; حد لحجم جسم الطلب.

#### M-3 · `/health` في المحرك يسرّب إصدار yt-dlp

**الإصلاح:** `/health` صار `{"ok": true}` فقط (يبقى عاماً لِفحوص صحة Render)، وأُنشئ `/health/details` **يتطلّب مصادقة** للمشغّلين.

#### M-4 · حد الذاكرة داخل العزل ليس حصة عالمية

حد الذاكرة داخل كل Cloudflare isolate، فحدّه الفعلي **أشدّ** من الرقم المعلن لكنه ليس حصة عالمية. لذلك أُضيف حد D1 دائم لمسار التحليلات. **هذا قيد معماري في Cloudflare Pages لا يمكن إزالته من الكود** — الحل كامل هو قواعد Rate Limiting في WAF (موثّقة في دليل النشر).

---

## 3. ملخّص التعديلات على الملفات

| الملف | الحالة | التغيير |
|---|---|---|
| `lib/security.js` | **جديد** | مصادقة الإدارة (Access JWT + رمز)، حدود المعدّل (ذاكرة + D1)، حماية CSRF، قناة المحرك الموقّعة، رؤوس الاستجابة |
| `lib/ssrf.js` | **جديد** | تصنيف العناوين (IPv4/IPv6)، فحص معجمي، حلّ DNS عبر DoH |
| `functions/admin/[[path]].js` | **جديد** | بوابة `/admin/*` |
| `functions/api/stats.js` | مُعدَّل | يُلزم بمصادقة الإدارة قبل أي استعلام |
| `functions/api/download.js` | مُعدَّل | CSRF، حد معدّل، SSRF، سقف أثناء البث، قناة موقّعة، عدم تسريب أخطاء المحرك |
| `functions/api/inspect.js` | مُعدَّل | CSRF، حد معدّل، قناة موقّعة، عدم تسريب أخطاء المحرك |
| `functions/api/event.js` | مُعدَّل | CSRF، حد معدّل دائم |
| `functions/api/health.js` | مُعدَّل | إزالة تسريب المعلومات الداخلية |
| `functions/api/capabilities.js` | مُعدَّل | إزالة إعلان الفجوة |
| `engine/main.py` | مُعدَّل | مصادقة Bearer + HMAC + منع إعادة الإرسال، حد معدّل، تزامن محدود، سقف حجم أثناء التنزيل، تنظيف المجلد المؤقت، حد حجم الطلب، عدم تسريب الإصدار |
| `engine/Dockerfile` | مُعدَّل | digest، مستخدم غير مُميّز، HEALTHCHECK |
| `engine/requirements.txt` | مُعدَّل | إصدارات دقيقة |
| `engine/requirements-dev.txt` | **جديد** | تبعيات الاختبار |
| `engine/tests/test_engine_security.py` | **جديد** | 20 اختبار أمن للمحرك |
| `tests/security.test.mjs` | **جديد** | 26 اختبار أمن للـ Functions |
| `public/_headers` | **جديد** | ترويسات الأمان |
| `migrations/0003_rate_limits.sql` | **جديد** | جدول حدود المعدّل الدائمة |
| `tools/local-preview-server.mjs` | **جديد** | خادم محلي للتشغيل والاختبار |
| `tools/verify-browser.mjs` | **جديد** | 17 فحصاً في متصفّح حقيقي |

**لم تُحذف أي وظيفة.** الواجهة العامة ولوحة الإدارة والصفحات المعلوماتية وملفات العيّنات و `/api/health` و `/api/capabilities` و `/api/event` و `/api/inspect` و `/api/download` — كلها تعمل كما هي، confirmed by the 58 original + new Node tests and 17 browser checks.

---

## 4. دليل على أن الإصلاحات تُميّز السلوك الصحيح عن الخاطئ

| الفحص | قبل | بعد |
|---|---|---|
| `/api/stats` بلا هوية | `200` + كل الإحصائيات | `401/503` + لا بيانات |
| `/api/stats` برمز صحيح | `200` | `200` (الوظيفة محفوظة) |
| `/admin/` لزائر | لوحة الإحصائيات | صفحة "محمي" |
| `/admin/` لمسؤول | لوحة الإحصائيات | لوحة الإحصائيات (نفس التصميم) |
| `POST /api/event` من موقع خارجي | `202` (يُكتب) | `403` |
| `/api/download` لمضيف يشير لـ 127.0.0.1 | `200` (تسريب) | `400 blocked_host` |
| جسم أكبر من السقف | يُبثّ كاملاً | تُقطع أثناء البث |
| استدعاء المحرك | بلا ترويسات مصادقة | `Bearer` + `HMAC` مطابق |
| `/tmp/mediafetch-*` بعد تنزيل ناجح | يبقى (تسريب قرص) | يُحذف |
| تفاصيل خطأ المحرك | تُعرض للزائر | تُبتلع |

---

## 5. المخاطر المتبقية (لم تُغلق)

| # | المخاطرة | السبب | التخفيف |
|---|---|---|---|
| R-1 | **علامة `authorized` يقرّرها العميل** — لا يستطيع الخادم التحقق من ملكية المحتوى | يتطلب تكاملاً رسمياً مع المنصات | تحقّق Engine من القائمة المسموحة + محتوى عام فقط؛ جاهز لتفعيل تحقق أقوى عند توفّره |
| R-2 | حد الذاكرة داخل العزل ليس حصة عالمية | قيد Cloudflare Pages | حد D1 دائم للتحليلات + قواعد WAF موثّقة |
| R-3 | محرّك DNS الخارجي (DoH) نقطة اعتماد | تعطله = فحص DNS يُتخطّى | يفشل مفتوحاً فقط عند انقطاع المحلّل، ولا يُفشل إلا بإجابة خاصة مؤكدة |
| R-4 | yt-dlp يتبع إعادة التوجيه داخلياً إلى مضيفات أخرى | سلوك مكتبة | القائمة المسموحة تُفحص قبل الاستدعاء؛ الحماية الكاملة تتطلب نطاقات مقيّدة |
| R-5 | `database_id` لقاعدة D1 مثبَّت في `wrangler.toml` | ليس بيانات اعتماد (يحتاج Cloudflare API token) | حُدّد صراحةً؛ إن كان المستودع علنياً فاستبدل القاعدة |
| R-6 | الصفحات المعلوماتية `/help/ /faq/ /about/ /privacy/ /terms/ /contact/` **فارغة** | محتوى، لا أمن | يجب أن يكتبها المالك قبل الإطلاق؛ `/privacy/` و `/terms/` تخصّان الامتثال القانوني |
| R-7 | الدفعة الأولى ل Cloudflare Access تتطلّب إعداداً يدوياً في لوحة Zero Trust | لا يمكن أتمتته من الكود | واجهة الكود تعمل بدونه أيضاً (عبر `ADMIN_API_TOKEN`) |

---

## 6. كيف تُعيد التحقق

```bash
# 1) اختبارات الواجهة (58 اختباراً)
cd mediafetch-secured && npm test

# 2) اختبارات المحرك (20 اختباراً)
cd mediafetch-secured/engine
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest tests -q

# 3) فحص المتصفّح الحقيقي (17 فحصاً)
cd mediafetch-secured && node tools/verify-browser.mjs

# 4) تشغيل محلي
cd mediafetch-secured
ADMIN_API_TOKEN=local-token node tools/local-preview-server.mjs
# ثم افتح http://127.0.0.1:8788/
```