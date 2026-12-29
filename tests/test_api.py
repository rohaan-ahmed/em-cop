import asyncio
import httpx

from backend import ingestion, analytics
from backend.analytics import Runtime, poll_once
from backend.simulation import Simulation


def test_ingestion_api_validates_and_persists_actual_effects(monkeypatch):
    sim = Simulation()
    monkeypatch.setattr(ingestion, "simulation", sim)
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=ingestion.app), base_url="http://ingestion") as client:
            assert (await client.get('/health')).status_code == 200
            invalid = await client.post('/injections', json={"x": 500})
            assert invalid.status_code == 422
            response = await client.post('/injections', json={"rf_power_delta_db": 35})
            assert response.status_code == 201
            event = response.json()
            sim.tick()
            frames = (await client.get('/frames')).json()
            assert any(event["id"] in r["injection_ids"] and r["values"].get("power_dbm", -200) > -48 for r in frames["frames"])
            assert (await client.delete(f'/injections/{event["id"]}')).status_code == 200
            assert (await client.delete('/injections/missing')).status_code == 404
            assert (await client.post('/demo')).json()["sim_time_s"] == 0
            assert len(sim.injections) == 3
            assert (await client.post('/reset')).json()["injections"] == []
    asyncio.run(scenario())


def test_analytics_http_proxy_to_real_ingestion_app(monkeypatch):
    async def scenario():
        sim = Simulation()
        monkeypatch.setattr(ingestion, "simulation", sim)
        analytics.app.state.runtime = Runtime()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=ingestion.app), base_url="http://ingestion") as upstream:
            analytics.app.state.client = upstream
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=analytics.app), base_url="http://analytics") as client:
                accepted = await client.post('/api/injections', json={"rf_power_delta_db": 35, "ir_temperature_delta_k": 90})
                assert accepted.status_code == 201
                assert len(sim.injections) == 1
                sim.tick()
                analytics.app.state.runtime.consume(sim.read())
                state = (await client.get('/api/state')).json()
                assert state["pipeline"]["connected"]
                assert state["incidents"][0]["correlation"] is not None
                assert state["latest"]["RF-01"]["values"]["power_dbm"] > -48
                event = accepted.json()
                assert (await client.delete(f'/api/injections/{event["id"]}')).status_code == 200
                assert (await client.post('/api/reset')).status_code == 200
                assert (await client.get('/api/state')).json()["incidents"] == []
                assert (await client.post('/api/demo')).status_code == 200
                assert len(sim.injections) == 3
    asyncio.run(scenario())


def test_runtime_replay_deduplicates_and_resets():
    runtime, sim = Runtime(), Simulation()
    sim.tick()
    runtime.consume(sim.read())
    runtime.consume(sim.read())
    assert runtime.engine.stats["duplicates"] == 6
    sim.demo()
    runtime.consume(sim.read())
    assert runtime.cursor == 0
    assert runtime.engine.stats["received"] == 0
    assert runtime.engine.snapshot()["incidents"] == []


def test_ingestion_restart_cannot_reuse_old_observation_identity():
    runtime, old = Runtime(), Simulation()
    old.tick()
    runtime.consume(old.read())
    restarted = Simulation()
    restarted.tick()
    # Run and sample counters can match after a process restart; instance ID cannot.
    assert restarted.run == old.run
    runtime.consume(restarted.read())
    assert runtime.instance_id == restarted.instance_id
    assert runtime.engine.stats["duplicates"] == 0
    assert runtime.engine.stats["cleaned"] == 6


def test_proxy_failure_is_service_unavailable():
    async def scenario():
        def fail(request):
            raise httpx.ConnectError("offline", request=request)
        analytics.app.state.runtime = Runtime()
        async with httpx.AsyncClient(transport=httpx.MockTransport(fail), base_url="http://ingestion") as upstream:
            analytics.app.state.client = upstream
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=analytics.app), base_url="http://analytics") as client:
                response = await client.post('/api/injections', json={"rf_power_delta_db": 30})
                assert response.status_code == 503
    asyncio.run(scenario())


def test_quality_fault_proxy_and_status_are_backend_derived(monkeypatch):
    async def scenario():
        sim = Simulation()
        monkeypatch.setattr(ingestion, "simulation", sim)
        runtime = Runtime()
        analytics.app.state.runtime = runtime
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=ingestion.app), base_url="http://ingestion") as upstream:
            analytics.app.state.client = upstream
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=analytics.app), base_url="http://analytics") as client:
                invalid = await client.post('/api/quality-faults', json={"kind": "malformed", "duration_s": 500})
                assert invalid.status_code == 422
                accepted = await client.post('/api/quality-faults', json={"kind": "duplicate", "target_sensor": "RF-01"})
                assert accepted.status_code == 201
                for _ in range(2):
                    sim.tick()
                runtime.consume(sim.read())
                state = (await client.get('/api/state')).json()
                assert state["cleaning"]["duplicates"] == 2
                assert state["operator_status"]["level"] == "yellow"
                assert state["thresholds"]["RF"][2]["value"] == 9
                assert state["quality_faults"][0]["id"] == accepted.json()["id"]
                assert (await client.delete('/api/quality-faults/' + accepted.json()["id"])).status_code == 200
                assert (await client.delete('/api/quality-faults/missing')).status_code == 404
                for _ in range(8):
                    sim.tick()
                runtime.consume(sim.read(after=runtime.cursor))
                recovered = (await client.get('/api/state')).json()
                assert recovered["operator_status"]["level"] == "green"
                runtime.error = "Ingestion unavailable"
                assert (await client.get('/api/state')).json()["operator_status"]["level"] == "unknown"
    asyncio.run(scenario())


def test_restart_replays_from_zero_even_when_new_cursor_exceeds_old():
    async def scenario():
        old, replacement, runtime = Simulation(), Simulation(), Runtime()
        old.tick()
        runtime.consume(old.read())
        for _ in range(6):
            replacement.tick()
        cursors = []
        def upstream(request):
            after = int(request.url.params["after"])
            cursors.append(after)
            return httpx.Response(200, json=replacement.read(after))
        async with httpx.AsyncClient(transport=httpx.MockTransport(upstream), base_url="http://ingestion") as client:
            await poll_once(runtime, client)
        assert cursors == [6, 0]
        assert runtime.engine.stats["cleaned"] == 36
        assert runtime.instance_id == replacement.instance_id
    asyncio.run(scenario())
