"""A whole video, end to end, with fake Wan and a fake LLM: script passes, one clip per line, word-synced
captions, render, edit review with a re-cut, thumbnail. Needs ffmpeg; no network."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

from fastapi.testclient import TestClient
from purffle_shorts import ffmpeg
from purffle_shorts.config import Settings

from shortsbot import qa
from shortsbot.app import create_app
from shortsbot.producer import Producer
from shortsbot.series import PRESETS

from .conftest import FakeLLM, FakeWan


def engine_settings(tmp: Path) -> Settings:
    return replace(Settings(), output_dir=str(tmp / "videos"), data_dir=str(tmp / "data"), tts_engine="silent",
                   visual_sources=[], seo_keywords=False, upload=False, resolution=(360, 640), fps=24,
                   music_dir=str(tmp / "nomusic"), music_file="", sound_effects=False, transition="fade",
                   llm_provider="custom")


def test_full_production(tmp_path, store, cfg, monkeypatch):
    wan, llm = FakeWan(), FakeLLM()
    # force one re-cut of line 2 by the edit review, so the re-render path is exercised
    real_review = qa.review
    calls = {"n": 0}

    def review(video, **kw):
        rep = real_review(video, **kw)
        calls["n"] += 1
        if calls["n"] == 1:
            rep["regenerate"] = {"1": "Pip spins around in surprise"}
        return rep
    monkeypatch.setattr(qa, "review", review)

    producer = Producer(cfg, store, wan_factory=lambda: wan, llm_factory=lambda s: llm,
                        settings_fn=lambda: engine_settings(tmp_path))
    sid = store.add_series(**PRESETS["cozy-3d-story"])
    store.update_settings({"qa_rounds": 1})
    iid = store.add_idea("Pip finds a door that only opens at midnight", sid)
    pid = producer.produce(iid, upload=False)
    p = store.production(pid)
    assert p["status"] == "ready", p["log"] + str(p["error"])
    video = Path(p["folder"]) / "short.mp4"
    info = ffmpeg.probe(video)
    assert (info["width"], info["height"]) == (360, 640)
    # writer passes ran, the weak 'basically... really' line was cut
    assert {"write", "review", "cut", "humanize", "thumb"} <= set(llm.calls)
    assert "Basically" not in p["script"]
    # one Wan clip per remaining line, in the series style, then one re-cut of line 2
    i2v = [c for c in wan.calls if c[0] == "i2v"]
    assert len(i2v) == 5 + 1
    assert all("stylized 3D animation" in c[1] for c in i2v)
    assert "Pip spins around in surprise" in i2v[-1][1]
    assert Path(p["thumbnail"]).exists()
    assert (Path(p["folder"]) / "captions.srt").exists()
    assert store.idea(iid)["status"] == "done"


def test_api_flow(tmp_path, store, cfg):
    producer = Producer(cfg, store, wan_factory=lambda: FakeWan(), llm_factory=lambda s: FakeLLM(),
                        settings_fn=lambda: engine_settings(tmp_path))
    app = create_app(cfg, store=store, producer=producer, start_scheduler=False)
    c = TestClient(app)
    assert c.get("/").status_code == 200
    s = c.post("/api/series", json={"preset": "what-if"}).json()
    assert s["format"] == "explainer"
    idea = c.post("/api/ideas", json={"text": "What if the Moon vanished?", "series_id": s["id"]}).json()
    assert idea["status"] == "pending"
    assert c.put("/api/settings", json={"post_times": "10:00,19:00"}).json()["post_times"] == ["10:00", "19:00"]
    st = c.get("/api/state").json()
    assert st["ideas_pending"] == 1 and any(x["name"] == "Wan AI video" and x["ok"] for x in st["setup"])


def test_password(tmp_path, store, cfg):
    cfg.app_password = "pw"
    producer = Producer(cfg, store, settings_fn=lambda: engine_settings(tmp_path))
    c = TestClient(create_app(cfg, store=store, producer=producer, start_scheduler=False))
    assert c.get("/api/state").status_code == 401
    assert c.get("/api/state", auth=("admin", "pw")).status_code == 200
    assert c.get("/healthz").status_code == 200


def test_cheaper_mix_video_only_for_hook(tmp_path, store, cfg):
    wan, llm = FakeWan(), FakeLLM()
    producer = Producer(cfg, store, wan_factory=lambda: wan, llm_factory=lambda s: llm,
                        settings_fn=lambda: engine_settings(tmp_path))
    store.update_settings({"qa_rounds": 0, "video_lines": 2, "thumbnails": False})
    sid = store.add_series(**PRESETS["what-if"])
    pid = producer.produce(store.add_idea("What if the Moon vanished?", sid), upload=False)
    p = store.production(pid)
    assert p["status"] == "ready", p["log"]
    assert len([c for c in wan.calls if c[0] == "i2v"]) == 2          # hook lines only
    assert len([c for c in wan.calls if c[0] == "t2i"]) == 2 + 3      # keyframes + 3 moving stills


def test_youtube_connect_from_app(tmp_path, store, cfg, monkeypatch):
    monkeypatch.setenv("GOOGLE_CLIENT_ID", "cid.apps.googleusercontent.com")
    monkeypatch.setenv("GOOGLE_CLIENT_SECRET", "sec")
    monkeypatch.setenv("APP_URL", "https://myshorts.up.railway.app")
    producer = Producer(cfg, store, settings_fn=lambda: engine_settings(tmp_path))
    c = TestClient(create_app(cfg, store=store, producer=producer, start_scheduler=False))
    r = c.get("/oauth/start", follow_redirects=False)
    assert r.status_code == 307
    loc = r.headers["location"]
    assert loc.startswith("https://accounts.google.com/") and "access_type=offline" in loc
    assert "redirect_uri=https%3A%2F%2Fmyshorts.up.railway.app%2Foauth%2Fcallback" in loc
    assert "youtube.force-ssl" in loc
    assert "expired" in c.get("/oauth/callback?state=bad&code=x").text
