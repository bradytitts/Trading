"""YouTube calls the engine doesn't make: search (research), comments, channel analytics.

Authorization: `shortsbot auth` asks once for every permission the app uses (upload, manage, comments,
read-only stats, analytics). Research can also run on a plain YOUTUBE_API_KEY."""

from __future__ import annotations

import logging
from datetime import date, datetime, timedelta, timezone

from purffle_shorts import youtube
from purffle_shorts.utils import http

log = logging.getLogger("shortsbot.youtube")

SCOPE_FORCE_SSL = youtube.SCOPE_CAPTIONS            # read and reply to comments
SCOPE_ANALYTICS = "https://www.googleapis.com/auth/yt-analytics.readonly"
ALL_SCOPES = [youtube.SCOPE_UPLOAD, youtube.SCOPE_MANAGE, SCOPE_FORCE_SSL, youtube.SCOPE_READONLY, SCOPE_ANALYTICS]
API = "https://www.googleapis.com/youtube/v3"


def authorize(settings) -> str:
    """Interactive Google sign-in in a browser on this computer. Returns the token file path."""
    youtube.get_credentials(settings, interactive=True, extra_scopes=ALL_SCOPES)
    return settings.token_file


def service(settings, scopes: list[str] | None = None):
    return youtube.service(settings, interactive=False, extra_scopes=scopes or [])


# ------------------------------------------------------------------ research (search + stats)
def _get(path: str, params: dict, key: str) -> dict:
    r = http().get(f"{API}/{path}", params={**params, "key": key}, timeout=30)
    if r.status_code >= 400:
        raise RuntimeError(f"YouTube {path} failed ({r.status_code}): {r.text[:200]}")
    return r.json()


def search_shorts(query: str, *, key: str = "", settings=None, days: int = 21, region: str = "US",
                  max_results: int = 15) -> list[str]:
    """Video ids of the most-viewed Shorts-length videos for a query (100 quota units)."""
    after = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    params = {"part": "snippet", "type": "video", "videoDuration": "short", "order": "viewCount", "q": query,
              "publishedAfter": after, "maxResults": max_results, "regionCode": region, "relevanceLanguage": "en"}
    if key:
        data = _get("search", params, key)
    else:
        data = service(settings, [youtube.SCOPE_READONLY]).search().list(**params).execute()
    return [it["id"]["videoId"] for it in data.get("items", []) if it.get("id", {}).get("videoId")]


def video_details(ids: list[str], *, key: str = "", settings=None) -> list[dict]:
    out = []
    for i in range(0, len(ids), 50):
        params = {"part": "snippet,statistics,contentDetails", "id": ",".join(ids[i:i + 50]), "maxResults": 50}
        if key:
            data = _get("videos", params, key)
        else:
            data = service(settings, [youtube.SCOPE_READONLY]).videos().list(**params).execute()
        now = datetime.now(timezone.utc)
        for it in data.get("items", []):
            sn, st = it.get("snippet", {}), it.get("statistics", {})
            try:
                pub = datetime.fromisoformat(sn.get("publishedAt", "").replace("Z", "+00:00"))
            except ValueError:
                pub = now
            age_days = max(0.5, (now - pub).total_seconds() / 86400)
            views = int(st.get("viewCount") or 0)
            out.append({
                "id": it["id"], "title": sn.get("title", ""), "channel": sn.get("channelTitle", ""),
                "description": (sn.get("description") or "")[:300], "tags": (sn.get("tags") or [])[:10],
                "views": views, "likes": int(st.get("likeCount") or 0), "comments": int(st.get("commentCount") or 0),
                "published": sn.get("publishedAt", ""), "views_per_day": int(views / age_days),
                "duration": it.get("contentDetails", {}).get("duration", ""),
            })
    return out


# ------------------------------------------------------------------ comments
def my_channel_id(settings) -> str:
    yt = service(settings, [SCOPE_FORCE_SSL])
    items = yt.channels().list(part="id,snippet", mine=True).execute().get("items", [])
    if not items:
        raise RuntimeError("no YouTube channel on this Google account")
    return items[0]["id"]


def recent_comments(settings, channel_id: str, limit: int = 100) -> list[dict]:
    yt = service(settings, [SCOPE_FORCE_SSL])
    data = yt.commentThreads().list(part="snippet", allThreadsRelatedToChannelId=channel_id, maxResults=min(100, limit),
                                    order="time", textFormat="plainText").execute()
    out = []
    for th in data.get("items", []):
        top = th["snippet"]["topLevelComment"]
        sn = top["snippet"]
        if (sn.get("authorChannelId") or {}).get("value") == channel_id:
            continue  # our own comment
        out.append({"id": top["id"], "thread_id": th["id"], "video_id": th["snippet"].get("videoId", ""),
                    "author": sn.get("authorDisplayName", ""), "text": sn.get("textDisplay", ""),
                    "likes": int(sn.get("likeCount") or 0), "published_at": sn.get("publishedAt", ""),
                    "replies": int(th["snippet"].get("totalReplyCount") or 0)})
    return out


def reply(settings, thread_id: str, text: str) -> str:
    yt = service(settings, [SCOPE_FORCE_SSL])
    res = yt.comments().insert(part="snippet", body={"snippet": {"parentId": thread_id, "textOriginal": text}}).execute()
    return res.get("id", "")


# ------------------------------------------------------------------ analytics (retention)
def retention(settings, days: int = 28) -> dict[str, dict]:
    """Per video: views, average view duration and % watched, from the YouTube Analytics API. Empty when the
    API isn't enabled or authorized."""
    try:
        from googleapiclient.discovery import build
        creds = youtube.get_credentials(settings, interactive=False, extra_scopes=[SCOPE_ANALYTICS])
        ya = build("youtubeAnalytics", "v2", credentials=creds, cache_discovery=False)
        end = date.today()
        res = ya.reports().query(ids="channel==MINE", startDate=str(end - timedelta(days=days)), endDate=str(end),
                                 metrics="views,averageViewDuration,averageViewPercentage,likes,subscribersGained",
                                 dimensions="video", sort="-views", maxResults=200).execute()
    except Exception as e:
        log.info("Retention numbers unavailable: %s", e)
        return {}
    cols = [c["name"] for c in res.get("columnHeaders", [])]
    return {row[0]: dict(zip(cols[1:], row[1:])) for row in res.get("rows", [])}
