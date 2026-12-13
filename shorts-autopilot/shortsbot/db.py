"""The app's own SQLite store: series (locked styles), the idea queue, productions, research reports,
lessons from analytics, comments and app settings. The engine keeps its video history in its own database
(data/history.db); a production row links the two by the engine's video id."""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS series (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    format TEXT NOT NULL DEFAULT 'story',
    audience TEXT NOT NULL DEFAULT '',
    art_style TEXT NOT NULL DEFAULT '',
    characters TEXT NOT NULL DEFAULT '',
    world TEXT NOT NULL DEFAULT '',
    negative TEXT NOT NULL DEFAULT '',
    voice TEXT NOT NULL DEFAULT '',
    voice_b TEXT NOT NULL DEFAULT '',
    caption_style TEXT NOT NULL DEFAULT 'bold',
    hook_formula TEXT NOT NULL DEFAULT '',
    tone TEXT NOT NULL DEFAULT '',
    target_seconds INTEGER NOT NULL DEFAULT 35,
    seed INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ideas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id INTEGER,
    text TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'you',
    status TEXT NOT NULL DEFAULT 'pending',
    priority INTEGER NOT NULL DEFAULT 0,
    production_id INTEGER,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS productions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idea_id INTEGER,
    series_id INTEGER,
    engine_id INTEGER,
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'writing',
    youtube_id TEXT,
    publish_at TEXT,
    folder TEXT,
    script TEXT,
    qa TEXT,
    thumbnail TEXT,
    log TEXT NOT NULL DEFAULT '',
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    video_title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    likes INTEGER NOT NULL DEFAULT 0,
    published_at TEXT NOT NULL DEFAULT '',
    label TEXT,
    suggested_reply TEXT,
    idea TEXT,
    status TEXT NOT NULL DEFAULT 'new',
    reply_text TEXT,
    replied_at TEXT
);
CREATE TABLE IF NOT EXISTS runs (key TEXT PRIMARY KEY, at TEXT NOT NULL);
"""

DEFAULT_SETTINGS: dict[str, Any] = {
    "autopilot": False,          # make and schedule videos on its own
    "upload": False,             # upload to YouTube (off until you have checked a few videos)
    "post_times": ["12:00", "17:00", "20:00"],
    "timezone": "America/New_York",
    "privacy": "public",
    "analytics_times": ["09:00", "21:00"],   # review performance and comments twice a day
    "research_time": "06:00",
    "auto_ideas": True,          # when the queue is empty, invent ideas for the active series
    "approve_ideas": False,      # research/comment ideas wait for your approval when true
    "auto_reply": False,         # post replies to comments without asking
    "qa_rounds": 1,              # frame review: how many times a video may be re-cut
    "humanize": True,
    "cut_weak_lines": True,
    "thumbnails": True,
    "video_lines": 0,            # how many lines get a real video clip (0 = all); the rest get a moving picture
    "research_queries": [
        "animated story shorts", "animation shorts funny", "3d animated shorts",
        "animated horror story shorts", "what if animation shorts", "anime shorts story",
        "stickman animation shorts", "claymation shorts",
    ],
}


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Store:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        with self._db() as c:
            c.executescript(SCHEMA)

    @contextmanager
    def _db(self):
        with self._lock:
            c = sqlite3.connect(self.path, timeout=30)
            c.row_factory = sqlite3.Row
            try:
                yield c
                c.commit()
            finally:
                c.close()

    def _all(self, sql: str, args: tuple = ()) -> list[dict]:
        with self._db() as c:
            return [dict(r) for r in c.execute(sql, args).fetchall()]

    def _one(self, sql: str, args: tuple = ()) -> dict | None:
        rows = self._all(sql, args)
        return rows[0] if rows else None

    def _exec(self, sql: str, args: tuple = ()) -> int:
        with self._db() as c:
            cur = c.execute(sql, args)
            return cur.lastrowid or cur.rowcount

    # ------------------------------------------------------------------ settings
    def settings(self) -> dict[str, Any]:
        out = dict(DEFAULT_SETTINGS)
        for r in self._all("SELECT key, value FROM settings"):
            try:
                out[r["key"]] = json.loads(r["value"])
            except ValueError:
                pass
        return out

    def update_settings(self, changes: dict[str, Any]) -> dict[str, Any]:
        for k, v in changes.items():
            if k not in DEFAULT_SETTINGS:
                raise KeyError(f"unknown setting {k!r}")
            default = DEFAULT_SETTINGS[k]
            if isinstance(default, bool):
                v = bool(v)
            elif isinstance(default, int):
                v = int(v)
            elif isinstance(default, list):
                if isinstance(v, str):
                    v = [x.strip() for x in v.replace(";", ",").split(",") if x.strip()]
                v = [str(x) for x in v]
            else:
                v = str(v)
            self._exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                       (k, json.dumps(v)))
        return self.settings()

    # ------------------------------------------------------------------ series
    SERIES_FIELDS = ("name", "format", "audience", "art_style", "characters", "world", "negative", "voice", "voice_b",
                     "caption_style", "hook_formula", "tone", "target_seconds", "seed", "active")

    def add_series(self, **f) -> int:
        f = {k: v for k, v in f.items() if k in self.SERIES_FIELDS}
        if not f.get("name"):
            raise ValueError("a series needs a name")
        f["created_at"] = now_iso()
        cols = ", ".join(f)
        return self._exec(f"INSERT INTO series ({cols}) VALUES ({', '.join('?' * len(f))})", tuple(f.values()))

    def update_series(self, sid: int, **f) -> None:
        f = {k: v for k, v in f.items() if k in self.SERIES_FIELDS}
        if f:
            sets = ", ".join(f"{k} = ?" for k in f)
            self._exec(f"UPDATE series SET {sets} WHERE id = ?", (*f.values(), sid))

    def series(self, sid: int) -> dict | None:
        return self._one("SELECT * FROM series WHERE id = ?", (sid,))

    def all_series(self, active_only: bool = False) -> list[dict]:
        return self._all("SELECT * FROM series" + (" WHERE active = 1" if active_only else "") + " ORDER BY id")

    def delete_series(self, sid: int) -> None:
        self._exec("DELETE FROM series WHERE id = ?", (sid,))

    # ------------------------------------------------------------------ ideas
    def add_idea(self, text: str, series_id: int | None, source: str = "you", status: str = "pending",
                 priority: int = 0) -> int:
        t = now_iso()
        return self._exec("INSERT INTO ideas (series_id, text, source, status, priority, created_at, updated_at) "
                          "VALUES (?, ?, ?, ?, ?, ?, ?)", (series_id, text.strip(), source, status, priority, t, t))

    def idea(self, iid: int) -> dict | None:
        return self._one("SELECT * FROM ideas WHERE id = ?", (iid,))

    def ideas(self, status: str | None = None, limit: int = 200) -> list[dict]:
        if status:
            return self._all("SELECT * FROM ideas WHERE status = ? ORDER BY priority DESC, id LIMIT ?", (status, limit))
        return self._all("SELECT * FROM ideas ORDER BY id DESC LIMIT ?", (limit,))

    def set_idea(self, iid: int, **f) -> None:
        f["updated_at"] = now_iso()
        sets = ", ".join(f"{k} = ?" for k in f)
        self._exec(f"UPDATE ideas SET {sets} WHERE id = ?", (*f.values(), iid))

    def claim_next_idea(self) -> dict | None:
        """The next pending idea (yours first, then by priority), marked as being worked on."""
        with self._lock:
            row = self._one("SELECT * FROM ideas WHERE status = 'pending' "
                            "ORDER BY (source = 'you') DESC, priority DESC, id LIMIT 1")
            if row:
                self.set_idea(row["id"], status="working")
            return row

    def delete_idea(self, iid: int) -> None:
        self._exec("DELETE FROM ideas WHERE id = ?", (iid,))

    # ------------------------------------------------------------------ productions
    def add_production(self, idea_id: int | None, series_id: int | None) -> int:
        t = now_iso()
        return self._exec("INSERT INTO productions (idea_id, series_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
                          (idea_id, series_id, t, t))

    def set_production(self, pid: int, **f) -> None:
        for k in ("script", "qa"):
            if k in f and not isinstance(f[k], str) and f[k] is not None:
                f[k] = json.dumps(f[k], ensure_ascii=False)
        f["updated_at"] = now_iso()
        sets = ", ".join(f"{k} = ?" for k in f)
        self._exec(f"UPDATE productions SET {sets} WHERE id = ?", (*f.values(), pid))

    def log(self, pid: int, line: str) -> None:
        self._exec("UPDATE productions SET log = log || ?, updated_at = ? WHERE id = ?",
                   (f"[{now_iso()[11:19]}] {line}\n", now_iso(), pid))

    def production(self, pid: int) -> dict | None:
        return self._one("SELECT * FROM productions WHERE id = ?", (pid,))

    def productions(self, limit: int = 100) -> list[dict]:
        return self._all("SELECT * FROM productions ORDER BY id DESC LIMIT ?", (limit,))

    def upcoming(self, after_iso: str) -> list[dict]:
        return self._all("SELECT * FROM productions WHERE status IN ('scheduled', 'ready') AND "
                         "(publish_at IS NULL OR publish_at > ?) ORDER BY publish_at", (after_iso,))

    def busy(self) -> bool:
        return bool(self._one("SELECT id FROM productions WHERE status IN "
                              "('writing', 'rendering', 'reviewing', 'uploading') LIMIT 1"))

    def fail_stale(self) -> None:
        """After a restart nothing is running: mark interrupted jobs as failed and requeue their ideas."""
        for p in self._all("SELECT * FROM productions WHERE status IN ('writing', 'rendering', 'reviewing', 'uploading')"):
            self.set_production(p["id"], status="failed", error="interrupted by a restart")
            if p["idea_id"]:
                self.set_idea(p["idea_id"], status="pending")
        self._exec("UPDATE ideas SET status = 'pending' WHERE status = 'working'")

    # ------------------------------------------------------------------ reports (research, lessons)
    def add_report(self, kind: str, body: dict) -> int:
        return self._exec("INSERT INTO reports (kind, body, created_at) VALUES (?, ?, ?)",
                          (kind, json.dumps(body, ensure_ascii=False), now_iso()))

    def latest_report(self, kind: str) -> dict | None:
        r = self._one("SELECT * FROM reports WHERE kind = ? ORDER BY id DESC LIMIT 1", (kind,))
        if r:
            r["body"] = json.loads(r["body"])
        return r

    def reports(self, kind: str, limit: int = 10) -> list[dict]:
        rows = self._all("SELECT * FROM reports WHERE kind = ? ORDER BY id DESC LIMIT ?", (kind, limit))
        for r in rows:
            r["body"] = json.loads(r["body"])
        return rows

    # ------------------------------------------------------------------ comments
    def upsert_comment(self, **c) -> bool:
        """True when the comment is new."""
        if self._one("SELECT id FROM comments WHERE id = ?", (c["id"],)):
            self._exec("UPDATE comments SET likes = ? WHERE id = ?", (c.get("likes", 0), c["id"]))
            return False
        cols = ", ".join(c)
        self._exec(f"INSERT INTO comments ({cols}) VALUES ({', '.join('?' * len(c))})", tuple(c.values()))
        return True

    def comments(self, status: str | None = None, limit: int = 200) -> list[dict]:
        if status:
            return self._all("SELECT * FROM comments WHERE status = ? ORDER BY published_at DESC LIMIT ?",
                             (status, limit))
        return self._all("SELECT * FROM comments ORDER BY published_at DESC LIMIT ?", (limit,))

    def comment(self, cid: str) -> dict | None:
        return self._one("SELECT * FROM comments WHERE id = ?", (cid,))

    def set_comment(self, cid: str, **f) -> None:
        sets = ", ".join(f"{k} = ?" for k in f)
        self._exec(f"UPDATE comments SET {sets} WHERE id = ?", (*f.values(), cid))

    # ------------------------------------------------------------------ scheduler bookkeeping
    def last_run(self, key: str) -> str | None:
        r = self._one("SELECT at FROM runs WHERE key = ?", (key,))
        return r["at"] if r else None

    def mark_run(self, key: str, at: str | None = None) -> None:
        self._exec("INSERT INTO runs (key, at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at",
                   (key, at or now_iso()))
