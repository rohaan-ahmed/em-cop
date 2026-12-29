"""Build the static walkthrough and allowlisted source snapshots, offline."""
import hashlib
from html import escape
import json
from pathlib import Path

from backend.config import THRESHOLDS, THRESHOLD_VERSION, RF_SNR_DB, ML_THRESHOLD, SPACE_KM, TIME_S, QUIET_S, FRESHNESS_S
from backend.engine import LIMITS

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "frontend/public"
SOURCES = (
    "backend/config.py", "backend/common.py", "backend/simulation.py", "backend/ingestion.py",
    "backend/analytics.py", "backend/engine.py", "scripts/evaluate.py", "scripts/replay.py",
    "tests/test_pipeline.py", "tests/test_quality_and_motion.py", "tests/test_offsets.py",
    "backend/navigation.py", "scripts/navigation_evaluation.py", "tests/test_navigation.py",
    "scripts/render_evaluation.py", "docs/evaluation-template.html",
    "backend/geolocation.py", "backend/spectrum_plan.py", "tests/test_geolocation_and_plan.py",
    "scripts/calibrate_confidence.py", "backend/confidence_model.json",
)


def main():
    explanations = {"RF_POWER": "Received power outside the nominal envelope", "RF_FREQUENCY": "Departure from nominal carrier frequency",
                    "RF_LOW_SNR": "Degraded RF reception", "IR_HEAT": "Elevated brightness temperature",
                    "GNSS_LOW_CN0": "Degraded aircraft GNSS reception", "GNSS_FIX_AGE": "Stale position fix", "GNSS_UNCERTAINTY": "Precise fusion withheld"}
    rules = []
    for kind in ("RF", "IR", "GNSS"):
        for rule in THRESHOLDS[kind]:
            value = rule["value"]
            shown = "–".join(map(str, value)) if isinstance(value, list) else str(value)
            rules.append(f"<tr><th>{rule['code']}</th><td>{escape(rule['operator'])} {shown} {rule['unit']}</td><td>{explanations[rule['code']]}</td></tr>")
    units = {"power_dbm": "dBm", "frequency_mhz": "MHz", "snr_db": "dB", "temperature_k": "K"}
    cleaning = "".join(f"<tr><th>{field}</th><td>{limits[0]} to {limits[1]}</td><td>{units[field]}</td></tr>" for field, limits in LIMITS.items())
    report = json.loads((PUBLIC / "evaluation-report.json").read_text(encoding="utf-8"))
    combined, rules_only = report["metrics"]["combined"], report["metrics"]["rules"]
    replacements = {"CLEANING_ROWS": cleaning, "RULE_ROWS": "".join(rules), "FRESHNESS": FRESHNESS_S,
                    "QUIET": QUIET_S, "SPACE": SPACE_KM, "TIME": TIME_S, "ML_THRESHOLD": ML_THRESHOLD,
                    "THRESHOLD_VERSION": THRESHOLD_VERSION, "RF_SNR": RF_SNR_DB,
                    "SAMPLE_COUNT": f"{report['sample_count']:,}", "EXTRA_TP": combined["tp"] - rules_only["tp"],
                    "EXTRA_FP": combined["fp"] - rules_only["fp"]}
    content = (ROOT / "docs/pipeline-template.html").read_text(encoding="utf-8")
    for key, value in replacements.items():
        content = content.replace(f"@@{key}@@", str(value))
    if "@@" in content:
        raise ValueError("Unresolved walkthrough placeholder")
    PUBLIC.mkdir(parents=True, exist_ok=True)
    (PUBLIC / "pipeline.html").write_text(content, encoding="utf-8")
    manifest = {"purpose": "Allowlisted implementation snapshot for independent inspection", "hash_format": "SHA-256, LF-normalized UTF-8", "files": {}}
    for source in SOURCES:
        value = (ROOT / source).read_bytes().replace(b"\r\n", b"\n")
        target = PUBLIC / "reference" / (source + ".txt")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(value)
        manifest["files"][source] = hashlib.sha256(value).hexdigest()
    (PUBLIC / "reference/manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Built static pipeline walkthrough and {len(SOURCES)} source snapshots.")


if __name__ == "__main__":
    main()
