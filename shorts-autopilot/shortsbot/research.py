"""Research: what animated Shorts get the most views right now, and why.

Searches YouTube for recent Shorts-length animated videos (several queries, most-viewed first), ranks them by
views per day, and has the AI pull out the animation styles, hooks, title patterns, audiences and thumbnail
patterns that the winners share, plus fresh ideas for your series. The report feeds the script writer
(hooks) and the idea queue."""

from __future__ import annotations

import json
import logging

from . import youtube_extra as yx

log = logging.getLogger("shortsbot.research")

REPORT_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "styles": {"type": "array", "items": {
            "type": "object",
            "properties": {"name": {"type": "string"}, "description": {"type": "string"},
                           "why_it_works": {"type": "string"}, "example_titles": {"type": "array", "items": {"type": "string"}}},
            "required": ["name", "description", "why_it_works", "example_titles"], "additionalProperties": False}},
        "hooks": {"type": "array", "items": {"type": "string"}},
        "title_patterns": {"type": "array", "items": {"type": "string"}},
        "audiences": {"type": "array", "items": {"type": "string"}},
        "thumbnail_patterns": {"type": "array", "items": {"type": "string"}},
        "ideas": {"type": "array", "items": {
            "type": "object",
            "properties": {"series_id": {"type": "integer"}, "idea": {"type": "string"}, "why": {"type": "string"}},
            "required": ["series_id", "idea", "why"], "additionalProperties": False}},
    },
    "required": ["summary", "styles", "hooks", "title_patterns", "audiences", "thumbnail_patterns", "ideas"],
    "additionalProperties": False,
}


def gather(cfg, settings, queries: list[str], per_query: int = 15) -> list[dict]:
    ids: list[str] = []
    for q in queries[:8]:
        try:
            for vid in yx.search_shorts(q, key=cfg.youtube_api_key, settings=settings, region=cfg.region,
                                        max_results=per_query):
                if vid not in ids:
                    ids.append(vid)
        except Exception as e:
            log.warning("Search %r failed: %s", q, e)
    if not ids:
        return []
    videos = yx.video_details(ids, key=cfg.youtube_api_key, settings=settings)
    return sorted(videos, key=lambda v: v["views_per_day"], reverse=True)


def analyse(llm, videos: list[dict], series: list[dict], recent_titles: list[str]) -> dict:
    top = videos[:40]
    table = "\n".join(f"- \"{v['title']}\" by {v['channel']}: {v['views']:,} views ({v['views_per_day']:,}/day), "
                      f"{v['likes']:,} likes, {v['comments']:,} comments. Tags: {', '.join(v['tags'][:6])}"
                      for v in top)
    series_list = "\n".join(f"- id {s['id']}: {s['name']} — {s['format']}, {s['art_style'][:120]}; audience: {s['audience']}"
                            for s in series) or "- none yet (use series_id 0)"
    avoid = "\n".join(f"- {t}" for t in recent_titles[:30])
    system = "You are a YouTube Shorts strategist who studies what animated content goes viral. Reply with JSON only."
    user = (f"These are the fastest-growing animated Shorts from the last three weeks:\n{table}\n\n"
            "1. styles: the animation styles that are winning (e.g. 3D Pixar-like, anime, stick figure, 2D flat "
            "explainer, claymation, dark painted horror) with why each works.\n"
            "2. hooks: 6-10 concrete opening-line formulas that these videos use in the first 2 seconds, each with "
            "an example.\n3. title_patterns, audiences (who watches and why) and thumbnail_patterns.\n"
            f"4. ideas: 2-4 new, specific video ideas for each of these series, in their style:\n{series_list}\n"
            f"Don't repeat these recent videos:\n{avoid or '- none'}\n"
            "5. summary: 3 sentences on what to do next.")
    return llm.complete_json(system, user, REPORT_SCHEMA, max_tokens=6000, temperature=0.4)


def run(cfg, settings, store, llm, history=None) -> dict:
    s = store.settings()
    videos = gather(cfg, settings, s["research_queries"])
    if not videos:
        raise RuntimeError("No research data: set YOUTUBE_API_KEY (or authorize YouTube) and check the queries")
    series = store.all_series(active_only=True)
    recent = history.recent_titles() if history is not None else []
    report = analyse(llm, videos, series, recent)
    report["top_videos"] = videos[:25]
    known = {x["id"] for x in series}
    status = "suggested" if s["approve_ideas"] else "pending"
    added = 0
    for idea in report.get("ideas") or []:
        sid = int(idea.get("series_id") or 0)
        text = str(idea.get("idea") or "").strip()
        if text and sid in known:
            store.add_idea(text, sid, source="research", status=status)
            added += 1
    report["ideas_added"] = added
    store.add_report("research", report)
    log.info("Research done: %d videos analysed, %d ideas added", len(videos), added)
    return report


IDEAS_SCHEMA = {
    "type": "object",
    "properties": {"ideas": {"type": "array", "items": {"type": "string"}}},
    "required": ["ideas"], "additionalProperties": False,
}


def invent_ideas(llm, series: dict, count: int, *, lessons: dict | None, research: dict | None,
                 recent_titles: list[str]) -> list[str]:
    """New episode ideas for one series, guided by research and the channel's own lessons."""
    from .series import bible
    extra = ""
    if research:
        extra += "Hooks working now: " + "; ".join((research.get("hooks") or [])[:5]) + "\n"
    if lessons:
        extra += "Channel lessons: " + "; ".join((lessons.get("keep_doing") or [])[:4]) + "\n"
        extra += "Ideas the numbers suggest: " + "; ".join((lessons.get("next_ideas") or [])[:4]) + "\n"
    system = "You plan viral episodes for an animated YouTube Shorts series. Reply with JSON only."
    user = (f"{bible(series)}\n\n{extra}Recent episodes (don't repeat): {json.dumps(recent_titles[:30])}\n\n"
            f"Give {count} new episode ideas. Each is one sentence that names the situation, the twist or payoff, "
            "and fits the series exactly. Make them specific, surprising and easy to grasp in 2 seconds.")
    data = llm.complete_json(system, user, IDEAS_SCHEMA, max_tokens=1500, temperature=0.9)
    return [str(x).strip() for x in data.get("ideas") or [] if str(x).strip()][:count]
