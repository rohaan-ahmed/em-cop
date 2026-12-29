"""Reproducible, held-out synthetic evaluation. No labels enter the detector.

Run: python -m scripts.evaluate
Writes a static HTML report, JSON metrics and individually reviewable JSONL rows.
This evaluates measurement detection, not operational threat identification.
"""
from collections import defaultdict
import hashlib
from html import escape
import json
from pathlib import Path
import platform
import statistics

import numpy as np
import sklearn

from backend.common import Injection
from backend.config import THRESHOLD_VERSION, ML_THRESHOLD
from backend.engine import Engine, train_models, MODEL_VERSION
from backend.simulation import Simulation
from scripts.navigation_evaluation import evaluate_navigation

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "frontend/public"
VARIANTS = ("rules", "ml", "combined")
EVALUATION_SEEDS = (101, 202, 303, 404)
SCENARIOS = (
    {"id": "nominal", "label": "Nominal background", "positive": False, "injection": None},
    {"id": "benign_warming", "label": "Benign warming (+20 K)", "positive": False,
     "injection": {"ir_temperature_delta_k": 20}},
    {"id": "strong_rf", "label": "Strong RF source (+30 dB)", "positive": True,
     "injection": {"rf_power_delta_db": 30}},
    {"id": "hot_source", "label": "Hot source (+70 K)", "positive": True,
     "injection": {"ir_temperature_delta_k": 70}},
    {"id": "low_snr", "label": "Degraded reception (−17 dB SNR)", "positive": True,
     "injection": {"snr_delta_db": -17}},
    {"id": "frequency_shift", "label": "Frequency shift (1335 MHz)", "positive": True,
     "injection": {"frequency_mhz": 1335}},
    {"id": "weak_rf", "label": "Subtle RF disturbance (+5 dB)", "positive": True,
     "injection": {"rf_power_delta_db": 5}},
    {"id": "multivariate", "label": "Low power / high SNR / 1269 MHz", "positive": True,
     "injection": {"rf_power_delta_db": -30, "snr_delta_db": 17, "frequency_mhz": 1269}},
    {"id": "outside_coverage", "label": "Outside coverage control", "positive": True,
     "injection": {"x": 5, "y": 60, "rf_power_delta_db": 40, "ir_temperature_delta_k": 80}},
)

ASSOCIATION_SCENARIOS = (
    ("Within distance and time limits", 10, 2, 2, True, True),
    ("Well beyond the 8 km spatial limit", 10, 12, 2, False, True),
    ("Beyond the 12s observation window", 14, 2, 2, False, True),
    ("IR occurs before RF", -10, 2, 2, True, True),
    ("IR point outside its footprint", 10, 40, 2, False, False),
    ("Long signals overlap despite +14s onset", 14, 2, 20, True, True),
    ("Exact 12s observed time boundary", 13, 3, 2, True, True),
)


def evaluate_association(models):
    cases = []
    for title, offset, east, duration, expected, expect_ir in ASSOCIATION_SCENARIOS:
        simulation, engine = Simulation(seed=505), Engine(models)
        event = simulation.inject(Injection(rf_power_delta_db=35, ir_temperature_delta_k=80,
                                            ir_time_offset_s=offset, ir_offset_east_km=east,
                                            duration_s=duration, ir_duration_s=duration))
        observed = set()
        for _ in range(50):
            for raw in simulation.tick():
                engine.process(raw)
                if event["id"] in raw["injection_ids"]:
                    observed.add(raw["sensor_id"])
        pairs = [incident["correlation"] for incident in engine.incidents if incident["correlation"]]
        actual = bool(pairs)
        passed = actual == expected and (("IR-02" in observed) == expect_ir)
        cases.append({"label": title, "ir_time_offset_s": offset, "ir_offset_east_km": east,
                      "rf_duration_s": duration, "ir_duration_s": duration, "expected_correlation": expected,
                      "observed_correlation": actual, "observed_sensors": sorted(observed),
                      "pair": None if not pairs else {key: value for key, value in pairs[0].items() if key != "evidence"},
                      "reopened_incidents": sum(incident.get("reopened_count", 0) for incident in engine.incidents),
                      "pass": passed})
    return cases


def source_hashes():
    names = ("backend/config.py", "backend/common.py", "backend/simulation.py", "backend/navigation.py", "backend/engine.py", "backend/geolocation.py", "backend/spectrum_plan.py", "backend/confidence_model.json", "scripts/evaluate.py", "scripts/navigation_evaluation.py", "scripts/render_evaluation.py", "docs/evaluation-template.html")
    return {name: hashlib.sha256((ROOT / name).read_bytes().replace(b"\r\n", b"\n")).hexdigest() for name in names}


def metrics(rows, variant, delays, events):
    tp = sum(row["truth"] and row["predictions"][variant] for row in rows)
    fp = sum(not row["truth"] and row["predictions"][variant] for row in rows)
    fn = sum(row["truth"] and not row["predictions"][variant] for row in rows)
    tn = len(rows) - tp - fp - fn
    precision = tp / (tp + fp) if tp + fp else None
    recall = tp / (tp + fn) if tp + fn else None
    f1 = 2 * tp / (2 * tp + fp + fn) if 2 * tp + fp + fn else None
    return {"tp": tp, "fp": fp, "fn": fn, "tn": tn, "precision": precision, "recall": recall, "f1": f1,
            "false_alarms_per_1000_normal_readings": 1000 * fp / (fp + tn) if fp + tn else None,
            "observable_events": events, "detected_events": len(delays), "missed_events": events - len(delays),
            "median_detection_delay_s": statistics.median(delays) if delays else None,
            "p95_detection_delay_s": float(np.percentile(delays, 95)) if delays else None}


def evaluate(models=None, seeds=EVALUATION_SEEDS, scenarios=SCENARIOS):
    models = models if models is not None else train_models()
    samples, case_reports, all_delays = [], [], defaultdict(list)
    observable_events = 0
    for scenario in scenarios:
        case_rows, case_delays = [], defaultdict(list)
        case_events = 0
        for seed in seeds:
            simulation, engine = Simulation(seed=seed), Engine(models)
            event = None
            if scenario["injection"]:
                event = simulation.inject(Injection(**scenario["injection"], delay_s=5, duration_s=10,
                                                    label=f"Evaluation: {scenario['id']}"))
            first_observable, first_detected = None, {}
            for _ in range(25):
                for raw in simulation.tick():
                    # Engine receives exactly the production wire sample. Truth is
                    # attached only after prediction and is never a model feature.
                    cleaned = engine.process(raw)
                    if cleaned is None or raw["kind"] != "measurement":
                        continue
                    truth = bool(scenario["positive"] and event and event["id"] in raw["injection_ids"])
                    codes = [reason["code"] for reason in cleaned["reasons"]]
                    # Detector metrics only: the frequency-plan check is scored separately.
                    rules = any(code not in ("ML_OUTLIER", "PLAN_CONFLICT") for code in codes)
                    predictions = {"rules": rules, "ml": "ML_OUTLIER" in codes, "combined": rules or "ML_OUTLIER" in codes}
                    sample = {"case": scenario["id"], "seed": seed, "sample_id": raw["id"],
                              "sensor_id": raw["sensor_id"], "sim_time_s": raw["sim_time_s"],
                              "values": raw["values"], "truth": truth, "predictions": predictions,
                              "decision_score": cleaned["ml_score"], "reason_codes": codes}
                    case_rows.append(sample)
                    if truth:
                        first_observable = raw["sim_time_s"] if first_observable is None else first_observable
                        for variant in VARIANTS:
                            if predictions[variant] and variant not in first_detected:
                                first_detected[variant] = raw["sim_time_s"]
            if first_observable is not None:
                case_events += 1
                for variant, detected_at in first_detected.items():
                    case_delays[variant].append(detected_at - first_observable)
                    all_delays[variant].append(detected_at - first_observable)
        observable_events += case_events
        samples.extend(case_rows)
        case_reports.append({"id": scenario["id"], "label": scenario["label"], "readings": len(case_rows),
                             "positive_readings": sum(row["truth"] for row in case_rows),
                             "metrics": {variant: metrics(case_rows, variant, case_delays[variant], case_events)
                                         for variant in VARIANTS}})
    dataset = "".join(json.dumps(row, sort_keys=True, separators=(",", ":")) + "\n" for row in samples)
    report = {
        "version": "held-out-synthetic-v3", "training_seed": 42, "evaluation_seeds": list(seeds),
        "model": MODEL_VERSION, "threshold_version": THRESHOLD_VERSION, "ml_threshold": ML_THRESHOLD,
        "evaluation_unit": "measurement", "sample_count": len(samples), "scenario_count": len(scenarios),
        "simulated_seconds": 25 * len(scenarios) * len(seeds),
        "dataset_sha256": hashlib.sha256(dataset.encode()).hexdigest(), "source_sha256": source_hashes(),
        "environment": {"python": platform.python_version(), "scikit_learn": sklearn.__version__, "numpy": np.__version__},
        "metrics": {variant: metrics(samples, variant, all_delays[variant], observable_events) for variant in VARIANTS},
        "cases": case_reports,
        "association_cases": evaluate_association(models),
        "navigation": evaluate_navigation(models, metrics),
        "methodology": {
            "truth": "Scenario-defined observable disturbance, independent of detector thresholds. Benign +20 K warming is negative; subtle +5 dB RF disturbance is positive. Outside-coverage emissions create no observable positive samples.",
            "split": "Models train only on 512 nominal samples per modality with seed 42. Seeds 101, 202, 303, 404 are held out. Thresholds are frozen demo settings and were not fitted to these results.",
            "latency": "Simulation seconds from first observable positive reading to first correct detection, among detected events only. Missed events are reported separately. This is not wall-clock processing latency.",
            "limits": "Synthetic, scenario-dependent labels and simplified physics. No independent field validation, calibrated confidence or claim of operational accuracy. Sensor health and data-quality outcomes are tested separately from these measurement metrics.",
        },
    }
    return report, dataset


def percent(value):
    return "—" if value is None else f"{value * 100:.1f}%"


def render_report(report):
    from scripts.render_evaluation import render_report as render
    return render(report)


def main():
    report, dataset = evaluate()
    PUBLIC.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(report, indent=2) + "\n"
    (PUBLIC / "evaluation-report.json").write_text(serialized, encoding="utf-8")
    (ROOT / "docs/evaluation-report.json").write_text(serialized, encoding="utf-8")
    (PUBLIC / "navigation-evaluation.json").write_text(json.dumps(report["navigation"], indent=2) + "\n", encoding="utf-8")
    (PUBLIC / "evaluation-samples.jsonl").write_bytes(dataset.encode())
    (PUBLIC / "evaluation.html").write_text(render_report(report), encoding="utf-8")
    print(f"Evaluated {report['sample_count']} readings across {report['scenario_count']} scenarios × {len(EVALUATION_SEEDS)} seeds.")
    for variant in VARIANTS:
        result = report["metrics"][variant]
        print(f"{variant}: precision={percent(result['precision'])}, recall={percent(result['recall'])}, FP={result['fp']}, FN={result['fn']}")


if __name__ == "__main__":
    main()
