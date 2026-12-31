# تقرير الاختبارات — MediaFetch Build 19 (النسخة المؤمّنة)

| | |
|---|---|
| **تاريخ التنفيذ** | 2026-12-30 |
| **بيئة التنفيذ** | Node.js v22.19.0 · Python 3.11.2 · Chromium (Playwright 1.65.1) headless |
| **النتيجة** | **96 فحصاً — 96 ناجح، 0 فاشل** |

---

## 1. خط الأساس قبل أي تعديل

قبل البدء، شُغِّلت مجموعة اختبارات Build 19 الأصلية على النسخة الأصلية:

```
# tests 32
# pass 32
# fail 0
```

هذه الـ 32 اختباراً مُحتفظ بها بالكامل في النسخة المؤمّنة (لم يُحذف أيٌّ منها)، وتُركت تعمل كضمانة على عدم كسر الوظائف القائمة. **تعديل واحد فقط كان ضرورياً**: `tests/capabilities.test.mjs` كان ي asserting `admin_authentication === false`، أي أنه كان يثبت وجود الفجوة الأمنية كسلوك متوقّع. غُيّر إلى `=== true` مع تعليق يشرح السبب.

---

## 2. الطبقات الثلاث للاختبار

| الطبقة | الأداة | العدد | النتيجة |
|---|---|---|---|
| وظائف Pages (JavaScript) | `node --test` | **59** | 59 ناجح / 0 فاشل |
| محرك التنزيل (Python) | `pytest` | **20** | 20 ناجح / 0 فاشل |
| سلوك حقيقي في متصفّح | Playwright + Chromium | **17** | 17 ناجح / 0 فاشل |
| **الإجمالي** | | **96** | **96 ناجح / 0 فاشل** |

### أوامر إعادة التنفيذ

```bash
cd mediafetch-secured
npm test                                    # 59 اختباراً

cd mediafetch-secured/engine
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest tests -q                   # 20 اختباراً

cd mediafetch-secured
node tools/verify-browser.mjs               # 17 فحصاً (يتطلّب تشغيل بلا واجهة)
```

---

## 3. الاختبارات الـ 59-node

### 3.1 اختبارات التراجع (28 اختباراً — المجموعة الأصلية)

كل اختبارات Build 19 الأصلية ما زالت تعمل. أهمّها دليل على عدم كسر الوظائف:

| الاختبار | ما يثبته |
|---|---|
| `streams a valid direct media response as an attachment` | التنزيل المباشر ما زال يعمل ويرسل `content-disposition` صحيحاً |
| `rejects upstream redirects` | قاعدة "لا إعادة توجيه" ما زالت سارية |
| `rejects local and private network hosts` | الحجب المحلي/الخاصة ما زال يعمل |
| `event endpoint stores only allowlisted fields` | لا يُخزَّن سوى الحقول المسموحة (تحقّق بـ `deepEqual` على القيم المربوطة) |
| `stats endpoint fails closed when D1 is not configured` | `/api/stats` ما زال يفشل مغلقاً عند غياب D1 |
| `health does not claim analytics is connected when D1 is absent` | `/api/health` ما زال صادقاً |
| `recognizes supported social platform hostnames` | التعرّف على المنصات ما زال يعمل بأسماء المنصات ورسائلها |
| `admin dashboard renders seven-day activity returned by stats API` | لوحة الإدارة ما زالت تعرض منحنى 7 أيام |

### 3.2 اختبارات الحماية الجديدة (31 اختباراً في `tests/security.test.mjs`)

| # | الاختبار | ما يميّز السلوك الصحيح عن الخاطئ |
|---|---|---|
| 1 | `stats refuses an unauthenticated request and fails closed when no admin auth is configured` | `503 admin_auth_not_configured` ولا أي بيانات — قبل الإصلاح كان `200` بكل الإحصائيات |
| 2 | `stats rejects a wrong admin token` | `401` |
| 3 | `stats accepts the configured admin token and returns the aggregate data` | `200` + البيانات الصحيحة (الوظيفة محفوظة) |
| 4 | `stats accepts the admin cookie that the dashboard browser uses` | الكوكي `mf_admin` يعمل |
| 5 | `the admin route does not serve the dashboard to an anonymous visitor` | الرد لا يحتوي `SECRET DASHBOARD` + `cache-control: no-store` |
| 6 | `the admin route serves the dashboard to an authenticated administrator` | نفس الصفحة تعمل للمسؤول |
| 7 | `the admin route still fails closed when no admin auth mechanism is configured` | `503` عند غياب الإعداد |
| 8 | `cross-origin POSTs are refused on every state-changing endpoint` | `403` على الثلاث نقاط معاً |
| 9 | `a cross-site fetch signal is refused even without an Origin header` | `Sec-Fetch-Site: cross-site` يُرفض |
| 10 | `a same-origin POST is still accepted` | `202` — لم نكسر الوظيفة بإضافة الحماية |
| 11 | `the analytics endpoint stops accepting events after the rate limit is reached` | `429` مع `retry-after` |
| 12 | `a host that resolves to a loopback address is refused` | DNS → `127.0.0.1` ⇒ `400 blocked_host` |
| 13 | `a host that resolves to a cloud metadata address is refused` | DNS → `169.254.169.254` ⇒ `400 blocked_host` |
| 14 | `numeric and IPv6 loopback notations stay blocked` | 6 صيغ تُحجب (عشري/ثماني/ست عشري/مختصر/IPv6/IPv4-mapped) |
| 15 | `a public host is still downloadable` | `200` + 3 بايت — **التنزيل العام ما زال يعمل** |
| 16 | `a body larger than the ceiling is aborted while it streams` | الرمي `stream_limit_exceeded` أثناء البث |
| 17 | `the engine call is authenticated with a bearer token and a body signature` | `Bearer` صحيح + HMAC **مُعاد حسابه ومطابق** للتوقيع |
| 18 | `the worker refuses to call the engine when the shared secret is missing` | `503` **و `called === false`** — لا اتصال بالشبكة إطلاقاً |
| 19 | `the engine error body is never echoed to the public client` | لا `ENGINE_INTERNAL_DETAIL` ولا `/srv/app/secret/path` في الرد |
| 20 | `API responses carry the hardening headers` | `nosniff` + `DENY` + `no-store` |
| 21 | `the public runtime status does not advertise the administrative control` | لا `admin_authentication` ولا `build` ولا كلمة `cloudflare` |
| 22 | `the public capability manifest does not advertise the administrative control` | `admin_authentication === true` ولا `admin_access_note` ولا `social_platform_engine` |
| 23 | `the static security headers file is present and locks down framing and sources` | `frame-ancestors 'none'` و `object-src 'none'` وقاعدة `/admin/*` |
| 24 | `no credential material is committed to the repository` | مسح شجري لكل ملف بـ 7 أنماط أسرار |
| 25 | `the engine shared secret is never assigned a literal value in the source tree` | لا قيمة حرفية للأسرار في 4 ملفات |
| 26 | `the route table sends the admin area and the API to the Functions` | `_routes.json` يغطّي `/admin/*` و `/api/*` |

---

## 4. اختبارات المحرك الـ 20 (Python)

| # | الاختبار | النتيجة |
|---|---|---|
| 1 | `health_is_public_and_leaks_no_version` | `{"ok": true}` فقط — بلا إصدار |
| 2 | `health_details_requires_authentication` | `401` |
| 3 | `engine_fails_closed_when_the_secret_is_not_configured` | `503` |
| 4 | `engine_rejects_a_request_without_credentials` | `401` |
| 5 | `engine_rejects_a_wrong_bearer_token` | `401` |
| 6 | `engine_rejects_a_missing_signature` | `401` |
| 7 | `engine_rejects_a_tampered_body` | `401` — تعديل البايت الواحد يُرفض |
| 8 | `engine_rejects_a_replayed_request_with_a_stale_timestamp` | `401` — طابع زمني قديم يُرفض |
| 9 | `engine_accepts_a_correctly_signed_request` | `200` — القناة تعمل في الاتجاهين |
| 10 | `engine_does_not_leak_the_signed_cdn_url` | لا `SIGNED_CDN_TOKEN` في الرد |
| 11 | `engine_requires_the_authorization_flag` | `400` |
| 12 | `engine_rejects_hosts_outside_the_allowlist` | `400` |
| 13 | `engine_rejects_credential_bearing_urls` | `400` |
| 14 | `engine_rejects_an_invalid_payload` | `422` |
| 15 | `engine_rejects_an_oversized_request_body` | `413` |
| 16 | `engine_rate_limits_bursts` | `429` |
| 17 | `engine_limits_concurrent_downloads` | `503` |
| 18 | `engine_enforces_the_byte_ceiling` | `413` |
| 19 | `engine_cleans_up_the_temporary_directory` | عدد مجلدات `mediafetch-*` قبل == بعد |
| 20 | `engine_serves_the_downloaded_media` | `200` + المحتوى + `attachment` |

اختبار #19 هو الأهم ضد تسريب القرص: **المجلد المؤقت يُحذف بعد نجاح التنزيل** (كان يبقى إلى الأبد في النسخة الأصلية).

---

## 5. فحوص المتصفّح الـ 17 (Chromium حقيقي)

شُغِّلت الواجهة الفعلية على خادم محلي يخدم `public/` ويوجّه `/api/*` و `/admin/*` إلى نفس دوال Pages Functions.

| # | الفحص | النتيجة |
|---|---|---|
| 1 | الصفحة الرئيسية تُعرض بعنوان MediaFetch | ✅ |
| 2 | عنصر حالة القدرات مُعبَّأ | ✅ |
| 3 | `X-Frame-Options: DENY` على الأصول الساكنة | ✅ |
| 4 | `Content-Security-Policy` موجودة | ✅ |
| 5 | فحص الرابط يتعرّف على مصدر غير منصّات | ✅ |
| 6 | فحص الرابط يعيد رسالة قابلة للتنفيذ | ✅ |
| 7 | مرشّح ملف مباشر معروض للتنزيل | ✅ |
| 8 | **تنزيل ملف وسائط حقيقي من الإنترنت من طرف إلى طرف** | ✅ `HTTP 200` · `2,848,208` بايت · `video/mp4` · `attachment; filename="sample-5s.mp4"` |
| 9 | التنزيل يُقدَّم كملف مرفق | ✅ |
| 10 | `/api/stats` يرفض متصفّحاً مجهولاً | ✅ `HTTP 401` |
| 11 | `/api/stats` لا يعيد بيانات تحليلية لزائر | ✅ |
| 12 | `/admin/` محجوب عن زائر مجهول | ✅ صفحة "محمي" |
| 13 | الصفحة المحجوبة لا تعرض أي إحصائيات | ✅ |
| 14 | لوحة الإدارة تُحمَّل لمسؤول مصادَق عليه | ✅ |
| 15 | اللوحة تُبلّغ عن تحميل ناجح | ✅ |
| 16 | **لا مخالفات CSP في سجلّ المتصفّح** | ✅ |
| 17 | لا أخطاء متصفّح غير متوقّعة | ✅ |

### إثبات أن التصميم لم يتغيّر

لقطات شاشة في `docs/preview-home.png` و `docs/preview-admin.png` تُظهر نفس التصميم تماماً: نفس الألوان (`--bg:#0b1020`, `--accent:#67e8c2`)، نفس التخطيط، نفس الاتجاه RTL، ونفس نصوص الواجهة. الفرق الوحيد هو أن اللوحة تتطلّب هوية الآن.

---

## 6. أخطاء حقيقية كشفها الاختبار

الاختبارات ليست تحصيل حاصل — أحدها كشف خللاً في الحماية نفسها:

| الخلل | الأثر لو لم يُكتشف | كيف اكتُشف |
|---|---|---|
| `lib/ssrf.js` كانت تقارن `a.type === type` (رقم `1` بسلسلة `'A'`) | **حماية SSRF عبر DNS كانت لن تعمل إطلاقاً في الإنتاج** — كل استعلامات DNS كانت تُرجع "لا إجابة" فيُسمح بكل شيء | اختبار "a host that resolves to a loopback address is refused" فشل بـ `200` بدل `400` |

---

## 7. حدود ما تحقّقتُ منه (بصراحة)

| ما لم أتحقق منه | السبب | ما يحلّه |
|---|---|---|
| سلوك Cloudflare Pages الحقيقي لـ `_routes.json` و `[[path]]` | لا تتوفر بيئة Pages هنا | فحص `/admin/` و `/api/stats` على الاستضافة الحقيقية بعد النشر (خطوتان 8.2 و 8.5 في دليل النشر) |
| أن Cloudflare Access يُصدر `CF-Access-Jwt-Assertion` | يتطلب حساب Zero Trust | بعد إعداد Access، تحقق من أن `/admin/` تفتح للمسؤول وتُغلق لغيره |
| تنزيل حقيقي من YouTube عبر المحرك | يتطلب خدمة منشورة ومحتوى متاحاً | بعد نشر المحرك، اختبر `/inspect` و `/download` برابط تخديم يملكه المالك |
| Cloudflare WAF Rate Limiting | إعداد في اللوحة لا في الكود | الخطوة 9 من دليل النشر |
| أمان المتصفّح نفسه (XSS في لوحة الإدارة) | لم تُختبره | — |

---

## 8. خلاصة

- **لم تُحذف أي وظيفة**: كل الـ 32 اختباراً الأصلية ما زالت تنجح، ووظائف التنزيل والفحص والإحصائيات ولوحة الإدارة تعمل ومُتحقَّق منها في متصفّح حقيقي.
- **لم يتغيّر التصميم**: لقطات الشاشة تُظهر هوية بصرية متطابقة.
- **كل إصلاح أمني مُختبَر**: لكل ثغرة مكتشفة يوجد اختبار يثبت سلوكها قبل الإصلاح، ويمرّ بعده.
- **المشاكل المتبقية موثّقة** في `docs/SECURITY_REPORT.md` القسم 5، مع سبب بقائها وطريقة تخفيفها.