"""Connect YouTube from inside the app (works from a phone, no computer needed).

Google Cloud → Credentials → OAuth client ID → type **Web application**, with this authorized redirect URI:
    https://<your app address>/oauth/callback
Put its client ID and secret in GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET. The app's Setup panel then shows a
"Connect YouTube" button; the authorization is saved to the token file on the data volume.
"""

from __future__ import annotations

import os
import secrets
import threading
import time
from pathlib import Path

from .youtube_extra import ALL_SCOPES

# Google may grant scopes in a different order or add openid ones; don't fail on that.
os.environ.setdefault("OAUTHLIB_RELAX_TOKEN_SCOPE", "1")

_pending: dict[str, tuple[object, float]] = {}
_lock = threading.Lock()


def configured() -> bool:
    return bool(os.getenv("GOOGLE_CLIENT_ID") and os.getenv("GOOGLE_CLIENT_SECRET"))


def _flow(redirect_uri: str):
    from google_auth_oauthlib.flow import Flow
    config = {"web": {
        "client_id": os.environ["GOOGLE_CLIENT_ID"],
        "client_secret": os.environ["GOOGLE_CLIENT_SECRET"],
        "auth_uri": "https://accounts.google.com/o/oauth2/auth",
        "token_uri": "https://oauth2.googleapis.com/token",
        "redirect_uris": [redirect_uri],
    }}
    return Flow.from_client_config(config, scopes=ALL_SCOPES, redirect_uri=redirect_uri)


def start(redirect_uri: str) -> str:
    """The Google sign-in URL to send the browser to."""
    flow = _flow(redirect_uri)
    state = secrets.token_urlsafe(24)
    url, _ = flow.authorization_url(access_type="offline", prompt="consent", include_granted_scopes="true",
                                    state=state)
    with _lock:
        now = time.time()
        for k in [k for k, (_, t) in _pending.items() if now - t > 900]:
            _pending.pop(k, None)
        _pending[state] = (flow, now)
    return url


def finish(state: str, code: str, token_file: Path) -> None:
    with _lock:
        item = _pending.pop(state, None)
    if item is None:
        raise ValueError("This sign-in link expired. Press Connect YouTube again.")
    flow, _ = item
    flow.fetch_token(code=code)
    creds = flow.credentials
    if not creds.refresh_token:
        raise ValueError("Google didn't return a refresh token. Remove the app's access at "
                         "myaccount.google.com/permissions and connect again.")
    token_file.parent.mkdir(parents=True, exist_ok=True)
    token_file.write_text(creds.to_json())
    try:
        os.chmod(token_file, 0o600)
    except OSError:
        pass
