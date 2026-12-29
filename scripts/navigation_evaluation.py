"""Held-out receiver-effects evaluation; labels never enter production detection."""
from backend.common import Injection
from backend.engine import Engine
from backend.simulation import Simulation
from backend.navigation import NAV_MODEL_VERSION


def evaluate_navigation(models, metrics):
    scenarios = (
        ("Nominal navigation", None, False),
        ("Strong in-area degradation", {"x": 55, "y": 32, "gnss_radius_km": 15, "gnss_severity": 1}, True),
        ("Reduced C/N0 with fix retained", {"x": 55, "y": 32, "gnss_radius_km": 15, "gnss_severity": 0.3}, True),
        ("Outside-area control", {"x": 5, "y": 5, "gnss_radius_km": 1, "gnss_severity": 1}, False),
        ("Small signal-quality variation", {"x": 55, "y": 32, "gnss_radius_km": 15, "gnss_severity": 0.1}, False),
    )
    rows, cases = [], []
    delays = {variant: [] for variant in ("rules", "ml", "combined")}
    events = 0
    for title, settings, positive in scenarios:
        case_rows = []
        for seed in (101, 202, 303, 404):
            sim, engine = Simulation(seed), Engine(models)
            event = sim.inject(Injection(kind="gnss_jamming", delay_s=5, duration_s=12, **settings)) if settings else None
            first, detected = None, {}
            for _ in range(35):
                for raw in sim.tick():
                    cleaned = engine.process(raw)
                    if raw["kind"] != "health" or raw["sensor_type"] != "IR":
                        continue
                    nav = raw["values"]["navigation"]
                    truth = bool(positive and event and (event["id"] in raw["injection_ids"] or not nav["fix_valid"]))
                    codes = [reason["code"] for reason in cleaned["reasons"]]
                    predictions = {"rules": any(code != "GNSS_ML_OUTLIER" for code in codes),
                                   "ml": "GNSS_ML_OUTLIER" in codes, "combined": bool(codes)}
                    case_rows.append({"case": title, "seed": seed, "sample_id": raw["id"], "sim_time_s": sim.time,
                                      "values": nav, "truth": truth, "predictions": predictions,
                                      "decision_score": cleaned["ml_score"], "reason_codes": codes})
                    if truth:
                        first = sim.time if first is None else first
                        for variant in predictions:
                            if predictions[variant] and variant not in detected:
                                detected[variant] = sim.time
            if first is not None:
                events += 1
                for variant, time in detected.items():
                    delays[variant].append(time - first)
        rows.extend(case_rows)
        cases.append({"label": title, "samples": len(case_rows), "positive_samples": sum(row["truth"] for row in case_rows),
                      "metrics": {variant: metrics(case_rows, variant, [], 0) for variant in delays},
                      "recovered_at_end": all(row["values"]["fix_valid"] for row in case_rows if row["sim_time_s"] == 35)})
    return {"version": "gnss-receiver-effects-v1", "model": NAV_MODEL_VERSION, "training_seed": 43,
            "evaluation_seeds": [101, 202, 303, 404], "sample_count": len(rows),
            "methodology": "Five cases, four held-out seeds, 35s each. Strong degradation and retained-fix C/N0 disturbance are positive while observable, including fix reacquisition. Nominal, outside-area and small C/N0 variation are negative. Scenario-defined labels are synthetic assumptions, not field-calibrated criteria. Jamming and obstruction are not distinguished.",
            "metrics": {variant: metrics(rows, variant, delays[variant], events) for variant in delays},
            "cases": cases, "samples": rows}
