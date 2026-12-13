"""Script writing, in four passes:

1. Writer: the engine's script writer, given the series bible (locked style), the hook playbook from research
   and the lessons from the channel's own numbers. Each scene is one spoken line, so each line gets a clip.
2. Script Doctor (the engine's second AI): grades hook, curiosity, pacing, specificity, payoff and accuracy,
   rewrites what is weak and keeps the rewrite only if it scores at least as well.
3. Line editor: scores every line for whether it earns its place and cuts the weak ones.
4. Humanizer: a separate pass that makes the narration sound like a person talking, not an AI.
"""

from __future__ import annotations

import logging
import re
from dataclasses import replace

from purffle_shorts.script import Script, review_script, word_count, write_script

from .series import bible

log = logging.getLogger("shortsbot.writer")

LINE_RULES = """Rules for this channel:
- Each scene is ONE spoken line: one sentence of at most 16 words. Every line gets its own animated clip.
- Line 1 is the hook. It must stop the scroll in under 2 seconds: start mid-action, with the most shocking or
  intriguing detail, a bold claim or a question the viewer can't ignore. Never a greeting, never "In this video".
- Open a loop early and close it only in the last lines.
- image_prompt: one sentence describing exactly what the shot shows in this series' art style: which character
  (by name, as described), what they are doing, where, the camera angle and the emotion. No text in the image.
- Keep the same characters, world and tone as every other video of the series."""

AI_TELLS = re.compile(
    r"\b(delve|tapestry|testament to|in a world where|little did (he|she|they|we|i) know|embark|unleash|"
    r"realm|navigate the|it's important to note|plethora|myriad|game-changer|buckle up|without further ado)\b",
    re.I)

LINE_SCHEMA = {
    "type": "object",
    "properties": {
        "lines": {"type": "array", "items": {
            "type": "object",
            "properties": {"index": {"type": "integer"}, "score": {"type": "integer"}, "reason": {"type": "string"}},
            "required": ["index", "score", "reason"], "additionalProperties": False}},
    },
    "required": ["lines"],
    "additionalProperties": False,
}

HUMAN_SCHEMA = {
    "type": "object",
    "properties": {
        "lines": {"type": "array", "items": {"type": "string"}},
        "hook_text": {"type": "string"},
        "title": {"type": "string"},
    },
    "required": ["lines", "hook_text", "title"],
    "additionalProperties": False,
}


def insights_block(series: dict | None, lessons: dict | None, research: dict | None) -> str:
    parts = []
    if series:
        parts.append(bible(series))
    parts.append(LINE_RULES)
    if research:
        hooks = research.get("hooks") or []
        if hooks:
            parts.append("Hooks that are working right now on the most-viewed animated Shorts:\n" +
                         "\n".join(f"- {h}" for h in hooks[:6]))
    if lessons:
        keep = lessons.get("keep_doing") or []
        stop = lessons.get("stop_doing") or []
        rules = lessons.get("hook_rules") or []
        if keep or stop or rules:
            parts.append("What this channel's own numbers say:" +
                         "".join(f"\n- Do: {x}" for x in keep[:5]) +
                         "".join(f"\n- Avoid: {x}" for x in stop[:5]) +
                         "".join(f"\n- Hook rule: {x}" for x in rules[:4]))
    return "\n\n".join(parts)


def write(llm, settings, idea: str, *, series: dict | None = None, lessons: dict | None = None,
          research: dict | None = None, avoid: list[str] | None = None, humanize_pass: bool = True,
          cut_pass: bool = True, log_fn=None) -> Script:
    say = log_fn or (lambda m: log.info(m))
    subject = idea
    if series:
        subject = f"{idea} (an episode of the series '{series['name']}')"
    say("Writing the script")
    script = write_script(llm, subject, settings, source="niche", avoid=avoid or [], style=settings.style,
                          insights=insights_block(series, lessons, research))
    if settings.script_review != "off":
        say("Script Doctor: grading and tightening")
        script = review_script(llm, script, settings)
    if cut_pass:
        script, removed = cut_weak_lines(llm, script, settings)
        if removed:
            say(f"Cut {len(removed)} weak line(s): " + " | ".join(removed))
    if humanize_pass:
        say("Making it sound human")
        script = humanize(llm, script, series)
    return script


def cut_weak_lines(llm, script: Script, settings, threshold: int = 6, min_lines: int = 4) -> tuple[Script, list[str]]:
    """Score each line 1-10 for 'would the video be worse without it?' and drop the weak middle lines.
    The hook (first line) and the payoff/call to action (last line) always stay."""
    n = len(script.scenes)
    if n <= min_lines:
        return script, []
    lines = "\n".join(f"{i}. {sc.narration}" for i, sc in enumerate(script.scenes))
    system = "You are a ruthless YouTube Shorts editor. Reply with JSON only."
    user = (f"Here is a {n}-line Short titled \"{script.title}\".\n{lines}\n\n"
            "Score every line from 1 to 10: 10 = the video clearly gets worse without it (it hooks, raises stakes, "
            "adds a surprising detail or pays off); 1 = filler, repeats an earlier line, slows the pace or explains "
            "what the viewer already knows. Return a score and a 3-8 word reason for every line index.")
    try:
        data = llm.complete_json(system, user, LINE_SCHEMA, max_tokens=2000, temperature=0.2)
    except Exception as e:
        log.warning("Line editor skipped: %s", e)
        return script, []
    scores = {int(x.get("index", -1)): int(x.get("score", 10)) for x in data.get("lines") or [] if isinstance(x, dict)}
    middle = [(scores.get(i, 10), i) for i in range(1, n - 1)]
    weak = sorted([m for m in middle if m[0] < threshold])  # weakest first
    max_cut = n - min_lines
    drop = {i for _, i in weak[:max_cut]}
    if not drop:
        return script, []
    removed = [script.scenes[i].narration for i in sorted(drop)]
    kept = [sc for i, sc in enumerate(script.scenes) if i not in drop]
    return replace(script, scenes=kept), removed


def humanize(llm, script: Script, series: dict | None = None) -> Script:
    """Second-voice pass: same story, same number of lines, but phrased the way a person actually talks."""
    n = len(script.scenes)
    lines = "\n".join(f"{i + 1}. {sc.narration}" for i, sc in enumerate(script.scenes))
    tone = (series or {}).get("tone") or "natural and energetic"
    system = ("You are a voice-over writer who makes AI-written scripts sound like a real person telling a story "
              "to a friend. Reply with JSON only.")
    user = (f"Rewrite these {n} narration lines so they sound human when read aloud. Tone: {tone}.\n{lines}\n\n"
            "Rules: keep exactly the same number of lines, in the same order, with the same meaning and facts. "
            "Use contractions and everyday words, vary sentence rhythm, cut stiff or formal phrasing. Keep each "
            "line under 17 words. Keep line 1 at least as gripping. No emojis, hashtags, stage directions or "
            "phrases that sound like AI (delve, tapestry, in a world where, little did they know, embark, "
            "unleash, buckle up). Also give a punchy on-screen hook_text (max 6 words) and an honest, "
            "curiosity-driven title (max 60 characters, no hashtags).")
    try:
        data = llm.complete_json(system, user, HUMAN_SCHEMA, max_tokens=2500, temperature=0.7)
    except Exception as e:
        log.warning("Humanizer skipped: %s", e)
        return script
    new = [str(x).strip() for x in data.get("lines") or []]
    if len(new) != n or any(not x for x in new):
        log.warning("Humanizer returned %d lines for %d; kept the original", len(new), n)
        return script
    before = word_count(script.narration)
    after = sum(len(x.split()) for x in new)
    if not (0.7 * before <= after <= 1.3 * before):
        log.warning("Humanizer changed the length too much (%d -> %d words); kept the original", before, after)
        return script
    scenes = []
    for sc, text in zip(script.scenes, new):
        text = AI_TELLS.sub("", text).replace("  ", " ").strip()
        emphasis = [w for w in sc.emphasis if w.lower() in text.lower()]
        scenes.append(replace(sc, narration=text, emphasis=emphasis))
    title = (data.get("title") or "").strip()[:80] or script.title
    hook = (data.get("hook_text") or "").strip()[:48] or script.hook_text
    return replace(script, scenes=scenes, title=title, hook_text=hook)
