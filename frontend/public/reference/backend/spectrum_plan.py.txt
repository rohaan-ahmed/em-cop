"""Friendly frequency plan and deconfliction checks.

The plan is data, not code: assignments, areas and spare channels. Analytics
checks each RF detection against it. Changes need an operator decision and
are written to the audit log.
"""
from copy import deepcopy
import math

from backend.geolocation import point_to_bearing

GUARD_MHZ = 0.5          # Measurement tolerance at channel edges.
SPARE_CLEARANCE_MHZ = 3  # A spare is clear if nothing was heard this close to it.
SPARE_LOOKBACK_S = 60

FREQUENCY_PLAN = {
    "name": "Ardavan spectrum plan",
    "version": 3,
    "basis": "Fictional assignments. Each area is a square, radius_km is half its side.",
    "nets": [
        {"id": "NET-A", "name": "Harrow command net", "center_mhz": 1180, "bandwidth_mhz": 5,
         "area": {"x": 22, "y": 25, "radius_km": 10}, "on_map": True},
        {"id": "NET-B", "name": "Coastal surveillance datalink", "center_mhz": 1335, "bandwidth_mhz": 6,
         "area": {"x": 30, "y": 47, "radius_km": 10}, "on_map": True},
        {"id": "NET-C", "name": "Logistics voice", "center_mhz": 1240, "bandwidth_mhz": 4,
         "area": {"x": 42, "y": 63, "radius_km": 7}, "on_map": False},
    ],
    "spare_mhz": [1215, 1290, 1160],
}


def new_plan():
    return deepcopy(FREQUENCY_PLAN)


def matching_net(plan, frequency_mhz):
    for net in plan["nets"]:
        if abs(frequency_mhz - net["center_mhz"]) <= net["bandwidth_mhz"] / 2 + GUARD_MHZ:
            return net
    return None


def check(plan, reading):
    """Plan status for one RF measurement: friendly, conflict, possible or unplanned."""
    frequency = reading["values"]["frequency_mhz"]
    net = matching_net(plan, frequency)
    if net is None:
        return {"status": "unplanned", "plan_version": plan["version"]}
    area = net["area"]
    result = {"net_id": net["id"], "net_name": net["name"], "assigned_mhz": net["center_mhz"],
              "plan_version": plan["version"]}
    location = reading.get("location", {})
    if location.get("basis") == "bearing":
        gap = point_to_bearing(area, {"ox": location["observer"]["x"], "oy": location["observer"]["y"],
                                      "bearing": location["bearing_deg"], "sigma": location["bearing_sigma_deg"],
                                      "range": location["range_km"]})
        if gap is not None and gap <= area["radius_km"]:
            return {**result, "status": "possible",
                    "detail": f"On the {net['id']} channel. Bearing passes through its area; no position yet."}
        return {**result, "status": "conflict", "outside_km": None,
                "detail": f"Unknown signal on the friendly {net['id']} channel. Its bearing does not pass through {net['id']}'s area."}
    # Square area: distance outside the square (0 if inside).
    dx = max(0.0, abs(reading["x"] - area["x"]) - area["radius_km"])
    dy = max(0.0, abs(reading["y"] - area["y"]) - area["radius_km"])
    if dx == 0 and dy == 0:
        return {**result, "status": "friendly", "detail": f"Matches {net['id']} in its assigned area."}
    outside = round(math.hypot(dx, dy), 1)
    return {**result, "status": "conflict", "outside_km": outside,
            "detail": f"Unknown signal on the friendly {net['id']} channel, {outside} km outside {net['id']}'s area."}


def clear_spare(plan, net, recent_frequencies):
    for spare in plan["spare_mhz"]:
        overlaps = any(other is not net and abs(spare - other["center_mhz"]) <= other["bandwidth_mhz"] / 2 + net["bandwidth_mhz"] / 2
                       for other in plan["nets"])
        heard = any(abs(spare - f) <= SPARE_CLEARANCE_MHZ for f in recent_frequencies)
        if not overlaps and not heard:
            return spare
    return None


def recommend(plan, net_id, recent_frequencies):
    net = next(n for n in plan["nets"] if n["id"] == net_id)
    spare = clear_spare(plan, net, recent_frequencies)
    if spare is None:
        return {"action": "escalate", "net_id": net_id, "summary": f"No clear spare for {net_id}. Refer to the spectrum manager.",
                "basis": "Every spare channel overlaps an assignment or has recent activity."}
    return {"action": "retune", "net_id": net_id, "from_mhz": net["center_mhz"], "to_mhz": spare,
            "summary": f"Move {net_id} from {net['center_mhz']} to {spare} MHz",
            "basis": f"{spare} MHz is a plan spare, clear of other nets, with nothing heard within "
                     f"±{SPARE_CLEARANCE_MHZ} MHz in the last {SPARE_LOOKBACK_S} s."}


def apply_retune(plan, net_id, to_mhz, time_s):
    net = next(n for n in plan["nets"] if n["id"] == net_id)
    previous = net["center_mhz"]
    net.update(previous_mhz=previous, center_mhz=to_mhz, changed_at_s=time_s)
    plan["spare_mhz"] = [f for f in plan["spare_mhz"] if f != to_mhz] + [previous]
    plan["version"] += 1
    return previous
