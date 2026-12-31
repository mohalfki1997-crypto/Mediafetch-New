# MediaFetch Engine - hardened build 19
#
# The base image is pinned by digest so the build is reproducible and cannot silently
# change base layer underneath a rebuild. The service runs as an unprivileged user.
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

# Unprivileged runtime account.
RUN groupadd --system --gid 1001 mediafetch \
 && useradd --system --uid 1001 --gid mediafetch --home /app --shell /usr/sbin/nologin mediafetch

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --no-compile --require-hashes=false -r requirements.txt

COPY main.py .

# Dedicated writable scratch space for yt-dlp and ffmpeg.
ENV TMPDIR=/tmp/mediafetch \
    PORT=8080 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
RUN mkdir -p /tmp/mediafetch && chown mediafetch:mediafetch /tmp/mediafetch

USER mediafetch
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import os,sys,urllib.request; u='http://127.0.0.1:'+os.environ.get('PORT','8080')+'/health'; sys.exit(0 if urllib.request.urlopen(u,timeout=4).status==200 else 1)"

# Proxy headers are NOT trusted by uvicorn: the engine derives its rate-limit key from
# the right-most X-Forwarded-For entry itself.
CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT} --no-server-header --timeout-keep-alive 30"]