import asyncio
from collections import defaultdict
import json
from pathlib import Path

import httpx
import pytest
from pydantic import ValidationError

from backend import ingestion, analytics
from backend.analytics import Runtime
from backend.common import Injection
from backend.engine import Engine
from backend.simulation import Simulation
from scripts.evaluate import evaluate_association


def advance(simulation, engine, seconds):
    rows = []
    for _ in range(seconds):
        for row in simulation.tick():
            engine.process(row)
            rows.append(row)
    return rows


def signature(**changes):
    return Injection(**({"rf_power_delta_db": 35, "ir_temperature_delta_k": 80,
                         "duration_s": 2, "ir_duration_s": 2} | changes))


def test_phases_have_independent_locations_start_times_and_durations(models):
    simulation, engine = Simulation(), Engine(models)
    event = simulation.inject(signature(ir_time_offset_s=10, ir_offset_east_km=2,
                                        ir_offset_north_km=1, ir_duration_s=3))
    assert event["end_s"] == 13
    assert event["phases"][1] == {"modality": "IR", "x": 57, "y": 41, "start_s": 10, "end_s": 13, "covered_at_start": True}
    first = advance(simulation, engine, 3)
    state = simulation.state()["injections"][0]
    assert [phase["status"] for phase in state["phases"]] == ["complete", "scheduled"]
    assert state["observing_sensors"] == []
    rows = first + advance(simulation, engine, 12)
    observed = defaultdict(list)
    for row in rows:
        if event["id"] in row["injection_ids"]:
            observed[row["sensor_id"]].append(row)
    assert [row["sim_time_s"] for row in observed["RF-01"]] == [1]
    assert [row["sim_time_s"] for row in observed["IR-02"]] == [10, 11, 12]
    assert {(row["x"], row["y"]) for row in observed["IR-02"]} == {(57, 41)}


def test_negative_offset_schedules_ir_first_without_backdating(models):
    simulation, engine = Simulation(), Engine(models)
    event = simulation.inject(signature(delay_s=5, ir_time_offset_s=-10))
    assert event["start_s"] == 5
    assert [phase["start_s"] for phase in event["phases"]] == [15, 5]
    rows = advance(simulation, engine, 18)
    affected = [row for row in rows if event["id"] in row["injection_ids"]]
    assert {row["sim_time_s"] for row in affected if row["sensor_id"] == "IR-02"} == {5, 6}
    assert {row["sim_time_s"] for row in affected if row["sensor_id"] == "RF-01"} == {15, 16}


@pytest.mark.parametrize("offset,east,expected", [(10, 2, True), (-10, 2, True), (13, 3, True), (14, 2, False), (10, 12, False)])
def test_actual_pair_controls_association_and_full_window_survives_recovery(models, offset, east, expected):
    simulation, engine = Simulation(), Engine(models)
    event = simulation.inject(signature(ir_time_offset_s=offset, ir_offset_east_km=east))
    advance(simulation, engine, 8)
    assert engine.incidents[0]["status"] == "resolved"
    advance(simulation, engine, 18)
    correlated = [incident for incident in engine.incidents if incident["correlation"]]
    assert bool(correlated) is expected
    if expected:
        incident = correlated[0]
        assert incident["reopened_count"] == 1
        assert all(event["id"] in row["injection_ids"] for row in incident["correlation"]["evidence"])
        # RF position is a noisy cross-fix, so the separation is approximate.
        assert abs(incident["correlation"]["distance_km"] - east) <= 2
        assert incident["correlation"]["geometry"] == "position"
        if offset == 13:
            assert incident["correlation"]["delta_s"] == 12
    assert all(incident["status"] == "resolved" for incident in engine.incidents)


def test_long_signals_can_correlate_despite_large_onset_offset(models):
    simulation, engine = Simulation(), Engine(models)
    simulation.inject(signature(ir_time_offset_s=14, ir_offset_east_km=2, duration_s=20, ir_duration_s=20))
    advance(simulation, engine, 20)
    assert engine.incidents[0]["correlation"]["delta_s"] == 0


def test_coverage_uses_ir_point_not_rf_reference_point(models):
    simulation, engine = Simulation(), Engine(models)
    event = simulation.inject(signature(ir_offset_east_km=40, ir_time_offset_s=10))
    assert event["affected_sensors"] == ["RF-01", "RF-03"]
    rows = advance(simulation, engine, 18)
    assert not any(event["id"] in row["injection_ids"] for row in rows if row["sensor_id"] == "IR-02")
    assert not any(incident["correlation"] for incident in engine.incidents)


def test_different_scenario_ids_do_not_prevent_a_valid_pair(models):
    simulation, engine = Simulation(), Engine(models)
    simulation.inject(Injection(rf_power_delta_db=35, duration_s=2))
    advance(simulation, engine, 9)
    simulation.inject(Injection(x=57, ir_temperature_delta_k=80, duration_s=2))
    advance(simulation, engine, 2)
    pair = engine.incidents[0]["correlation"]
    assert pair is not None
    assert pair["evidence"][0]["injection_ids"] != pair["evidence"][1]["injection_ids"]


@pytest.mark.parametrize("changes", [{"ir_offset_east_km": 60}, {"ir_offset_north_km": 60},
                                    {"ir_time_offset_s": -121}, {"ir_duration_s": 1}, {"ir_time_offset_s": 1.5},
                                    {"ir_offset_east_km": float("nan")}])
def test_invalid_offset_request_is_rejected_atomically(changes):
    simulation = Simulation()
    with pytest.raises(ValidationError):
        simulation.inject(signature(**changes))
    assert simulation.injections == []


def test_offsets_cannot_be_silently_applied_to_a_single_modality_or_outage():
    with pytest.raises(ValidationError, match="both modalities"):
        Injection(rf_power_delta_db=30, ir_time_offset_s=3)
    with pytest.raises(ValidationError, match="both modalities"):
        Injection(kind="outage", ir_offset_east_km=1)


def test_api_schedules_both_phases_and_cancel_stops_future_phase(monkeypatch):
    async def scenario():
        simulation = Simulation()
        monkeypatch.setattr(ingestion, "simulation", simulation)
        analytics.app.state.runtime = Runtime()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=ingestion.app), base_url="http://ingestion") as upstream:
            analytics.app.state.client = upstream
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=analytics.app), base_url="http://analytics") as client:
                rejected = await client.post('/api/injections', json=signature(ir_offset_east_km=0).model_dump() | {"ir_offset_east_km": 90})
                assert rejected.status_code == 422 and not simulation.injections
                response = await client.post('/api/injections', json=signature(ir_time_offset_s=-10, ir_offset_east_km=2).model_dump())
                assert response.status_code == 201
                event = response.json()
                assert [phase["start_s"] for phase in event["phases"]] == [10, 0]
                assert event["example"]["title"]
                simulation.tick()
                cancelled = await client.delete('/api/injections/' + event["id"])
                assert cancelled.json()["scope"] == "all signature phases"
                future = [row for _ in range(15) for row in simulation.tick()]
                assert not any(event["id"] in row["injection_ids"] for row in future)
    asyncio.run(scenario())


def test_offset_evaluation_includes_negative_controls_and_observation_timing(models):
    cases = evaluate_association(models)
    assert len(cases) == 7 and all(case["pass"] for case in cases)
    assert cases[0]["reopened_incidents"] == 1
    assert cases[4]["observed_sensors"] == ["RF-01", "RF-03"]
    assert cases[5]["pair"]["delta_s"] == 0
    assert cases[6]["pair"]["delta_s"] == 12


def test_brief_uses_role_headings_and_managed_container_cloud_designs():
    from html import unescape
    import re
    root = Path(__file__).resolve().parents[1]
    html = (root / "frontend/public/pipeline.html").read_text(encoding="utf-8")
    headings = [unescape(value) for value in re.findall(r"<h2>(.*?)</h2>", html)]
    assert headings == ["Overview", "Data pipeline & integration", "Applied ML", "Visualization & decision interfaces", "Systems integration & deployment"]
    assert "Proposed Microservices Architectures on Cloud" in html
    assert "Azure Container Apps" in html and "Amazon ECS on Fargate" in html and "Cloud Run services" in html
    assert not re.search(r"\b(?:AKS|EKS)\b", html)
    assert "Production deployment is TBD" in html
    assert "Offline by design" not in html
    assert '<div class="cloud-pair">' in html
    assert "federated service principals" in html
    report = json.loads((root / "frontend/public/evaluation-report.json").read_text())
    assert len(report["association_cases"]) == 7 and all(case["pass"] for case in report["association_cases"])
