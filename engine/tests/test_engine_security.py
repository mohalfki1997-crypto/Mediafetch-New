"""Security tests for the MediaFetch Engine.

These tests exercise the authentication channel, the rate limiter, the request-size
limit and the download cleanup path. yt-dlp is replaced with a stub so no network
access and no media processing is required.

Run with:  cd engine && python -m pytest tests -q
"""

import hashlib
import hmac
import os
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import main  # noqa: E402

SECRET = "engine-unit-test-secret"
YOUTUBE_URL = "https://www.youtube.com/watch?v=abc123"


# --------------------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------------------

def signed_headers(raw: bytes, secret: str = SECRET, timestamp: int = None) -> dict:
    stamp = str(timestamp if timestamp is not None else int(time.time()))
    signature = hmac.new(
        secret.encode("utf-8"),
        stamp.encode("utf-8") + b"." + raw,
        hashlib.sha256,
    ).hexdigest()
    return {
        "authorization": "Bearer " + secret,
        "x-mediafetch-timestamp": stamp,
        "x-mediafetch-signature": signature,
        "content-type": "application/json",
    }


def post(client: TestClient, path: str, payload: dict, secret: str = SECRET, timestamp: int = None):
    raw = __import__("json").dumps(payload).encode("utf-8")
    return client.post(path, content=raw, headers=signed_headers(raw, secret, timestamp))


@pytest.fixture(autouse=True)
def secret_env(monkeypatch):
    monkeypatch.setenv("ENGINE_SHARED_SECRET", SECRET)
    yield


@pytest.fixture()
def client():
    return TestClient(main.app)


class FakeYoutubeDL:
    """Stand-in for yt_dlp.YoutubeDL that never touches the network."""

    created_files = []

    def __init__(self, opts):
        self.opts = opts
        self.paths = opts.get("paths", {}).get("home", "/tmp")

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def prepare_filename(self, info):
        return str(Path(self.paths) / "media.mp4")

    def extract_info(self, url, download=False):
        if download:
            target = Path(self.paths) / "media.mp4"
            target.write_bytes(b"0" * 1024)
            FakeYoutubeDL.created_files.append(str(target))
        return {
            "id": "abc123",
            "title": "Test media",
            "duration": 42,
            "extractor_key": "Youtube",
            "formats": [
                {
                    "format_id": "18", "ext": "mp4", "height": 360,
                    "vcodec": "h264", "acodec": "mp4a", "filesize": 1024,
                    "url": "https://cdn.example/signed.mp4?token=SIGNED_CDN_TOKEN",
                },
            ],
        }


@pytest.fixture()
def fake_ytdlp(monkeypatch):
    FakeYoutubeDL.created_files = []
    monkeypatch.setattr(main.yt_dlp, "YoutubeDL", FakeYoutubeDL)
    return FakeYoutubeDL


# --------------------------------------------------------------------------------------
# Public surface
# --------------------------------------------------------------------------------------

def test_health_is_public_and_leaks_no_version(client):
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body == {"ok": True}
    assert "version" not in response.text
    assert "yt-dlp" not in response.text


def test_health_details_requires_authentication(client):
    response = client.get("/health/details")
    assert response.status_code == 401


# --------------------------------------------------------------------------------------
# Authentication
# --------------------------------------------------------------------------------------

def test_engine_fails_closed_when_the_secret_is_not_configured(client, monkeypatch):
    monkeypatch.setenv("ENGINE_SHARED_SECRET", "")
    raw = b'{"url":"https://www.youtube.com/watch?v=abc123","authorized":true}'
    response = client.post("/inspect", content=raw, headers=signed_headers(raw))
    assert response.status_code == 503
    assert "not configured" in response.json()["detail"].lower()


def test_engine_rejects_a_request_without_credentials(client):
    raw = b'{"url":"https://www.youtube.com/watch?v=abc123","authorized":true}'
    response = client.post("/inspect", content=raw)
    assert response.status_code == 401


def test_engine_rejects_a_wrong_bearer_token(client):
    raw = b'{"url":"https://www.youtube.com/watch?v=abc123","authorized":true}'
    response = client.post("/inspect", content=raw, headers=signed_headers(raw, secret="not-the-secret"))
    assert response.status_code == 401


def test_engine_rejects_a_missing_signature(client):
    raw = b'{"url":"https://www.youtube.com/watch?v=abc123","authorized":true}'
    headers = signed_headers(raw)
    headers.pop("x-mediafetch-signature")
    response = client.post("/inspect", content=raw, headers=headers)
    assert response.status_code == 401


def test_engine_rejects_a_tampered_body(client):
    raw = b'{"url":"https://www.youtube.com/watch?v=abc123","authorized":true}'
    headers = signed_headers(raw)
    tampered = b'{"url":"https://www.youtube.com/watch?v=abc123","authorized":false}'
    response = client.post("/inspect", content=tampered, headers=headers)
    assert response.status_code == 401


def test_engine_rejects_a_replayed_request_with_a_stale_timestamp(client):
    raw = b'{"url":"https://www.youtube.com/watch?v=abc123","authorized":true}'
    stale = int(time.time()) - 3600
    response = client.post("/inspect", content=raw, headers=signed_headers(raw, timestamp=stale))
    assert response.status_code == 401


def test_engine_accepts_a_correctly_signed_request(client, fake_ytdlp):
    response = post(client, "/inspect", {"url": YOUTUBE_URL, "authorized": True})
    assert response.status_code == 200
    body = response.json()
    assert body["id"] == "abc123"
    assert body["title"] == "Test media"
    assert body["formats"][0]["format_id"] == "18"


def test_engine_does_not_leak_the_signed_cdn_url(client, fake_ytdlp):
    """The upstream media URL carries a time-limited signature and must stay internal."""
    response = post(client, "/inspect", {"url": YOUTUBE_URL, "authorized": True})
    assert response.status_code == 200
    assert "SIGNED_CDN_TOKEN" not in response.text
    assert "cdn.example" not in response.text


# --------------------------------------------------------------------------------------
# Request validation
# --------------------------------------------------------------------------------------

def test_engine_requires_the_authorization_flag(client, fake_ytdlp):
    response = post(client, "/inspect", {"url": YOUTUBE_URL, "authorized": False})
    assert response.status_code == 400
    assert "permission" in response.json()["detail"].lower()


def test_engine_rejects_hosts_outside_the_allowlist(client, fake_ytdlp):
    response = post(client, "/inspect", {"url": "https://evil.example/video", "authorized": True})
    assert response.status_code == 400


def test_engine_rejects_credential_bearing_urls(client, fake_ytdlp):
    response = post(client, "/inspect", {"url": "https://user:pass@www.youtube.com/watch?v=a", "authorized": True})
    assert response.status_code == 400


def test_engine_rejects_an_invalid_payload(client):
    raw = b'{"url":"not-a-url","authorized":true}'
    response = client.post("/inspect", content=raw, headers=signed_headers(raw))
    assert response.status_code == 422


def test_engine_rejects_an_oversized_request_body(client):
    raw = b'{"url":"https://www.youtube.com/watch?v=abc123","authorized":true,"pad":"' + b"x" * 9000 + b'"}'
    response = client.post("/inspect", content=raw, headers=signed_headers(raw))
    assert response.status_code == 413


# --------------------------------------------------------------------------------------
# Rate limiting and resource bounds
# --------------------------------------------------------------------------------------

def test_engine_rate_limits_bursts(client, fake_ytdlp, monkeypatch):
    monkeypatch.setattr(main, "_inspect_limiter", main.RateLimiter(3, 60))
    last = None
    for _ in range(6):
        last = post(client, "/inspect", {"url": YOUTUBE_URL, "authorized": True})
    assert last.status_code == 429


def test_engine_limits_concurrent_downloads(client, fake_ytdlp, monkeypatch):
    import threading
    monkeypatch.setattr(main, "_download_slots", threading.BoundedSemaphore(0))
    response = post(client, "/download", {"url": YOUTUBE_URL, "authorized": True, "format": "mp4"})
    assert response.status_code == 503


def test_engine_enforces_the_byte_ceiling(client, fake_ytdlp, monkeypatch):
    monkeypatch.setattr(main, "MAX_BYTES", 10)
    response = post(client, "/download", {"url": YOUTUBE_URL, "authorized": True, "format": "mp4"})
    assert response.status_code == 413


def test_engine_cleans_up_the_temporary_directory(client, fake_ytdlp):
    before = set(Path(os.environ.get("TMPDIR", "/tmp")).glob("mediafetch-*"))
    response = post(client, "/download", {"url": YOUTUBE_URL, "authorized": True, "format": "mp4"})
    assert response.status_code == 200
    assert response.content == b"0" * 1024
    after = set(Path(os.environ.get("TMPDIR", "/tmp")).glob("mediafetch-*"))
    assert after == before


def test_engine_serves_the_downloaded_media(client, fake_ytdlp):
    response = post(client, "/download", {"url": YOUTUBE_URL, "authorized": True, "format": "mp4"})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("video/")
    assert "attachment" in response.headers["content-disposition"]