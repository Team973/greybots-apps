"""Command line: `juice run` starts the service; `juice sim` runs it against
the built-in simulated boards."""

from __future__ import annotations

import argparse
import logging
import sys

import uvicorn

from . import __version__
from .config import Config


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="juice", description="Team 973 battery charging monitor")
    ap.add_argument("--version", action="version", version=f"juice {__version__}")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name, help_text in (("run", "collect from the CAN bus and serve the dashboard"), ("sim", "the same, against simulated boards")):
        sp = sub.add_parser(name, help=help_text)
        sp.add_argument("-c", "--config", help="TOML config file (see juice.example.toml)")
        sp.add_argument("--host", help="override [http] host")
        sp.add_argument("--port", type=int, help="override [http] port")
        sp.add_argument("--db", help="override [storage] path")
        sp.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    try:
        cfg = Config.load(args.config)
    except (OSError, ValueError) as e:
        print(f"juice: bad config: {e}", file=sys.stderr)
        return 2
    if args.cmd == "sim":
        from .sim import SIM_CHANNEL

        cfg.simulate = True
        cfg.can.interface = "virtual"
        cfg.can.channel = SIM_CHANNEL
        if not args.db and not args.config:
            cfg.storage.path = "juice-sim.db"
    if args.host:
        cfg.http.host = args.host
    if args.port:
        cfg.http.port = args.port
    if args.db:
        cfg.storage.path = args.db

    from .api import create_app
    from .service import JuiceService

    app = create_app(JuiceService(cfg), cfg.http.ui_dir)
    uvicorn.run(app, host=cfg.http.host, port=cfg.http.port, log_level="debug" if args.verbose else "info", access_log=args.verbose)
    return 0


if __name__ == "__main__":
    sys.exit(main())
