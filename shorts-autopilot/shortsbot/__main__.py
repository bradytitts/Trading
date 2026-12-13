"""Command line.

    shortsbot serve            start the app (http://localhost:8080 by default, PORT to change)
    shortsbot auth             sign in to YouTube once on your computer; prints the value for YT_TOKEN_JSON_B64
    shortsbot make "idea" [--series ID] [--no-upload]   make one video now, without the app
"""

from __future__ import annotations

import argparse
import base64
import logging
import os
import sys
from pathlib import Path


def main(argv: list[str] | None = None) -> int:
    from purffle_shorts.config import load_env
    load_env()
    from .config import AppConfig, bootstrap_files

    p = argparse.ArgumentParser(prog="shortsbot")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve")
    sub.add_parser("auth")
    mk = sub.add_parser("make")
    mk.add_argument("idea")
    mk.add_argument("--series", type=int)
    mk.add_argument("--no-upload", action="store_true")
    args = p.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")

    cfg = AppConfig.from_env()
    bootstrap_files(cfg)

    if args.cmd == "serve":
        import uvicorn

        from .app import create_app
        uvicorn.run(create_app(cfg), host=os.getenv("HOST", "0.0.0.0"), port=int(os.getenv("PORT", "8080")),
                    proxy_headers=True, forwarded_allow_ips="*")
        return 0

    if args.cmd == "auth":
        from purffle_shorts.config import Settings

        from .youtube_extra import authorize
        s = Settings.from_env()
        token = Path(authorize(s))
        print(f"\nAuthorized. Saved {token}.")
        print("\nFor the server, set this variable (keep it secret, it is your YouTube login):\n")
        print("YT_TOKEN_JSON_B64=" + base64.b64encode(token.read_bytes()).decode())
        return 0

    if args.cmd == "make":
        from .db import Store
        from .producer import Producer
        store = Store(cfg.data_dir / "shortsbot.db")
        iid = store.add_idea(args.idea, args.series)
        pid = Producer(cfg, store).produce(iid, upload=False if args.no_upload else None)
        prod = store.production(pid)
        print(prod["log"])
        print(f"Status: {prod['status']}  Folder: {prod.get('folder')}")
        return 0 if prod["status"] != "failed" else 1
    return 2


if __name__ == "__main__":
    sys.exit(main())
