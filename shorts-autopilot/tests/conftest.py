from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from shortsbot.config import AppConfig
from shortsbot.db import Store


def make_clip(path: Path, seconds: float, color: str = "testsrc") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    src = f"testsrc2=size=360x640:rate=30:duration={seconds}" if color == "testsrc" else \
        f"color=c={color}:size=360x640:rate=30:duration={seconds}"
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", src,
                    "-pix_fmt", "yuv420p", str(path)], check=True)
    return path


class FakeWanConfig:
    wan_durations = [5, 10]
    wan_i2v_model = "fake-i2v"
    wan_t2v_model = "fake-t2v"


class FakeWan:
    """Stands in for WanClient: 'generates' moving test-pattern clips."""

    def __init__(self, cfg=None):
        self.cfg = cfg or FakeWanConfig()
        self.calls: list[tuple] = []

    def pick_duration(self, need: float) -> int:
        return next((d for d in self.cfg.wan_durations if d + 0.01 >= need), self.cfg.wan_durations[-1])

    def text_to_image(self, prompt, dest=None, **kw):
        self.calls.append(("t2i", prompt))
        if dest:
            from PIL import Image
            Image.new("RGB", (360, 640), (200, 80, 40)).save(dest)
        return "https://example.invalid/key.png", dest

    def image_to_video(self, url, prompt, dest, *, seconds, **kw):
        self.calls.append(("i2v", prompt, seconds))
        return make_clip(dest, self.pick_duration(seconds))

    def text_to_video(self, prompt, dest, *, seconds, **kw):
        self.calls.append(("t2v", prompt, seconds))
        return make_clip(dest, self.pick_duration(seconds))


SCRIPT = {
    "topic": "Pip and the midnight door", "title": "The Door That Opens At Midnight",
    "hook_text": "DON'T OPEN IT", "cast": ["Narrator"], "category": "entertainment",
    "description": "Pip finds a strange door. Would you open it?", "hashtags": ["#animation"],
    "tags": ["animated story"],
    "scenes": [
        {"speaker": "A", "narration": "Pip found a door in the bakery that only opens at midnight.",
         "search_query": "bakery door", "image_prompt": "Pip staring at a glowing door", "emphasis": ["midnight"], "emoji": ""},
        {"speaker": "A", "narration": "Basically it was just a door, really, honestly nothing much.",
         "search_query": "door", "image_prompt": "a plain door", "emphasis": [], "emoji": ""},
        {"speaker": "A", "narration": "At twelve sharp, warm light poured out from under it.",
         "search_query": "light", "image_prompt": "light under a door", "emphasis": ["twelve"], "emoji": ""},
        {"speaker": "A", "narration": "Inside was the same bakery, but every clock ran backwards.",
         "search_query": "clocks", "image_prompt": "clocks running backwards", "emphasis": ["backwards"], "emoji": ""},
        {"speaker": "A", "narration": "And behind the counter stood Pip, one day older.",
         "search_query": "fox", "image_prompt": "an older Pip behind the counter", "emphasis": ["older"], "emoji": ""},
        {"speaker": "A", "narration": "Would you go in? Follow for part two.",
         "search_query": "door", "image_prompt": "Pip at the door", "emphasis": [], "emoji": ""},
    ],
}


class FakeLLM:
    label = "fake"

    def __init__(self):
        self.calls: list[str] = []

    def complete_json(self, system, user, schema=None, max_tokens=4000, temperature=None):
        req = set((schema or {}).get("required", []))
        if {"topic", "scenes"} <= req:
            self.calls.append("write")
            return SCRIPT
        if "script" in req and "rubric" in req:
            self.calls.append("review")
            return {"rubric": {k: 8 for k in ("hook", "curiosity", "pacing", "specificity", "payoff", "accuracy")},
                    "issues": ["fine"], "script": SCRIPT}
        if "rubric" in req:
            self.calls.append("grade")
            return {"rubric": {k: 8 for k in ("hook", "curiosity", "pacing", "specificity", "payoff", "accuracy")},
                    "issues": []}
        if req == {"lines"}:
            self.calls.append("cut")
            return {"lines": [{"index": i, "score": 3 if i == 1 else 9, "reason": "x"} for i in range(6)]}
        if {"lines", "hook_text", "title"} <= req:
            self.calls.append("humanize")
            lines = [ln.split(". ", 1)[1] for ln in user.split("\n") if ln[:1].isdigit() and ". " in ln]
            return {"lines": [ln.replace("only opens", "only ever opens") for ln in lines],
                    "hook_text": "IT ONLY OPENS AT 12", "title": "Pip Found A Door That Opens At Midnight"}
        if "caption" in req:
            self.calls.append("thumb")
            return {"caption": "DON'T OPEN IT", "image_prompt": "Pip shocked in front of a glowing door",
                    "accent_color": "#FFD400"}
        if req == {"ideas"}:
            self.calls.append("ideas")
            return {"ideas": ["Pip trades places with his shadow", "Mo bakes a cake that grants wishes"]}
        raise AssertionError(f"unexpected schema {req}")


@pytest.fixture
def store(tmp_path) -> Store:
    return Store(tmp_path / "app.db")


@pytest.fixture
def cfg(tmp_path) -> AppConfig:
    return AppConfig(data_dir=tmp_path / "data", wan_api_key="test-key")
