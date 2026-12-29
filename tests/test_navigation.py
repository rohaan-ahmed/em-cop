from copy import deepcopy
import asyncio

import httpx
import pytest
from pydantic import ValidationError

from backend import analytics, ingestion
from backend.analytics import Runtime
from backend.common import Injection, sensors_at
from backend.engine import Engine
from backend.simulation import Simulation


def step(sim, engine, count):
    rows = []
    for _ in range(count):
        for raw in sim.tick():
            engine.process(raw)
            rows.append(raw)
    return rows


def test_jamming_changes_only_aircraft_navigation_and_freezes_reported_position(models):
    sim, control, engine = Simulation(), Simulation(), Engine(models)
    step(sim, engine, 3)
    for _ in range(3):
        control.tick()
    last_position = sim.state()["sensors"][1]["x"], sim.state()["sensors"][1]["y"]
    event = sim.inject(Injection(kind="gnss_jamming", x=55, y=32, gnss_radius_km=10, duration_s=15))
    for _ in range(6):
        rows = step(sim, engine, 1)
        nominal = control.tick()
        assert [(r["values"]) for r in rows if r["sensor_id"] == "RF-01"] == [r["values"] for r in nominal if r["sensor_id"] == "RF-01"]
        ir = next(r for r in rows if r["sensor_type"] == "IR" and r["kind"] == "measurement")
        assert ir["values"] == next(r["values"] for r in nominal if r["sensor_type"] == "IR" and r["kind"] == "measurement")
        assert not ir["geolocation_valid"]
    reported = sim.state()["sensors"][1]
    assert (reported["x"], reported["y"]) == last_position
    assert (reported["x"], reported["y"]) != (sensors_at(sim.time)[1]["x"], sensors_at(sim.time)[1]["y"])
    assert reported["navigation"]["fix_age_s"] == 6
    assert reported["navigation"]["position_uncertainty_km"] > 0.5
    incident = engine.incidents[0]
    assert incident["category"] == "navigation" and incident["correlation"] is None
    assert "GNSS_FIX_LOST" in incident["rule_codes"] and "GNSS_ML_OUTLIER" in incident["rule_codes"]
    assert event["id"] in engine.health["IR-02"]["injection_ids"]
    assert engine.operator_status()["level"] == "red"


def test_outside_area_control_and_aircraft_entry_are_based_on_true_flight(models):
    sim, engine = Simulation(), Engine(models)
    sim.inject(Injection(kind="gnss_jamming", x=5, y=5, gnss_radius_km=1, duration_s=100))
    step(sim, engine, 25)
    assert not engine.incidents
    assert engine.health["IR-02"]["values"]["navigation"]["fix_valid"]
    # A small area on the far side of the orbit has no immediate effect.
    sim.inject(Injection(kind="gnss_jamming", x=49, y=32, gnss_radius_km=1, duration_s=100))
    step(sim, engine, 50)
    assert not engine.incidents
    step(sim, engine, 15)
    assert not engine.health["IR-02"]["values"]["navigation"]["fix_valid"]


def test_cancel_reacquires_after_three_good_samples_then_resolves(models):
    sim, engine = Simulation(), Engine(models)
    event = sim.inject(Injection(kind="gnss_jamming", x=55, y=32, duration_s=30))
    step(sim, engine, 6)
    event["end_s"] = sim.time
    step(sim, engine, 2)
    assert not sim.navigation.telemetry["fix_valid"]
    assert sim.navigation.telemetry["reacquiring"]
    step(sim, engine, 1)
    assert sim.navigation.telemetry["fix_valid"]
    assert sim.navigation.telemetry["fix_age_s"] == 0
    assert any("fix restored" in reason for reason in engine.operator_status()["reasons"])
    step(sim, engine, 7)
    assert all(i["status"] == "resolved" for i in engine.incidents)
    assert engine.operator_status()["level"] == "green"


def test_navigation_detection_ignores_scenario_metadata(models):
    sim, first, second = Simulation(), Engine(models), Engine(models)
    sim.inject(Injection(kind="gnss_jamming", x=55, y=32))
    for _ in range(5):
        for raw in sim.tick():
            first.process(raw)
            other = {**raw, "injection_ids": [], "provenance": "external-test"}
            second.process(other)
    assert [i["rule_codes"] for i in first.incidents] == [i["rule_codes"] for i in second.incidents]
    assert first.operator_status()["level"] == second.operator_status()["level"]


def test_uncertain_ir_still_detects_heat_but_cannot_fuse_with_rf(models):
    sim, engine = Simulation(), Engine(models)
    sim.inject(Injection(kind="gnss_jamming", x=55, y=32))
    sim.inject(Injection(rf_power_delta_db=35, ir_temperature_delta_k=80))
    step(sim, engine, 4)
    assert any(i["category"] == "navigation" for i in engine.incidents)
    assert any("IR_HEAT" in i["rule_codes"] for i in engine.incidents)
    assert any("RF_POWER" in i["rule_codes"] for i in engine.incidents)
    assert not any(i["correlation"] for i in engine.incidents)
    assert not engine.latest["IR-02"]["fusion_eligible"]


@pytest.mark.parametrize("field,value", [("cn0_dbhz", float("nan")), ("fix_age_s", -1), ("fix_valid", "false"),
                                          ("position_uncertainty_km", True), ("last_fix_s", 500)])
def test_invalid_navigation_telemetry_is_rejected(models, field, value):
    sim, engine = Simulation(), Engine(models)
    raw = next(r for r in sim.tick() if r["kind"] == "health" and r["sensor_type"] == "IR")
    raw = deepcopy(raw)
    raw["values"]["navigation"][field] = value
    assert engine.process(raw) is None
    assert not engine.incidents


@pytest.mark.parametrize("changes", [{"gnss_radius_km": 0}, {"gnss_radius_km": 61}, {"gnss_severity": 0}, {"gnss_severity": float("nan")}])
def test_invalid_receiver_effects_are_rejected(changes):
    with pytest.raises(ValidationError):
        Injection(kind="gnss_jamming", **changes)


def test_gnss_api_changes_simulation_and_analytics_then_cancel_recovers(monkeypatch):
    async def scenario():
        sim = Simulation()
        monkeypatch.setattr(ingestion, "simulation", sim)
        runtime = Runtime()
        analytics.app.state.runtime = runtime
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=ingestion.app), base_url="http://ingestion") as upstream:
            analytics.app.state.client = upstream
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=analytics.app), base_url="http://analytics") as client:
                response = await client.post('/api/injections', json={"kind": "gnss_jamming", "x": 55, "y": 32})
                assert response.status_code == 201
                event = response.json()
                for _ in range(5):
                    sim.tick()
                runtime.consume(sim.read())
                state = (await client.get('/api/state')).json()
                assert not state["sensor_health"]["IR-02"]["values"]["navigation"]["fix_valid"]
                assert state["incidents"][0]["category"] == "navigation"
                assert state["latest"]["IR-02"]["values"]["temperature_k"] < 335
                assert state["navigation_model"]["features"] == ["cn0_dbhz", "fix_age_s", "position_uncertainty_km"]
                assert (await client.delete('/api/injections/' + event["id"])).status_code == 200
                for _ in range(12):
                    sim.tick()
                runtime.consume(sim.read(after=runtime.cursor))
                assert (await client.get('/api/state')).json()["operator_status"]["level"] == "green"
    asyncio.run(scenario())
