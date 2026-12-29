"""Simplified receiver effects; truth stays inside the simulation, never a detector input."""
import math
import random

from backend.common import sensors_at
from backend.config import GNSS_CN0_DBHZ, GNSS_REACQUIRE_S

NAV_FEATURES = ["cn0_dbhz", "fix_age_s", "position_uncertainty_km"]
NAV_LIMITS = {"cn0_dbhz": (0, 65), "fix_age_s": (0, 1000000), "position_uncertainty_km": (0, 1000000)}
NAV_MODEL_VERSION = "gnss-iforest-v1 / seed 43 / 512 nominal samples"


def clean_navigation(raw, time):
    if not isinstance(raw, dict) or type(raw["fix_valid"]) is not bool or type(raw["reacquiring"]) is not bool:
        raise ValueError("Invalid navigation flags")
    values = {}
    for key, (low, high) in NAV_LIMITS.items():
        original = raw[key]
        if isinstance(original, bool) or not math.isfinite(float(original)) or not low <= float(original) <= high:
            raise ValueError("Invalid navigation measurement")
        values[key] = round(float(original), 2)
    position = raw["reported_position"]
    for key, high in (("x", 100), ("y", 70)):
        if isinstance(position[key], bool) or not math.isfinite(float(position[key])) or not 0 <= float(position[key]) <= high:
            raise ValueError("Invalid navigation position")
    last_fix = raw["last_fix_s"]
    if isinstance(last_fix, bool) or not isinstance(last_fix, int) or not 0 <= last_fix <= time:
        raise ValueError("Invalid last fix time")
    if values["fix_age_s"] != time - last_fix or (raw["fix_valid"] and values["fix_age_s"] != 0):
        raise ValueError("Inconsistent fix age")
    return {**values, "fix_valid": raw["fix_valid"], "reacquiring": raw["reacquiring"], "last_fix_s": last_fix,
            "reported_position": {key: float(position[key]) for key in ("x", "y")}}


class Navigation:
    def __init__(self, seed):
        self.rng = random.Random(seed + 9271)
        aircraft = sensors_at(0)[1]
        self.last_position = {"x": aircraft["x"], "y": aircraft["y"]}
        self.last_fix_s = 0
        self.valid = True
        self.good_ticks = 0
        self.telemetry = self._telemetry(43, 0)

    def _telemetry(self, cn0, time):
        age = time - self.last_fix_s
        return {"cn0_dbhz": round(cn0, 2), "fix_valid": self.valid, "fix_age_s": age,
                "position_uncertainty_km": round(0.03 + 0.25 * age, 2),
                "reported_position": dict(self.last_position), "last_fix_s": self.last_fix_s,
                "reacquiring": not self.valid and self.good_ticks > 0}

    def update(self, aircraft, events, time):
        contributors = [event for event in events if event["kind"] == "gnss_jamming" and
                        math.hypot(aircraft["x"] - event["x"], aircraft["y"] - event["y"]) <= event["gnss_radius_km"]]
        # Uniform circular receiver-effects area. No propagation or waveform claim.
        severity = max((event["gnss_severity"] for event in contributors), default=0)
        cn0 = max(0, 43 + self.rng.gauss(0, 0.5) - 35 * severity)
        if cn0 < GNSS_CN0_DBHZ:
            self.valid, self.good_ticks = False, 0
        elif not self.valid:
            self.good_ticks += 1
            if self.good_ticks >= GNSS_REACQUIRE_S:
                self.valid = True
        if self.valid:
            self.last_position = {"x": aircraft["x"], "y": aircraft["y"]}
            self.last_fix_s = time
        self.telemetry = self._telemetry(cn0, time)
        return [event["id"] for event in contributors]
