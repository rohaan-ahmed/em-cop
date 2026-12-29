"""Deterministic synthetic measurements. No incident or alert logic lives here."""
from collections import deque
from datetime import datetime, timedelta, timezone
from copy import deepcopy
import math
import random
from uuid import uuid4

from backend.common import (Injection, QualityFault, SCENARIO_EXAMPLES, compass_bearing, covered, sensors_at,
                            signature_phases)
from backend.navigation import Navigation


class Simulation:
    def __init__(self, seed=42):
        self.instance_id = uuid4().hex
        self.seed = seed
        self.run = 0
        self.reset()

    def reset(self):
        self.run += 1
        self.rng = random.Random(self.seed)
        # Separate stream for bearings and the mobile receiver, so adding RF-03
        # leaves the RF-01 and IR-02 measurement sequences unchanged.
        self.df_rng = random.Random(self.seed * 7919 + 3)
        self.navigation = Navigation(self.seed)
        self.time = 0
        self.sequence = 0
        self.frames = deque(maxlen=2400)
        self.injections = []
        self.next_injection = 1
        self.delivery_sequence = 0
        self.quality_faults = []
        self.next_fault = 1
        self.pending = []
        self.transport = {"delivered": 0, "dropped": 0, "delayed": 0, "duplicated": 0, "corrupted": 0}

    @staticmethod
    def affected(event, sensors, at_time=None):
        affected = []
        for sensor in sensors:
            if event["kind"] == "gnss_jamming":
                observable = sensor["type"] == "IR" and math.hypot(sensor["x"] - event["x"], sensor["y"] - event["y"]) <= event["gnss_radius_km"]
            elif event["kind"] == "outage":
                observable = sensor["id"] == event["target_sensor"]
            elif event["kind"] == "interference":
                observable = sensor["type"] == "RF" and covered(sensor, event["x"], event["y"])
            else:
                phase = next((p for p in event["phases"] if p["modality"] == sensor["type"]), None)
                observable = bool(phase and covered(sensor, phase["x"], phase["y"]) and
                                  (at_time is None or phase["start_s"] <= at_time < phase["end_s"]))
            if observable:
                affected.append(sensor["id"])
        return affected

    def inject(self, request: Injection):
        # Reject capacity rather than silently discarding scheduled effects.
        self.injections = [e for e in self.injections if e["end_s"] > self.time]
        if len(self.injections) >= 100:
            raise ValueError("Maximum 100 active or scheduled injections")
        event = {**request.model_dump(), "id": f"INJ-{self.next_injection:03d}",
                 "start_s": self.time + request.delay_s,
                 "end_s": self.time + request.delay_s + request.duration_s}
        event["phases"] = signature_phases(request.model_dump(), self.time)
        for phase in event["phases"]:
            phase["covered_at_start"] = any(covered(s, phase["x"], phase["y"]) for s in sensors_at(phase["start_s"])
                                            if s["type"] == phase["modality"])
        event["example"] = SCENARIO_EXAMPLES[request.kind]
        if event["phases"]:
            event["start_s"] = min(p["start_s"] for p in event["phases"])
            event["end_s"] = max(p["end_s"] for p in event["phases"])
        event["affected_sensors"] = self.affected(event, sensors_at(self.time))
        self.injections.append(event)
        self.next_injection += 1
        return event

    def inject_quality(self, request: QualityFault):
        self.quality_faults = [f for f in self.quality_faults if f["end_s"] > self.time]
        if len(self.quality_faults) >= 20:
            raise ValueError("Maximum 20 active or scheduled quality faults")
        fault = {**request.model_dump(), "id": f"DQ-{self.next_fault:03d}",
                 "start_s": self.time + request.delay_s,
                 "end_s": self.time + request.delay_s + request.duration_s}
        self.next_fault += 1
        self.quality_faults.append(fault)
        return fault

    def demo(self):
        self.reset()
        for request in [
            Injection(label="DEMO 1 / coincident RF + heat", delay_s=3, duration_s=18,
                      rf_power_delta_db=30, frequency_mhz=1335, snr_delta_db=-17, ir_temperature_delta_k=70),
            Injection(kind="interference", label="DEMO 2 / Jammer", x=56, y=47,
                      delay_s=34, duration_s=12, rf_power_delta_db=25, snr_delta_db=-22),
            Injection(kind="outage", label="DEMO 3 / IR outage", target_sensor="IR-02", delay_s=52, duration_s=10),
        ]:
            self.inject(request)
        return self.state()

    def state(self):
        sensors = sensors_at(self.time)
        events = []
        for event in self.injections:
            if event["end_s"] <= self.time:
                continue
            phases = []
            for phase in event["phases"]:
                phases.append({**phase, "covered_now": any(covered(s, phase["x"], phase["y"]) for s in sensors
                                                           if s["type"] == phase["modality"]),
                               "status": "scheduled" if self.time < phase["start_s"] else
                               "active" if self.time < phase["end_s"] else "complete"})
            events.append(dict(event, phases=phases, affected_sensors=self.affected(event, sensors),
                               observing_sensors=self.affected(event, sensors, self.time) if event["start_s"] <= self.time else []))
        # Operator positions come from navigation, not simulator truth.
        sensors[1].update(self.navigation.telemetry["reported_position"])
        sensors[1]["navigation"] = dict(self.navigation.telemetry)
        return {"instance_id": self.instance_id, "run_id": self.run, "seed": self.seed, "sim_time_s": self.time,
                "sensors": sensors, "injections": events,
                "quality_faults": [f for f in self.quality_faults if f["end_s"] > self.time],
                "scenario_examples": SCENARIO_EXAMPLES,
                "transport": {**self.transport, "pending": len(self.pending)}}

    def _append(self, sensor, x, y, values, source_ids, kind="measurement"):
        self.sequence += 1
        stamp = datetime(2026, 1, 1, 12, tzinfo=timezone.utc) + timedelta(seconds=self.time)
        row = {"id": f"R{self.run}-{self.sequence:06d}", "seq": self.sequence,
               "run_id": self.run, "sensor_id": sensor["id"], "sensor_type": sensor["type"],
               "sim_time_s": self.time, "timestamp": stamp.isoformat(), "x": x, "y": y,
               "kind": kind, "values": values, "injection_ids": source_ids,
               "sensor_position": dict(self.navigation.telemetry["reported_position"]) if sensor["type"] == "IR" else {"x": sensor["x"], "y": sensor["y"]},
               "provenance": "synthetic-ingestion/v1", "seed": self.seed}
        return row

    def _deliver(self, row):
        self.delivery_sequence += 1
        delivered = {**row, "delivery_seq": self.delivery_sequence, "received_at_sim_time_s": self.time}
        self.frames.append(delivered)
        self.transport["delivered"] += 1
        return delivered

    def _transport(self, generated):
        delivered = []
        # Transport cursors follow delivery order, whereas IDs and seq retain source
        # identity/order. Delayed and duplicate frames cannot disappear behind a cursor.
        for due, row, copies in self.pending:
            if due <= self.time:
                delivered.extend(self._deliver(row) for _ in range(copies))
        self.pending = [entry for entry in self.pending if entry[0] > self.time]
        active = [f for f in self.quality_faults if f["start_s"] <= self.time < f["end_s"]]
        for original in generated:
            row = deepcopy(original)
            faults = [f for f in active if f["target_sensor"] == row["sensor_id"] and row["kind"] == "measurement"]
            kinds = {f["kind"] for f in faults}
            if faults:
                row["quality_fault_ids"] = [f["id"] for f in faults]
            if "missing" in kinds:
                self.transport["dropped"] += 1
                continue
            if "malformed" in kinds:
                field = "power_dbm" if row["sensor_type"] == "RF" else "temperature_k"
                row["values"][field] = "invalid-numeric-value"
                self.transport["corrupted"] += 1
            copies = 2 if "duplicate" in kinds else 1
            if copies == 2:
                self.transport["duplicated"] += 1
            if "delayed" in kinds:
                delay = max(f["delivery_delay_s"] for f in faults if f["kind"] == "delayed")
                if len(self.pending) < 2400:
                    self.pending.append((self.time + delay, row, copies))
                    self.transport["delayed"] += 1
                else:
                    self.transport["dropped"] += 1
            else:
                delivered.extend(self._deliver(row) for _ in range(copies))
        return delivered

    def tick(self):
        self.time += 1
        active = [e for e in self.injections if e["start_s"] <= self.time < e["end_s"]]
        generated = []
        sensors = sensors_at(self.time)
        navigation_ids = self.navigation.update(sensors[1], active, self.time)
        # RF receivers report first so analytics can cross-fix before IR arrives.
        for sensor in sorted(sensors, key=lambda item: item["type"] != "RF"):
            nav_values = {"navigation": deepcopy(self.navigation.telemetry)} if sensor["type"] == "IR" else {}
            reported = self.navigation.telemetry["reported_position"] if sensor["type"] == "IR" else sensor
            outages = [e for e in active if e["kind"] == "outage" and sensor["id"] == e["target_sensor"]]
            if outages:
                generated.append(self._append(sensor, reported["x"], reported["y"], {"available": False, **nav_values},
                                              [e["id"] for e in outages], "health"))
                continue
            generated.append(self._append(sensor, reported["x"], reported["y"], {"available": True, **nav_values}, navigation_ids if sensor["type"] == "IR" else [], "health"))
            sources = [e for e in active if e["kind"] != "outage" and sensor["id"] in self.affected(e, sensors, self.time)]
            interference = [e for e in sources if e["kind"] == "interference"]
            # A background target provides uninterrupted nominal telemetry. Active sources
            # produce additional geolocated observations, never frontend-created alerts.
            phase_sources = [(e, next(p for p in e["phases"] if p["modality"] == sensor["type"]))
                             for e in sources if e["kind"] == "signature"]
            points = [(55.0, 42.0)] + [(p["x"], p["y"]) for _, p in phase_sources]
            if sensor["type"] == "RF":
                points += [(e["x"], e["y"]) for e in interference]
            points = list(dict.fromkeys(points))
            for x, y in points:
                if not covered(sensor, x, y):
                    continue
                local = [e for e, p in phase_sources if p["x"] == x and p["y"] == y]
                jammers = [e for e in interference if e["x"] == x and e["y"] == y]
                contributors = local + jammers
                if sensor["type"] == "RF" and jammers:
                    # A jammer is just another emitter to a passive receiver: strong,
                    # noise-like energy that can be direction-found and located.
                    rng = self.rng if sensor["id"] == "RF-01" else self.df_rng
                    jam = jammers[-1]
                    distance = max(5, math.hypot(x - sensor["x"], y - sensor["y"]))
                    power = -66 - 20 * math.log10(distance / 30) + rng.gauss(0, 0.7) + (jam["rf_power_delta_db"] or 25)
                    snr = 23 + rng.gauss(0, 0.6) + (jam["snr_delta_db"] or -22)
                    frequency = (jam["frequency_mhz"] if jam["frequency_mhz"] != 1200 else 1250) + rng.gauss(0, 0.3)
                    values = {"power_dbm": round(power, 2), "frequency_mhz": round(frequency, 2),
                              "snr_db": round(max(-30, min(60, snr)), 2)}
                    bearing = (compass_bearing(sensor["x"], sensor["y"], x, y)
                               + self.df_rng.gauss(0, sensor["bearing_sigma_deg"])) % 360
                    row = self._append(sensor, sensor["x"], sensor["y"], values, [e["id"] for e in contributors])
                    row.update(bearing_deg=round(bearing, 2), bearing_sigma_deg=sensor["bearing_sigma_deg"],
                               location_basis="receiver position; emitter direction only")
                    generated.append(row)
                    continue
                if sensor["type"] == "RF":
                    rng = self.rng if sensor["id"] == "RF-01" else self.df_rng
                    distance = max(5, math.hypot(x - sensor["x"], y - sensor["y"]))
                    power = -66 - 20 * math.log10(distance / 30) + rng.gauss(0, 0.7)
                    power += sum(e["rf_power_delta_db"] for e in local)
                    snr = 23 + rng.gauss(0, 0.6) + sum(e["snr_delta_db"] for e in local)
                    frequency = (local[-1]["frequency_mhz"] if local else 1200) + rng.gauss(0, 0.3)
                    values = {"power_dbm": round(power, 2), "frequency_mhz": round(frequency, 2),
                              "snr_db": round(max(-30, min(60, snr)), 2)}
                    # A passive receiver measures direction, not position. The true
                    # emitter point is used only to generate a noisy bearing.
                    bearing = (compass_bearing(sensor["x"], sensor["y"], x, y)
                               + self.df_rng.gauss(0, sensor["bearing_sigma_deg"])) % 360
                    row = self._append(sensor, sensor["x"], sensor["y"], values, [e["id"] for e in contributors])
                    row.update(bearing_deg=round(bearing, 2), bearing_sigma_deg=sensor["bearing_sigma_deg"],
                               location_basis="receiver position; emitter direction only")
                    generated.append(row)
                    continue
                else:
                    off_axis = math.hypot((x - sensor["x"]) / 28, (y - sensor["y"]) / 23)
                    temp = 296 + self.rng.gauss(0, 0.5) + sum(e["ir_temperature_delta_k"] for e in local) * (1 - 0.2 * off_axis)
                    values = {"temperature_k": round(temp, 2)}
                row = self._append(sensor, x, y, values, [e["id"] for e in contributors])
                if sensor["type"] == "IR":
                    nav = self.navigation.telemetry
                    row.update(x=round(max(0, min(100, x + reported["x"] - sensor["x"])), 6),
                               y=round(max(0, min(70, y + reported["y"] - sensor["y"])), 6),
                               geolocation_valid=nav["fix_valid"], position_uncertainty_km=nav["position_uncertainty_km"],
                               location_basis="navigation-offset estimate; withheld from fusion when fix invalid")
                generated.append(row)
        return self._transport(generated)

    def read(self, after=0):
        oldest = self.frames[0]["delivery_seq"] if self.frames else 1
        return {**self.state(), "frames": [f for f in self.frames if f["delivery_seq"] > after],
                "cursor": self.delivery_sequence, "gap": after > 0 and after < oldest - 1}

