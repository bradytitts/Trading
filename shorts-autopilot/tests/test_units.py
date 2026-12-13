from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from purffle_shorts import ffmpeg
from purffle_shorts.config import Settings
from purffle_shorts.script import Script

from shortsbot import qa, series, writer
from shortsbot.config import AppConfig, parse_durations
from shortsbot.scheduler import Scheduler, due_times
from shortsbot.visuals import fit_clip
from shortsbot.wan import WanClient, WanRefused

from .conftest import SCRIPT, FakeLLM, make_clip


def test_parse_durations():
    assert parse_durations("5,10") == [5, 10]
    assert parse_durations("2-4,10") == [2, 3, 4, 10]


class FakeResp:
    def __init__(self, status, data=None, body=b""):
        self.status_code, self._data, self.text, self._body = status, data or {}, str(data), body

    def json(self):
        return self._data

    def iter_content(self, n):
        yield self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeSession:
    def __init__(self, polls):
        self.polls = list(polls)
        self.posted = []

    def post(self, url, json=None, headers=None, timeout=None):
        self.posted.append((url, json, headers))
        return FakeResp(200, {"output": {"task_id": "t1", "task_status": "PENDING"}})

    def get(self, url, headers=None, timeout=None, stream=False):
        if stream:
            return FakeResp(200, body=b"video-bytes")
        return FakeResp(200, {"output": self.polls.pop(0)})


def test_wan_text_to_video_flow(tmp_path):
    cfg = AppConfig(wan_api_key="k", wan_poll_seconds=0)
    sess = FakeSession([{"task_status": "RUNNING"}, {"task_status": "SUCCEEDED", "video_url": "https://x/v.mp4"}])
    client = WanClient(cfg, session=sess, sleep=lambda s: None)
    out = client.text_to_video("a fox", tmp_path / "v.mp4", seconds=6.2, negative="text")
    assert out.read_bytes() == b"video-bytes"
    url, body, headers = sess.posted[0]
    assert url.endswith("/api/v1/services/aigc/video-generation/video-synthesis")
    assert headers["X-DashScope-Async"] == "enable" and headers["Authorization"] == "Bearer k"
    assert body["parameters"]["duration"] == 10 and body["parameters"]["size"] == "720*1280"
    assert body["input"]["negative_prompt"] == "text"


def test_wan_content_refusal(tmp_path):
    cfg = AppConfig(wan_api_key="k", wan_poll_seconds=0)
    sess = FakeSession([{"task_status": "FAILED", "code": "DataInspectionFailed", "message": "no"}])
    with pytest.raises(WanRefused):
        WanClient(cfg, session=sess, sleep=lambda s: None).text_to_video("x", tmp_path / "v.mp4", seconds=3)


@pytest.mark.parametrize("src_len,need", [(5, 3.2), (5, 6.5), (2, 7.0)])
def test_fit_clip_exact_length(tmp_path, src_len, need):
    src = make_clip(tmp_path / "src.mp4", src_len)
    out = fit_clip(src, need, tmp_path / "out.mp4")
    assert abs(ffmpeg.probe(out)["duration"] - need) < 0.12


def test_cut_weak_lines_keeps_hook_and_ending():
    s = Script.from_dict({**SCRIPT, "scenes": SCRIPT["scenes"]})
    cut, removed = writer.cut_weak_lines(FakeLLM(), s, Settings())
    assert len(cut.scenes) == 5 and removed == [SCRIPT["scenes"][1]["narration"]]
    assert cut.scenes[0].narration == SCRIPT["scenes"][0]["narration"]


def test_humanize_keeps_line_count():
    s = Script.from_dict(SCRIPT)
    h = writer.humanize(FakeLLM(), s)
    assert len(h.scenes) == len(s.scenes) and "only ever opens" in h.scenes[0].narration
    assert h.hook_text == "IT ONLY OPENS AT 12"


def test_series_settings_lock_style():
    sr = dict(series.PRESETS["animated-horror"], id=1)
    s = series.settings_for(Settings(), sr, wan=True)
    assert s.visual_sources[0] == "wan" and s.max_shot_seconds == 0
    assert "desaturated" in s.visual_style and s.caption_style == "boxed" and s.target_seconds == 40


def test_due_times():
    now = datetime(2026, 12, 13, 21, 5, tzinfo=ZoneInfo("UTC"))
    assert due_times(["09:00", "21:00"], now, {}) == ["2026-12-13 21:00"]
    assert due_times(["21:00"], now, {"2026-12-13 21:00": "x"}) == []


def test_qa_flags_frozen_scene(tmp_path):
    a = make_clip(tmp_path / "a.mp4", 3)
    b = make_clip(tmp_path / "b.mp4", 3, color="blue")
    lst = tmp_path / "l.txt"
    lst.write_text(f"file '{a}'\nfile '{b}'\n")
    joined = tmp_path / "j.mp4"
    ffmpeg.run(["-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy", str(joined)])
    rep = qa.review(joined, needs=[3, 3], lines=["one", "two"], transition=0, use_vision=False)
    assert "1" in rep["regenerate"] and "0" not in rep["regenerate"]


def test_scheduler_autopilot_queues_idea(store, cfg):
    class P:
        pass
    store.update_settings({"autopilot": True, "research_time": "", "analytics_times": []})
    sid = store.add_series(name="S")
    store.add_idea("an idea", sid)
    sch = Scheduler(store, P())
    assert "produce" in sch.check(datetime(2026, 12, 13, 3, 0, tzinfo=ZoneInfo("UTC")))
    assert sch.jobs.qsize() == 1


def test_scheduler_invents_ideas_when_empty(store):
    class P:
        pass
    store.update_settings({"autopilot": True, "research_time": "", "analytics_times": []})
    store.add_series(name="S")
    sch = Scheduler(store, P())
    assert sch.check(datetime(2026, 12, 13, 3, 0, tzinfo=ZoneInfo("UTC"))) == ["ideas"]


def test_settings_types(store):
    s = store.update_settings({"post_times": "09:00, 18:30", "qa_rounds": "2", "auto_reply": 1})
    assert s["post_times"] == ["09:00", "18:30"] and s["qa_rounds"] == 2 and s["auto_reply"] is True
    with pytest.raises(KeyError):
        store.update_settings({"nope": 1})
