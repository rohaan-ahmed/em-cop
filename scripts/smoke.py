"""Test the live HTTP path through both services. Resets the running scenario.

python -m scripts.smoke --url http://127.0.0.1:5173
For Compose, use --url http://127.0.0.1:8080 (the default).
"""
import argparse
import time
import httpx


def main(url):
    with httpx.Client(base_url=url, timeout=10) as client:
        def call(method, path, **kwargs):
            response = client.request(method, "/api" + path, **kwargs)
            response.raise_for_status()
            return response.json()
        call("POST", "/demo")
        deadline = time.monotonic() + 16
        while time.monotonic() < deadline:
            state = call("GET", "/state")
            correlated = [i for i in state["incidents"] if i["correlation"]]
            if correlated:
                break
            time.sleep(.5)
        else:
            raise AssertionError("No live RF/IR correlation within 16 wall-clock seconds")
        assert state["pipeline"]["connected"]
        assert set(correlated[0]["sensor_ids"]) == {"RF-01", "RF-03", "IR-02"}
        assert state["latest"]["RF-01"]["values"]["power_dbm"] > -48
        assert state["latest"]["IR-02"]["values"]["temperature_k"] > 335
        assert state["operator_status"]["level"] == "red"
        assert state["thresholds"]["RF"][2]["value"] == 9
        outside = call("POST", "/injections", json={"x": 5, "y": 60, "rf_power_delta_db": 50})
        assert outside["affected_sensors"] == []
        call("DELETE", "/injections/" + outside["id"])
        previous = state["cleaning"]["duplicates"]
        fault = call("POST", "/quality-faults", json={"kind": "duplicate", "duration_s": 4})
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            updated = call("GET", "/state")
            if updated["cleaning"]["duplicates"] > previous:
                break
            time.sleep(.5)
        else:
            raise AssertionError("Live duplicate fault did not reach analytics")
        call("DELETE", "/quality-faults/" + fault["id"])
        assert updated["sensors"][1]["x"] != state["sensors"][1]["x"]
        for path, expected in (("/pipeline.html", "Multi-sensor integration"), ("/evaluation.html", "Detection test results")):
            response = client.get(path)
            response.raise_for_status()
            assert expected in response.text
            assert "<script" not in response.text.lower()
        report = client.get('/evaluation-report.json')
        report.raise_for_status()
        assert report.json()["sample_count"] == 2700
        assert all(case["pass"] for case in report.json()["association_cases"])
        call("POST", "/reset")
        event = call("POST", "/injections", json={"rf_power_delta_db": 35, "ir_temperature_delta_k": 80,
                     "duration_s": 2, "ir_duration_s": 2, "ir_time_offset_s": 10, "ir_offset_east_km": 2})
        assert len(event["phases"]) == 2 and event["phases"][1]["x"] == 57
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            offset_state = call("GET", "/state")
            fused = [incident for incident in offset_state["incidents"] if incident["correlation"]]
            if fused:
                break
            time.sleep(.5)
        else:
            raise AssertionError("Staggered short pulses did not correlate through the full association window")
        assert fused[0]["reopened_count"] == 1
        assert abs(fused[0]["correlation"]["distance_km"] - 2) <= 2
        assert 6 < fused[0]["correlation"]["delta_s"] <= 12
        assert all(event["id"] in reading["injection_ids"] for reading in fused[0]["correlation"]["evidence"])
        print(f"PASS: live HTTP injection -> ingestion -> analytics -> {correlated[0]['id']}; outside-coverage control accepted without effects")
        print("PASS: orbit motion, current red status, live duplicate handling and static technical/evaluation pages")
        print("PASS: backend RF/IR pulses at separate locations and times correlate after quiet recovery")
        call("POST", "/reset")
        event = call("POST", "/injections", json={"kind": "gnss_jamming", "x": 55, "y": 32,
                     "gnss_radius_km": 15, "gnss_severity": 1, "duration_s": 30})
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            jammed = call("GET", "/state")
            nav = jammed["sensor_health"].get("IR-02", {}).get("values", {}).get("navigation", {})
            if nav and not nav["fix_valid"] and nav["fix_age_s"] >= 3:
                break
            time.sleep(.5)
        else:
            raise AssertionError("Live GNSS effects did not reach navigation analytics")
        assert any(i["category"] == "navigation" and "GNSS_FIX_LOST" in i["rule_codes"] for i in jammed["incidents"])
        assert jammed["operator_status"]["level"] == "red"
        assert not jammed["latest"]["IR-02"]["fusion_eligible"]
        assert jammed["latest"]["IR-02"]["values"]["temperature_k"] < 335
        call("DELETE", "/injections/" + event["id"])
        deadline = time.monotonic() + 16
        while time.monotonic() < deadline:
            recovered = call("GET", "/state")
            if recovered["operator_status"]["level"] == "green":
                break
            time.sleep(.5)
        else:
            raise AssertionError("Navigation did not reacquire and recover after cancellation")
        assert recovered["sensor_health"]["IR-02"]["values"]["navigation"]["fix_valid"]
        print("PASS: GNSS fix loss, continued IR collection, withheld fusion, cancellation and recovery")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8080")
    main(parser.parse_args().url)
