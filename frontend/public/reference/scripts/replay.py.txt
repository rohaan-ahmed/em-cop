"""75 simulated seconds in-process, with assertions and an auditable report.

Run as `python -m scripts.replay [--output docs/demo-report.json]`.
Uses the exact same simulation and engine classes as the streaming services.
"""
import argparse
import json
from pathlib import Path
from backend.engine import Engine
from backend.simulation import Simulation


def replay():
    sim, engine = Simulation(), Engine()
    sim.demo()
    for _ in range(75):
        for row in sim.tick():
            engine.process(row)
    incidents = list(engine.incidents)
    assert len(incidents) == 3, f"Expected 3 incidents, got {len(incidents)}"
    assert incidents[0]["correlation"] is not None
    assert incidents[1]["sensor_ids"] == ["RF-01", "RF-03"]
    assert incidents[2]["category"] == "health"
    assert all(i["status"] == "resolved" for i in incidents)
    return {"scenario": "Veyra / three-stage demo", "seed": 42, "simulated_seconds": sim.time,
            "cleaning": engine.stats, "model": engine.snapshot()["model"],
            "incidents": [{k: v for k, v in i.items() if k not in ("evidence", "representative_evidence", "correlation")}
                          | {"correlation": None if not i["correlation"] else {
                              k: v for k, v in i["correlation"].items() if k != "evidence"},
                             "sample_evidence": list(i["representative_evidence"].values())} for i in incidents],
            "result": "PASS / all three incidents detected and recovered"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = json.dumps(replay(), indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(report + "\n", encoding="utf-8")
        print(f"PASS: wrote deterministic demo report to {args.output}")
    else:
        print(report)
