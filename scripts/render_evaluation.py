"""Render saved evaluation data into a concise, static explanation."""
from html import escape
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NAMES = {"rules": "Threshold rules", "ml": "Machine learning", "combined": "Rules + ML"}


def render_report(report):
    def count(value):
        return f"{value:,}"

    def percent(value):
        return "—" if value is None else f"{100 * value:.1f}%"

    def summary_rows(metrics):
        return "".join(f"<tr class='{'combined-row' if variant == 'combined' else ''}'><th scope='row'>{NAMES[variant]}</th><td>{count(m['tp'])}</td><td>{count(m['fn'])}</td><td>{count(m['fp'])}</td></tr>" for variant, m in metrics.items())

    def outcome(m):
        return f"{m['tp']} caught / {m['fn']} missed / {m['fp']} false alarms"

    rules, combined = report["metrics"]["rules"], report["metrics"]["combined"]
    navigation = report["navigation"]
    nav = navigation["metrics"]["combined"]
    failures = []
    explanations = {
        "benign_warming": ("Modest warming raises false alarms", "The test treats a 20 K increase as normal. The IR model learned a narrow temperature range and flags this change anyway."),
        "weak_rf": ("Small RF changes are missed", "A 5 dB increase stays below the explicit power threshold and is not reliably flagged by the model."),
    }
    for case in report["cases"]:
        result = case["metrics"]["combined"]
        if result["fp"] or result["fn"]:
            title, explanation = explanations.get(case["id"], (case["label"], "This case needs further investigation before changing the detector."))
            failures.append(f"<article><h3>{escape(title)}</h3><p>{escape(explanation)}</p><b>{result['fn']} missed readings · {result['fp']} false alarms</b></article>")
    cases = "".join(f"<tr><th scope='row'>{escape(case['label'])}<small>{case['readings']} readings; {case['positive_readings']} abnormal</small></th>" + "".join(f"<td>{outcome(case['metrics'][variant])}</td>" for variant in NAMES) + "</tr>" for case in report["cases"])
    nav_cases = "".join(f"<tr><th scope='row'>{escape(case['label'])}</th><td>{case['positive_samples']} / {case['samples']}</td><td>{outcome(case['metrics']['combined'])}</td><td>{'Yes' if case['recovered_at_end'] else 'No'}</td></tr>" for case in navigation["cases"])
    association = "".join(f"<tr><th scope='row'>{escape(case['label'])}</th><td>{case['ir_time_offset_s']}s / {case['ir_offset_east_km']} km east</td><td>{case['rf_duration_s']}s / {case['ir_duration_s']}s</td><td>{'Yes' if case['observed_correlation'] else 'No'}</td><td>{'—' if not case['pair'] else str(case['pair']['distance_km']) + ' km / ' + str(case['pair']['delta_s']) + 's'}</td><td>{'Pass' if case['pass'] else 'Fail'}</td></tr>" for case in report["association_cases"])
    metric_rows = "".join(f"<tr><th scope='row'>{NAMES[variant]}</th><td>{percent(m['precision'])}</td><td>{percent(m['recall'])}</td><td>{percent(m['f1'])}</td><td>{m['detected_events']} / {m['observable_events']}</td><td>{'—' if m['median_detection_delay_s'] is None else str(m['median_detection_delay_s']) + ' / ' + str(m['p95_detection_delay_s']) + 's'}</td></tr>" for variant, m in report["metrics"].items())
    sources = "".join(f"<tr><th><a href='/reference/{escape(name)}.txt'>{escape(name)}</a></th><td class='hash'>{digest}</td></tr>" for name, digest in report["source_sha256"].items())
    replacements = {
        "CAUGHT": count(combined["tp"]), "ABNORMAL": count(combined["tp"] + combined["fn"]),
        "MISSED": count(combined["fn"]), "FALSE_ALARMS": count(combined["fp"]),
        "NORMAL": count(combined["tn"] + combined["fp"]), "SAMPLE_COUNT": count(report["sample_count"]),
        "SCENARIO_COUNT": report["scenario_count"], "RUN_COUNT": len(report["evaluation_seeds"]),
        "EXTRA_CAUGHT": combined["tp"] - rules["tp"], "EXTRA_FALSE": combined["fp"] - rules["fp"],
        "SUMMARY_ROWS": summary_rows(report["metrics"]), "CASE_ROWS": cases, "FAILURE_CARDS": "".join(failures),
        "NAV_CAUGHT": nav["tp"], "NAV_ABNORMAL": nav["tp"] + nav["fn"], "NAV_MISSED": nav["fn"],
        "NAV_FALSE": nav["fp"], "NAV_NORMAL": nav["tn"] + nav["fp"], "NAV_SAMPLES": navigation["sample_count"],
        "NAV_SUMMARY_ROWS": summary_rows(navigation["metrics"]), "NAV_CASE_ROWS": nav_cases,
        "ASSOCIATION_PASSED": sum(case["pass"] for case in report["association_cases"]),
        "ASSOCIATION_TOTAL": len(report["association_cases"]), "ASSOCIATION_ROWS": association,
        "METRIC_ROWS": metric_rows, "SOURCE_ROWS": sources, "DATASET_HASH": report["dataset_sha256"],
        "MODEL": escape(report["model"]), "THRESHOLD_VERSION": escape(report["threshold_version"]),
        "ML_THRESHOLD": report["ml_threshold"], "PYTHON": report["environment"]["python"],
        "SKLEARN": report["environment"]["scikit_learn"], "NUMPY": report["environment"]["numpy"],
    }
    content = (ROOT / "docs/evaluation-template.html").read_text(encoding="utf-8")
    for name, value in replacements.items():
        content = content.replace(f"@@{name}@@", str(value))
    if "@@" in content:
        raise ValueError("Unresolved evaluation placeholder")
    return content
