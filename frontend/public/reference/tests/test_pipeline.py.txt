from copy import deepcopy
import math

import pytest
from pydantic import ValidationError

from backend.common import Injection, SENSORS, covered
from backend.engine import Engine
from backend.simulation import Simulation


def run(sim, engine, seconds):
    rows = []
    for _ in range(seconds):
        for row in sim.tick():
            rows.append(row)
            engine.process(row)
    return rows


def test_nominal_stream_has_no_incidents(models):
    sim, engine = Simulation(), Engine(models)
    rows = run(sim, engine, 90)
    assert len(rows) == 540
    assert {r["sensor_id"] for r in rows} == {"RF-01", "IR-02", "RF-03"}
    assert not engine.incidents
    assert engine.stats["rejected"] == 0


def test_reproducible_seed_and_reset():
    sim = Simulation()
    first = sim.tick()
    sim.reset()
    second = sim.tick()
    assert [r["values"] for r in first] == [r["values"] for r in second]
    assert first[0]["id"] != second[0]["id"]


def test_coverage_geometry():
    assert all(covered(s, 55, 42) for s in SENSORS)
    assert not any(covered(s, 5, 60) for s in SENSORS)
    assert covered(SENSORS[1], 89, 32)
    assert not covered(SENSORS[1], 89.01, 32)
    assert not covered(SENSORS[0], 90, 53)
    assert not covered(SENSORS[0], 10, 53)


def test_backend_changes_physical_measurements_then_correlates(models):
    baseline = Simulation().tick()
    sim, engine = Simulation(), Engine(models)
    injection = sim.inject(Injection(rf_power_delta_db=30, frequency_mhz=1335,
                                     snr_delta_db=-17, ir_temperature_delta_k=70, duration_s=3))
    rows = run(sim, engine, 1)
    nominal_rf = next(r for r in baseline if r["sensor_type"] == "RF" and r["kind"] == "measurement")
    rf = next(r for r in rows if r["sensor_type"] == "RF" and r["kind"] == "measurement")
    assert rf["values"]["power_dbm"] == pytest.approx(nominal_rf["values"]["power_dbm"] + 30, abs=.02)
    assert rf["values"]["frequency_mhz"] > 1334
    assert rf["values"]["snr_db"] < 9
    assert injection["affected_sensors"] == ["RF-01", "IR-02", "RF-03"]
    assert len(engine.incidents) == 1
    incident = engine.incidents[0]
    assert incident["correlation"]["delta_s"] == 0
    assert incident["correlation"]["distance_km"] < 3
    assert incident["rf_fix"]["receivers"] == ["RF-01", "RF-03"]
    assert {"RF_POWER", "RF_FREQUENCY", "RF_LOW_SNR", "IR_HEAT"} <= set(incident["rule_codes"])
    assert len(incident["correlation"]["evidence"]) == 2
    run(sim, engine, 10)
    assert incident["status"] == "resolved"


def test_outside_coverage_does_not_generate_measurements_or_alerts(models):
    sim, engine = Simulation(), Engine(models)
    event = sim.inject(Injection(x=5, y=60, rf_power_delta_db=50, ir_temperature_delta_k=100))
    rows = run(sim, engine, 5)
    assert event["affected_sensors"] == []
    assert not any(event["id"] in row["injection_ids"] for row in rows)
    assert not engine.incidents


def test_ir_only_location_does_not_affect_rf(models):
    sim, engine = Simulation(), Engine(models)
    # Inside the IR footprint, outside both RF receivers' coverage.
    event = sim.inject(Injection(x=80, y=25, rf_power_delta_db=50, ir_temperature_delta_k=100))
    rows = run(sim, engine, 3)
    assert event["affected_sensors"] == ["IR-02"]
    assert not any(r["injection_ids"] for r in rows if r["sensor_type"] == "RF")
    assert all(i["sensor_ids"] == ["IR-02"] for i in engine.incidents)


def test_interference_changes_rf_but_not_ir(models):
    sim, engine = Simulation(), Engine(models)
    event = sim.inject(Injection(kind="interference", duration_s=3))
    rows = run(sim, engine, 5)
    affected = [r for r in rows if event["id"] in r["injection_ids"]]
    assert affected and all(r["sensor_type"] == "RF" for r in affected)
    assert any(r["values"]["snr_db"] < 9 for r in affected)
    assert engine.incidents[0]["correlation"] is None
    assert engine.latest["RF-01"]["values"]["snr_db"] > 20


def test_outage_suppresses_measurements_and_recovers(models):
    sim, engine = Simulation(), Engine(models)
    sim.inject(Injection(kind="outage", target_sensor="IR-02", duration_s=4))
    rows = run(sim, engine, 3)
    assert not any(r["sensor_id"] == "IR-02" and r["kind"] == "measurement" for r in rows)
    assert engine.incidents[0]["category"] == "health"
    assert engine.incidents[0]["rule_codes"] == ["SENSOR_OUTAGE"]
    assert not engine.health["IR-02"]["values"]["available"]
    run(sim, engine, 8)
    assert engine.health["IR-02"]["values"]["available"]
    assert engine.incidents[0]["status"] == "resolved"


def test_detection_does_not_depend_on_injection_metadata(models):
    sim = Simulation()
    sim.inject(Injection(rf_power_delta_db=35, ir_temperature_delta_k=100))
    a, b = Engine(models), Engine(models)
    for raw in sim.tick():
        a.process(raw)
        changed = {**raw, "injection_ids": [], "provenance": "unknown"}
        b.process(changed)
    assert [i["rule_codes"] for i in a.incidents] == [i["rule_codes"] for i in b.incidents]
    assert [i["sensor_ids"] for i in a.incidents] == [i["sensor_ids"] for i in b.incidents]


def test_cleaning_rejects_invalid_converts_numeric_and_deduplicates(models):
    engine = Engine(models)
    raw = next(r for r in Simulation().tick() if r["kind"] == "measurement")
    for i, value in enumerate([float("nan"), float("inf"), -999, None, True]):
        bad = deepcopy(raw)
        bad["id"] = f"bad-{i}"
        bad["values"]["power_dbm"] = value
        assert engine.process(bad) is None
    raw["values"]["power_dbm"] = "-66.500"
    clean = engine.process(raw)
    assert clean["values"]["power_dbm"] == -66.5
    assert clean["raw_values"]["power_dbm"] == "-66.500"
    assert clean["cleaning"]
    assert engine.process(raw) is None
    assert engine.stats == {"received": 7, "cleaned": 1, "rejected": 5, "duplicates": 1}


def test_ml_can_flag_outlier_without_rules(models):
    engine = Engine(models)
    raw = next(r for r in Simulation().tick() if r["kind"] == "measurement")
    raw["values"] = {"power_dbm": -110, "frequency_mhz": 1269, "snr_db": 40}
    result = engine.process(raw)
    assert [r["code"] for r in result["reasons"]] == ["ML_OUTLIER"]
    assert result["ml_score"] < -.08


@pytest.mark.parametrize("changes", [{"duration_s": 0}, {"x": 101}, {"frequency_mhz": 2000},
                                    {"x": math.nan}, {"unknown": 1}, {"kind": "invalid"}])
def test_injection_validation(changes):
    with pytest.raises(ValidationError):
        Injection(rf_power_delta_db=30, **changes)


def test_delayed_event_obeys_half_open_duration(models):
    sim, engine = Simulation(), Engine(models)
    event = sim.inject(Injection(rf_power_delta_db=30, delay_s=3, duration_s=2))
    rows = run(sim, engine, 7)
    assert {r["sim_time_s"] for r in rows if event["id"] in r["injection_ids"]} == {3, 4}


def test_space_time_association_does_not_merge_distant_anomalies(models):
    sim, engine = Simulation(), Engine(models)
    sim.inject(Injection(x=40, y=40, rf_power_delta_db=40))
    sim.inject(Injection(x=68, y=28, ir_temperature_delta_k=100))
    run(sim, engine, 2)
    assert len(engine.incidents) == 2
    assert all(i["correlation"] is None for i in engine.incidents)


def test_demo_has_three_distinct_incidents_and_recovers(models):
    sim, engine = Simulation(), Engine(models)
    sim.demo()
    run(sim, engine, 75)
    assert len(engine.incidents) == 3
    first, second, third = engine.incidents
    assert first["correlation"] is not None
    assert second["sensor_ids"] == ["RF-01", "RF-03"] and "RF_LOW_SNR" in second["rule_codes"]
    assert third["category"] == "health" and third["sensor_ids"] == ["IR-02"]
    assert [i["first_seen_s"] for i in engine.incidents] == [3, 34, 52]
    assert all(i["status"] == "resolved" for i in engine.incidents)


def test_bounded_replay_buffer_reports_gaps():
    sim = Simulation()
    for _ in range(650):
        sim.tick()
    replay = sim.read(1)
    assert replay["gap"]
    assert len(replay["frames"]) == 2400
    assert replay["cursor"] == 3900


def test_noop_signature_rejected():
    with pytest.raises(ValidationError, match="Change at least"):
        Injection()
