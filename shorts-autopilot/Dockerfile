FROM python:3.12-slim

# ffmpeg renders the videos; git fetches the pinned video engine; DejaVu is the thumbnail font.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg git fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY pyproject.toml ./
COPY shortsbot ./shortsbot
RUN pip install --no-cache-dir .

# Everything that must survive a redeploy (database, YouTube token, videos, clip cache) lives here:
# mount a volume at /data.
ENV DATA_DIR=/data PORT=8080 PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["shortsbot", "serve"]
