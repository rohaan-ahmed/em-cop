"""Passive RF geolocation: lines of bearing, two-receiver cross-fixes and the
geometry tests used to associate RF with IR.

Map x is east, map y is south, bearings are degrees clockwise from north.
Uncertainties are 2-sigma (about 95%) unless stated otherwise.
"""
import math

MIN_CROSSING_DEG = 15      # Shallow cuts give long, useless ellipses.
POWER_RESIDUAL_DB = 6      # Rejects ghost fixes from two emitters on one frequency.
MATCH_MHZ = 1.5            # Same emitter if the receivers agree to within this.


def unit(bearing_deg):
    radians = math.radians(bearing_deg)
    return math.sin(radians), -math.cos(radians)


def angle_difference(a, b):
    return abs((a - b + 180) % 360 - 180)


def bearing_geometry(reading):
    location = reading["location"]
    return {"kind": "bearing", "ox": location["observer"]["x"], "oy": location["observer"]["y"],
            "bearing": location["bearing_deg"], "sigma": location["bearing_sigma_deg"],
            "range": location["range_km"]}


def geometry(item):
    """Readings and incidents share one shape: a point, or a line of bearing."""
    location = item.get("location")
    if location and location.get("basis") == "bearing":
        return bearing_geometry(item)
    return {"kind": "point", "x": item["x"], "y": item["y"]}


def cross_fix(a, b):
    """Intersect two lines of bearing. Returns None for bad geometry."""
    ux1, uy1 = unit(a["bearing_deg"])
    ux2, uy2 = unit(b["bearing_deg"])
    crossing = angle_difference(a["bearing_deg"], b["bearing_deg"])
    if min(crossing, 180 - crossing) < MIN_CROSSING_DEG:
        return None
    det = ux1 * (-uy2) - uy1 * (-ux2)
    if abs(det) < 1e-9:
        return None
    dx, dy = b["x"] - a["x"], b["y"] - a["y"]
    t1 = (dx * (-uy2) - dy * (-ux2)) / det
    t2 = (ux1 * dy - uy1 * dx) / det
    if t1 <= 0 or t2 <= 0 or t1 > a["range_km"] + 5 or t2 > b["range_km"] + 5:
        return None
    x, y = a["x"] + t1 * ux1, a["y"] + t1 * uy1
    if not (0 <= x <= 100 and 0 <= y <= 70):
        return None
    # Linearised covariance: each bearing error moves its line sideways by
    # range x sigma. Solve the 2x2 system for the position covariance.
    n1, n2 = (-uy1, ux1), (-uy2, ux2)
    e1 = t1 * math.radians(a["bearing_sigma_deg"])
    e2 = t2 * math.radians(b["bearing_sigma_deg"])
    det_n = n1[0] * n2[1] - n1[1] * n2[0]
    inv = ((n2[1] / det_n, -n1[1] / det_n), (-n2[0] / det_n, n1[0] / det_n))
    cxx = inv[0][0] ** 2 * e1 ** 2 + inv[0][1] ** 2 * e2 ** 2
    cyy = inv[1][0] ** 2 * e1 ** 2 + inv[1][1] ** 2 * e2 ** 2
    cxy = inv[0][0] * inv[1][0] * e1 ** 2 + inv[0][1] * inv[1][1] * e2 ** 2
    spread = math.sqrt(((cxx - cyy) / 2) ** 2 + cxy ** 2)
    major = math.sqrt(max((cxx + cyy) / 2 + spread, 0))
    minor = math.sqrt(max((cxx + cyy) / 2 - spread, 0))
    orientation = math.degrees(0.5 * math.atan2(2 * cxy, cxx - cyy))
    return {"x": round(x, 3), "y": round(y, 3), "range_a_km": round(t1, 2), "range_b_km": round(t2, 2),
            "crossing_deg": round(min(crossing, 180 - crossing), 1),
            "ellipse": {"major_km": round(2 * major, 2), "minor_km": round(2 * minor, 2),
                        "orientation_deg": round(orientation, 1)},
            "uncertainty_km": round(2 * major, 2)}


def power_residual(fix, a, b):
    """Observed power difference between receivers versus free-space spreading."""
    d1 = max(5, math.hypot(fix["x"] - a["x"], fix["y"] - a["y"]))
    d2 = max(5, math.hypot(fix["x"] - b["x"], fix["y"] - b["y"]))
    predicted = -20 * math.log10(d1 / d2)
    return abs((a["power_dbm"] - b["power_dbm"]) - predicted)


def point_to_bearing(point, line):
    """Distance from a point to a bearing wedge (0 inside it). None if behind
    the receiver or beyond its range."""
    ux, uy = unit(line["bearing"])
    dx, dy = point["x"] - line["ox"], point["y"] - line["oy"]
    along = dx * ux + dy * uy
    if along < 0 or along > line["range"] + 8:
        return None
    cross = abs(dx * -uy + dy * ux)
    half_width = along * math.tan(math.radians(2 * line["sigma"]))
    return max(0.0, cross - half_width)


def separation(a, b):
    """Association distance in km between two readings/incidents, or None."""
    ga, gb = geometry(a), geometry(b)
    if ga["kind"] == "point" and gb["kind"] == "point":
        return math.hypot(ga["x"] - gb["x"], ga["y"] - gb["y"])
    if ga["kind"] == "bearing" and gb["kind"] == "point":
        return point_to_bearing(gb, ga)
    if gb["kind"] == "bearing" and ga["kind"] == "point":
        return point_to_bearing(ga, gb)
    if (ga["ox"], ga["oy"]) == (gb["ox"], gb["oy"]) or math.hypot(ga["ox"] - gb["ox"], ga["oy"] - gb["oy"]) < 1:
        return 0.0 if angle_difference(ga["bearing"], gb["bearing"]) <= 2 * (ga["sigma"] + gb["sigma"]) else None
    fix = cross_fix({"x": ga["ox"], "y": ga["oy"], "bearing_deg": ga["bearing"], "bearing_sigma_deg": ga["sigma"], "range_km": ga["range"]},
                    {"x": gb["ox"], "y": gb["oy"], "bearing_deg": gb["bearing"], "bearing_sigma_deg": gb["sigma"], "range_km": gb["range"]})
    return 0.0 if fix else None


def pseudo_point(observer, bearing_deg, range_km):
    """Display anchor for a bearing-only report: midway along the line. Not a position."""
    ux, uy = unit(bearing_deg)
    return (round(min(100, max(0, observer["x"] + ux * range_km / 2)), 3),
            round(min(70, max(0, observer["y"] + uy * range_km / 2)), 3))
