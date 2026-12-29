"""Cleaning -> explicit rules + fixed nominal ML -> space/time association.

Injection metadata is retained for audit only; detection never consults it.
"""
from collections import deque
import math
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

import numpy as np
from sklearn.ensemble import IsolationForest
from backend.common import SENSORS
from backend.geolocation import (MATCH_MHZ, POWER_RESIDUAL_DB, cross_fix, power_residual, pseudo_point,
                                 separation)
from backend.spectrum_plan import SPARE_LOOKBACK_S, apply_retune, check as plan_check, new_plan, recommend
from backend.config import (THRESHOLDS, RF_POWER_DBM, RF_FREQUENCY_LOW_MHZ, RF_FREQUENCY_HIGH_MHZ,
                            RF_SNR_DB, IR_TEMPERATURE_K, ML_THRESHOLD, SPACE_KM, TIME_S, QUIET_S, FRESHNESS_S,
                            GNSS_CN0_DBHZ, GNSS_FIX_AGE_S, GNSS_UNCERTAINTY_KM)
from backend.navigation import NAV_FEATURES, NAV_MODEL_VERSION, clean_navigation

FEATURES = {"RF": ["power_dbm", "frequency_mhz", "snr_db"], "IR": ["temperature_k"]}
LIMITS = {"power_dbm": (-160, 100), "frequency_mhz": (0, 100000),
          "snr_db": (-60, 100), "temperature_k": (150, 1000)}
MODEL_VERSION = "nominal-iforest-v1 / seed 42 / 512 samples"
SENSOR_BY_ID = {sensor["id"]: sensor for sensor in SENSORS}
SCENARIO_EPOCH = datetime(2026, 1, 1, 12, tzinfo=timezone.utc)
OPERATOR = "Operator (local)"
# Signals the plan can explain away: a friendly net seen on its own channel.


def plan_reason(reading):
    plan = reading["plan"]
    return {"code": "PLAN_CONFLICT", "field": "frequency_mhz", "observed": reading["values"]["frequency_mhz"],
            "operator": "on", "threshold": f"{plan['net_id']} {plan['assigned_mhz']}",
            "description": plan["detail"]}


def scenario_utc(sim_time_s):
    return (SCENARIO_EPOCH + timedelta(seconds=sim_time_s)).strftime("%Y-%m-%d %H:%MZ")


def train_models():
    rng = np.random.default_rng(42)
    samples = {
        "RF": rng.normal([-66, 1200, 23], [7, 2, 2.5], size=(512, 3)),
        "IR": rng.normal(296, 3, size=(512, 1)),
    }
    nav_rng = np.random.default_rng(43)
    samples["GNSS"] = np.column_stack((nav_rng.normal(43, 2, 512), nav_rng.uniform(0, 0.5, 512), nav_rng.uniform(0.02, 0.15, 512)))
    return {kind: IsolationForest(n_estimators=64, contamination=0.02, random_state=43 if kind == "GNSS" else 42,
                                   n_jobs=1).fit(data) for kind, data in samples.items()}


class Engine:
    def __init__(self, models=None):
        self.models = models if models is not None else train_models()
        self.readings = deque(maxlen=3600)
        self.incidents = deque(maxlen=150)
        self.latest = {}
        self.health = {}
        self.seen = set()
        self.seen_order = deque()
        self.stats = {"received": 0, "cleaned": 0, "rejected": 0, "duplicates": 0}
        self.next_incident = 1
        self.sim_time = 0
        self.quality_issues = deque(maxlen=30)
        self.late_count = 0
        self.association_candidates = deque(maxlen=3600)
        self.bearings = deque(maxlen=400)
        self.plan = new_plan()
        self.audit = []

    def quality_issue(self, raw, action, description, arrival):
        self.quality_issues.append({"id": str(raw.get("id", "unknown"))[:80],
                                   "sensor_id": str(raw.get("sensor_id", "unknown"))[:20],
                                   "action": action, "description": description, "arrival_s": arrival})

    def clean(self, raw):
        try:
            sensor = next(s for s in SENSORS if s["id"] == raw["sensor_id"])
            if raw["sensor_type"] != sensor["type"] or raw["kind"] not in ("health", "measurement"):
                return None
            if isinstance(raw["sim_time_s"], bool) or float(raw["sim_time_s"]) != int(raw["sim_time_s"]):
                return None
            x, y, timestamp = float(raw["x"]), float(raw["y"]), int(raw["sim_time_s"])
            if not (0 <= x <= 100 and 0 <= y <= 70 and timestamp >= 0):
                return None
            parsed = datetime.fromisoformat(raw["timestamp"])
            if parsed.tzinfo is None or not isinstance(raw["id"], str) or not raw["id"] or not isinstance(raw["values"], dict):
                return None
            values, changes, bearing_fields = {}, [], {}
            if raw["kind"] == "health":
                if type(raw["values"]["available"]) is not bool:
                    return None
                values["available"] = raw["values"]["available"]
                if "navigation" in raw["values"]:
                    if sensor["type"] != "IR":
                        return None
                    values["navigation"] = clean_navigation(raw["values"]["navigation"], timestamp)
            else:
                for key in FEATURES[sensor["type"]]:
                    original = raw["values"][key]
                    if isinstance(original, bool):
                        return None
                    value = float(original)
                    lo, hi = LIMITS[key]
                    if not math.isfinite(value) or not lo <= value <= hi:
                        return None
                    values[key] = round(value, 2)
                    if isinstance(original, str):
                        changes.append(f"{key}: numeric string converted")
                if sensor["type"] == "RF" and ("bearing_deg" in raw or "bearing_sigma_deg" in raw):
                    bearing, sigma = raw["bearing_deg"], raw["bearing_sigma_deg"]
                    if isinstance(bearing, bool) or isinstance(sigma, bool):
                        return None
                    bearing, sigma = float(bearing), float(sigma)
                    if not (math.isfinite(bearing) and 0 <= bearing <= 360 and math.isfinite(sigma) and 0 < sigma <= 45):
                        return None
                    bearing_fields = {"bearing_deg": round(bearing % 360, 2), "bearing_sigma_deg": sigma}
                if "geolocation_valid" in raw or "position_uncertainty_km" in raw:
                    if type(raw["geolocation_valid"]) is not bool:
                        return None
                    uncertainty = raw["position_uncertainty_km"]
                    if isinstance(uncertainty, bool) or not math.isfinite(float(uncertainty)) or not 0 <= float(uncertainty) <= 1000000:
                        return None
            location = {"position_uncertainty_km": round(float(raw["position_uncertainty_km"]), 2)} if "geolocation_valid" in raw else {}
            return {**raw, **location, **bearing_fields, "x": x, "y": y, "sim_time_s": timestamp,
                    "values": values, "raw_values": dict(raw["values"]), "cleaning": changes}
        except (KeyError, ValueError, TypeError, StopIteration, OverflowError):
            return None

    def evaluate(self, reading):
        reasons = []
        values = reading["values"]

        def rule(code, field, operator, threshold, description):
            reasons.append({"code": code, "field": field, "observed": values[field],
                            "operator": operator, "threshold": threshold, "description": description})

        if reading["kind"] == "health":
            if not values["available"]:
                rule("SENSOR_OUTAGE", "available", "==", False, "Simulator reports sensor unavailable; no measurements emitted.")
                return reasons, None
            if "navigation" in values:
                return self.evaluate_navigation(values["navigation"])
            return reasons, None
        if reading["sensor_type"] == "RF":
            if values["power_dbm"] > RF_POWER_DBM:
                rule("RF_POWER", "power_dbm", ">", RF_POWER_DBM, "Received RF power exceeds the nominal operating envelope.")
            if not RF_FREQUENCY_LOW_MHZ <= values["frequency_mhz"] <= RF_FREQUENCY_HIGH_MHZ:
                rule("RF_FREQUENCY", "frequency_mhz", "outside", [RF_FREQUENCY_LOW_MHZ, RF_FREQUENCY_HIGH_MHZ], "Observed frequency is outside the nominal reference envelope.")
            if values["snr_db"] < RF_SNR_DB:
                rule("RF_LOW_SNR", "snr_db", "<", RF_SNR_DB, "Low signal-to-noise ratio is consistent with degraded RF reception; cause is not established.")
        elif values["temperature_k"] > IR_TEMPERATURE_K:
            rule("IR_HEAT", "temperature_k", ">", IR_TEMPERATURE_K, "Brightness temperature exceeds the thermal threshold.")
        vector = [[values[key] for key in FEATURES[reading["sensor_type"]]]]
        score = float(self.models[reading["sensor_type"]].decision_function(vector)[0])
        if score < ML_THRESHOLD:
            reasons.append({"code": "ML_OUTLIER", "field": "decision_score", "observed": round(score, 4),
                            "operator": "<", "threshold": ML_THRESHOLD,
                            "description": "Isolation Forest flags an unusual measurement versus fixed synthetic nominal training data; this is not a probability or cause attribution."})
        return reasons, round(score, 4)

    def evaluate_navigation(self, values):
        reasons = []
        for code, field, operator, threshold, triggered, description in (
            ("GNSS_LOW_CN0", "cn0_dbhz", "<", GNSS_CN0_DBHZ, values["cn0_dbhz"] < GNSS_CN0_DBHZ,
             "GNSS signal quality is below the receiver threshold; interference or obstruction is possible, cause is not established."),
            ("GNSS_FIX_LOST", "fix_valid", "==", False, not values["fix_valid"],
             "No valid navigation fix. The aircraft continues its simulated flight and thermal collection; reported position is held at the last valid fix."),
            ("GNSS_FIX_AGE", "fix_age_s", ">", GNSS_FIX_AGE_S, values["fix_age_s"] > GNSS_FIX_AGE_S,
             "Last valid position fix is stale."),
            ("GNSS_UNCERTAINTY", "position_uncertainty_km", ">", GNSS_UNCERTAINTY_KM, values["position_uncertainty_km"] > GNSS_UNCERTAINTY_KM,
             "Estimated position uncertainty exceeds the fusion limit; precise cross-sensor association is withheld."),
        ):
            if triggered:
                reasons.append({"code": code, "field": field, "operator": operator, "threshold": threshold,
                                "observed": values[field], "description": description})
        score = float(self.models["GNSS"].decision_function([[values[key] for key in NAV_FEATURES]])[0])
        if score < ML_THRESHOLD:
            reasons.append({"code": "GNSS_ML_OUTLIER", "field": "decision_score", "observed": round(score, 4),
                            "operator": "<", "threshold": ML_THRESHOLD,
                            "description": "Navigation Isolation Forest flags unusual signal quality, fix age or uncertainty versus fixed nominal training data. This is not a probability or proof of jamming."})
        return reasons, round(score, 4)

    def process(self, raw, arrival_time_s=None):
        self.stats["received"] += 1
        if not isinstance(raw, dict):
            self.stats["rejected"] += 1
            return None
        try:
            arrival = float(arrival_time_s if arrival_time_s is not None else raw.get("received_at_sim_time_s", raw["sim_time_s"]))
            if not math.isfinite(arrival) or arrival < 0:
                raise ValueError("Invalid arrival time")
        except (KeyError, ValueError, TypeError):
            self.stats["rejected"] += 1
            return None
        if isinstance(raw.get("id"), str) and raw["id"] in self.seen:
            self.stats["duplicates"] += 1
            self.quality_issue(raw, "deduplicated", "Repeated source ID discarded; transport cursor still advanced.", arrival)
            return None
        reading = self.clean(raw)
        if reading is None:
            self.stats["rejected"] += 1
            self.quality_issue(raw, "rejected", "Required fields, sensor identity, finite numeric values or physical bounds failed validation.", arrival)
            return None
        self.stats["cleaned"] += 1
        self.seen.add(reading["id"])
        self.seen_order.append(reading["id"])
        if len(self.seen_order) > 10000:
            self.seen.remove(self.seen_order.popleft())
        self.advance(arrival)
        prior = self.health.get(reading["sensor_id"]) if reading["kind"] == "health" else self.latest.get(reading["sensor_id"])
        late = (arrival - reading["sim_time_s"] > FRESHNESS_S or
                (prior is not None and reading["sim_time_s"] < prior["sim_time_s"]))
        if late:
            self.late_count += 1
            self.quality_issue(raw, "archived_late", "Late reading retained as history; excluded from current incident association.", arrival)
        reasons, score = self.evaluate(reading)
        navigation = reading["kind"] == "health" and "navigation" in reading["values"] and reading["values"]["available"]
        reading.update(reasons=reasons, ml_score=score, model_version=NAV_MODEL_VERSION if navigation else MODEL_VERSION,
                       late=late, received_at_sim_time_s=arrival)
        reading["fusion_eligible"] = (reading.get("geolocation_valid", True) and
                                      reading.get("position_uncertainty_km", 0) <= GNSS_UNCERTAINTY_KM)
        if reading["kind"] == "measurement" and reading["sensor_type"] == "RF":
            self.geolocate(reading)
            reading["plan"] = plan_check(self.plan, reading)
            if reading["plan"]["status"] == "conflict":
                reasons.append(plan_reason(reading))
        if reading["kind"] == "health":
            if prior is None or reading["sim_time_s"] >= prior["sim_time_s"]:
                self.health[reading["sensor_id"]] = reading
        else:
            if prior is None or reading["sim_time_s"] >= prior["sim_time_s"]:
                self.latest[reading["sensor_id"]] = reading
            self.readings.append(reading)
        # A friendly net on its own channel, in (or possibly in) its own area, is expected traffic.
        explained = reading.get("plan", {}).get("status") in ("friendly", "possible")
        if explained and reasons:
            reading["plan"]["detail"] += " Friendly traffic, no incident raised."
        if reasons and not late and not explained:
            self.associate(reading)
        return reading

    def geolocate(self, reading):
        """Bearing-only report, or a cross-fix with another receiver on the same frequency."""
        if "bearing_deg" not in reading:
            reading["location"] = {"basis": "reported"}
            return
        sensor = SENSOR_BY_ID[reading["sensor_id"]]
        observer = {"x": reading["x"], "y": reading["y"]}
        line = {"x": reading["x"], "y": reading["y"], "bearing_deg": reading["bearing_deg"],
                "bearing_sigma_deg": reading["bearing_sigma_deg"], "range_km": sensor["range_km"],
                "power_dbm": reading["values"]["power_dbm"], "frequency_mhz": reading["values"]["frequency_mhz"],
                "sensor_id": reading["sensor_id"], "sim_time_s": reading["sim_time_s"], "id": reading["id"],
                "reading": reading}
        best = None
        for other in self.bearings:
            if (other["sensor_id"] == line["sensor_id"] or abs(other["sim_time_s"] - line["sim_time_s"]) > 1
                    or abs(other["frequency_mhz"] - line["frequency_mhz"]) > MATCH_MHZ):
                continue
            fix = cross_fix(line, other)
            if fix is None:
                continue
            residual = power_residual(fix, line, other)
            if residual <= POWER_RESIDUAL_DB and (best is None or residual < best[0]):
                best = (residual, fix, other)
        self.bearings.append(line)
        base = {"observer": observer, "bearing_deg": reading["bearing_deg"],
                "bearing_sigma_deg": reading["bearing_sigma_deg"], "range_km": sensor["range_km"]}
        if best is None:
            x, y = pseudo_point(observer, reading["bearing_deg"], sensor["range_km"])
            reading.update(x=x, y=y, location={**base, "basis": "bearing"})
            return
        residual, fix, other = best
        shared = {"basis": "cross-fix", "uncertainty_km": fix["uncertainty_km"], "ellipse": fix["ellipse"],
                  "crossing_deg": fix["crossing_deg"], "power_residual_db": round(residual, 1)}
        reading.update(x=fix["x"], y=fix["y"], location={
            **base, **shared, "partner": {"sensor_id": other["sensor_id"], "reading_id": other["id"],
                                          "bearing_deg": other["bearing_deg"], "observer": {"x": other["x"], "y": other["y"]}}})
        partner = other["reading"]
        if partner["location"]["basis"] == "bearing" and partner["sim_time_s"] == reading["sim_time_s"]:
            # Both bearings define the fix, so the earlier report gets it too.
            partner.update(x=fix["x"], y=fix["y"], location={
                **partner["location"], **shared, "partner": {"sensor_id": reading["sensor_id"], "reading_id": reading["id"],
                                                             "bearing_deg": reading["bearing_deg"], "observer": observer}})
            partner["plan"] = plan_check(self.plan, partner)

    def advance(self, time):
        self.sim_time = max(self.sim_time, time)
        # Keep a full event-time window, plus the permitted delivery skew.
        # Display recovery does not erase otherwise valid association evidence.
        self.association_candidates = deque(
            (candidate for candidate in self.association_candidates
             if self.sim_time - candidate["reading"]["sim_time_s"] <= TIME_S + FRESHNESS_S), maxlen=3600)
        for incident in self.incidents:
            if incident["status"] == "active" and self.sim_time - incident["last_seen_s"] > QUIET_S:
                incident["status"] = "resolved"

    def freshness(self):
        result = {}
        for sensor in SENSORS:
            sample = self.latest.get(sensor["id"])
            health = self.health.get(sensor["id"])
            age = None if sample is None else self.sim_time - sample["sim_time_s"]
            health_age = None if health is None else self.sim_time - health["sim_time_s"]
            result[sensor["id"]] = {"measurement_age_s": age, "health_age_s": health_age,
                                    "stale": age is None or age > FRESHNESS_S,
                                    "health_stale": health_age is None or health_age > FRESHNESS_S}
        return result

    def operator_status(self, connected=True):
        if not connected or not self.health:
            return {"level": "unknown", "label": "Unavailable", "reasons": ["Awaiting a connected pipeline and fresh sensor health."], "incident_ids": []}
        active = [i for i in self.incidents if i["status"] == "active"]
        high = [i for i in active if i["severity"] == "high"]
        selected = high or active
        reasons = []
        for incident in sorted(selected, key=lambda i: i["last_seen_s"], reverse=True)[:3]:
            for row in incident["representative_evidence"].values():
                for reason in row["reasons"]:
                    units = {"power_dbm": "dBm", "frequency_mhz": "MHz", "snr_db": "dB", "temperature_k": "K", "cn0_dbhz": "dB-Hz", "fix_age_s": "s", "position_uncertainty_km": "km"}
                    labels = {"power_dbm": "RF power", "frequency_mhz": "RF frequency", "snr_db": "RF SNR", "temperature_k": "IR temperature", "cn0_dbhz": "GNSS C/N₀", "fix_age_s": "GNSS fix age", "position_uncertainty_km": "position uncertainty"}
                    threshold = reason["threshold"]
                    if isinstance(threshold, list):
                        threshold = "–".join(map(str, threshold))
                    if reason["code"] == "SENSOR_OUTAGE":
                        current_health = self.health.get(row["sensor_id"])
                        recovered = (current_health is not None and current_health["values"]["available"]
                                     and current_health["sim_time_s"] > row["sim_time_s"])
                        text = (f"{row['sensor_id']} has resumed reporting; outage incident is in its recovery quiet period."
                                if recovered else f"{row['sensor_id']} reported unavailable at T+{row['sim_time_s']}s; measurements were suspended.")
                    elif reason["code"] == "GNSS_FIX_LOST":
                        current = self.health.get(row["sensor_id"], {}).get("values", {}).get("navigation", {})
                        text = (f"{row['sensor_id']}: navigation fix restored; incident is in its recovery quiet period."
                                if current.get("fix_valid") else f"{row['sensor_id']}: no valid GNSS fix at T+{row['sim_time_s']}s; position held at last valid fix and precise fusion withheld.")
                    elif reason["code"] == "PLAN_CONFLICT":
                        text = f"{row['sensor_id']}: {reason['description']}"
                    elif reason["code"].endswith("ML_OUTLIER"):
                        text = f"{row['sensor_id']}: anomaly score {reason['observed']} at T+{row['sim_time_s']}s was below {threshold}; score is not a probability."
                    else:
                        relation = {"<": "below", ">": "above", "outside": "outside"}[reason["operator"]]
                        text = (f"{row['sensor_id']}: {labels[reason['field']]} measured {reason['observed']} {units[reason['field']]} at T+{row['sim_time_s']}s, "
                                f"{relation} {threshold} {units[reason['field']]}.")
                    reasons.append(text)
        freshness = self.freshness()
        stale = [key for key, value in freshness.items() if value["stale"] or value["health_stale"]]
        recent_issues = [issue for issue in self.quality_issues if self.sim_time - issue["arrival_s"] <= QUIET_S]
        if high:
            level, label = "red", "High severity"
        elif active or stale or recent_issues:
            level, label = "yellow", "Attention"
        else:
            level, label = "green", "Normal"
        if stale:
            reasons.append(f"Fresh measurements or health unavailable from {', '.join(stale)} (freshness limit {FRESHNESS_S}s).")
        if recent_issues:
            reasons.append(f"Recent data quality handling: {recent_issues[-1]['action']} — {recent_issues[-1]['sensor_id']}.")
        pending = [i for i in active if i.get("deconfliction", {}) and i["deconfliction"]["status"] == "pending"]
        for incident in pending[:1]:
            reasons.insert(0, f"{incident['deconfliction']['net_id']}: {incident['deconfliction']['detail']} "
                              f"Recommendation awaiting operator decision ({incident['id']}).")
        lead = sorted(active, key=lambda i: (i["severity"] == "high", i["last_seen_s"]), reverse=True)
        focus = None if not lead else {"incident_id": lead[0]["id"], "title": lead[0]["title"],
                                       **{k: lead[0]["confidence"][k] for k in ("score", "method")}}
        return {"level": level, "label": label, "confidence": focus,
                "reasons": list(dict.fromkeys(reasons))[:6] or ["All sensors reporting fresh data; no active anomalies."],
                "incident_ids": [i["id"] for i in active], "as_of_s": self.sim_time}

    def associate(self, reading):
        is_health = reading["kind"] == "health"
        category = "navigation" if any(reason["code"].startswith("GNSS_") for reason in reading["reasons"]) else "health" if is_health else "signature"
        cross_matches = []
        if not is_health and reading["fusion_eligible"]:
            incidents_by_id = {incident["id"]: incident for incident in self.incidents}
            for candidate in self.association_candidates:
                other = candidate["reading"]
                incident = incidents_by_id.get(candidate["incident_id"])
                if incident is not None and "bearing" == other.get("location", {}).get("basis") != incident["location"].get("basis"):
                    continue  # The incident already has a better position than this bearing.
                if (incident is not None and other["fusion_eligible"] and other["sensor_type"] != reading["sensor_type"]
                        and abs(other["sim_time_s"] - reading["sim_time_s"]) <= TIME_S
                        and within(separation(other, reading)) and within(separation(incident, reading))):
                    cross_matches.append((incident, other))
        candidates = [i for i in self.incidents if i["status"] == "active"
                      and i["category"] == category
                      and abs(reading["sim_time_s"] - i["last_seen_s"]) <= TIME_S
                      and (is_health or (reading["fusion_eligible"] == i.get("fusion_eligible", True) and within(separation(reading, i))))
                      and (not is_health or reading["sensor_id"] in i["sensor_ids"])]
        paired = None
        if cross_matches:
            incident, paired = min(cross_matches, key=lambda match: (
                gap(separation(reading, match[0])),
                abs(reading["sim_time_s"] - match[1]["sim_time_s"])))
            if incident["status"] == "resolved":
                incident.update(status="active", reopened_at_s=self.sim_time,
                                reopened_count=incident.get("reopened_count", 0) + 1)
        elif candidates:
            incident = min(candidates, key=lambda i: gap(separation(reading, i)))
        else:
            incident = {"id": f"INC-{self.next_incident:03d}", "x": reading["x"], "y": reading["y"],
                        "first_seen_s": reading["sim_time_s"], "last_seen_s": reading["sim_time_s"],
                        "status": "active", "category": category, "fusion_eligible": reading["fusion_eligible"],
                        "sensor_ids": [], "rule_codes": [], "evidence": [], "representative_evidence": {},
                        "observation_count": 0, "correlation": None,
                        "location": dict(reading.get("location") or {"basis": "reported"})}
            self.next_incident += 1
            self.incidents.append(incident)
        # Capture actual cross-sensor evidence inside the time window, not merely
        # accumulated sensor membership. Store the first pair as a durable audit.
        others = ([paired] if paired is not None else [e for e in incident["representative_evidence"].values()
                  if e["sensor_type"] != reading["sensor_type"] and e["fusion_eligible"] and reading["fusion_eligible"]
                  and abs(e["sim_time_s"] - reading["sim_time_s"]) <= TIME_S
                  and within(separation(e, reading))])
        other = others[-1] if others else None
        bearing_only = other is not None and "bearing" in (other.get("location", {}).get("basis"),
                                                           reading.get("location", {}).get("basis"))
        current = incident["correlation"]
        # A position-to-position pair replaces an earlier bearing-only pair.
        upgrade = current is not None and current.get("geometry") == "line of bearing" and not bearing_only
        if others and not is_health and (current is None or upgrade):
            incident["correlation"] = {"evidence_ids": [other["id"], reading["id"]],
                                       "evidence": [other, reading],
                                       "delta_s": abs(other["sim_time_s"] - reading["sim_time_s"]),
                                       "distance_km": round(separation(other, reading), 2),
                                       "geometry": "line of bearing" if bearing_only else "position",
                                       "window_s": TIME_S, "radius_km": SPACE_KM}
        if not is_health:
            self.refine_location(incident, reading)
        incident["first_seen_s"] = min(incident["first_seen_s"], reading["sim_time_s"])
        incident["last_seen_s"] = max(incident["last_seen_s"], reading["sim_time_s"])
        if reading["sensor_id"] not in incident["sensor_ids"]:
            incident["sensor_ids"].append(reading["sensor_id"])
        incident["rule_codes"] = sorted(set(incident["rule_codes"]) | {r["code"] for r in reading["reasons"]})
        incident["evidence"] = (incident["evidence"] + [reading])[-32:]
        incident["representative_evidence"][reading["sensor_id"]] = reading
        incident["observation_count"] += 1
        incident["severity"] = "high" if category == "health" or "GNSS_FIX_LOST" in incident["rule_codes"] or incident["correlation"] else "medium"
        incident["title"] = (f"{reading['sensor_id']} navigation degraded" if category == "navigation" else
                             f"{reading['sensor_id']} unavailable" if is_health else
                             "Correlated RF / IR signature" if incident["correlation"] else
                             "RF signature anomaly" if any(SENSOR_BY_ID[s]["type"] == "RF" for s in incident["sensor_ids"])
                             else "Thermal signature anomaly")
        if reading.get("plan", {}).get("status") == "conflict" and incident.get("deconfliction") is None:
            self.raise_deconfliction(incident, reading)
        if category == "signature" and incident["location"].get("basis") != "bearing" and "imagery" not in incident:
            self.attach_imagery(incident)
        incident["confidence"] = confidence(incident)
        if not is_health and reading["fusion_eligible"]:
            self.association_candidates.append({"incident_id": incident["id"], "reading": reading})

    def refine_location(self, incident, reading):
        """Best current position: IR geolocation if available, else the averaged RF cross-fix."""
        location = reading.get("location") or {"basis": "reported"}
        if location.get("basis") == "cross-fix":
            fix = incident.get("rf_fix")
            cuts = 1 if fix is None else fix["cuts"] + 1
            x = reading["x"] if fix is None else fix["x"] + (reading["x"] - fix["x"]) / cuts
            y = reading["y"] if fix is None else fix["y"] + (reading["y"] - fix["y"]) / cuts
            single = location["ellipse"]
            shrink = 1 / math.sqrt(cuts)
            incident["rf_fix"] = {"x": round(x, 3), "y": round(y, 3), "cuts": cuts,
                                  "uncertainty_km": round(location["uncertainty_km"] * shrink, 2),
                                  "ellipse": {"major_km": round(single["major_km"] * shrink, 2),
                                              "minor_km": round(single["minor_km"] * shrink, 2),
                                              "orientation_deg": single["orientation_deg"]},
                                  "receivers": sorted({reading["sensor_id"], location["partner"]["sensor_id"]})}
        if reading["sensor_type"] == "IR" and reading["fusion_eligible"]:
            incident.update(x=reading["x"], y=reading["y"], location={"basis": "ir"})
        elif incident["location"].get("basis") != "ir":
            if incident.get("rf_fix"):
                fix = incident["rf_fix"]
                incident.update(x=fix["x"], y=fix["y"], location={"basis": "cross-fix", "uncertainty_km": fix["uncertainty_km"]})
            elif incident["location"].get("basis") == "bearing" and location.get("basis") != "bearing":
                incident.update(x=reading["x"], y=reading["y"], location=dict(location))
        if "imagery" in incident:
            incident["imagery"]["archive"]["center"] = {"x": incident["x"], "y": incident["y"]}

    def recent_frequencies(self):
        return [r["values"]["frequency_mhz"] for r in self.readings
                if r["sensor_type"] == "RF" and self.sim_time - r["sim_time_s"] <= SPARE_LOOKBACK_S]

    def raise_deconfliction(self, incident, reading):
        plan = reading["plan"]
        incident["deconfliction"] = {
            "net_id": plan["net_id"], "net_name": plan["net_name"], "assigned_mhz": plan["assigned_mhz"],
            "observed_mhz": reading["values"]["frequency_mhz"], "detail": plan["detail"],
            "raised_at_s": reading["sim_time_s"], "plan_version": self.plan["version"],
            "recommendation": recommend(self.plan, plan["net_id"], self.recent_frequencies()),
            "status": "pending"}

    def log(self, action, incident_id, detail):
        self.audit.append({"seq": len(self.audit) + 1, "sim_time_s": self.sim_time, "utc": scenario_utc(self.sim_time),
                           "action": action, "incident_id": incident_id, "detail": detail, "by": OPERATOR})

    def find_incident(self, incident_id):
        incident = next((i for i in self.incidents if i["id"] == incident_id), None)
        if incident is None:
            raise KeyError(incident_id)
        return incident

    def decide(self, incident_id, decision):
        """Operator approves or rejects a deconfliction recommendation."""
        incident = self.find_incident(incident_id)
        item = incident.get("deconfliction")
        if item is None or item["status"] != "pending":
            raise ValueError("No pending recommendation for this incident")
        recommendation = item["recommendation"]
        if decision == "approve" and recommendation["action"] == "retune":
            apply_retune(self.plan, recommendation["net_id"], recommendation["to_mhz"], self.sim_time)
            detail = f"{recommendation['summary']}. Plan v{self.plan['version'] - 1} → v{self.plan['version']}."
        elif decision == "approve":
            detail = f"Escalation acknowledged for {recommendation['net_id']}."
        else:
            detail = f"Rejected: {recommendation['summary']}. Plan unchanged (v{self.plan['version']})."
        item.update(status="approved" if decision == "approve" else "rejected", decided_at_s=self.sim_time, decided_by=OPERATOR)
        self.log("Deconfliction approved" if decision == "approve" else "Deconfliction rejected", incident_id, detail)
        return item

    def attach_imagery(self, incident):
        number = int(incident["id"].split("-")[1])
        captured = self.sim_time - (2 + number % 4) * 86400 - (number * 4111) % 20000
        incident["imagery"] = {
            "archive": {"captured_s": captured, "captured_utc": scenario_utc(captured),
                        "age_days": round((self.sim_time - captured) / 86400, 1),
                        "source": "Commercial EO archive (simulated)", "gsd_m": 0.5,
                        "cloud_cover_pct": 3 + number * 7 % 15,
                        "center": {"x": incident["x"], "y": incident["y"]}},
            "available_at_s": self.sim_time + 5, "tasking": None}

    def task_imagery(self, incident_id):
        incident = self.find_incident(incident_id)
        imagery = incident.get("imagery")
        if imagery is None:
            raise ValueError("No located incident to image")
        if imagery["tasking"] is not None:
            raise ValueError("Collection already requested")
        number = int(incident_id.split("-")[1])
        wait = 5400 + (number * 2333) % 9000
        imagery["tasking"] = {"requested_at_s": self.sim_time, "requested_utc": scenario_utc(self.sim_time),
                              "next_pass_utc": scenario_utc(self.sim_time + wait), "wait_s": wait,
                              "status": "Queued for next pass", "center": {"x": incident["x"], "y": incident["y"]}}
        self.log("EO collection requested", incident_id,
                 f"New image of {incident['x']:.1f} E / {incident['y']:.1f} S. Next pass {imagery['tasking']['next_pass_utc']}.")
        return imagery["tasking"]

    def snapshot(self):
        return {"incidents": list(reversed(self.incidents)), "telemetry": list(self.readings)[-180:],
                "frequency_plan": self.plan, "audit": list(reversed(self.audit)),
                "latest": self.latest, "sensor_health": self.health, "cleaning": self.stats,
                "thresholds": THRESHOLDS,
                "navigation_model": {"version": NAV_MODEL_VERSION, "algorithm": "IsolationForest", "features": NAV_FEATURES,
                                     "threshold": ML_THRESHOLD, "training_seed": 43, "training_samples": 512},
                "quality": {"late": self.late_count, "freshness_limit_s": FRESHNESS_S,
                            "sensors": self.freshness(), "recent": list(reversed(self.quality_issues))},
                "model": {"version": MODEL_VERSION, "algorithm": "IsolationForest", "threshold": ML_THRESHOLD,
                          "features": FEATURES, "training": "512 seeded nominal synthetic samples per modality; fixed at startup"},
                "correlation_config": {"radius_km": SPACE_KM, "window_s": TIME_S, "resolve_after_quiet_s": QUIET_S,
                                       "resolved_incidents_can_reassociate": True}}



def within(distance):
    return distance is not None and distance <= SPACE_KM


def gap(distance):
    return math.inf if distance is None else distance


CONFIDENCE_FEATURES = ["rf_ir_agree", "rf_receivers", "located", "frequency_anomaly", "power_or_heat",
                       "low_snr", "ml_flag", "log_observations"]
try:
    CONFIDENCE_MODEL = json.loads((Path(__file__).with_name("confidence_model.json")).read_text(encoding="utf-8"))
except (OSError, ValueError):
    CONFIDENCE_MODEL = None
if CONFIDENCE_MODEL is not None and CONFIDENCE_MODEL.get("features") != CONFIDENCE_FEATURES:
    CONFIDENCE_MODEL = None  # Stale model file: rerun scripts.calibrate_confidence.


def confidence_features(incident):
    codes = set(incident["rule_codes"])
    receivers = [s for s in incident["sensor_ids"] if SENSOR_BY_ID[s]["type"] == "RF"]
    located = bool(incident.get("rf_fix")) or any(
        e["sensor_type"] == "IR" and e.get("fusion_eligible", True) for e in incident["representative_evidence"].values())
    return {"rf_ir_agree": 1.0 if incident["correlation"] else 0.0,
            "rf_receivers": float(len(receivers)),
            "located": 1.0 if located else 0.0,
            "frequency_anomaly": 1.0 if codes & {"RF_FREQUENCY", "PLAN_CONFLICT"} else 0.0,
            "power_or_heat": 1.0 if codes & {"RF_POWER", "IR_HEAT"} else 0.0,
            "low_snr": 1.0 if "RF_LOW_SNR" in codes else 0.0,
            "ml_flag": 1.0 if "ML_OUTLIER" in codes else 0.0,
            "log_observations": math.log1p(incident["observation_count"])}


def confidence(incident):
    """Confidence score 0-1: logistic model calibrated on simulated training runs."""
    if incident["category"] == "health":
        return {"score": 0.99, "basis": ["Sensor reported its own outage"], "method": "sensor self-report"}
    if incident["category"] == "navigation":
        lost = "GNSS_FIX_LOST" in incident["rule_codes"]
        return {"score": 0.95 if lost else 0.7, "method": "receiver telemetry",
                "basis": ["Receiver reports no valid fix" if lost else "Degraded GNSS signal quality, fix retained"]}
    features = confidence_features(incident)
    basis = []
    if features["rf_ir_agree"]:
        basis.append("RF and IR agree in time and place")
    elif features["rf_receivers"] > 1:
        basis.append("Heard by two RF receivers")
    else:
        basis.append("Single sensor")
    fix = incident.get("rf_fix")
    if fix:
        basis.append(f"RF fix ±{fix['uncertainty_km']} km")
    elif incident["location"].get("basis") == "bearing":
        basis.append("Bearing only, no position")
    elif features["located"]:
        basis.append("Located by IR")
    if features["frequency_anomaly"]:
        basis.append("Off-plan or friendly-channel frequency")
    rule_breach = features["frequency_anomaly"] or features["power_or_heat"] or features["low_snr"]
    if rule_breach and features["ml_flag"]:
        basis.append("Rules and ML agree")
    elif features["ml_flag"]:
        basis.append("ML only, no rule breached")
    basis.append(f"{incident['observation_count']} observations")
    if CONFIDENCE_MODEL is None:
        score = (features["rf_ir_agree"] + features["located"] + rule_breach + features["ml_flag"]) / 4
        return {"score": round(score, 2), "basis": basis, "method": "uncalibrated fallback"}
    z = CONFIDENCE_MODEL["intercept"] + sum(CONFIDENCE_MODEL["coefficients"][name] * features[name]
                                            for name in CONFIDENCE_FEATURES)
    # Never show certainty: clip to 0.01-0.99.
    score = min(0.99, max(0.01, 1 / (1 + math.exp(-z))))
    return {"score": round(score, 2), "basis": basis, "method": CONFIDENCE_MODEL["version"]}
