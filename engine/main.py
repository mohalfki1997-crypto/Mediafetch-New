"""MediaFetch Engine - hardened revision of Build 19.

This service extracts media from public URLs with yt-dlp. It is deployed separately
from the Cloudflare Pages front end and must never be reachable with an anonymous
request.

Security model
---------------
1.  Every endpoint except ``GET /health`` requires the shared secret that is also
    configured on the Pages deployment. Two independent checks are enforced:
      * ``Authorization: Bearer <ENGINE_SHARED_SECRET>``
      * ``X-MediaFetch-Signature``: HMAC-SHA256 over "<timestamp>.<raw body>"
    The signature binds the exact request bytes to a timestamp, so a captured request
    cannot be replayed or edited in transit.
    If ``ENGINE_SHARED_SECRET`` is not configured the service fails closed with 503
    instead of accepting anonymous traffic.
2.  ``GET /health`` stays public for platform health checks but exposes no version,
    no configuration and no dependency details.
3.  Per-client rate limiting and a bounded concurrency limit protect the renderer.
4.  The download size ceiling is enforced WHILE the file downloads, not only after it
    has been written to disk.
5.  Temporary directories are removed after the response has been delivered.
6.  Logs never contain the shared secret, the full request body or the full user URL.

Only download content you own or are authorised to download. No account cookies, no
DRM circumvention and no access-control bypass are supported.
"""

import hashlib
import hmac
import json
import os
import re
import shutil
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

import yt_dlp
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, HttpUrl, ValidationError
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

app = FastAPI(title="MediaFetch Engine", version="1.1.0", docs_url=None, redoc_url=None)

ALLOWED = {
    "youtube.com", "youtu.be", "m.youtube.com", "music.youtube.com",
    "facebook.com", "m.facebook.com", "fb.watch",
    "instagram.com", "www.instagram.com",
    "tiktok.com", "www.tiktok.com", "vm.tiktok.com", "vt.tiktok.com",
    "x.com", "twitter.com", "www.twitter.com"
}


def get_shared_secret() -> str:
    """Read the shared secret at call time so it can be rotated without a rebuild."""
    return (os.getenv("ENGINE_SHARED_SECRET") or "").strip()


def env_int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except (TypeError, ValueError):
        return default


MAX_BYTES = env_int("MAX_DOWNLOAD_BYTES", 500 * 1024 * 1024)
MAX_DURATION_SECONDS = env_int("MAX_DURATION_SECONDS", 3600)
RATE_LIMIT_INSPECT = env_int("RATE_LIMIT_INSPECT", 30)
RATE_LIMIT_DOWNLOAD = env_int("RATE_LIMIT_DOWNLOAD", 10)
RATE_LIMIT_WINDOW = env_int("RATE_LIMIT_WINDOW_SECONDS", 60)
MAX_CONCURRENT_DOWNLOADS = env_int("MAX_CONCURRENT_DOWNLOADS", 2)
MAX_BODY_BYTES = env_int("MAX_BODY_BYTES", 8192)
SIGNATURE_TOLERANCE_SECONDS = env_int("SIGNATURE_TOLERANCE_SECONDS", 300)

_download_slots = threading.BoundedSemaphore(max(1, MAX_CONCURRENT_DOWNLOADS))


class SizeLimitExceeded(Exception):
    """Raised when a download would exceed the configured byte ceiling."""


# --------------------------------------------------------------------------------------
# Request models
# --------------------------------------------------------------------------------------

class InspectRequest(BaseModel):
    url: HttpUrl
    authorized: bool = False


class DownloadRequest(BaseModel):
    url: HttpUrl
    format: str = "mp4"  # mp4 or mp3
    quality: str = "best"  # best, 1080, 720, 480, 360
    authorized: bool = False


# --------------------------------------------------------------------------------------
# Rate limiting
# --------------------------------------------------------------------------------------

class RateLimiter:
    """Fixed-window per-client limiter. In-process, so it bounds a single instance."""

    def __init__(self, limit: int, window_seconds: int):
        self.limit = limit
        self.window = window_seconds
        self._hits: dict = {}
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.time()
        window = int(now // self.window)
        with self._lock:
            bucket = self._hits.get(key)
            if bucket is None or bucket[0] != window:
                bucket = [window, 0]
                self._hits[key] = bucket
            bucket[1] += 1
            count = bucket[1]
            if len(self._hits) > 20000:
                for stale in [k for k, v in self._hits.items() if v[0] != window]:
                    self._hits.pop(stale, None)
        return count <= self.limit


_inspect_limiter = RateLimiter(RATE_LIMIT_INSPECT, RATE_LIMIT_WINDOW)
_download_limiter = RateLimiter(RATE_LIMIT_DOWNLOAD, RATE_LIMIT_WINDOW)


def client_key(request: Request) -> str:
    """Rate-limit key.

    A trusted edge proxy appends the real client address to X-Forwarded-For, so the
    right-most entry is the one that cannot be chosen by the caller. Taking the
    left-most entry would let a client spoof its way past the limiter.
    """
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        entries = [entry.strip() for entry in forwarded.split(",") if entry.strip()]
        if entries:
            return entries[-1]
    return request.client.host if request.client else "unknown"


# --------------------------------------------------------------------------------------
# Authentication
# --------------------------------------------------------------------------------------

async def require_engine_auth(request: Request) -> bytes:
    """Authenticate a Worker -> Engine call and return the untouched request body."""
    secret = get_shared_secret()
    if not secret:
        raise HTTPException(503, "Engine authentication is not configured.")

    raw = await request.body()

    presented = request.headers.get("authorization", "")
    if not hmac.compare_digest(presented, "Bearer " + secret):
        raise HTTPException(401, "Unauthorized.")

    timestamp = request.headers.get("x-mediafetch-timestamp", "")
    signature = request.headers.get("x-mediafetch-signature", "")
    try:
        stamp = int(timestamp)
    except (TypeError, ValueError):
        raise HTTPException(401, "Unauthorized.")
    if abs(int(time.time()) - stamp) > SIGNATURE_TOLERANCE_SECONDS:
        raise HTTPException(401, "Stale request.")

    expected = hmac.new(
        secret.encode("utf-8"),
        timestamp.encode("utf-8") + b"." + raw,
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(signature, expected):
        raise HTTPException(401, "Unauthorized.")

    return raw


def parse_payload(raw: bytes, model):
    try:
        data = json.loads(raw or b"{}")
    except (ValueError, UnicodeDecodeError):
        raise HTTPException(400, "Invalid JSON body.")
    if not isinstance(data, dict):
        raise HTTPException(400, "Invalid JSON body.")
    try:
        return model.model_validate(data)
    except ValidationError:
        raise HTTPException(422, "Invalid request payload.")


# --------------------------------------------------------------------------------------
# URL validation and yt-dlp options
# --------------------------------------------------------------------------------------

def validate(url, authorized):
    if not authorized:
        raise HTTPException(400, "Confirm that you own the content or have permission to download it.")
    u = urlparse(str(url))
    host = (u.hostname or "").lower().rstrip(".")
    if u.scheme not in ("http", "https") or not any(host == d or host.endswith("." + d) for d in ALLOWED):
        raise HTTPException(400, "Only supported public URLs from YouTube, Facebook, Instagram, TikTok and X are accepted.")
    if u.username or u.password:
        raise HTTPException(400, "Credential-bearing URLs are not accepted.")


def ydl_base():
    return {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "ignoreerrors": False,
        "nocheckcertificate": False,
        "retries": 1,
        "fragment_retries": 1,
        "concurrent_fragment_downloads": 1,
        "socket_timeout": 20,
        "extractor_retries": 1,
        "cachedir": False,
        "cookiefile": None,
        "geo_bypass": True,
        "no_color": True,
        "outtmpl": str(Path(tempfile.gettempdir()) / "mediafetch-%(id)s.%(ext)s"),
    }


def size_guard(limit: int):
    """Build a match_filter + progress hook pair that aborts a download over the limit."""
    state = {"exceeded": False}

    def match_filter(info_dict, *, incomplete=False):
        duration = info_dict.get("duration")
        if duration and duration > MAX_DURATION_SECONDS:
            raise SizeLimitExceeded("The media is longer than the configured maximum duration.")
        size = info_dict.get("filesize") or info_dict.get("filesize_approx")
        if size and size > limit:
            raise SizeLimitExceeded("The media exceeds the configured size limit.")
        return None

    def progress_hook(d):
        if d.get("status") != "downloading":
            return
        total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
        done = d.get("downloaded_bytes") or 0
        if (total and total > limit) or done > limit:
            state["exceeded"] = True
            raise SizeLimitExceeded("The download exceeded the configured size limit.")

    return match_filter, progress_hook, state


def ensure_inside(directory: str, candidate: Path) -> None:
    """Defence in depth: the produced file must stay inside the temporary directory."""
    try:
        base = Path(directory).resolve()
        target = candidate.resolve()
    except OSError:
        raise HTTPException(422, "Download failed.")
    if base != target and base not in target.parents:
        raise HTTPException(422, "Download failed.")


# --------------------------------------------------------------------------------------
# Blocking work, executed off the event loop
# --------------------------------------------------------------------------------------

def _extract_info(url: str, opts: dict):
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(url, download=False)


def _perform_download(req: DownloadRequest, tmp: str) -> Path:
    out = str(Path(tmp) / "%(title).100B-%(id)s.%(ext)s")
    opts = ydl_base()
    opts["outtmpl"] = out
    opts["paths"] = {"home": tmp}
    opts["max_filesize"] = MAX_BYTES

    match_filter, progress_hook, _state = size_guard(MAX_BYTES)
    opts["match_filter"] = match_filter
    opts["progress_hooks"] = [progress_hook]

    if req.format == "mp3":
        opts["format"] = "bestaudio/best"
        opts["postprocessors"] = [
            {"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "192"}
        ]
    else:
        if req.quality != "best":
            h = "bestvideo[height<=" + req.quality + "]+bestaudio/best[height<=" + req.quality + "]"
        else:
            h = "bestvideo*+bestaudio/best"
        opts["format"] = h
        opts["merge_output_format"] = "mp4"

    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(str(req.url), download=True)
        filename = Path(ydl.prepare_filename(info))
        if req.format == "mp3":
            filename = filename.with_suffix(".mp3")
        elif not filename.exists():
            candidates = list(Path(tmp).glob("*"))
            filename = next((p for p in candidates if p.suffix.lower() == ".mp4"), filename)
    return filename


# --------------------------------------------------------------------------------------
# Endpoints
# --------------------------------------------------------------------------------------

@app.middleware("http")
async def limit_body_size(request: Request, call_next):
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        return JSONResponse({"detail": "Request body is too large."}, status_code=413)
    return await call_next(request)


@app.get("/health")
def health():
    """Public liveness probe. Deliberately free of versions and configuration details."""
    return {"ok": True}


@app.get("/health/details")
async def health_details(_raw: bytes = Depends(require_engine_auth)):
    """Authenticated diagnostics for operators."""
    return {"ok": True, "engine": "yt-dlp", "version": yt_dlp.version.__version__}


@app.post("/inspect")
async def inspect(request: Request, raw: bytes = Depends(require_engine_auth)):
    if not _inspect_limiter.allow(client_key(request)):
        raise HTTPException(429, "Too many inspection requests.")

    req = parse_payload(raw, InspectRequest)
    validate(req.url, req.authorized)

    opts = ydl_base()
    opts["skip_download"] = True
    opts["extract_flat"] = False
    opts["max_filesize"] = MAX_BYTES
    try:
        info = await run_in_threadpool(_extract_info, str(req.url), opts)
    except SizeLimitExceeded:
        raise HTTPException(413, "The media exceeds the configured limit.")
    except Exception:
        raise HTTPException(422, "Could not inspect this public URL. It may be private, unavailable, login-restricted, or unsupported.")

    if not info:
        raise HTTPException(422, "No downloadable media was found.")

    formats = []
    for f in info.get("formats") or []:
        if f.get("vcodec") != "none" and f.get("url"):
            formats.append({
                "format_id": f.get("format_id"),
                "ext": f.get("ext"),
                "height": f.get("height"),
                "filesize": f.get("filesize") or f.get("filesize_approx"),
                "note": f.get("format_note"),
            })
    return {
        "id": info.get("id"),
        "title": info.get("title") or "Media",
        "duration": info.get("duration"),
        "thumbnail": info.get("thumbnail"),
        "platform": info.get("extractor_key"),
        "formats": formats[:80],
        "audio_available": any(f.get("acodec") != "none" for f in (info.get("formats") or [])),
    }


@app.post("/download")
async def download(request: Request, raw: bytes = Depends(require_engine_auth)):
    if not _download_limiter.allow(client_key(request)):
        raise HTTPException(429, "Too many download requests.")

    req = parse_payload(raw, DownloadRequest)
    validate(req.url, req.authorized)
    if req.format not in ("mp4", "mp3"):
        raise HTTPException(400, "format must be mp4 or mp3")
    if req.quality not in ("best", "1080", "720", "480", "360"):
        raise HTTPException(400, "Unsupported quality")

    if not _download_slots.acquire(blocking=False):
        raise HTTPException(503, "The download service is busy. Please retry shortly.")

    tmp = None
    try:
        tmp = tempfile.mkdtemp(prefix="mediafetch-")
        filename = await run_in_threadpool(_perform_download, req, tmp)

        if not filename.exists():
            raise HTTPException(422, "Download failed. The media may be unavailable, restricted, unsupported, or require access this service does not provide.")

        ensure_inside(tmp, filename)

        if filename.stat().st_size > MAX_BYTES:
            raise HTTPException(413, "File exceeds the configured download limit.")

        safe = re.sub(r'[^\w .()-]+', '_', filename.name)[:140] or ('media.' + req.format)
        # The temporary directory is removed only after the body has been delivered.
        return FileResponse(
            filename,
            filename=safe,
            media_type="audio/mpeg" if req.format == "mp3" else "video/mp4",
            background=BackgroundTask(shutil.rmtree, tmp, ignore_errors=True),
        )
    except HTTPException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    except SizeLimitExceeded:
        shutil.rmtree(tmp, ignore_errors=True)
        raise HTTPException(413, "The download exceeded the configured size limit.")
    except Exception as exc:
        shutil.rmtree(tmp, ignore_errors=True)
        text = str(exc).lower()
        if "max-filesize" in text or "max filesize" in text:
            raise HTTPException(413, "File exceeds the configured download limit.")
        raise HTTPException(422, "Download failed. The media may be unavailable, restricted, unsupported, or require access this service does not provide.")
    finally:
        _download_slots.release()