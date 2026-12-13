"""The clock that runs the channel.

One worker thread does the heavy work one job at a time (videos, research, reviews), so renders never fight
over the CPU. Every 30 seconds it checks:
  * autopilot: keep one day of videos ready ahead of the posting times (an idea from the queue; if the queue is
    empty and "auto ideas" is on, it invents ideas for the active series first)
  * the analytics times (default 09:00 and 21:00): refresh numbers, write lessons, read and answer comments
  * the research time (once a day): study the most-viewed animated Shorts
Jobs you start from the app (Make now, Run research, ...) go into the same queue.
"""

from __future__ import annotations

import logging
import queue
import threading
import time
from datetime import datetime
from zoneinfo import ZoneInfo

from . import comments, learn, research
from .db import Store, now_iso
from .producer import Producer

log = logging.getLogger("shortsbot.scheduler")


def due_times(times: list[str], now_local: datetime, last_runs: dict[str, str | None]) -> list[str]:
    """Which HH:MM times today have passed but not run yet. Keys are 'YYYY-MM-DD HH:MM'."""
    out = []
    for t in times:
        try:
            hh, mm = (int(x) for x in t.split(":"))
        except ValueError:
            continue
        at = now_local.replace(hour=hh, minute=mm, second=0, microsecond=0)
        key = f"{now_local.date()} {hh:02d}:{mm:02d}"
        # only catch up within 3 hours, so a restart in the evening doesn't run the morning review late
        if at <= now_local and (now_local - at).total_seconds() < 3 * 3600 and not last_runs.get(key):
            out.append(key)
    return out


class Scheduler:
    def __init__(self, store: Store, producer: Producer, *, tick: float = 30.0):
        self.store = store
        self.producer = producer
        self.tick = tick
        self.jobs: queue.Queue = queue.Queue()
        self.current: str = ""
        self.last_error: str = ""
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []

    # ------------------------------------------------------------------ public
    def start(self) -> None:
        self.store.fail_stale()
        for target, name in ((self._worker, "worker"), (self._clock, "clock")):
            t = threading.Thread(target=target, name=f"shortsbot-{name}", daemon=True)
            t.start()
            self._threads.append(t)

    def stop(self) -> None:
        self._stop.set()

    def submit(self, kind: str, *args) -> None:
        self.jobs.put((kind, args))

    def status(self) -> dict:
        return {"current": self.current, "queued": self.jobs.qsize(), "last_error": self.last_error}

    # ------------------------------------------------------------------ jobs
    def run_job(self, kind: str, args: tuple) -> object:
        p = self.producer
        s = p.settings_fn()
        if kind == "produce":
            return p.produce(*args)
        if kind == "publish":
            return p.publish(*args)
        llm = p.llm_factory(s)
        history = p.history(s)
        if kind == "research":
            return research.run(p.cfg, s, self.store, llm, history)
        if kind == "learn":
            return learn.run(s, history, self.store, llm)
        if kind == "comments":
            titles = {v["youtube_id"]: v["title"] for v in history.recent(500) if v.get("youtube_id")}
            series_of = {x["youtube_id"]: x["series_id"] for x in self.store.productions(500) if x.get("youtube_id")}
            return comments.sync(s, self.store, llm, titles, series_of)
        if kind == "ideas":
            series_id, count = args
            series = self.store.series(series_id)
            if not series:
                return 0
            ideas = research.invent_ideas(llm, series, count,
                                          lessons=(self.store.latest_report("lessons") or {}).get("body"),
                                          research=(self.store.latest_report("research") or {}).get("body"),
                                          recent_titles=history.recent_titles())
            for idea in ideas:
                self.store.add_idea(idea, series_id, source="ai")
            return len(ideas)
        raise ValueError(f"unknown job {kind}")

    def _worker(self) -> None:
        while not self._stop.is_set():
            try:
                kind, args = self.jobs.get(timeout=1)
            except queue.Empty:
                continue
            self.current = f"{kind} {' '.join(str(a) for a in args)}".strip()
            try:
                self.run_job(kind, args)
                self.last_error = ""
            except Exception as e:
                log.exception("Job %s failed", kind)
                self.last_error = f"{kind}: {e}"[:500]
            finally:
                self.current = ""

    # ------------------------------------------------------------------ clock
    def _clock(self) -> None:
        while not self._stop.is_set():
            try:
                self.check()
            except Exception as e:
                log.exception("Scheduler check failed")
                self.last_error = f"scheduler: {e}"[:500]
            self._stop.wait(self.tick)

    def _idle(self) -> bool:
        return not self.current and self.jobs.empty() and not self.store.busy()

    def check(self, now: datetime | None = None) -> list[str]:
        """Queue whatever is due. Returns the job kinds queued (for tests and the log)."""
        app = self.store.settings()
        try:
            tz = ZoneInfo(app["timezone"])
        except Exception:
            tz = ZoneInfo("UTC")
        now_local = (now or datetime.now(tz)).astimezone(tz)
        queued: list[str] = []

        def runs(keys_prefix: str, times: list[str]) -> list[str]:
            keys = [f"{keys_prefix}:{now_local.date()} {t}" for t in times]
            last = {k.split(":", 1)[1]: self.store.last_run(k) for k in keys}
            return due_times(times, now_local, last)

        for key in runs("analytics", app["analytics_times"]):
            self.store.mark_run(f"analytics:{key}")
            self.submit("learn")
            self.submit("comments")
            queued += ["learn", "comments"]
        if app["research_time"]:
            for key in runs("research", [app["research_time"]]):
                self.store.mark_run(f"research:{key}")
                self.submit("research")
                queued.append("research")

        if app["autopilot"] and self._idle():
            ahead = len(self.store.upcoming(now_iso()))
            if ahead < len(app["post_times"]):
                idea = self.store.claim_next_idea()
                if idea is None and app["auto_ideas"]:
                    active = self.store.all_series(active_only=True)
                    if active:
                        # rotate through the active series
                        last = self.store.last_run("auto_series") or ""
                        ids = [s["id"] for s in active]
                        nxt = ids[(ids.index(int(last)) + 1) % len(ids)] if last.isdigit() and int(last) in ids else ids[0]
                        self.store.mark_run("auto_series", str(nxt))
                        self.submit("ideas", nxt, 3)
                        queued.append("ideas")
                elif idea is not None:
                    self.submit("produce", idea["id"])
                    queued.append("produce")
        return queued


def wait_idle(sched: Scheduler, timeout: float = 600) -> bool:  # used by tests and the CLI
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if sched.jobs.empty() and not sched.current:
            return True
        time.sleep(0.2)
    return False
