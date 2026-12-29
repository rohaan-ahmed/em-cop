"""Passive RF geolocation, frequency plan deconfliction, confidence and EO imagery."""
import asyncio
import math

import httpx
import pytest

from backend import analytics
from backend.analytics import Runtime
from backend.common import Injection, compass_bearing, sensors_at
from backend.engine import Engine
from backend.geolocation import cross_fix, separation
from backend.simulation import Simulation
from backend.spectrum_plan import check, new_plan


def run(sim, engine, seconds):
    rows = []
    for _ in range(seconds):
        for row in sim.tick():
            rows.append(row)
            engine.process(row)
    return rows


def test_rf_wire_rows_carry_bearings_not_emitter_positions():
    sim = Simulation()
    sim.inject(Injection(rf_power_delta_db=30, duration_s=5))
    rows = [row for row in sim.tick() if row["sensor_type"] == "RF" and row["kind"] == "measurement"]
    assert {row["sensor_id"] for row in rows} == {"RF-01", "RF-03"}
    for row in rows:
        assert (row["x"], row["y"]) == (row["sensor_position"]["x"], row["sensor_position"]["y"])
        assert 0 <= row["bearing_deg"] < 360 and row["bearing_sigma_deg"] > 0
        assert (row["x"], row["y"]) != (55, 42)


def test_cross_fix_recovers_emitter_with_honest_uncertainty():
    target = (55, 42)
    a = {"x": 25, "y": 53, "bearing_deg": compass_bearing(25, 53, *target), "bearing_sigma_deg": 1.5, "range_km": 55}
    b = {"x": 45.5, "y": 28, "bearing_deg": compass_bearing(45.5, 28, *target), "bearing_sigma_deg": 2.5, "range_km": 25}
    fix = cross_fix(a, b)
    assert math.hypot(fix["x"] - 55, fix["y"] - 42) < 0.01
    assert 0.5 < fix["uncertainty_km"] < 6
    parallel = dict(b, x=26, y=54, bearing_deg=a["bearing_deg"])
    assert cross_fix(a, parallel) is None


def test_engine_fuses_two_receivers_and_ir_without_truth(models):
    sim, engine = Simulation(), Engine(models)
    sim.inject(Injection(rf_power_delta_db=30, frequency_mhz=1335, snr_delta_db=-17, ir_temperature_delta_k=70, duration_s=20))
    run(sim, engine, 10)
    incident = engine.incidents[0]
    assert incident["correlation"]["geometry"] == "position"
    assert incident["rf_fix"]["receivers"] == ["RF-01", "RF-03"]
    assert incident["rf_fix"]["cuts"] >= 10
    assert math.hypot(incident["rf_fix"]["x"] - 55, incident["rf_fix"]["y"] - 42) < 3
    assert incident["location"]["basis"] == "ir"
    assert incident["confidence"]["score"] >= 0.9
    assert incident["confidence"]["method"] == "confidence-logit-v1"


def test_single_receiver_reports_bearing_only(models):
    sim, engine = Simulation(), Engine(models)
    # Far east: inside the RF-01 sector, beyond the mobile receiver, outside IR collection.
    sim.inject(Injection(x=76, y=40, rf_power_delta_db=40, duration_s=10))
    run(sim, engine, 4)
    incident = engine.incidents[0]
    assert incident["sensor_ids"] == ["RF-01"]
    assert incident["location"]["basis"] == "bearing"
    assert "Bearing only, no position" in incident["confidence"]["basis"]
    assert "imagery" not in incident


def test_bearing_wedge_association_geometry():
    line = {"x": 0, "y": 0, "location": {"basis": "bearing", "observer": {"x": 10, "y": 50}, "bearing_deg": 90,
                                         "bearing_sigma_deg": 2, "range_km": 50}}
    assert separation(line, {"x": 40, "y": 50}) == 0
    assert separation(line, {"x": 40, "y": 60}) > 7
    assert separation(line, {"x": 5, "y": 50}) is None


def test_plan_check_statuses():
    plan = new_plan()
    point = lambda x, y, f: {"x": x, "y": y, "values": {"frequency_mhz": f}, "location": {"basis": "cross-fix"}}
    assert check(plan, point(30, 47, 1335))["status"] == "friendly"
    conflict = check(plan, point(55, 42, 1335))
    assert conflict["status"] == "conflict" and conflict["net_id"] == "NET-B" and conflict["outside_km"] > 10
    assert check(plan, point(55, 42, 1200))["status"] == "unplanned"


def test_demo_conflict_recommendation_approval_and_audit(models):
    sim, engine = Simulation(), Engine(models)
    sim.demo()
    run(sim, engine, 8)
    incident = engine.incidents[0]
    item = incident["deconfliction"]
    assert item["net_id"] == "NET-B" and item["status"] == "pending"
    assert item["recommendation"]["action"] == "retune" and item["recommendation"]["to_mhz"] == 1215
    assert "NET-B" in engine.operator_status()["reasons"][0]
    engine.decide(incident["id"], "approve")
    assert engine.plan["version"] == 4
    assert next(n for n in engine.plan["nets"] if n["id"] == "NET-B")["center_mhz"] == 1215
    assert engine.audit[-1]["action"] == "Deconfliction approved"
    with pytest.raises(ValueError):
        engine.decide(incident["id"], "reject")
    run(sim, engine, 2)
    latest = [r for r in engine.readings if r["sensor_type"] == "RF" and r["values"]["frequency_mhz"] > 1330][-1]
    assert latest["plan"]["status"] == "unplanned" and latest["plan"]["plan_version"] == 4


def test_friendly_emission_in_its_area_raises_no_incident(models):
    sim, engine = Simulation(), Engine(models)
    # NET-B channel, inside the NET-B area, heard by both receivers.
    sim.inject(Injection(x=36, y=47, frequency_mhz=1335, duration_s=10))
    run(sim, engine, 6)
    planned = [r for r in engine.readings if r.get("plan", {}).get("net_id") == "NET-B"]
    assert planned and any(r["plan"]["status"] == "friendly" for r in planned)
    assert all(r["reasons"] for r in planned)
    assert not engine.incidents


def test_imagery_archive_is_days_old_and_tasking_is_logged(models):
    sim, engine = Simulation(), Engine(models)
    sim.demo()
    run(sim, engine, 6)
    incident = engine.incidents[0]
    archive = incident["imagery"]["archive"]
    assert 2 <= archive["age_days"] <= 6
    assert archive["captured_s"] < 0
    tasking = engine.task_imagery(incident["id"])
    assert tasking["wait_s"] > 3600 and engine.audit[-1]["action"] == "EO collection requested"
    with pytest.raises(ValueError):
        engine.task_imagery(incident["id"])


def test_mobile_receiver_patrols_border_road_at_highway_speed():
    start, later = sensors_at(0)[2], sensors_at(60)[2]
    assert math.hypot(start["x"] - 45.5, start["y"] - 28) < 0.01
    assert 1.2 < math.hypot(later["x"] - start["x"], later["y"] - start["y"]) < 1.5  # 80 km/h for 60 s
    assert start["range_km"] == 25
    # Turns at the north end of its patrol and comes back.
    assert sensors_at(400)[2]["course_deg"] > 90


def test_jammer_is_located_where_it_is_injected(models):
    sim, engine = Simulation(), Engine(models)
    sim.inject(Injection(kind="interference", x=56, y=47, duration_s=10, rf_power_delta_db=25, snr_delta_db=-22))
    run(sim, engine, 6)
    incident = engine.incidents[0]
    assert "RF_LOW_SNR" in incident["rule_codes"] and incident["sensor_ids"] == ["RF-01", "RF-03"]
    assert math.hypot(incident["x"] - 56, incident["y"] - 47) < 3


def test_unknown_signal_on_friendly_channel_raises_incident_without_other_rules(models):
    sim, engine = Simulation(), Engine(models)
    # NET-A channel (inside the nominal envelope), far outside NET-A's area, normal power.
    sim.inject(Injection(x=55, y=42, frequency_mhz=1180, duration_s=10))
    run(sim, engine, 5)
    incident = engine.incidents[0]
    assert "PLAN_CONFLICT" in incident["rule_codes"]
    assert incident["deconfliction"]["net_id"] == "NET-A"


def test_confidence_separates_threats_from_nuisance(models):
    sim, engine = Simulation(), Engine(models)
    sim.inject(Injection(x=60, y=35, ir_temperature_delta_k=18, duration_s=20))   # benign warming
    run(sim, engine, 15)
    nuisance = [i["confidence"]["score"] for i in engine.incidents]
    assert all(score < 0.5 for score in nuisance)


def test_operator_decision_api(models):
    runtime = Runtime()
    runtime.engine = Engine(models)
    sim = Simulation()
    sim.demo()
    for _ in range(6):
        sim.tick()
    runtime.consume(sim.read())
    analytics.app.state.runtime = runtime

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=analytics.app), base_url="http://analytics") as client:
            incident_id = runtime.engine.incidents[0]["id"]
            bad = await client.post(f"/api/incidents/{incident_id}/deconfliction", json={"decision": "maybe"})
            assert bad.status_code == 422
            missing = await client.post("/api/incidents/INC-999/deconfliction", json={"decision": "approve"})
            assert missing.status_code == 404
            done = await client.post(f"/api/incidents/{incident_id}/deconfliction", json={"decision": "reject"})
            assert done.status_code == 200 and done.json()["status"] == "rejected"
            again = await client.post(f"/api/incidents/{incident_id}/deconfliction", json={"decision": "approve"})
            assert again.status_code == 409
            tasked = await client.post(f"/api/incidents/{incident_id}/imagery-tasking")
            assert tasked.status_code == 200
            state = (await client.get("/api/state")).json()
            assert [entry["action"] for entry in state["audit"]] == ["EO collection requested", "Deconfliction rejected"]
            assert state["frequency_plan"]["version"] == 3
    asyncio.run(scenario())
