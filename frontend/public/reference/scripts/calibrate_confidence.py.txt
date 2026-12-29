"""Fit the incident confidence score on simulated training runs.

Run: python -m scripts.calibrate_confidence
Writes backend/confidence_model.json. Training seeds are separate from the
detector's training seed (42) and the held-out evaluation seeds (101-404).

Each active incident is sampled every simulated second. Its label is ground
truth from the simulator: real if any evidence came from an injected anomaly,
false if it was raised by nominal noise or a benign change. Labels never enter
the detector. A logistic regression maps incident evidence to a 0-1 score.
"""
import json
import math
from pathlib import Path
import random

import numpy as np
from sklearn.linear_model import LogisticRegression

from backend.common import Injection
from backend.engine import CONFIDENCE_FEATURES, Engine, confidence_features, train_models
from backend.simulation import Simulation

ROOT = Path(__file__).resolve().parents[1]
TRAINING_SEEDS = range(1000, 1060)
VERSION = "confidence-logit-v1"


def scenario(rng):
    """One random training scenario: (injection kwargs or None, real threat activity?).

    Real: emitters off the frequency plan, RF + heat signatures, jammers, some hot spots.
    Nuisance: commercial emitters on nominal frequencies, benign hot spots and warming.
    Single-sensor alerts are deliberately ambiguous, as they are in practice.
    """
    point = {"x": round(rng.uniform(40, 70), 1), "y": round(rng.uniform(30, 52), 1)}
    kind = rng.choice(["combined", "combined", "off_plan", "weak_off_plan", "jammer",
                       "hot_spot", "hot_spot", "commercial", "commercial", "warming", "nominal"])
    if kind == "combined":
        return {**point, "rf_power_delta_db": rng.choice([20, 30]), "frequency_mhz": rng.choice([1300, 1335]),
                "ir_temperature_delta_k": rng.choice([50, 70, 90])}, True
    if kind == "off_plan":
        return {**point, "rf_power_delta_db": rng.choice([10, 25]), "frequency_mhz": rng.choice([1300, 1335, 1080])}, True
    if kind == "weak_off_plan":
        return {**point, "rf_power_delta_db": rng.choice([2, 5]), "frequency_mhz": rng.choice([1285, 1300])}, True
    if kind == "jammer":
        return {**point, "kind": "interference", "rf_power_delta_db": rng.choice([15, 25]),
                "snr_delta_db": rng.choice([-16, -22])}, True
    if kind == "hot_spot":
        return {**point, "ir_temperature_delta_k": rng.choice([45, 60, 80])}, rng.random() < 0.4
    if kind == "commercial":
        return {**point, "rf_power_delta_db": rng.choice([15, 20, 28])}, False
    if kind == "warming":
        return {**point, "ir_temperature_delta_k": rng.choice([12, 18, 24])}, False
    return None, False


def collect(models):
    rows, labels = [], []
    for seed in TRAINING_SEEDS:
        rng = random.Random(seed)
        simulation, engine = Simulation(seed=seed), Engine(models)
        injections = []
        for _ in range(3):
            kwargs, real = scenario(rng)
            if kwargs:
                event = simulation.inject(Injection(**kwargs, delay_s=rng.randint(1, 30), duration_s=rng.randint(6, 25)))
                injections.append((event["id"], real))
        real_ids = {event_id for event_id, real in injections if real}
        for _ in range(70):
            for raw in simulation.tick():
                engine.process(raw)
            for incident in engine.incidents:
                if incident["status"] != "active" or incident["category"] != "signature":
                    continue
                truth = any(set(e["injection_ids"]) & real_ids for e in incident["evidence"])
                features = confidence_features(incident)
                rows.append([features[name] for name in CONFIDENCE_FEATURES])
                labels.append(int(truth))
    return np.array(rows), np.array(labels)


def reliability(probabilities, labels, bins=5):
    edges = np.linspace(0, 1, bins + 1)
    table = []
    for low, high in zip(edges, edges[1:]):
        mask = (probabilities >= low) & (probabilities < high if high < 1 else probabilities <= high)
        if mask.sum():
            table.append({"bin": f"{low:.1f}-{high:.1f}", "samples": int(mask.sum()),
                          "mean_score": round(float(probabilities[mask].mean()), 3),
                          "observed_real_rate": round(float(labels[mask].mean()), 3)})
    return table


def main():
    models = train_models()
    x, y = collect(models)
    model = LogisticRegression(C=1.0, max_iter=1000).fit(x, y)
    p = model.predict_proba(x)[:, 1]
    brier = float(np.mean((p - y) ** 2))
    result = {
        "version": VERSION,
        "features": CONFIDENCE_FEATURES,
        "coefficients": {name: round(float(c), 4) for name, c in zip(CONFIDENCE_FEATURES, model.coef_[0])},
        "intercept": round(float(model.intercept_[0]), 4),
        "training": {"seeds": f"{TRAINING_SEEDS.start}-{TRAINING_SEEDS.stop - 1}", "incident_samples": int(len(y)),
                     "real": int(y.sum()), "false": int(len(y) - y.sum()), "brier_score": round(brier, 4),
                     "reliability": reliability(p, y)},
        "meaning": "Share of incidents with this evidence that were real in simulated training runs. Recalibrate on real data.",
    }
    path = ROOT / "backend/confidence_model.json"
    path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {path.name}: {len(y)} samples, {int(y.sum())} real, Brier {brier:.3f}")
    for row in result["training"]["reliability"]:
        print(row)


if __name__ == "__main__":
    main()
