"""Shared, deliberately small wire contracts and fictional-world geometry."""
import math
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

SENSORS = [
    {"id": "RF-01", "name": "Canadian Forces Fixed Ground RF Receiver", "type": "RF", "role": "fixed",
     "callsign": "SENTINEL", "x": 25, "y": 53,
     "range_km": 55, "heading_deg": -25, "aperture_deg": 80,
     "band_mhz": [900, 1400], "bearing_sigma_deg": 1.5, "sample_interval_s": 1},
    {"id": "IR-02", "name": "SkyRanger R70 UAS with IR", "type": "IR", "callsign": "KESTREL", "x": 61, "y": 32,
     "radius_x_km": 28, "radius_y_km": 23, "altitude_m": 6500,
     "orbit": {"center_x": 55, "center_y": 32, "radius_km": 6, "period_s": 180},
     "sample_interval_s": 1},
    # Mobile ground ES team on the border road: all-round coverage, wider band,
    # shorter range and coarser bearings than the fixed site. Reports on the move.
    {"id": "RF-03", "name": "21 Electronic Warfare Regiment Tactical RF Receiver", "type": "RF", "role": "mobile",
     "callsign": "LYNX", "x": 45.5, "y": 28,
     "range_km": 25, "heading_deg": 0, "aperture_deg": 360,
     "band_mhz": [400, 2700], "bearing_sigma_deg": 2.5, "sample_interval_s": 1,
     "patrol": {"route": [[43.5, 20], [45.5, 28], [49, 36], [52, 44]], "speed_kmh": 80,
                "start_km": 8.25, "start_heading": "north"}},
]
SENSOR_IDS = tuple(sensor["id"] for sensor in SENSORS)

SCENARIO_EXAMPLES = {
    "gnss_jamming": {"title": "Aircraft crosses a navigation-interference area",
                     "description": "GNSS reception degrades inside a circular area. Strong interference prevents new position fixes while the aircraft continues flying and the IR sensor keeps collecting. This models receiver effects, not a radio waveform."},
    "signature": {"title": "Radio-equipped vehicle starts operating",
                  "description": "RF activity and a nearby thermal signature appear as equipment starts. Offsets can represent different activation times or locations."},
    "interference": {"title": "Jammer switches on",
                     "description": "A jammer radiates strong, noise-like energy. The RF receivers hear it like any other emitter, so it can be located and tracked."},
    "outage": {"title": "Sensor restart interrupts measurements",
               "description": "A sensor temporarily stops collecting during a restart. The other sensor continues reporting; health messages identify the interruption."},
}


def sensors_at(sim_time_s: float) -> list[dict]:
    sensors = [dict(sensor) for sensor in SENSORS]
    for sensor in sensors:
        if "orbit" in sensor:
            orbit = sensor["orbit"]
            phase = 2 * math.pi * sim_time_s / orbit["period_s"]
            sensor.update(x=round(orbit["center_x"] + orbit["radius_km"] * math.cos(phase), 6),
                          y=round(orbit["center_y"] + orbit["radius_km"] * math.sin(phase), 6),
                          heading_deg=(math.degrees(phase) + 90) % 360)
        elif "patrol" in sensor:
            sensor.update(patrol_position(sensor["patrol"], sim_time_s))
    return sensors


BORDER_ROAD = [[41, 10], [43.5, 20], [45.5, 28], [49, 36], [52, 44]]


def patrol_position(patrol, sim_time_s):
    """Back and forth along a road polyline at constant speed."""
    route = patrol["route"]
    lengths = [math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(route, route[1:])]
    total = sum(lengths)
    travelled = patrol["speed_kmh"] / 3600 * sim_time_s
    # Unfolded distance: 0..total outbound (south), total..2*total back (north).
    unfolded = (2 * total - patrol["start_km"] if patrol["start_heading"] == "north" else patrol["start_km"])
    unfolded = (unfolded + travelled) % (2 * total)
    along, southbound = (unfolded, True) if unfolded <= total else (2 * total - unfolded, False)
    for (a, b), length in zip(zip(route, route[1:]), lengths):
        if along <= length or (a, b) == (route[-2], route[-1]):
            t = min(1, along / length)
            x, y = a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t
            course = compass_bearing(*a, *b) if southbound else compass_bearing(*b, *a)
            return {"x": round(x, 6), "y": round(y, 6), "course_deg": round(course, 1)}
        along -= length


def compass_bearing(from_x: float, from_y: float, to_x: float, to_y: float) -> float:
    """Map x is east, map y is south. Returns degrees clockwise from north."""
    return math.degrees(math.atan2(to_x - from_x, -(to_y - from_y))) % 360


def covered(sensor: dict, x: float, y: float) -> bool:
    dx, dy = x - sensor["x"], y - sensor["y"]
    if sensor["type"] == "IR":
        return (dx / sensor["radius_x_km"]) ** 2 + (dy / sensor["radius_y_km"]) ** 2 <= 1
    angle = (math.degrees(math.atan2(dy, dx)) - sensor["heading_deg"] + 180) % 360 - 180
    return math.hypot(dx, dy) <= sensor["range_km"] and abs(angle) <= sensor["aperture_deg"] / 2


class Injection(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    kind: Literal["signature", "interference", "outage", "gnss_jamming"] = "signature"
    x: float = Field(55, ge=0, le=100)
    y: float = Field(42, ge=0, le=70)
    duration_s: int = Field(20, ge=2, le=180)
    delay_s: int = Field(0, ge=0, le=120)
    rf_power_delta_db: float = Field(0, ge=-30, le=60)
    frequency_mhz: float = Field(1200, ge=900, le=1400)
    snr_delta_db: float = Field(0, ge=-40, le=30)
    ir_temperature_delta_k: float = Field(0, ge=-40, le=150)
    ir_time_offset_s: int = Field(0, ge=-120, le=120)
    ir_offset_east_km: float = Field(0, ge=-100, le=100)
    ir_offset_north_km: float = Field(0, ge=-70, le=70)
    ir_duration_s: int | None = Field(None, ge=2, le=180)
    gnss_radius_km: float = Field(15, ge=1, le=60)
    gnss_severity: float = Field(1, ge=0.1, le=1)
    target_sensor: Literal["RF-01", "IR-02", "RF-03"] = "RF-01"
    label: str = Field("Manual injection", min_length=1, max_length=80)

    @model_validator(mode="after")
    def nonempty_signature(self):
        if self.kind == "gnss_jamming":
            self.target_sensor = "IR-02"
        if self.kind == "signature" and not any((self.rf_power_delta_db, self.snr_delta_db,
                                                  self.ir_temperature_delta_k, self.frequency_mhz != 1200)):
            raise ValueError("Change at least one signature parameter")
        combined = self.kind == "signature" and self.ir_temperature_delta_k != 0 and any((
            self.rf_power_delta_db, self.snr_delta_db, self.frequency_mhz != 1200))
        separate = any((self.ir_time_offset_s, self.ir_offset_east_km, self.ir_offset_north_km,
                        self.ir_duration_s is not None))
        if separate and not combined:
            raise ValueError("RF/IR offsets and a separate IR duration require changes in both modalities")
        if not (0 <= self.x + self.ir_offset_east_km <= 100 and 0 <= self.y - self.ir_offset_north_km <= 70):
            raise ValueError("The offset IR position must remain inside the 100 × 70 km map")
        return self


def signature_phases(request: dict, time_s: int) -> list[dict]:
    """Signed onset offset; negative offsets schedule IR first, never in the past."""
    if request["kind"] != "signature":
        return []
    base = time_s + request["delay_s"]
    offset = request["ir_time_offset_s"]
    phases = []
    if any((request["rf_power_delta_db"], request["snr_delta_db"], request["frequency_mhz"] != 1200)):
        start = base + max(0, -offset)
        phases.append({"modality": "RF", "x": request["x"], "y": request["y"],
                       "start_s": start, "end_s": start + request["duration_s"]})
    if request["ir_temperature_delta_k"]:
        start = base + max(0, offset)
        phases.append({"modality": "IR", "x": round(request["x"] + request["ir_offset_east_km"], 6),
                       "y": round(request["y"] - request["ir_offset_north_km"], 6),
                       "start_s": start, "end_s": start + (request["ir_duration_s"] or request["duration_s"])})
    return phases


class QualityFault(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    kind: Literal["duplicate", "malformed", "delayed", "missing"]
    target_sensor: Literal["RF-01", "IR-02", "RF-03"] = "RF-01"
    duration_s: int = Field(8, ge=2, le=30)
    delay_s: int = Field(0, ge=0, le=60)
    delivery_delay_s: int = Field(6, ge=4, le=20)

