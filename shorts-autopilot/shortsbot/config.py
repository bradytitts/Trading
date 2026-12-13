"""App configuration.

Two kinds of settings:
  * Secrets and machine settings come from environment variables (.env locally, Variables on Railway).
  * Everything you change from the app (posting times, videos per day, auto-reply...) lives in the database,
    see ``db.Store.settings``.

The video engine (PurffleShorts) reads its own variables too (ANTHROPIC_API_KEY, TTS_VOICE, ...); see
.env.example.
"""

from __future__ import annotations

import base64
import os
from dataclasses import dataclass, field
from pathlib import Path


def _env(name: str, default: str = "") -> str:
    v = os.getenv(name)
    return v.strip() if v is not None and v.strip() else default


def _bool(name: str, default: bool) -> bool:
    v = os.getenv(name)
    if v is None or not v.strip():
        return default
    return v.strip().lower() in {"1", "true", "yes", "on", "y"}


def parse_durations(spec: str) -> list[int]:
    """'5,10' -> [5, 10];  '2-15' -> [2, 3, ..., 15]. Clip lengths (seconds) the Wan model accepts."""
    out: set[int] = set()
    for part in spec.replace(" ", "").split(","):
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            out.update(range(int(a), int(b) + 1))
        else:
            out.add(int(part))
    return sorted(x for x in out if x > 0) or [5]


@dataclass
class AppConfig:
    data_dir: Path = Path("data")
    app_password: str = ""
    app_user: str = "admin"

    # Wan AI (Alibaba Cloud Model Studio / DashScope)
    wan_api_key: str = ""
    wan_base_url: str = "https://dashscope-intl.aliyuncs.com"
    wan_t2v_model: str = "wan2.6-t2v"
    wan_i2v_model: str = "wan2.6-i2v"
    wan_t2i_model: str = "wan2.5-t2i-preview"
    wan_mode: str = "i2v"            # i2v: draw a keyframe in the series style, then animate it (more consistent)
    wan_size: str = "720*1280"       # text-to-video / text-to-image size, width*height (9:16)
    wan_resolution: str = "720P"     # image-to-video resolution
    wan_durations: list[int] = field(default_factory=lambda: [5, 10])
    wan_poll_seconds: float = 10.0
    wan_timeout_seconds: float = 900.0
    wan_parallel: int = 3

    # Claude for vision review (frame QA) and the extra writing passes
    vision_model: str = "claude-opus-5-5"

    # YouTube
    youtube_api_key: str = ""        # research (search.list) and public stats
    region: str = "US"

    @property
    def wan_enabled(self) -> bool:
        return bool(self.wan_api_key)

    @classmethod
    def from_env(cls) -> AppConfig:
        d = cls()
        return cls(
            data_dir=Path(_env("DATA_DIR", "data")),
            app_password=_env("APP_PASSWORD"),
            app_user=_env("APP_USER", d.app_user),
            wan_api_key=_env("WAN_API_KEY") or _env("DASHSCOPE_API_KEY"),
            wan_base_url=_env("WAN_BASE_URL", d.wan_base_url).rstrip("/"),
            wan_t2v_model=_env("WAN_T2V_MODEL", d.wan_t2v_model),
            wan_i2v_model=_env("WAN_I2V_MODEL", d.wan_i2v_model),
            wan_t2i_model=_env("WAN_T2I_MODEL", d.wan_t2i_model),
            wan_mode=_env("WAN_MODE", d.wan_mode).lower(),
            wan_size=_env("WAN_SIZE", d.wan_size),
            wan_resolution=_env("WAN_RESOLUTION", d.wan_resolution),
            wan_durations=parse_durations(_env("WAN_DURATIONS", "5,10")),
            wan_poll_seconds=float(_env("WAN_POLL_SECONDS", "10")),
            wan_timeout_seconds=float(_env("WAN_TIMEOUT_SECONDS", "900")),
            wan_parallel=max(1, int(_env("WAN_PARALLEL", "3"))),
            vision_model=_env("VISION_MODEL", d.vision_model),
            youtube_api_key=_env("YOUTUBE_API_KEY"),
            region=_env("TRENDS_GEO", d.region),
        )


def bootstrap_files(cfg: AppConfig) -> None:
    """On a server there is no browser for Google's sign-in, so the YouTube authorization made on your own
    computer (`shortsbot auth`) is passed in as YT_TOKEN_JSON_B64 and written to disk once. After that the
    engine refreshes it in place. GOOGLE_CLIENT_SECRETS_JSON_B64 does the same for credentials.json."""
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    token = Path(_env("YT_TOKEN_FILE", str(cfg.data_dir / "token.json")))
    os.environ.setdefault("YT_TOKEN_FILE", str(token))
    secrets = Path(_env("GOOGLE_CLIENT_SECRETS_FILE", str(cfg.data_dir / "credentials.json")))
    os.environ.setdefault("GOOGLE_CLIENT_SECRETS_FILE", str(secrets))
    for var, path in (("YT_TOKEN_JSON_B64", token), ("GOOGLE_CLIENT_SECRETS_JSON_B64", secrets)):
        raw = _env(var)
        if raw and not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(base64.b64decode(raw))
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
    # The engine keeps its own history database and renders next to ours.
    os.environ.setdefault("DATA_DIR", str(cfg.data_dir))
    os.environ.setdefault("OUTPUT_DIR", str(cfg.data_dir / "videos"))
