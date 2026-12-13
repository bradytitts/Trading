"""Thumbnails that make people tap, inside YouTube's rules.

The AI writes a 2-4 word caption and a picture idea using the patterns that pull clicks on animated Shorts:
an exaggerated facial reaction, a mystery object or silhouette, danger that is about to happen, a before/after,
huge contrast and one bright accent colour. It is told to stay edgy but safe: no nudity or sexualised poses,
no gore, no shocking violence, and nothing that isn't actually in the video (misleading thumbnails break
YouTube's spam policy and also tank retention). The picture is drawn in the series' art style by Wan, or the
best frame of the video is used, then the caption is set in big outlined letters.

Note: for Shorts, YouTube shows the custom thumbnail on the channel page, in search and in subscriptions; the
Shorts feed itself plays the video, which is why the first frame (the hook) matters too."""

from __future__ import annotations

import logging
import textwrap
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFont

from .series import visual_prefix

log = logging.getLogger("shortsbot.thumbnail")

SIZE = (1080, 1920)
FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Impact.ttf",
    "C:/Windows/Fonts/impact.ttf",
]

THUMB_SCHEMA = {
    "type": "object",
    "properties": {
        "caption": {"type": "string"},
        "image_prompt": {"type": "string"},
        "accent_color": {"type": "string"},
    },
    "required": ["caption", "image_prompt", "accent_color"],
    "additionalProperties": False,
}

POLICY = ("Stay inside YouTube's policies: no nudity, cleavage or sexualised poses, no gore or blood, no graphic "
          "violence, no real people, no fake 'shock' that isn't in the video. Edgy and dramatic is fine.")


def plan(llm, script, series: dict | None) -> dict:
    lines = " / ".join(sc.narration for sc in script.scenes[:4])
    system = "You design YouTube thumbnails that get the highest click-through rate. Reply with JSON only."
    user = (f"Video title: {script.title}\nOpening lines: {lines}\n"
            f"Series style: {visual_prefix(series) or 'animated'}\nCharacters: {(series or {}).get('characters', '')}\n\n"
            "Design the thumbnail. caption: 2-4 words in capitals that create a curiosity gap without repeating the "
            "title (e.g. 'HE SAW IT', 'DON'T OPEN IT', '3 SECONDS LEFT'). image_prompt: one sentence for the "
            "picture: a close-up of the main character with an exaggerated emotion (shock, fear, disbelief) or a "
            "mysterious object/silhouette, one clear focal point, strong light and shadow, lots of empty space at "
            "the top for the caption, vertical 9:16. accent_color: a hex colour that pops against the image. "
            + POLICY)
    try:
        data = llm.complete_json(system, user, THUMB_SCHEMA, max_tokens=800, temperature=0.8)
    except Exception as e:
        log.warning("Thumbnail planning failed (%s); using the hook text", e)
        data = {}
    caption = (data.get("caption") or script.hook_text or script.title).upper()[:40]
    return {"caption": caption, "image_prompt": data.get("image_prompt") or "", "accent_color":
            data.get("accent_color") or "#FFD400"}


def _font(size: int):
    for f in FONT_CANDIDATES:
        if Path(f).exists():
            return ImageFont.truetype(f, size)
    return ImageFont.load_default()


def compose(background: Path, caption: str, dest: Path, accent: str = "#FFD400") -> Path:
    img = Image.open(background).convert("RGB")
    # cover-crop to 9:16
    w, h = img.size
    target = SIZE[0] / SIZE[1]
    if w / h > target:
        nw = int(h * target)
        img = img.crop(((w - nw) // 2, 0, (w - nw) // 2 + nw, h))
    else:
        nh = int(w / target)
        img = img.crop((0, max(0, (h - nh) // 3), w, max(0, (h - nh) // 3) + nh))
    img = img.resize(SIZE, Image.LANCZOS)
    img = ImageEnhance.Contrast(img).enhance(1.15)
    img = ImageEnhance.Color(img).enhance(1.25)
    # darken the top so the caption reads
    shade = Image.new("L", SIZE, 0)
    sd = ImageDraw.Draw(shade)
    for y in range(700):
        sd.line([(0, y), (SIZE[0], y)], fill=int(170 * (1 - y / 700)))
    img = Image.composite(Image.new("RGB", SIZE, "black"), img, shade)
    d = ImageDraw.Draw(img)
    words = caption.split()
    lines = textwrap.wrap(" ".join(words), width=12) or [caption]
    size = 150 if max(len(x) for x in lines) <= 9 else 120
    font = _font(size)
    y = 140
    try:
        fill_accent = accent if accent.startswith("#") and len(accent) in (4, 7) else "#FFD400"
    except Exception:
        fill_accent = "#FFD400"
    for k, line in enumerate(lines[:3]):
        bbox = d.textbbox((0, 0), line, font=font, stroke_width=10)
        x = (SIZE[0] - (bbox[2] - bbox[0])) // 2
        d.text((x, y), line, font=font, fill=fill_accent if k == len(lines[:3]) - 1 else "white",
               stroke_width=10, stroke_fill="black")
        y += (bbox[3] - bbox[1]) + 20
    dest.parent.mkdir(parents=True, exist_ok=True)
    quality = 90
    while True:
        img.save(dest, "JPEG", quality=quality, optimize=True)
        if dest.stat().st_size < 1_900_000 or quality <= 50:  # YouTube's limit is 2 MB
            break
        quality -= 10
    return dest


def make(llm, script, series: dict | None, folder: Path, wan_client=None) -> tuple[Path | None, dict]:
    """Writes folder/thumbnail.jpg. Returns (path or None, the plan)."""
    p = plan(llm, script, series)
    background = None
    if wan_client is not None and p["image_prompt"]:
        try:
            prompt = f"{visual_prefix(series)}. {p['image_prompt']}. No text, no letters, no watermark"
            _, background = wan_client.text_to_image(prompt, folder / "thumb_bg.png",
                                                     negative="text, letters, watermark, nudity, gore, blood",
                                                     seed=int((series or {}).get("seed") or 0))
        except Exception as e:
            log.warning("Wan thumbnail image failed (%s); using the best frame", e)
    if background is None:
        cover = folder / "cover.jpg"
        if not cover.exists():
            return None, p
        background = cover
    try:
        return compose(background, p["caption"], folder / "thumbnail.jpg", p["accent_color"]), p
    except Exception as e:
        log.warning("Thumbnail composition failed: %s", e)
        return None, p


def upload(settings, video_id: str, path: Path) -> bool:
    """thumbnails.set (50 quota units). Custom thumbnails need a phone-verified channel."""
    from googleapiclient.http import MediaFileUpload
    from purffle_shorts import youtube
    try:
        yt = youtube.service(settings, interactive=False)
        yt.thumbnails().set(videoId=video_id, media_body=MediaFileUpload(str(path), mimetype="image/jpeg")).execute()
        return True
    except Exception as e:
        log.warning("Thumbnail upload failed (is the channel phone-verified?): %s", e)
        return False
