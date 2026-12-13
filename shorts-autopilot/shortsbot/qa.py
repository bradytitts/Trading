"""Edit review: watch the finished video frame by frame and decide what to re-cut.

Automatic checks (no AI needed):
  * frozen picture (ffmpeg freezedetect) and black frames (blackdetect)
  * scenes with almost no motion, which feel slow on a phone
  * a dull first second (the hook frame)
Then, when Claude is available, it looks at a contact sheet (the middle frame of every line, plus the first
frame) next to the script and the series' style bible, and names the shots that are off-style, don't match
their line, look broken (faces, hands, text artefacts) or are boring, each with a better prompt.

The producer re-rolls those scenes and renders again, up to the number of rounds set in the app."""

from __future__ import annotations

import io
import logging
import re
import tempfile
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageStat

from purffle_shorts import ffmpeg

from . import ai

log = logging.getLogger("shortsbot.qa")

LOW_MOTION = 1.6        # mean absolute pixel change between frames half a second apart (0-255), on 90x160 frames
FPS_SAMPLE = 2

REVIEW_SCHEMA = {
    "type": "object",
    "properties": {
        "overall": {"type": "integer"},
        "hook_frame": {"type": "integer"},
        "scenes": {"type": "array", "items": {
            "type": "object",
            "properties": {
                "index": {"type": "integer"},
                "score": {"type": "integer"},
                "problem": {"type": "string"},
                "fix_prompt": {"type": "string"},
            },
            "required": ["index", "score", "problem", "fix_prompt"],
            "additionalProperties": False}},
        "notes": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["overall", "hook_frame", "scenes", "notes"],
    "additionalProperties": False,
}


def timeline(needs: list[float], transition: float) -> list[tuple[float, float]]:
    """(start, end) of each scene in the final video. The engine asks each scene for its length plus the
    transition, and the transitions overlap."""
    out, t = [], 0.0
    for need in needs:
        d = max(0.1, need - transition)
        out.append((t, t + d))
        t += d
    return out


def _intervals(stderr: str, start_key: str, end_key: str) -> list[tuple[float, float]]:
    starts = [float(x) for x in re.findall(rf"{start_key}[:=]\s*([\d.]+)", stderr)]
    ends = [float(x) for x in re.findall(rf"{end_key}[:=]\s*([\d.]+)", stderr)]
    return [(s, ends[i] if i < len(ends) else s + 1.0) for i, s in enumerate(starts)]


def frozen_and_black(video: Path) -> tuple[list[tuple[float, float]], list[tuple[float, float]]]:
    err = ffmpeg.run(["-i", str(video), "-vf", "freezedetect=n=-60dB:d=0.9,blackdetect=d=0.3:pix_th=0.08",
                      "-an", "-f", "null", "-"], label="frame check", loglevel="info")
    return (_intervals(err, "freeze_start", "freeze_end"), _intervals(err, "black_start", "black_end"))


def sample_frames(video: Path, work: Path) -> list[Image.Image]:
    work.mkdir(parents=True, exist_ok=True)
    ffmpeg.run(["-i", str(video), "-vf", f"fps={FPS_SAMPLE},scale=90:160", "-q:v", "4", str(work / "f%05d.jpg")],
               label="sample frames")
    return [Image.open(p).convert("L") for p in sorted(work.glob("f*.jpg"))]


def motion_per_scene(frames: list[Image.Image], scenes: list[tuple[float, float]]) -> list[float]:
    diffs = [ImageStat.Stat(ImageChops.difference(a, b)).mean[0] for a, b in zip(frames, frames[1:])]
    out = []
    for start, end in scenes:
        lo, hi = int(start * FPS_SAMPLE), max(int(start * FPS_SAMPLE) + 1, int(end * FPS_SAMPLE))
        chunk = diffs[lo:hi]
        out.append(round(sum(chunk) / len(chunk), 2) if chunk else 0.0)
    return out


def contact_sheet(video: Path, scenes: list[tuple[float, float]], work: Path) -> list[tuple[bytes, str]]:
    """The first frame, then the middle frame of every scene, labelled, 4 per row, max 12 per sheet."""
    work.mkdir(parents=True, exist_ok=True)
    shots: list[tuple[str, Image.Image]] = []
    points = [("HOOK 0.2s", 0.2)] + [(f"Line {i + 1}", (s + e) / 2) for i, (s, e) in enumerate(scenes)]
    for label, t in points:
        p = work / f"cs_{len(shots):02d}.jpg"
        try:
            ffmpeg.run(["-ss", f"{t:.2f}", "-i", str(video), "-frames:v", "1", "-vf", "scale=270:480", str(p)],
                       label="contact frame")
            shots.append((label, Image.open(p).convert("RGB")))
        except Exception as e:
            log.debug("frame at %.2f failed: %s", t, e)
    sheets = []
    for k in range(0, len(shots), 12):
        group = shots[k:k + 12]
        cols = 4
        rows = (len(group) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * 270, rows * 510), "black")
        d = ImageDraw.Draw(sheet)
        for j, (label, img) in enumerate(group):
            x, y = (j % cols) * 270, (j // cols) * 510
            sheet.paste(img, (x, y + 30))
            d.text((x + 8, y + 8), label, fill="yellow")
        buf = io.BytesIO()
        sheet.save(buf, "JPEG", quality=82)
        sheets.append((buf.getvalue(), f"Contact sheet {k // 12 + 1}: first frame and the middle frame of each line"))
    return sheets


def review(video: Path, *, needs: list[float], lines: list[str], transition: float, series_bible: str = "",
           vision_model: str = "", use_vision: bool = True) -> dict:
    """Returns {"score", "issues": [{scene, kind, detail}], "regenerate": {scene: prompt}, "motion": [...]}."""
    scenes = timeline(needs, transition)
    issues: list[dict] = []
    regenerate: dict[int, str] = {}

    def scene_at(t: float) -> int:
        for i, (s, e) in enumerate(scenes):
            if s <= t < e:
                return i
        return len(scenes) - 1

    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        frozen, black = frozen_and_black(video)
        for s, e in frozen:
            i = scene_at((s + e) / 2)
            issues.append({"scene": i, "kind": "frozen", "detail": f"picture frozen {s:.1f}-{e:.1f}s"})
            regenerate.setdefault(i, "")
        for s, e in black:
            i = scene_at((s + e) / 2)
            issues.append({"scene": i, "kind": "black", "detail": f"black frames {s:.1f}-{e:.1f}s"})
            regenerate.setdefault(i, "")
        frames = sample_frames(video, work / "frames")
        motion = motion_per_scene(frames, scenes)
        for i, m in enumerate(motion):
            if m < LOW_MOTION:
                issues.append({"scene": i, "kind": "slow", "detail": f"almost no motion (score {m})"})
                regenerate.setdefault(i, "")
        if frames:
            first = ImageStat.Stat(frames[0]).mean[0]
            if first < 18:
                issues.append({"scene": 0, "kind": "hook", "detail": "first frame is nearly black"})
                regenerate.setdefault(0, "")

        overall = None
        if use_vision and vision_model and ai.vision_available():
            try:
                sheets = contact_sheet(video, scenes, work / "sheet")
                script = "\n".join(f"Line {i + 1}: {t}" for i, t in enumerate(lines))
                prompt = (f"{series_bible}\n\nScript, one clip per line:\n{script}\n\n"
                          "You are the final editor of this YouTube Short. Look at each frame. For every line score "
                          "1-10: does the shot match its line, stay in the series' art style and character design, "
                          "look clean (no warped faces or hands, no garbled text or letters, no watermark) and look "
                          "interesting enough to keep a viewer watching? For any line scoring below 6, name the "
                          "problem and write fix_prompt: one sentence describing a better shot for that line (subject, "
                          "action, camera, emotion; no style words, those are added automatically). Use empty strings "
                          "for lines that are fine. Also score the first frame as a scroll-stopper (hook_frame) and the "
                          "whole video (overall). Use 1-based line numbers for index.")
                data = ai.vision_json(vision_model, sheets, prompt, REVIEW_SCHEMA)
                overall = int(data.get("overall") or 0) or None
                for sc in data.get("scenes") or []:
                    i = int(sc.get("index", 0)) - 1
                    if 0 <= i < len(scenes) and int(sc.get("score", 10)) < 6:
                        issues.append({"scene": i, "kind": "editor", "detail": sc.get("problem", "")})
                        regenerate[i] = (sc.get("fix_prompt") or "").strip() or regenerate.get(i, "")
                if int(data.get("hook_frame") or 10) < 5 and 0 not in regenerate:
                    issues.append({"scene": 0, "kind": "hook", "detail": "first frame won't stop the scroll"})
                    regenerate[0] = ""
                for n in data.get("notes") or []:
                    issues.append({"scene": None, "kind": "note", "detail": str(n)})
            except Exception as e:
                log.warning("Vision review skipped: %s", e)

    if overall is None:
        overall = max(0, 100 - 15 * len({i["scene"] for i in issues if i["scene"] is not None}))
    else:
        overall *= 10
    return {"score": overall, "issues": issues, "regenerate": {str(k): v for k, v in sorted(regenerate.items())},
            "motion": motion}
