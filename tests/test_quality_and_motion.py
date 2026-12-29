from copy import deepcopy
import json
import hashlib
from pathlib import Path

import pytest
from backend.common import Injection, QualityFault, covered, sensors_at
from backend.config import THRESHOLDS
from backend.engine import Engine
from backend.simulation import Simulation
from backend.analytics import Runtime
from scripts.evaluate import metrics


def step(simulation, engine, seconds=1):
    rows = []
    for _ in range(seconds):
        for raw in simulation.tick():
            engine.process(raw)
            rows.append(raw)
    return rows


def test_orbit_closes_and_keeps_constant_radius():
    expected = {0: (61, 32), 45: (55, 38), 90: (49, 32), 135: (55, 26), 180: (61, 32)}
    for time, coordinates in expected.items():
        sensor = sensors_at(time)[1]
        assert (sensor["x"], sensor["y"]) == coordinates
    assert sensors_at(0)[0] == sensors_at(90)[0]


def test_already_active_source_leaves_and_reenters_moving_footprint(models):
    simulation, engine = Simulation(), Engine(models)
    event = simulation.inject(Injection(x=85, y=32, ir_temperature_delta_k=90, duration_s=180))
    assert event["affected_sensors"] == ["IR-02"]
    assert any(event["id"] in row["injection_ids"] for row in step(simulation, engine))
    step(simulation, engine, 88)
    at_90 = step(simulation, engine)
    assert not any(event["id"] in row["injection_ids"] for row in at_90)
    assert simulation.state()["injections"][0]["affected_sensors"] == []
    step(simulation, engine, 79)
    at_170 = step(simulation, engine)
    source_readings = [row for row in at_170 if event["id"] in row["injection_ids"]]
    assert source_readings
    sensor = simulation.state()["sensors"][1]
    assert source_readings[0]["sensor_position"] == {"x": sensor["x"], "y": sensor["y"]}
    assert covered(sensor, source_readings[0]["x"], source_readings[0]["y"])


@pytest.mark.parametrize("sensor", ["RF-01", "IR-02"])
def test_duplicate_delivery_has_unique_cursors_and_same_source_ids(models, sensor):
    simulation, engine = Simulation(), Engine(models)
    simulation.inject_quality(QualityFault(kind="duplicate", target_sensor=sensor, duration_s=5))
    rows = step(simulation, engine, 6)
    assert engine.stats["duplicates"] == 4
    assert simulation.transport["duplicated"] == 4
    assert len({row["delivery_seq"] for row in rows}) == len(rows)
    assert len({row["id"] for row in rows}) == len(rows) - 4
    replay = simulation.read(rows[0]["delivery_seq"])
    assert replay["cursor"] == rows[-1]["delivery_seq"]
    assert not engine.incidents
    step(simulation, engine, 7)
    assert engine.operator_status()["level"] == "green"


@pytest.mark.parametrize("sensor", ["RF-01", "IR-02"])
def test_malformed_readings_rejected_with_journal_and_recovery(models, sensor):
    simulation, engine = Simulation(), Engine(models)
    step(simulation, engine, 2)
    simulation.inject_quality(QualityFault(kind="malformed", target_sensor=sensor, duration_s=6))
    step(simulation, engine, 4)
    assert engine.stats["rejected"] == 4
    assert engine.freshness()[sensor]["stale"]
    assert engine.operator_status()["level"] == "yellow"
    assert any(issue["action"] == "rejected" for issue in engine.quality_issues)
    assert not engine.incidents
    step(simulation, engine, 9)
    assert not engine.freshness()[sensor]["stale"]
    assert engine.operator_status()["level"] == "green"


def test_missing_readings_are_stale_without_fabricating_explicit_outage(models):
    simulation, engine = Simulation(), Engine(models)
    step(simulation, engine, 2)
    simulation.inject_quality(QualityFault(kind="missing", target_sensor="IR-02", duration_s=7))
    step(simulation, engine, 4)
    assert engine.health["IR-02"]["values"]["available"]
    assert engine.freshness()["IR-02"]["stale"]
    assert simulation.transport["dropped"] == 4
    assert engine.operator_status()["level"] == "yellow"
    assert not engine.incidents
    step(simulation, engine, 5)
    assert engine.operator_status()["level"] == "green"


def test_delayed_anomalies_archived_without_overwriting_or_reopening_incidents(models):
    simulation, engine = Simulation(), Engine(models)
    step(simulation, engine, 2)
    simulation.inject(Injection(rf_power_delta_db=35, duration_s=5))
    for receiver in ("RF-01", "RF-03"):
        simulation.inject_quality(QualityFault(kind="delayed", target_sensor=receiver, duration_s=5, delivery_delay_s=6))
    step(simulation, engine, 12)
    assert engine.late_count == 8
    assert not engine.incidents
    assert engine.latest["RF-01"]["sim_time_s"] == simulation.time
    assert engine.latest["RF-01"]["values"]["power_dbm"] < -48
    delayed = [row for row in engine.readings if row["late"]]
    assert len(delayed) == 8
    assert all(row["reasons"] for row in delayed)
    assert len(simulation.pending) == 0
    step(simulation, engine, 7)
    assert engine.operator_status()["level"] == "green"


def test_reordered_older_sample_cannot_replace_current_or_trigger_live_incident(models):
    simulation, engine = Simulation(), Engine(models)
    first = next(row for row in simulation.tick() if row["sensor_id"] == "RF-01" and row["kind"] == "measurement")
    step(simulation, engine, 3)
    first["values"]["power_dbm"] = -20
    first["received_at_sim_time_s"] = 4
    result = engine.process(first)
    assert result["late"]
    assert engine.latest["RF-01"]["sim_time_s"] == 4
    assert not engine.incidents


def test_status_green_yellow_red_and_recovery(models):
    simulation, engine = Simulation(), Engine(models)
    assert engine.operator_status()["level"] == "unknown"
    step(simulation, engine)
    assert engine.operator_status()["level"] == "green"
    simulation.inject(Injection(snr_delta_db=-20, duration_s=4))
    step(simulation, engine)
    yellow = engine.operator_status()
    assert yellow["level"] == "yellow"
    assert any("below 9 dB" in reason for reason in yellow["reasons"])
    simulation.inject(Injection(ir_temperature_delta_k=80, duration_s=4))
    step(simulation, engine)
    assert engine.operator_status()["level"] == "red"
    assert engine.operator_status(False)["level"] == "unknown"
    step(simulation, engine, 12)
    assert engine.operator_status()["level"] == "green"
    assert engine.incidents and all(incident["status"] == "resolved" for incident in engine.incidents)


def test_small_cross_sensor_delay_cannot_rewind_incident_recovery(models):
    simulation, engine = Simulation(), Engine(models)
    simulation.inject(Injection(rf_power_delta_db=35, ir_temperature_delta_k=80))
    rows = [row for _ in range(8) for row in simulation.tick()]
    rf = next(row for row in rows if row["sim_time_s"] == 8 and row["sensor_id"] == "RF-01" and row["kind"] == "measurement")
    ir = next(row for row in rows if row["sim_time_s"] == 5 and row["sensor_id"] == "IR-02" and row["kind"] == "measurement")
    engine.process(rf, arrival_time_s=8)
    engine.process(ir, arrival_time_s=8)
    incident = engine.incidents[0]
    assert (incident["first_seen_s"], incident["last_seen_s"]) == (5, 8)
    assert incident["correlation"]["delta_s"] == 3
    engine.advance(14)
    assert incident["status"] == "active"
    engine.advance(15)
    assert incident["status"] == "resolved"


def test_status_explains_recovery_instead_of_claiming_sensor_is_still_down(models):
    simulation, engine = Simulation(), Engine(models)
    simulation.inject(Injection(kind="outage", target_sensor="IR-02", duration_s=4))
    step(simulation, engine, 5)
    status = engine.operator_status()
    assert status["level"] == "red"
    assert engine.health["IR-02"]["values"]["available"]
    assert any("resumed reporting" in reason for reason in status["reasons"])
    step(simulation, engine, 6)
    assert engine.operator_status()["level"] == "green"


def test_backfilled_demo_preserves_three_incidents_and_actual_resolution():
    simulation = Simulation()
    simulation.demo()
    for _ in range(75):
        simulation.tick()
    runtime = Runtime()
    runtime.consume(simulation.read())
    assert len(runtime.engine.incidents) == 3
    assert all(incident["status"] == "resolved" for incident in runtime.engine.incidents)
    assert runtime.engine.operator_status()["level"] == "green"


def test_bad_identity_and_structures_rejected_without_exception(models):
    engine = Engine(models)
    raw = next(row for row in Simulation().tick() if row["kind"] == "measurement")
    for field, value in (("id", []), ("sim_time_s", True), ("sim_time_s", 1.5), ("values", None), ("sensor_id", "unknown")):
        broken = deepcopy(raw)
        broken[field] = value
        assert engine.process(broken) is None
    assert engine.stats["rejected"] == 5


def test_frozen_evaluation_artifacts_are_inspectable_and_current():
    root = Path(__file__).resolve().parents[1]
    public = root / "frontend/public"
    report = json.loads((public / "evaluation-report.json").read_text())
    dataset = (public / "evaluation-samples.jsonl").read_bytes()
    assert hashlib.sha256(dataset).hexdigest() == report["dataset_sha256"]
    rows = [json.loads(line) for line in dataset.splitlines()]
    # Three sensors: RF-01, IR-02 and the mobile RF-03.
    assert len(rows) == report["sample_count"] == 2700
    assert report["training_seed"] not in report["evaluation_seeds"]
    assert report["scenario_count"] == 9
    for name, digest in report["source_sha256"].items():
        assert hashlib.sha256((root / name).read_bytes().replace(b"\r\n", b"\n")).hexdigest() == digest, f"Regenerate evaluation: {name} changed"
    assert report["metrics"]["rules"]["fp"] == 0
    assert report["metrics"]["combined"]["fn"] > 0
    assert report["metrics"]["ml"]["fp"] > 0
    assert report["metrics"]["combined"]["tp"] > report["metrics"]["rules"]["tp"]


def test_static_walkthrough_and_source_snapshots_match_implementation():
    root = Path(__file__).resolve().parents[1]
    public = root / "frontend/public"
    manifest = json.loads((public / "reference/manifest.json").read_text())
    for name, digest in manifest["files"].items():
        source = (root / name).read_bytes().replace(b"\r\n", b"\n")
        assert hashlib.sha256(source).hexdigest() == digest, f"Regenerate source snapshots: {name} changed"
        assert (public / "reference" / (name + ".txt")).read_bytes() == source
    html = (public / "pipeline.html").read_text(encoding="utf-8")
    assert "@@" not in html and "<script" not in html.lower()
    for anchor in ("ingestion", "cleaning", "rules", "ml", "correlation", "validation"):
        assert f'id="{anchor}"' in html
    for rule in THRESHOLDS["RF"] + THRESHOLDS["IR"]:
        assert rule["code"] in html


def test_evaluation_metric_denominators_and_undefined_cases():
    rows = [{"truth": truth, "predictions": {"rules": pred}} for truth, pred in ((True, True), (True, False), (False, True), (False, False))]
    result = metrics(rows, "rules", [0], 2)
    assert (result["tp"], result["fp"], result["fn"], result["tn"]) == (1, 1, 1, 1)
    assert result["precision"] == result["recall"] == result["f1"] == .5
    assert result["missed_events"] == 1
    assert metrics([], "rules", [], 0)["precision"] is None
