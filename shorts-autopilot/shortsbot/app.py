"""The web app: type ideas, manage series (locked styles), watch videos, read research, lessons and comments,
and set posting times. Protected by APP_PASSWORD (HTTP basic auth) whenever it is set."""

from __future__ import annotations

import base64
import hmac
import html
import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse
from pydantic import BaseModel

from . import __version__, ai
from .config import AppConfig, bootstrap_files
from .db import Store, now_iso
from .producer import Producer, production_view, video_file
from .scheduler import Scheduler
from .series import PRESETS

log = logging.getLogger("shortsbot.app")
WEB = Path(__file__).parent / "web"


class IdeaIn(BaseModel):
    text: str
    series_id: int | None = None
    make_now: bool = False


class SeriesIn(BaseModel):
    name: str | None = None
    preset: str | None = None
    format: str | None = None
    audience: str | None = None
    art_style: str | None = None
    characters: str | None = None
    world: str | None = None
    negative: str | None = None
    voice: str | None = None
    voice_b: str | None = None
    caption_style: str | None = None
    hook_formula: str | None = None
    tone: str | None = None
    target_seconds: int | None = None
    seed: int | None = None
    active: bool | None = None


class ReplyIn(BaseModel):
    text: str


class GenerateIn(BaseModel):
    series_id: int
    count: int = 5


def create_app(cfg: AppConfig | None = None, *, store: Store | None = None, producer: Producer | None = None,
               start_scheduler: bool = True) -> FastAPI:
    cfg = cfg or AppConfig.from_env()
    bootstrap_files(cfg)
    store = store or Store(cfg.data_dir / "shortsbot.db")
    producer = producer or Producer(cfg, store)
    sched = Scheduler(store, producer)

    @asynccontextmanager
    async def lifespan(_app):
        if start_scheduler:
            sched.start()
        yield
        sched.stop()

    app = FastAPI(title="Shorts Autopilot", version=__version__, docs_url=None, redoc_url=None, lifespan=lifespan)
    app.state.store, app.state.sched, app.state.cfg = store, sched, cfg

    def auth(request: Request) -> None:
        if not cfg.app_password:
            return
        h = request.headers.get("authorization", "")
        if h.lower().startswith("basic "):
            try:
                user, _, pw = base64.b64decode(h[6:]).decode().partition(":")
            except Exception:
                user, pw = "", ""
            if hmac.compare_digest(pw, cfg.app_password) and hmac.compare_digest(user, cfg.app_user):
                return
        raise HTTPException(401, "login required", headers={"WWW-Authenticate": 'Basic realm="Shorts Autopilot"'})

    guard = [Depends(auth)]

    # ------------------------------------------------------------------ page
    @app.get("/", response_class=HTMLResponse, dependencies=guard)
    def index() -> str:
        return (WEB / "index.html").read_text(encoding="utf-8")

    # ------------------------------------------------------------------ YouTube sign-in from the phone
    def redirect_uri(request: Request) -> str:
        base = os.getenv("APP_URL", "").rstrip("/") or f"{request.url.scheme}://{request.url.netloc}"
        return f"{base}/oauth/callback"

    @app.get("/oauth/start", dependencies=guard)
    def oauth_start(request: Request):
        from . import oauth
        if not oauth.configured():
            raise HTTPException(400, "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first (see README).")
        return RedirectResponse(oauth.start(redirect_uri(request)))

    @app.get("/oauth/callback", response_class=HTMLResponse)
    def oauth_callback(state: str = "", code: str = "", error: str = "") -> str:
        from . import oauth
        if error or not code:
            return f"<p>YouTube was not connected ({html.escape(error or 'no code')}). <a href='/'>Back</a></p>"
        try:
            oauth.finish(state, code, Path(os.getenv("YT_TOKEN_FILE", str(cfg.data_dir / "token.json"))))
        except Exception as e:
            return f"<p>YouTube was not connected: {html.escape(str(e))}. <a href='/'>Back</a></p>"
        return "<meta http-equiv='refresh' content='2;url=/'><p>YouTube connected. Taking you back…</p>"

    @app.get("/healthz")
    def healthz() -> dict:
        return {"ok": True}

    # ------------------------------------------------------------------ overview
    @app.get("/api/state", dependencies=guard)
    def state() -> dict:
        prods = store.productions(200)
        counts: dict[str, int] = {}
        for p in prods:
            counts[p["status"]] = counts.get(p["status"], 0) + 1
        lessons = store.latest_report("lessons")
        return {
            "version": __version__,
            "settings": store.settings(),
            "setup": setup_checks(cfg),
            "job": sched.status(),
            "counts": counts,
            "upcoming": [production_view(p) for p in store.upcoming(now_iso())][:10],
            "ideas_pending": len(store.ideas("pending")),
            "ideas_suggested": len(store.ideas("suggested")),
            "comments_new": len(store.comments("new")),
            "lessons": lessons,
            "presets": {k: v["name"] for k, v in PRESETS.items()},
        }

    @app.put("/api/settings", dependencies=guard)
    def put_settings(body: dict) -> dict:
        try:
            return store.update_settings(body)
        except (KeyError, ValueError) as e:
            raise HTTPException(400, str(e))

    # ------------------------------------------------------------------ series
    @app.get("/api/series", dependencies=guard)
    def list_series() -> list[dict]:
        return store.all_series()

    @app.get("/api/presets", dependencies=guard)
    def presets() -> dict:
        return PRESETS

    @app.post("/api/series", dependencies=guard)
    def add_series(body: SeriesIn) -> dict:
        data = dict(PRESETS.get(body.preset or "", {}))
        data.update({k: v for k, v in body.model_dump().items() if v is not None and k != "preset"})
        if "active" in data:
            data["active"] = int(bool(data["active"]))
        try:
            sid = store.add_series(**data)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return store.series(sid)

    @app.put("/api/series/{sid}", dependencies=guard)
    def edit_series(sid: int, body: SeriesIn) -> dict:
        if not store.series(sid):
            raise HTTPException(404)
        data = {k: v for k, v in body.model_dump().items() if v is not None and k != "preset"}
        if "active" in data:
            data["active"] = int(bool(data["active"]))
        store.update_series(sid, **data)
        return store.series(sid)

    @app.delete("/api/series/{sid}", dependencies=guard)
    def delete_series(sid: int) -> dict:
        store.delete_series(sid)
        return {"ok": True}

    # ------------------------------------------------------------------ ideas
    @app.get("/api/ideas", dependencies=guard)
    def list_ideas(status: str | None = None) -> list[dict]:
        return store.ideas(status)

    @app.post("/api/ideas", dependencies=guard)
    def add_idea(body: IdeaIn) -> dict:
        if not body.text.strip():
            raise HTTPException(400, "type an idea")
        if body.series_id and not store.series(body.series_id):
            raise HTTPException(400, "unknown series")
        iid = store.add_idea(body.text, body.series_id, source="you", priority=1)
        if body.make_now:
            store.set_idea(iid, status="working")
            sched.submit("produce", iid)
        return store.idea(iid)

    @app.post("/api/ideas/generate", dependencies=guard)
    def generate(body: GenerateIn) -> dict:
        sched.submit("ideas", body.series_id, max(1, min(20, body.count)))
        return {"queued": True}

    @app.post("/api/ideas/{iid}/approve", dependencies=guard)
    def approve(iid: int) -> dict:
        store.set_idea(iid, status="pending")
        return store.idea(iid)

    @app.post("/api/ideas/{iid}/make", dependencies=guard)
    def make_now(iid: int) -> dict:
        idea = store.idea(iid)
        if not idea:
            raise HTTPException(404)
        store.set_idea(iid, status="working")
        sched.submit("produce", iid)
        return {"queued": True}

    @app.delete("/api/ideas/{iid}", dependencies=guard)
    def delete_idea(iid: int) -> dict:
        store.delete_idea(iid)
        return {"ok": True}

    # ------------------------------------------------------------------ videos
    @app.get("/api/videos", dependencies=guard)
    def videos() -> list[dict]:
        return [production_view(p) for p in store.productions(100)]

    @app.get("/api/videos/{pid}", dependencies=guard)
    def video(pid: int) -> dict:
        p = store.production(pid)
        if not p:
            raise HTTPException(404)
        return production_view(p)

    @app.get("/api/videos/{pid}/file/{name}", dependencies=guard)
    def video_asset(pid: int, name: str):
        f = video_file(store, pid, name)
        if not f:
            raise HTTPException(404)
        return FileResponse(f)

    @app.post("/api/videos/{pid}/publish", dependencies=guard)
    def publish(pid: int) -> dict:
        sched.submit("publish", pid)
        return {"queued": True}

    # ------------------------------------------------------------------ research, lessons, comments
    @app.post("/api/research/run", dependencies=guard)
    def run_research() -> dict:
        sched.submit("research")
        return {"queued": True}

    @app.get("/api/research", dependencies=guard)
    def get_research() -> dict:
        return {"reports": store.reports("research", 5)}

    @app.post("/api/learn/run", dependencies=guard)
    def run_learn() -> dict:
        sched.submit("learn")
        return {"queued": True}

    @app.get("/api/lessons", dependencies=guard)
    def get_lessons() -> dict:
        return {"reports": store.reports("lessons", 10)}

    @app.post("/api/comments/sync", dependencies=guard)
    def sync_comments() -> dict:
        sched.submit("comments")
        return {"queued": True}

    @app.get("/api/comments", dependencies=guard)
    def get_comments(status: str | None = None) -> list[dict]:
        return store.comments(status)

    @app.post("/api/comments/{cid}/reply", dependencies=guard)
    def reply(cid: str, body: ReplyIn) -> dict:
        from . import comments
        try:
            comments.send_reply(producer.settings_fn(), store, cid, body.text)
        except KeyError:
            raise HTTPException(404)
        except Exception as e:
            raise HTTPException(502, f"YouTube refused the reply: {e}")
        return store.comment(cid)

    @app.post("/api/comments/{cid}/ignore", dependencies=guard)
    def ignore(cid: str) -> dict:
        store.set_comment(cid, status="ignored")
        return {"ok": True}

    return app


def setup_checks(cfg: AppConfig) -> list[dict]:
    """What is configured and what is missing, in plain words, for the Setup panel."""
    data = cfg.data_dir
    llm = any(os.getenv(k) for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
                                     "GROQ_API_KEY", "DEEPSEEK_API_KEY", "LLM_API_KEY"))
    token = Path(os.getenv("YT_TOKEN_FILE", str(data / "token.json")))
    return [
        {"name": "Script writer AI", "ok": llm, "how": "Set ANTHROPIC_API_KEY (Claude) or another LLM key."},
        {"name": "Frame review (Claude vision)", "ok": ai.vision_available(),
         "how": "Set ANTHROPIC_API_KEY. Without it only the automatic frame checks run."},
        {"name": "Wan AI video", "ok": cfg.wan_enabled,
         "how": "Set WAN_API_KEY (Alibaba Cloud Model Studio). Without it videos use stock footage/AI images."},
        {"name": "YouTube upload & comments", "ok": token.exists(), "connect": "/oauth/start",
         "how": "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, then press Connect YouTube."},
        {"name": "Research (YouTube search)", "ok": bool(cfg.youtube_api_key) or token.exists(),
         "how": "Set YOUTUBE_API_KEY (free, Google Cloud console)."},
        {"name": "App password", "ok": bool(cfg.app_password), "how": "Set APP_PASSWORD so only you can open the app."},
    ]


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()
