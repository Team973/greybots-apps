"""The HTTP API the dashboard uses, and the dashboard itself.

The UI never touches the CAN socket or parses frames: it reads state from
here and asks for commands here.
"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import logging
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from . import protocol as p
from .commands import CommandRejected
from .service import JuiceService
from .store import SAMPLE_COLUMNS, SERIES_FIELDS
from .transport import now_ms

log = logging.getLogger(__name__)

DEFAULT_UI_DIR = Path(__file__).resolve().parents[2] / "dist"  # apps/juice/dist


class IdentifyBody(BaseModel):
    duration_ms: int = Field(default=p.IDENTIFY_DEFAULT_MS, ge=0, le=p.IDENTIFY_MAX_MS)
    operator: str | None = None


class SamplePeriodBody(BaseModel):
    period_ms: int = Field(ge=p.SAMPLE_PERIOD_MIN_MS, le=p.SAMPLE_PERIOD_MAX_MS)
    operator: str | None = None


class ResetBody(BaseModel):
    confirm: str
    operator: str | None = None
    reason: str | None = None


class ConfirmBody(BaseModel):
    seen: bool
    operator: str | None = None


def _node(node_id: int) -> int:
    if not 0 <= node_id < p.NODE_COUNT:
        raise HTTPException(404, f"node ID must be 0-{p.NODE_COUNT - 1}")
    return node_id


def _iso(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def create_app(service: JuiceService, ui_dir: str | Path | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await service.start()
        try:
            yield
        finally:
            await service.stop()

    app = FastAPI(title="Juice", lifespan=lifespan)

    @app.exception_handler(CommandRejected)
    async def _rejected(_req, exc: CommandRejected):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    # --- live state --------------------------------------------------------

    @app.get("/api/state")
    def state() -> dict[str, Any]:
        return service.snapshot()

    @app.websocket("/api/live")
    async def live(ws: WebSocket) -> None:
        await ws.accept()
        try:
            while True:
                await ws.send_text(json.dumps(service.snapshot()))
                await service.wait_changed(0.5)
        except (WebSocketDisconnect, RuntimeError):
            return
        except Exception:  # noqa: BLE001 - a broken socket ends this client only
            log.debug("live socket closed", exc_info=True)

    @app.get("/api/protocol")
    def protocol_info() -> dict[str, Any]:
        """Flag definitions and limits, so the UI doesn't duplicate them."""
        return {
            "diag_flags": p.decode_flags(0, p.DIAG_FLAGS),
            "app_flags": p.decode_flags(0, p.APP_FLAGS),
            "identify_default_ms": p.IDENTIFY_DEFAULT_MS,
            "identify_max_ms": p.IDENTIFY_MAX_MS,
            "sample_period_min_ms": p.SAMPLE_PERIOD_MIN_MS,
            "sample_period_max_ms": p.SAMPLE_PERIOD_MAX_MS,
            "sample_period_default_ms": p.SAMPLE_PERIOD_DEFAULT_MS,
        }

    # --- history -----------------------------------------------------------

    @app.get("/api/nodes/{node_id}/series")
    async def series(
        node_id: int,
        fields: str = Query("voltage_mv,current_ma"),
        from_ms: int | None = None,
        to_ms: int | None = None,
        max_points: int = Query(600, ge=10, le=5000),
    ) -> dict[str, Any]:
        _node(node_id)
        to = to_ms or now_ms()
        frm = from_ms if from_ms is not None else to - 3600_000
        names = [f for f in fields.split(",") if f]
        bad = [f for f in names if f not in SERIES_FIELDS]
        if bad:
            raise HTTPException(400, f"unknown fields: {', '.join(bad)}")
        data = await asyncio.to_thread(service.store.series, node_id, names, frm, to, max_points)
        return {"node_id": node_id, "from_ms": frm, "to_ms": to, "series": data}

    @app.get("/api/nodes/{node_id}/status-history")
    async def status_history(node_id: int, limit: int = Query(100, ge=1, le=1000)) -> list[dict]:
        _node(node_id)
        return await asyncio.to_thread(service.store.status_snapshots, node_id, limit)

    @app.get("/api/export.csv")
    def export_csv(nodes: str | None = None, from_ms: int | None = None, to_ms: int | None = None) -> StreamingResponse:
        to = to_ms or now_ms()
        frm = from_ms if from_ms is not None else to - 86_400_000
        node_ids = [_node(int(n)) for n in nodes.split(",") if n] if nodes else None
        header = [
            "timestamp_utc", "ts_ms", "node_id", "label", "can_id", "msg_type", "raw_hex",
            "voltage_v", "current_a", "power_w", "sensor_temp_c", "charge_ah", "energy_wh",
            "diag_hex", "app_status_hex", "firmware", "quality",
        ]
        settings = service.settings

        def rows() -> Iterator[str]:
            buf = io.StringIO()
            w = csv.writer(buf)
            w.writerow(header)
            for r in service.store.export_rows(node_ids, frm, to):
                w.writerow([
                    _iso(r["ts_ms"]), r["ts_ms"], r["node_id"], settings.label(r["node_id"]),
                    f"0x{r['can_id']:03X}", r["msg_type"], bytes(r["raw"]).hex(),
                    _scale(r["voltage_mv"], 1000), _scale(r["current_ma"], 1000),
                    _scale(r["power_mw"], 1000), _scale(r["temp_dc"], 10),
                    _scale(r["charge_uah"], 1_000_000), _scale(r["energy_mwh"], 1000),
                    "" if r["diag"] is None else f"0x{r['diag']:04X}",
                    "" if r["app_status"] is None else f"0x{r['app_status']:02X}",
                    r["firmware"] or "", r["quality"] or "",
                ])
                if buf.tell() > 64_000:
                    yield buf.getvalue()
                    buf.seek(0)
                    buf.truncate()
            yield buf.getvalue()

        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        return StreamingResponse(
            rows(),
            media_type="text/csv",
            headers={"Content-Disposition": f'attachment; filename="juice-{stamp}.csv"'},
        )

    # --- logs --------------------------------------------------------------

    @app.get("/api/events")
    async def events(limit: int = Query(200, ge=1, le=2000), before_id: int | None = None, node_id: int | None = None, level: str | None = None) -> list[dict]:
        return await asyncio.to_thread(service.store.events, limit, before_id, node_id, level)

    @app.get("/api/commands")
    async def commands(limit: int = Query(200, ge=1, le=2000), node_id: int | None = None) -> list[dict]:
        return await asyncio.to_thread(service.store.commands, limit, node_id)

    @app.get("/api/bad-frames")
    async def bad_frames(limit: int = Query(200, ge=1, le=2000)) -> list[dict]:
        return await asyncio.to_thread(service.store.bad_frames, limit)

    # --- commands ----------------------------------------------------------

    # Commands run on the event loop, with the receive path, so node state is
    # only touched from one thread.
    @app.post("/api/nodes/{node_id}/identify")
    async def identify(node_id: int, body: IdentifyBody) -> dict:
        return service.commands.identify(_node(node_id), body.duration_ms, body.operator)

    @app.post("/api/nodes/{node_id}/sample-period")
    async def sample_period(node_id: int, body: SamplePeriodBody) -> dict:
        return service.commands.set_sample_period(_node(node_id), body.period_ms, body.operator)

    @app.post("/api/nodes/{node_id}/reset-accumulators")
    async def reset(node_id: int, body: ResetBody) -> dict:
        return service.commands.reset_accumulators(_node(node_id), body.confirm, body.operator, body.reason)

    @app.post("/api/commands/{command_id}/confirm")
    async def confirm(command_id: int, body: ConfirmBody) -> dict:
        return service.commands.confirm_visual(command_id, body.seen, body.operator)

    # --- settings ----------------------------------------------------------

    @app.get("/api/settings")
    def get_settings() -> dict:
        return service.settings.to_json()

    @app.put("/api/settings")
    def put_settings(body: dict[str, Any]) -> dict:
        try:
            return service.update_settings(body).to_json()
        except (ValueError, TypeError) as e:
            raise HTTPException(400, str(e)) from e

    # --- the dashboard -----------------------------------------------------

    ui = Path(ui_dir) if ui_dir else DEFAULT_UI_DIR

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        if path.startswith("api/"):
            raise HTTPException(404)
        target = (ui / path).resolve()
        if path and target.is_file() and ui.resolve() in target.parents:
            return FileResponse(target)
        index = ui / "index.html"
        if index.is_file():
            return FileResponse(index, headers={"Cache-Control": "no-cache"})
        return JSONResponse(
            {"detail": f"The dashboard isn't built. Run `npm run build:juice` (looked in {ui})."},
            status_code=503,
        )

    return app


def _scale(v: int | None, div: int) -> str:
    if v is None:
        return ""
    decimals = len(str(div)) - 1  # exact: the wire values are integers
    return f"{v / div:.{decimals}f}"


__all__ = ["create_app", "SAMPLE_COLUMNS"]
