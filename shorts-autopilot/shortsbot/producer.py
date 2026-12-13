"""The production line for one video:

idea -> script (writer, Script Doctor, line editor, humanizer) -> voice + one Wan clip per line + word-synced
captions + render (engine) -> edit review (frame QA) and re-cut of bad shots -> thumbnail -> upload, scheduled
into the next free posting time -> custom thumbnail.
"""

from __future__ import annotations

import json
import logging
import os
import traceback
from dataclasses import replace
from pathlib import Path

from purffle_shorts.config import Settings
from purffle_shorts.history import History
from purffle_shorts.pipeline import Studio

from . import ai, qa, thumbnail, writer
from .config import AppConfig
from .db import Store
from .series import bible, settings_for
from .visuals import Shoot, install, shooting
from .wan import WanClient

log = logging.getLogger("shortsbot.producer")

KICK = ("dynamic camera movement, the character moves clearly and expressively, more action and energy "
        "than a still image")


def engine_settings(cfg: AppConfig, store: Store) -> Settings:
    """The engine's settings with the app's own choices on top (posting times, time zone, privacy)."""
    app = store.settings()
    s = Settings.from_env()
    return replace(s, publish_times=list(app["post_times"]), timezone=app["timezone"] or s.timezone,
                   privacy=app["privacy"] or s.privacy, upload=False, learn_from_stats=True,
                   daily_upload_limit=max(s.daily_upload_limit, len(app["post_times"])))


class _ToProduction(logging.Handler):
    def __init__(self, store: Store, pid: int):
        super().__init__(logging.INFO)
        self.store, self.pid = store, pid

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self.store.log(self.pid, record.getMessage()[:400])
        except Exception:
            pass


class Producer:
    def __init__(self, cfg: AppConfig, store: Store, *, wan_factory=None, llm_factory=None, settings_fn=None):
        self.cfg = cfg
        self.store = store
        self.wan_factory = wan_factory or (lambda: WanClient(cfg))
        self.llm_factory = llm_factory or ai.engine_llm
        self.settings_fn = settings_fn or (lambda: engine_settings(cfg, store))
        install()

    def history(self, settings: Settings) -> History:
        return History(settings.data_path / "history.db")

    # ------------------------------------------------------------------ one idea -> one video
    def produce(self, idea_id: int, *, upload: bool | None = None) -> int:
        idea = self.store.idea(idea_id)
        if not idea:
            raise KeyError(f"idea {idea_id}")
        series = self.store.series(idea["series_id"]) if idea.get("series_id") else None
        pid = self.store.add_production(idea_id, idea.get("series_id"))
        self.store.set_idea(idea_id, status="working", production_id=pid, error=None)
        handler = _ToProduction(self.store, pid)
        loggers = [logging.getLogger("purffle"), logging.getLogger("shortsbot")]
        for lg in loggers:
            lg.addHandler(handler)
            if lg.level == logging.NOTSET or lg.level > logging.INFO:
                lg.setLevel(logging.INFO)
        try:
            self._produce(pid, idea, series, upload)
            self.store.set_idea(idea_id, status="done")
        except Exception as e:
            log.error("Production failed: %s", e)
            self.store.log(pid, traceback.format_exc()[-1500:])
            self.store.set_production(pid, status="failed", error=str(e)[:500])
            self.store.set_idea(idea_id, status="failed", error=str(e)[:500])
        finally:
            for lg in loggers:
                lg.removeHandler(handler)
        return pid

    def _produce(self, pid: int, idea: dict, series: dict | None, upload: bool | None) -> None:
        app = self.store.settings()
        upload = app["upload"] if upload is None else upload
        base = self.settings_fn()
        wan_on = self.cfg.wan_enabled and not base.offline
        s = settings_for(base, series, wan=wan_on)
        llm = None if s.offline else self.llm_factory(s)
        history = self.history(s)

        # 1. script
        self.store.set_production(pid, status="writing")
        lessons = (self.store.latest_report("lessons") or {}).get("body")
        research = (self.store.latest_report("research") or {}).get("body")
        script = writer.write(llm, s, idea["text"], series=series, lessons=lessons, research=research,
                              avoid=history.recent_titles(), humanize_pass=bool(app["humanize"]) and llm is not None,
                              cut_pass=bool(app["cut_weak_lines"]) and llm is not None,
                              log_fn=lambda m: self.store.log(pid, m))
        self.store.set_production(pid, title=script.title, script=script.to_dict())
        self.store.log(pid, f"Script ready ({len(script.scenes)} lines, Script Doctor {script.score or '?'}/100): "
                            f"{script.title}")

        # 2. render, review, re-cut
        shoot = Shoot(series=series, cache_dir=self.cfg.data_dir / "wan_cache",
                      client=self.wan_factory if wan_on else None, lines=[sc.narration for sc in script.scenes],
                      mode=self.cfg.wan_mode, parallel=self.cfg.wan_parallel,
                      video_lines=int(app.get("video_lines") or 0))
        transition = s.transition_seconds if s.transition != "none" else 0.0
        rounds = max(0, int(app["qa_rounds"]))
        result, report = None, None
        for round_no in range(rounds + 1):
            self.store.set_production(pid, status="rendering")
            if result is not None and result.record_id:
                Studio(s).delete(result.record_id)  # replace the previous cut
            studio = Studio(s, progress=None)
            with shooting(shoot):
                result = studio.make(script=script, upload=False)
            if not result.ok:
                raise RuntimeError(result.error or "render failed")
            self.store.set_production(pid, engine_id=result.record_id, folder=str(result.folder))
            self.store.set_production(pid, status="reviewing")
            needs = [shoot.scenes.get(i, {}).get("need", 0.0) for i in range(len(script.scenes))]
            if not all(needs):  # the engine didn't ask for every scene (e.g. background video): split evenly
                from purffle_shorts import ffmpeg
                total = ffmpeg.probe(result.video)["duration"]
                needs = [total / len(script.scenes) + transition] * len(script.scenes)
            report = qa.review(result.video, needs=needs, lines=shoot.lines, transition=transition,
                               series_bible=bible(series) if series else "", vision_model=self.cfg.vision_model,
                               use_vision=llm is not None)
            report["round"] = round_no + 1
            self.store.set_production(pid, qa=report)
            self.store.log(pid, f"Edit review round {round_no + 1}: {report['score']}/100, "
                                f"{len(report['regenerate'])} shot(s) to redo")
            # moving stills are slow by design: only redo them when the editor named a real problem
            fixable = {int(k): v for k, v in report["regenerate"].items()
                       if shoot.scenes.get(int(k), {}).get("source") == "wan"
                       and (shoot.scenes[int(k)].get("kind") != "still" or v)}
            if not fixable or round_no == rounds:
                break
            for i, better in fixable.items():
                shoot.variants[i] = shoot.variants.get(i, 0) + 1
                original = script.scenes[i].image_prompt or script.scenes[i].search_query
                shoot.prompt_overrides[i] = better or f"{original}, {KICK}"
            self.store.log(pid, "Re-cutting lines " + ", ".join(str(i + 1) for i in sorted(fixable)))

        # 3. thumbnail
        thumb = None
        if app["thumbnails"] and llm is not None:
            thumb, plan = thumbnail.make(llm, script, series, result.folder, self.wan_factory() if wan_on else None)
            if thumb:
                self.store.set_production(pid, thumbnail=str(thumb))
                self.store.log(pid, f"Thumbnail: {plan['caption']}")

        # 4. upload (scheduled into the next free posting time)
        if not upload:
            self.store.set_production(pid, status="ready")
            self.store.log(pid, "Ready. Uploading is off, so it waits in the library.")
            return
        self.publish(pid, settings=s)

    def publish(self, pid: int, settings: Settings | None = None) -> str:
        p = self.store.production(pid)
        if not p or not p.get("engine_id"):
            raise KeyError(f"production {pid} has no video")
        s = settings or self.settings_fn()
        self.store.set_production(pid, status="uploading")
        studio = Studio(s)
        status = studio.upload_record(p["engine_id"])
        rec = studio.history.get(p["engine_id"]) or {}
        if status not in ("uploaded", "scheduled"):
            self.store.set_production(pid, status="ready" if status == "queued" else "failed",
                                      error=rec.get("error") or f"upload {status}")
            self.store.log(pid, f"Upload {status}")
            return status
        self.store.set_production(pid, status="scheduled" if status == "scheduled" else "published",
                                  youtube_id=rec.get("youtube_id"), publish_at=rec.get("publish_at"))
        self.store.log(pid, f"{status}: https://youtube.com/shorts/{rec.get('youtube_id')}"
                            + (f" (goes public {rec.get('publish_at')})" if rec.get("publish_at") else ""))
        if p.get("thumbnail") and Path(p["thumbnail"]).exists() and rec.get("youtube_id"):
            if thumbnail.upload(s, rec["youtube_id"], Path(p["thumbnail"])):
                self.store.log(pid, "Custom thumbnail set")
        return status


def video_file(store: Store, pid: int, name: str) -> Path | None:
    p = store.production(pid)
    if not p or not p.get("folder"):
        return None
    allowed = {"short.mp4", "cover.jpg", "thumbnail.jpg", "captions.srt", "metadata.json", "script.json"}
    if name not in allowed:
        return None
    f = Path(p["folder"]) / name
    return f if f.exists() else None


def production_view(p: dict) -> dict:
    out = dict(p)
    for k in ("script", "qa"):
        if out.get(k):
            try:
                out[k] = json.loads(out[k])
            except ValueError:
                pass
    out["has_video"] = bool(p.get("folder") and (Path(p["folder"]) / "short.mp4").exists())
    out["has_thumbnail"] = bool(p.get("thumbnail") and os.path.exists(p["thumbnail"]))
    return out
