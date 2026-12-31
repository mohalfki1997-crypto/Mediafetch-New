MEDIAFETCH - BUILD 19 (SECURED REVISION)

This is a Cloudflare Pages project.
- public/: bilingual frontend, information pages, sample media and the security header rules.
- functions/: Pages Functions for health, capabilities, link inspection, downloads, analytics
  and the /admin/* access gate.
- lib/: shared security helpers (admin authentication, rate limiting, the signed
  Worker-to-engine channel and the SSRF screen).
- engine/: separate FastAPI + yt-dlp + FFmpeg service; it is source code only and is NOT
  deployed by Cloudflare Pages.
- migrations/: ordered D1 schema migrations.
- tests/: automated Node.js tests. Run with: npm test
- tools/: local preview server and browser verification script.

SECURITY CONTROLS IMPLEMENTED IN THIS BUILD
--------------------------------------------
The administrative surface, the engine channel and the public APIs are all protected
inside the application code. Every control fails closed: when a secret or binding is
missing the request is refused, never allowed.

  - /admin/* and /api/stats require a valid administrative credential
    (Cloudflare Access service token, or ADMIN_API_TOKEN).
  - The engine requires ENGINE_SHARED_SECRET and a body signature, so a request
    cannot be replayed or edited in transit.
  - Every state-changing endpoint is same-origin only and rate limited.
  - The direct-media proxy screens its target host, including a DNS resolution
    check, and enforces its byte ceiling while the body streams.
  - Static responses carry CSP, HSTS, X-Frame-Options and related headers.
  - The engine's temporary directories are removed after delivery and it runs as
    an unprivileged user.

See docs/SECURITY_REPORT.md for the findings and docs/DEPLOYMENT_SECURE.md for the
deployment order. docs/ADMIN_ACCESS_SETUP.txt describes the two supported ways to
authenticate as an administrator.

CURRENT BEHAVIOR
----------------
- Recognizes supported social-platform hostnames. Recognition does not guarantee a URL can be inspected or downloaded.
- Social-platform inspection/download requires the separate engine to be deployed and configured with MEDIA_ENGINE_URL and ENGINE_SHARED_SECRET.
- Direct media download supports eligible direct file URLs up to 100 MB; it does not transcode formats.
- Bundled MP4/MP3 files are local test samples.
- Analytics requires a working D1 binding named DB and the migrations 0001, 0002 and 0003 to be applied.
- The admin dashboard requires an authenticated administrator. Configure Cloudflare Access or ADMIN_API_TOKEN before any public launch.

INFORMATION PAGES
/help/, /faq/, /about/, /privacy/, /terms/ and /contact/ are still starter pages and several are empty. The privacy and terms text needs review by the service operator; /contact/ needs a real support channel before launch.

BEFORE PUBLIC LAUNCH
--------------------
Do not launch until the engine is deployed with its shared secret, the D1 migrations are applied, an administrative credential is configured, the deployment checklist in docs/DEPLOYMENT_SECURE.md has been completed, and Cloudflare WAF rate limiting rules are in place. No cookies, login bypass, DRM circumvention or private-media access are supported.

TESTING
-------
  npm test                                  Pages Function test suite
  cd engine && python -m pytest tests -q   engine test suite
  node tools/verify-browser.mjs            browser verification against the local preview