"""A series is a locked style: once you give it an idea, every video of that series uses the same format,
audience, art style, characters, voice, captions and hook formula, so the channel looks consistent.

Presets are starting points drawn from what does well among animated Shorts (story-driven animation, animated
horror narration, "what if" explainers, anime-style mini dramas, stick-figure comedy). Research and the
twice-daily performance review then adjust the hooks and ideas, but never the look, unless you edit it."""

from __future__ import annotations

from dataclasses import replace

from purffle_shorts.config import Settings
from purffle_shorts.script import STYLES

PRESETS: dict[str, dict] = {
    "cozy-3d-story": {
        "name": "Tiny Heroes (3D animated stories)",
        "format": "story",
        "audience": "teens and young adults 13-30 who like wholesome, funny animated stories",
        "art_style": ("stylized 3D animation, soft global illumination, big expressive eyes, rounded shapes, "
                      "saturated warm colors, shallow depth of field, cinematic vertical framing"),
        "characters": ("Pip: a small round orange fox kit with oversized green eyes and a blue scarf; "
                       "Mo: a tall clumsy grey cat with a yellow raincoat"),
        "world": "a cozy little town with cobblestone streets, warm window lights and autumn trees",
        "negative": "photorealistic, live action, text, watermark, extra limbs, distorted face, blurry, gore",
        "tone": "warm, funny, a small twist at the end that makes people rewatch",
        "hook_formula": ("Open on the most surprising moment of the story as a question or a bold statement, "
                         "e.g. 'Pip only had 10 seconds to save the whole town.'"),
        "caption_style": "bold",
        "target_seconds": 35,
    },
    "animated-horror": {
        "name": "Midnight Files (animated horror stories)",
        "format": "story",
        "audience": "13-35 year olds who like creepy true-style stories and mystery",
        "art_style": ("dark 2D digital painting animation, heavy shadows, desaturated blues with one red accent, "
                      "grainy film texture, slow dramatic camera moves, vertical framing"),
        "characters": "the narrator: a faceless hooded silhouette; victims shown as simple shadowy figures",
        "world": "empty highways at night, old houses, flickering streetlights, fog",
        "negative": "gore, blood, cartoonish, bright colors, text, watermark, sexual content",
        "tone": "suspense that builds every line, a chilling final line; scary but never graphic",
        "hook_formula": "Start with the creepiest detail first: 'At 3:12 AM, the doorbell camera recorded something that wasn't there.'",
        "caption_style": "boxed",
        "target_seconds": 40,
    },
    "what-if": {
        "name": "What If? (2D animated explainers)",
        "format": "explainer",
        "audience": "curious 12-30 year olds who like science and 'what if' scenarios",
        "art_style": ("clean flat 2D vector animation, bold outlines, bright primary colors, simple shapes, "
                      "smooth motion-graphics camera moves, vertical framing"),
        "characters": "Dot: a small white round character with big black eyes who reacts to everything",
        "world": "simplified Earth, space and city scenes in flat vector style",
        "negative": "photorealistic, text, letters, watermark, clutter",
        "tone": "fast, mind-blowing, one 'wait, what?' moment per line",
        "hook_formula": "Pose the impossible scenario in under 8 words: 'What if the Moon disappeared tonight?'",
        "caption_style": "bold",
        "target_seconds": 35,
    },
    "anime-drama": {
        "name": "Short Arc (anime-style mini dramas)",
        "format": "story",
        "audience": "anime fans 13-28",
        "art_style": ("modern anime style, cel shading, dramatic lighting, detailed backgrounds, speed lines on "
                      "action beats, vertical framing"),
        "characters": ("Kai: teenage boy with messy black hair and a red hoodie; Rin: girl with short silver hair "
                       "and a school uniform"),
        "world": "a neon-lit Japanese city at dusk and a rooftop school",
        "negative": "realistic, 3d render, text, watermark, sexualized, revealing clothing, extra fingers",
        "tone": "emotional stakes, betrayal or comeback, cliffhanger that begs for part 2",
        "hook_formula": "Start mid-conflict: 'He had one second to choose: his best friend or the championship.'",
        "caption_style": "neon",
        "target_seconds": 40,
    },
    "stickman-comedy": {
        "name": "Stick Life (stick-figure comedy)",
        "format": "story",
        "audience": "10-25 year olds who like relatable school/work humour",
        "art_style": ("simple black stick-figure animation on a white or pastel background, exaggerated squash "
                      "and stretch, snappy timing, minimal props"),
        "characters": "Stick: a plain stick figure with a round head and one curly hair",
        "world": "school, home, a gym, a supermarket — drawn with a few simple lines",
        "negative": "realistic, 3d, shading, text, watermark",
        "tone": "relatable situation, escalating absurdity, a punchline every 2-3 lines",
        "hook_formula": "Name the relatable pain point: 'POV: you said you'd only watch one video.'",
        "caption_style": "karaoke",
        "target_seconds": 30,
    },
}


def bible(series: dict) -> str:
    """The style bible handed to every writer, the image model and the reviewers."""
    parts = [
        f"SERIES: {series['name']}",
        f"Audience: {series['audience']}" if series.get("audience") else "",
        f"Art style (never changes): {series['art_style']}" if series.get("art_style") else "",
        f"Recurring characters (always look exactly like this): {series['characters']}" if series.get("characters") else "",
        f"World: {series['world']}" if series.get("world") else "",
        f"Tone: {series['tone']}" if series.get("tone") else "",
        f"Hook formula: {series['hook_formula']}" if series.get("hook_formula") else "",
    ]
    return "\n".join(p for p in parts if p)


def visual_prefix(series: dict | None) -> str:
    """Put in front of every frame and clip prompt so all videos of a series look the same."""
    if not series:
        return ""
    bits = [series.get("art_style", ""), series.get("world", "")]
    return ". ".join(b.strip().rstrip(".") for b in bits if b and b.strip())


def settings_for(base: Settings, series: dict | None, *, wan: bool) -> Settings:
    """Engine settings for one video of this series."""
    s = base
    if series:
        fmt = series.get("format") or "story"
        s = replace(
            s,
            style=fmt if fmt in STYLES else "story",
            audience=series.get("audience") or s.audience,
            visual_style=visual_prefix(series) or s.visual_style,
            caption_style=series.get("caption_style") or s.caption_style,
            target_seconds=int(series.get("target_seconds") or s.target_seconds),
            tts_voice=series.get("voice") or s.tts_voice,
            tts_voice_b=series.get("voice_b") or s.tts_voice_b,
        )
    if wan:
        # One generated clip per line: no extra cuts inside a line, Wan clips first, stock footage as backup.
        s = replace(s, visual_sources=["wan"] + [v for v in s.visual_sources if v != "wan"], max_shot_seconds=0.0,
                    ken_burns=True, color_grade="none")
    return s
