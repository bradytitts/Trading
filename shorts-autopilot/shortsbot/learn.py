"""Twice-daily performance review: refresh views, likes, comments and (when the YouTube Analytics API is on)
how much of each video people watch, then have the AI compare winners and losers and write lessons. The
lessons go into every new script and idea; best posting hours are reported for you to apply in Settings."""

from __future__ import annotations

import logging

from purffle_shorts import analytics

from . import youtube_extra as yx

log = logging.getLogger("shortsbot.learn")

LESSONS_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "keep_doing": {"type": "array", "items": {"type": "string"}},
        "stop_doing": {"type": "array", "items": {"type": "string"}},
        "hook_rules": {"type": "array", "items": {"type": "string"}},
        "next_ideas": {"type": "array", "items": {"type": "string"}},
        "best_post_hours": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["summary", "keep_doing", "stop_doing", "hook_rules", "next_ideas", "best_post_hours"],
    "additionalProperties": False,
}


def collect(settings, history, store) -> list[dict]:
    analytics.sync_stats(settings, history)
    ret = yx.retention(settings)
    prods = {p["engine_id"]: p for p in store.productions(500) if p.get("engine_id")}
    series = {s["id"]: s["name"] for s in store.all_series()}
    rows = []
    for v in history.recent(200):
        if not v.get("youtube_id"):
            continue
        p = prods.get(v["id"], {})
        r = ret.get(v["youtube_id"], {})
        rows.append({
            "title": v.get("title"), "youtube_id": v["youtube_id"], "views": v.get("views") or 0,
            "likes": v.get("likes") or 0, "comments": v.get("comments") or 0,
            "published": v.get("publish_at") or v.get("uploaded_at"),
            "avg_view_pct": r.get("averageViewPercentage"), "avg_view_seconds": r.get("averageViewDuration"),
            "subs_gained": r.get("subscribersGained"), "series": series.get(p.get("series_id"), ""),
            "script_score": v.get("score"),
        })
    return rows


def review(llm, rows: list[dict], research: dict | None) -> dict:
    if len(rows) < 2:
        return {"summary": "Not enough published videos yet to learn from.", "keep_doing": [], "stop_doing": [],
                "hook_rules": [], "next_ideas": [], "best_post_hours": []}
    table = "\n".join(
        f"- \"{r['title']}\" [{r['series'] or 'no series'}] published {r['published']}: {r['views']:,} views, "
        f"{r['likes']} likes, {r['comments']} comments"
        + (f", {r['avg_view_pct']:.0f}% watched" if isinstance(r.get('avg_view_pct'), (int, float)) else "")
        + (f", +{r['subs_gained']} subs" if r.get('subs_gained') else "")
        for r in rows[:60])
    trend = ""
    if research:
        trend = "Current trends: " + (research.get("summary") or "") + "\nHooks winning now: " + \
                "; ".join((research.get("hooks") or [])[:5])
    system = "You are a YouTube Shorts growth analyst. Be concrete and evidence-based. Reply with JSON only."
    user = (f"Our channel's videos:\n{table}\n\n{trend}\n\n"
            "Compare the best and worst performers (views, % watched, likes per view). What do the winners share in "
            "hook, topic, title, length and posting time? Write: summary (3 sentences), keep_doing, stop_doing, "
            "hook_rules (rules for the first line), next_ideas (5 specific ideas that follow the winners) and "
            "best_post_hours (HH:MM in the channel's time zone, from the evidence; empty if unclear).")
    return llm.complete_json(system, user, LESSONS_SCHEMA, max_tokens=3000, temperature=0.3)


def run(settings, history, store, llm) -> dict:
    rows = collect(settings, history, store)
    research = (store.latest_report("research") or {}).get("body")
    lessons = review(llm, rows, research)
    lessons["videos"] = len(rows)
    lessons["top"] = sorted(rows, key=lambda r: r["views"], reverse=True)[:5]
    store.add_report("lessons", lessons)
    return lessons
