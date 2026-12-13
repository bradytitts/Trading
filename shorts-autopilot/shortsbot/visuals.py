"""Wan AI clips inside the engine's pipeline: one generated clip per script line.

The engine asks its ``Visuals`` object for each scene's picture. ``install()`` swaps in ``WanVisuals``, which
(when a production has set up a ``Shoot``) draws each line with Wan in the series' locked style, caches the
clip, and fits it to the exact length of the spoken line. Anything Wan can't do falls back to the engine's
normal sources (stock footage, AI images, an animated background), so a video never fails for one bad clip.
"""

from __future__ import annotations

import hashlib
import json
import logging
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from purffle_shorts import ffmpeg, pipeline
from purffle_shorts.media import MediaItem, Visuals

from .wan import WanClient, WanError, WanRefused

log = logging.getLogger("shortsbot.visuals")

_local = threading.local()
_wan_slots: threading.Semaphore | None = None


@dataclass
class Shoot:
    """Everything the clip generator needs to know about the video being made."""
    series: dict | None
    cache_dir: Path
    client: WanClient | Callable[[], WanClient] | None
    lines: list[str] = field(default_factory=list)
    prompt_overrides: dict[int, str] = field(default_factory=dict)   # scene -> better prompt (from frame review)
    variants: dict[int, int] = field(default_factory=dict)           # scene -> re-roll counter
    scenes: dict[int, dict] = field(default_factory=dict)            # what was used, per scene (filled in)
    mode: str = "i2v"
    parallel: int = 3
    video_lines: int = 0          # only the first N lines get a video clip; later lines get a still with motion

    def get_client(self) -> WanClient | None:
        if callable(self.client) and not isinstance(self.client, WanClient):
            self.client = self.client()
        return self.client  # type: ignore[return-value]


def current() -> Shoot | None:
    return getattr(_local, "shoot", None)


class shooting:
    """with shooting(shoot): studio.make(...)  — the engine runs the scenes in worker threads, so the shoot is
    also kept as a process-wide fallback for those threads while it is active."""
    _active: Shoot | None = None
    _lock = threading.Lock()

    def __init__(self, shoot: Shoot):
        self.shoot = shoot

    def __enter__(self):
        global _wan_slots
        shooting._lock.acquire()
        _local.shoot = self.shoot
        shooting._active = self.shoot
        _wan_slots = threading.Semaphore(max(1, self.shoot.parallel))
        return self.shoot

    def __exit__(self, *exc):
        _local.shoot = None
        shooting._active = None
        shooting._lock.release()
        return False


def _shoot() -> Shoot | None:
    return current() or shooting._active


def clip_prompt(shoot: Shoot, idx: int, scene_prompt: str) -> str:
    from .series import visual_prefix
    s = shoot.series or {}
    prompt = shoot.prompt_overrides.get(idx) or scene_prompt
    bits = [visual_prefix(s), prompt]
    if s.get("characters"):
        bits.append(f"Characters keep this exact look: {s['characters']}")
    bits.append("Vertical 9:16 shot, smooth natural motion, the subject is clearly visible in the centre, "
                "no text, no letters, no subtitles, no watermark")
    return ". ".join(b.strip().rstrip(".") for b in bits if b and b.strip())


def negative_prompt(shoot: Shoot) -> str:
    base = "text, letters, subtitles, watermark, logo, blurry, low quality, distorted face, extra limbs, flicker"
    extra = (shoot.series or {}).get("negative", "")
    return f"{extra}, {base}" if extra else base


def fit_clip(src: Path, need: float, dest: Path, fps: int = 30) -> Path:
    """Make a clip last exactly ``need`` seconds without a visible loop jump: trim a long clip, slow a
    slightly short one down, and play a much shorter one forward then backward."""
    info = ffmpeg.probe(src)
    dur = info["duration"] or 0.0
    if dur <= 0:
        raise WanError(f"{src.name} has no length")
    need = max(0.2, need)
    if dur >= need - 0.04:
        vf = f"fps={fps}"
        ffmpeg.run(["-i", str(src), "-t", f"{need:.3f}", "-an", "-vf", vf, "-c:v", "libx264", "-preset", "veryfast",
                    "-crf", "18", "-pix_fmt", "yuv420p", str(dest)], label="fit clip (trim)")
        return dest
    factor = need / dur
    if factor <= 1.6:
        vf = f"setpts={factor:.4f}*PTS,fps={fps}"
        ffmpeg.run(["-i", str(src), "-an", "-vf", vf, "-t", f"{need:.3f}", "-c:v", "libx264", "-preset", "veryfast",
                    "-crf", "18", "-pix_fmt", "yuv420p", str(dest)], label="fit clip (slow)")
        return dest
    # forward + backward (a "boomerang"), slowed to fit if still short
    loops = need / (2 * dur)
    slow = max(1.0, loops)
    fc = (f"[0:v]fps={fps},split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1:a=0,"
          f"setpts={slow:.4f}*PTS,fps={fps}[v]")
    ffmpeg.run(["-i", str(src), "-filter_complex", fc, "-map", "[v]", "-an", "-t", f"{need:.3f}", "-c:v", "libx264",
                "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", str(dest)], label="fit clip (boomerang)")
    return dest


class WanVisuals(Visuals):
    def for_scene(self, idx: int, query: str, image_prompt: str, topic: str, need: float, dest_dir: Path) -> MediaItem:
        shoot = _shoot()
        if shoot is None or "wan" not in self.sources or shoot.client is None:
            if shoot is not None:
                shoot.scenes[idx] = {"source": "engine", "need": round(need, 3)}
            return super().for_scene(idx, query, image_prompt, topic, need, dest_dir)
        try:
            item = self._wan(shoot, idx, image_prompt or query, need, dest_dir)
            if item is not None:
                return item
        except WanRefused as e:
            log.warning("Wan refused scene %d (%s); falling back to other sources", idx + 1, e)
        except Exception as e:  # never fail the whole video for one clip
            log.warning("Wan clip for scene %d failed: %s", idx + 1, e)
        shoot.scenes[idx] = {"source": "fallback", "need": round(need, 3)}
        return super().for_scene(idx, query, image_prompt, topic, need, dest_dir)

    def _wan(self, shoot: Shoot, idx: int, scene_prompt: str, need: float, dest_dir: Path) -> MediaItem | None:
        client = shoot.get_client()
        if client is None:
            return None
        prompt = clip_prompt(shoot, idx, scene_prompt)
        negative = negative_prompt(shoot)
        seed = int((shoot.series or {}).get("seed") or 0)
        variant = shoot.variants.get(idx, 0)
        if shoot.video_lines and idx >= shoot.video_lines:
            return self._still(shoot, client, idx, prompt, negative, seed + variant * 7919 if seed or variant else 0,
                               variant, need)
        seconds = client.pick_duration(need)
        model = client.cfg.wan_i2v_model if shoot.mode == "i2v" else client.cfg.wan_t2v_model
        key = hashlib.sha1(json.dumps([model, shoot.mode, prompt, negative, seed, variant, seconds],
                                      sort_keys=True).encode()).hexdigest()[:16]
        shoot.cache_dir.mkdir(parents=True, exist_ok=True)
        raw = shoot.cache_dir / f"{key}.mp4"
        if not raw.exists():
            with (_wan_slots or threading.Semaphore(1)):
                log.info("Scene %d: Wan %s clip (%ss)", idx + 1, shoot.mode, seconds)
                eff_seed = seed + variant * 7919 if seed or variant else 0
                if shoot.mode == "i2v":
                    keyframe = shoot.cache_dir / f"{key}_key.png"
                    url, _ = client.text_to_image(prompt, keyframe, negative=negative, seed=eff_seed)
                    client.image_to_video(url, prompt, raw, seconds=need, negative=negative, seed=eff_seed)
                else:
                    client.text_to_video(prompt, raw, seconds=need, negative=negative, seed=eff_seed)
        dest_dir.mkdir(parents=True, exist_ok=True)
        fitted = fit_clip(raw, need, dest_dir / f"scene{idx:02d}_wan_{key}.mp4", fps=self.s.fps)
        info = ffmpeg.probe(fitted)
        shoot.scenes[idx] = {"source": "wan", "key": key, "prompt": prompt, "need": round(need, 3),
                             "raw": str(raw), "variant": variant}
        return MediaItem("wan", key, "video", path=fitted, width=info["width"], height=info["height"],
                         duration=info["duration"], query=prompt, extra={"start": 0.0})

    def _still(self, shoot: Shoot, client, idx: int, prompt: str, negative: str, seed: int, variant: int,
               need: float) -> MediaItem:
        """A keyframe in the series style; the engine animates it with a slow zoom or pan (Ken Burns)."""
        key = hashlib.sha1(json.dumps(["still", client.cfg.wan_t2i_model if hasattr(client.cfg, "wan_t2i_model")
                                       else "", prompt, negative, seed, variant], sort_keys=True).encode()).hexdigest()[:16]
        shoot.cache_dir.mkdir(parents=True, exist_ok=True)
        img = shoot.cache_dir / f"{key}_still.png"
        if not img.exists():
            with (_wan_slots or threading.Semaphore(1)):
                log.info("Scene %d: Wan picture (moving still)", idx + 1)
                client.text_to_image(prompt, img, negative=negative, seed=seed)
        shoot.scenes[idx] = {"source": "wan", "kind": "still", "key": key, "prompt": prompt, "need": round(need, 3),
                             "variant": variant}
        return MediaItem("wan", key, "image", path=img, width=self.s.width, height=self.s.height, query=prompt)

    def forget(self, key: str) -> None:  # pragma: no cover - convenience for manual use
        shoot = _shoot()
        if shoot:
            (shoot.cache_dir / f"{key}.mp4").unlink(missing_ok=True)


_installed = False


def install() -> None:
    """Teach the engine about the 'wan' source. Safe to call more than once."""
    global _installed
    if _installed:
        return
    pipeline.Visuals = WanVisuals          # the engine builds its Visuals from this module-level name
    pipeline.AI_SOURCES.add("wan")         # extra shots of a scene reuse its clip instead of asking again
    pipeline.REUSABLE_SOURCES.add("wan")   # generated clips may be reused (they are ours)
    _installed = True
