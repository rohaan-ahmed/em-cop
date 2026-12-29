import asyncio
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, HTTPException, Query
from backend.common import Injection, QualityFault
from backend.simulation import Simulation

simulation = Simulation()


@asynccontextmanager
async def lifespan(app):
    async def stream():
        while True:
            simulation.tick()
            await asyncio.sleep(1)
    task = asyncio.create_task(stream())
    yield
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


app = FastAPI(title="EM-COP / ingestion", lifespan=lifespan)


@app.get("/health")
async def health():
    return {"status": "ok", "service": "ingestion", "sim_time_s": simulation.time}


@app.get("/frames")
async def frames(after: int = Query(0, ge=0)):
    return simulation.read(after)


@app.post("/injections", status_code=201)
async def inject(request: Injection):
    try:
        return simulation.inject(request)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@app.post("/quality-faults", status_code=201)
async def quality_fault(request: QualityFault):
    try:
        return simulation.inject_quality(request)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@app.delete("/quality-faults/{fault_id}")
async def cancel_quality_fault(fault_id: str):
    fault = next((f for f in simulation.quality_faults if f["id"] == fault_id), None)
    if not fault:
        raise HTTPException(404, "Quality fault not found")
    fault["end_s"] = simulation.time
    return {"cancelled": fault_id, "note": "Previously delayed frames will still be delivered."}


@app.delete("/injections/{injection_id}")
async def cancel(injection_id: str):
    event = next((e for e in simulation.injections if e["id"] == injection_id), None)
    if not event:
        raise HTTPException(404, "Injection not found")
    event["end_s"] = simulation.time
    return {"cancelled": injection_id, "scope": "all signature phases"}


@app.post("/reset")
async def reset():
    simulation.reset()
    return simulation.state()


@app.post("/demo")
async def demo():
    return simulation.demo()

