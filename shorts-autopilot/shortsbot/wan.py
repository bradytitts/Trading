"""Wan AI (Alibaba Cloud Model Studio, "DashScope") client: text-to-video, image-to-video and text-to-image.

Every Wan call is asynchronous: POST creates a task (header ``X-DashScope-Async: enable``), then
``GET /api/v1/tasks/{task_id}`` is polled until ``output.task_status`` is SUCCEEDED or FAILED. Result URLs
expire after about 24 hours, so files are downloaded straight away.

Model names and sizes change between Wan releases: they are all settings (WAN_T2V_MODEL, WAN_I2V_MODEL,
WAN_T2I_MODEL, WAN_SIZE, WAN_RESOLUTION, WAN_DURATIONS). Check the model list in your Model Studio console.
"""

from __future__ import annotations

import logging
import time
from pathlib import Path

import requests

from .config import AppConfig

log = logging.getLogger("shortsbot.wan")

VIDEO_PATH = "/api/v1/services/aigc/video-generation/video-synthesis"
IMAGE_PATH = "/api/v1/services/aigc/text2image/image-synthesis"
TASK_PATH = "/api/v1/tasks/{task_id}"
DONE_OK = "SUCCEEDED"
DONE_BAD = {"FAILED", "CANCELED", "UNKNOWN"}


class WanError(RuntimeError):
    pass


class WanRefused(WanError):
    """The key, the account balance or the content check said no: retrying the same prompt won't help."""


class WanClient:
    def __init__(self, cfg: AppConfig, session: requests.Session | None = None, sleep=time.sleep):
        if not cfg.wan_api_key:
            raise WanError("WAN_API_KEY is not set")
        self.cfg = cfg
        self.http = session or requests.Session()
        self.sleep = sleep

    # ------------------------------------------------------------------ low level
    def _headers(self, async_task: bool = True) -> dict:
        h = {"Authorization": f"Bearer {self.cfg.wan_api_key}", "Content-Type": "application/json"}
        if async_task:
            h["X-DashScope-Async"] = "enable"
        return h

    def _create(self, path: str, body: dict) -> str:
        r = self.http.post(self.cfg.wan_base_url + path, json=body, headers=self._headers(), timeout=60)
        data = _json(r)
        if r.status_code in (400, 401, 403) or data.get("code") in ("InvalidApiKey", "Arrearage", "DataInspectionFailed",
                                                                     "AccessDenied", "InvalidParameter"):
            raise WanRefused(f"Wan refused the task ({r.status_code} {data.get('code', '')}): {data.get('message', r.text[:200])}")
        if r.status_code >= 400:
            raise WanError(f"Wan task creation failed ({r.status_code}): {r.text[:300]}")
        task_id = (data.get("output") or {}).get("task_id")
        if not task_id:
            raise WanError(f"Wan returned no task_id: {str(data)[:300]}")
        return task_id

    def wait(self, task_id: str) -> dict:
        deadline = time.monotonic() + self.cfg.wan_timeout_seconds
        url = self.cfg.wan_base_url + TASK_PATH.format(task_id=task_id)
        while True:
            r = self.http.get(url, headers=self._headers(async_task=False), timeout=60)
            if r.status_code >= 500:
                log.debug("Wan poll %s: %s", task_id, r.status_code)
            else:
                out = _json(r).get("output") or {}
                status = str(out.get("task_status", "")).upper()
                if status == DONE_OK:
                    return out
                if status in DONE_BAD:
                    msg = out.get("message") or out.get("code") or status
                    if "DataInspection" in str(out.get("code", "")):
                        raise WanRefused(f"Wan content check refused the prompt: {msg}")
                    raise WanError(f"Wan task {task_id} {status}: {msg}")
            if time.monotonic() > deadline:
                raise WanError(f"Wan task {task_id} timed out after {self.cfg.wan_timeout_seconds:.0f}s")
            self.sleep(self.cfg.wan_poll_seconds)

    def _download(self, url: str, dest: Path) -> Path:
        dest.parent.mkdir(parents=True, exist_ok=True)
        with self.http.get(url, stream=True, timeout=300) as r:
            if r.status_code >= 400:
                raise WanError(f"downloading Wan result failed ({r.status_code})")
            tmp = dest.with_suffix(dest.suffix + ".part")
            with open(tmp, "wb") as f:
                for chunk in r.iter_content(1 << 20):
                    f.write(chunk)
            tmp.replace(dest)
        return dest

    # ------------------------------------------------------------------ public
    def pick_duration(self, need: float) -> int:
        """The shortest allowed clip length that covers the line, else the longest one."""
        allowed = self.cfg.wan_durations
        for d in allowed:
            if d + 0.01 >= need:
                return d
        return allowed[-1]

    def text_to_video(self, prompt: str, dest: Path, *, seconds: float, negative: str = "", seed: int = 0) -> Path:
        params = {"size": self.cfg.wan_size, "duration": self.pick_duration(seconds), "prompt_extend": True,
                  "watermark": False}
        if seed:
            params["seed"] = seed
        body = {"model": self.cfg.wan_t2v_model, "input": {"prompt": prompt[:2000]}, "parameters": params}
        if negative:
            body["input"]["negative_prompt"] = negative[:500]
        out = self.wait(self._create(VIDEO_PATH, body))
        url = out.get("video_url")
        if not url:
            raise WanError(f"Wan returned no video_url: {str(out)[:300]}")
        return self._download(url, dest)

    def image_to_video(self, image_url: str, prompt: str, dest: Path, *, seconds: float, negative: str = "",
                       seed: int = 0) -> Path:
        params = {"resolution": self.cfg.wan_resolution, "duration": self.pick_duration(seconds),
                  "prompt_extend": True, "watermark": False}
        if seed:
            params["seed"] = seed
        body = {"model": self.cfg.wan_i2v_model, "input": {"prompt": prompt[:2000], "img_url": image_url},
                "parameters": params}
        if negative:
            body["input"]["negative_prompt"] = negative[:500]
        out = self.wait(self._create(VIDEO_PATH, body))
        url = out.get("video_url")
        if not url:
            raise WanError(f"Wan returned no video_url: {str(out)[:300]}")
        return self._download(url, dest)

    def text_to_image(self, prompt: str, dest: Path | None = None, *, negative: str = "", seed: int = 0,
                      size: str | None = None) -> tuple[str, Path | None]:
        """Returns (remote url, local file or None). The remote url can be handed to image_to_video."""
        params = {"size": size or self.cfg.wan_size, "n": 1, "prompt_extend": True, "watermark": False}
        if seed:
            params["seed"] = seed
        body = {"model": self.cfg.wan_t2i_model, "input": {"prompt": prompt[:2000]}, "parameters": params}
        if negative:
            body["input"]["negative_prompt"] = negative[:500]
        out = self.wait(self._create(IMAGE_PATH, body))
        results = out.get("results") or []
        url = next((x.get("url") for x in results if isinstance(x, dict) and x.get("url")), None)
        if not url:
            raise WanError(f"Wan returned no image: {str(out)[:300]}")
        return url, (self._download(url, dest) if dest else None)


def _json(r: requests.Response) -> dict:
    try:
        d = r.json()
        return d if isinstance(d, dict) else {}
    except ValueError:
        return {}
