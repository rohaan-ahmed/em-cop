import asyncio
from contextlib import asynccontextmanager, suppress
import logging
import os
import time

import httpx
from typing import Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict
from backend.common import Injection, QualityFault
from backend.engine import Engine

logger = logging.getLogger("emcop.analytics")


class Runtime:
    def __init__(self):
        self.engine = Engine()
        self.cursor = 0
        self.run_id = None
        self.instance_id = None
        self.state = {"sim_time_s": 0, "sensors": [], "injections": [], "seed": 42}
        self.last_success = None
        self.error = "Waiting for ingestion"
        self.gap_count = 0
        self.lock = asyncio.Lock()

    def consume(self, data):
        if data["run_id"] != self.run_id or data["instance_id"] != self.instance_id:
            self.engine = Engine(self.engine.models)
            self.cursor = 0
            self.gap_count = 0
            self.run_id = data["run_id"]
            self.instance_id = data["instance_id"]
        if data["gap"]:
            self.gap_count += 1
        for row in data["frames"]:
            self.engine.process(row, row.get("received_at_sim_time_s", data["sim_time_s"]))
        self.engine.advance(data["sim_time_s"])
        self.cursor = data["cursor"]
        self.state = {k: v for k, v in data.items() if k not in ("frames", "cursor", "gap")}
        self.last_success = time.monotonic()
        self.error = None


async def poll_once(runtime, client):
    response = await client.get("/frames", params={"after": runtime.cursor})
    response.raise_for_status()
    data = response.json()
    identity_changed = (runtime.instance_id is not None and
                        (data["instance_id"], data["run_id"]) != (runtime.instance_id, runtime.run_id))
    if identity_changed or data["cursor"] < runtime.cursor:
        # A restarted/reset stream may already have caught up past the old cursor.
        # Identity, not cursor magnitude alone, determines whether replay must restart.
        response = await client.get("/frames", params={"after": 0})
        response.raise_for_status()
        data = response.json()
    runtime.consume(data)


@asynccontextmanager
async def lifespan(app):
    app.state.runtime = Runtime()
    async with httpx.AsyncClient(base_url=os.getenv("INGESTION_URL", "http://127.0.0.1:8001"), timeout=3) as client:
        app.state.client = client

        async def poll():
            runtime = app.state.runtime
            while True:
                try:
                    async with runtime.lock:
                        await poll_once(runtime, client)
                except (httpx.HTTPError, ValueError, KeyError) as exc:
                    runtime.error = "Ingestion unavailable; displayed observations may be stale"
                    logger.warning("Ingestion poll failed: %s", type(exc).__name__)
                await asyncio.sleep(0.5)
        task = asyncio.create_task(poll())
        yield
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


app = FastAPI(title="EM-COP / analytics", lifespan=lifespan)


@app.get("/health")
async def health():
    return {"status": "ok", "service": "analytics", "ingestion_connected": app.state.runtime.error is None}


@app.get("/api/state")
async def state():
    runtime = app.state.runtime
    age = None if runtime.last_success is None else round(time.monotonic() - runtime.last_success, 2)
    connected = runtime.error is None and age is not None and age < 4
    return {**runtime.state, **runtime.engine.snapshot(), "operator_status": runtime.engine.operator_status(connected), "pipeline": {
        "connected": connected,
        "error": runtime.error, "age_s": age, "cursor": runtime.cursor,
        "gap_count": runtime.gap_count, "services": ["ingestion", "analytics"]}}


async def forward(method, path, body=None):
    runtime = app.state.runtime
    async with runtime.lock:
        try:
            response = await app.state.client.request(method, path, json=body)
            if response.is_error:
                raise HTTPException(response.status_code, response.json().get("detail", "Ingestion request failed"))
            # Read back the actual simulation state so mutation responses are reviewable.
            frames = await app.state.client.get("/frames", params={"after": 0 if path in ("/reset", "/demo") else runtime.cursor})
            frames.raise_for_status()
            runtime.consume(frames.json())
            return response.json()
        except httpx.HTTPError as exc:
            raise HTTPException(503, "Ingestion unavailable; change was not confirmed. Refresh before retrying.") from exc


@app.post("/api/injections", status_code=201)
async def inject(request: Injection):
    return await forward("POST", "/injections", request.model_dump())


@app.post("/api/quality-faults", status_code=201)
async def quality_fault(request: QualityFault):
    return await forward("POST", "/quality-faults", request.model_dump())


@app.delete("/api/quality-faults/{fault_id}")
async def cancel_quality_fault(fault_id: str):
    return await forward("DELETE", f"/quality-faults/{fault_id}")


@app.delete("/api/injections/{injection_id}")
async def cancel(injection_id: str):
    return await forward("DELETE", f"/injections/{injection_id}")


@app.post("/api/reset")
async def reset():
    return await forward("POST", "/reset")


@app.post("/api/demo")
async def demo():
    return await forward("POST", "/demo")


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["approve", "reject"]


async def engine_action(action, *args):
    """Operator decisions are analytics state; they never reach the simulator."""
    runtime = app.state.runtime
    async with runtime.lock:
        try:
            return action(*args)
        except KeyError as exc:
            raise HTTPException(404, "Incident not found") from exc
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc


@app.post("/api/incidents/{incident_id}/deconfliction")
async def deconfliction(incident_id: str, request: Decision):
    return await engine_action(app.state.runtime.engine.decide, incident_id, request.decision)


@app.post("/api/incidents/{incident_id}/imagery-tasking")
async def imagery_tasking(incident_id: str):
    return await engine_action(app.state.runtime.engine.task_imagery, incident_id)
