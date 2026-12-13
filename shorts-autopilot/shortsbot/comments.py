"""Comments: read new comments on the channel, sort them, draft replies, and turn requests into ideas.

Replies are only posted when you press Reply in the app, unless "auto-reply" is switched on, and even then
only to questions, praise and idea suggestions (never to criticism, hate or spam)."""

from __future__ import annotations

import logging

from . import youtube_extra as yx
from .db import now_iso

log = logging.getLogger("shortsbot.comments")

AUTO_LABELS = {"question", "praise", "idea"}

TRIAGE_SCHEMA = {
    "type": "object",
    "properties": {"items": {"type": "array", "items": {
        "type": "object",
        "properties": {
            "id": {"type": "string"},
            "label": {"type": "string", "enum": ["question", "praise", "idea", "criticism", "hate", "spam", "other"]},
            "reply": {"type": "string"},
            "idea": {"type": "string"},
        },
        "required": ["id", "label", "reply", "idea"], "additionalProperties": False}}},
    "required": ["items"], "additionalProperties": False,
}


def triage(llm, comments: list[dict], channel_name: str) -> dict[str, dict]:
    if not comments:
        return {}
    listing = "\n".join(f"[{c['id']}] on \"{c.get('video_title', '')}\": {c['text'][:400]}" for c in comments)
    system = "You manage the community of a YouTube Shorts channel. Reply with JSON only."
    user = (f"Channel: {channel_name}. Sort each comment and draft a reply.\n{listing}\n\n"
            "label: question, praise, idea (asks for a video/part 2/character), criticism, hate, spam or other. "
            "reply: a short, warm, human reply in the channel's voice (max 180 characters, one emoji at most, no "
            "hashtags, no links); empty for spam and hate. Answer questions honestly; if unsure, say you'll look into "
            "it. idea: if the comment suggests a video, a one-sentence video idea, else empty.")
    data = llm.complete_json(system, user, TRIAGE_SCHEMA, max_tokens=4000, temperature=0.5)
    return {str(x["id"]): x for x in data.get("items") or [] if isinstance(x, dict) and x.get("id")}


def sync(settings, store, llm, video_titles: dict[str, str], video_series: dict[str, int]) -> dict:
    s = store.settings()
    cid = yx.my_channel_id(settings)
    fresh = []
    for c in yx.recent_comments(settings, cid):
        c["video_title"] = video_titles.get(c["video_id"], "")
        row = {k: c[k] for k in ("id", "thread_id", "video_id", "video_title", "author", "text", "likes", "published_at")}
        if store.upsert_comment(**row) and c.get("replies", 0) == 0:
            fresh.append(c)
    labels = {}
    for i in range(0, len(fresh), 25):
        try:
            labels.update(triage(llm, fresh[i:i + 25], settings.channel_name))
        except Exception as e:
            log.warning("Comment triage failed: %s", e)
    replied = ideas = 0
    for c in fresh:
        t = labels.get(c["id"])
        if not t:
            continue
        store.set_comment(c["id"], label=t["label"], suggested_reply=t["reply"], idea=t["idea"] or None,
                          status="ignored" if t["label"] in ("spam", "hate") else "new")
        if t["idea"]:
            store.add_idea(t["idea"], video_series.get(c["video_id"]), source="comments",
                           status="suggested" if s["approve_ideas"] else "pending")
            ideas += 1
        if s["auto_reply"] and t["label"] in AUTO_LABELS and t["reply"]:
            try:
                yx.reply(settings, c["thread_id"], t["reply"])
                store.set_comment(c["id"], status="replied", reply_text=t["reply"], replied_at=now_iso())
                replied += 1
            except Exception as e:
                log.warning("Auto-reply failed: %s", e)
    return {"new": len(fresh), "auto_replied": replied, "ideas": ideas}


def send_reply(settings, store, comment_id: str, text: str) -> None:
    c = store.comment(comment_id)
    if not c:
        raise KeyError(comment_id)
    yx.reply(settings, c["thread_id"], text.strip())
    store.set_comment(comment_id, status="replied", reply_text=text.strip(), replied_at=now_iso())
