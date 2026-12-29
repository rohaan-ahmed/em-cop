# Prototype acceptance / reproducible checks

Run these from the repository root after setup. A test reset intentionally discards this prototype's volatile scenario history.

| Check | Procedure | Expected result |
| --- | --- | --- |
| Build | `docker compose build` | Backend and frontend images build from locked dependencies |
| Container startup | `docker compose up -d --wait` then `docker compose ps` | Three healthy services; UI at http://localhost:8080 |
| Offline operation | After building/loading images, disconnect external networking and run `docker compose up -d --no-build --pull never --wait` | UI, 1 Hz telemetry and injections still operate; no tiles/CDNs requested |
| Demo | Click Run demo; observe through T+75 | Three distinct incidents; correlated signature, RF interference and IR outage; all resolve |
| Evidence | All incidents → INC-001 → Assessment and Provenance → Export | Measured values and thresholds, actual RF/IR pair, sample IDs, synthetic origin, injection IDs and model version; JSON downloads |
| Negative coverage | Right-click near 5 E / 60 S, inject +50 dB RF / +100 K IR | Ingestion accepts it with no affected sensors; measurements remain nominal |
| Modality isolation | Reset; right-click near 40 E / 20 S, inject +50 dB RF / +100 K IR | Only IR sees the signature; RF is outside its sector |
| Expiration / cancel | Inject for 5s or cancel an active injection | Measurements recover on next sensor tick; incident resolves after >6 quiet simulation seconds |
| Interference | Inject interference inside RF sector | RF SNR falls approximately 20 dB; IR unchanged; no inferred jammer localization |
| Sensor outage | Choose IR-02 outage for 10s | IR measurements stop, explicit health incident appears, RF continues; IR resumes after expiry |
| Map bounds | Repeatedly zoom in/out, drag past each edge; reset view | Zoom stays between 1× and 3×; map remains within finite world |
| Layers | Toggle each map layer | Corresponding coverage, boundaries or grid disappears/reappears |
| Allegiance | Inspect map and legend | Ardavan green/friendly, Vesk red/adversarial, neutral blue enclave; allegiance does not affect detection |
| IR orbit | Observe coordinates over time, or sample at T+0/45/90/135/180 | Position traces (61,32), (55,38), (49,32), (55,26), (61,32); moving footprint determines actual source visibility |
| Thresholds and units | Inspect both sensor cards without selecting an incident | Fixed thresholds are visible; IR shows K and °C |
| Current operator status | Observe normal run, a single-sensor anomaly, demo correlation and recovery | Green → yellow → red → green; reasons use measurements; selecting historical evidence does not change status |
| Static walkthrough | Click Pipeline | New screen with ingestion, cleaning, rules, Isolation Forest, association, rationale, source snapshots and limitations |
| Combined offsets | In the injection dialog use the short-pulse preset | Separate RF/IR points and schedules; RF resolves during the gap, then a valid IR observation reopens and correlates the incident within 12s |
| Offset negative controls | Use short pulses with IR +14s, or 12 km east | Two observable anomalies remain uncorrelated; long overlapping signals can still associate, as the preview explains |
| IR-first / invalid point | Use a negative time offset; then try moving IR outside the map | IR occurs before RF with no backdating; invalid spatial positions cannot be submitted or partially applied |
| Cloud brief | Open Systems integration & deployment | Azure Container Apps / ECS Fargate / Google Cloud Run diagrams; exact role headings, four isolated delivery environments, production TBD |
| Aircraft GNSS | Right-click → GNSS jamming → Center on aircraft's planned position → Apply | Aircraft reports low C/N₀, loses fix and holds last position; uncertainty grows, IR collection and true flight continue; navigation incident appears with measured evidence |
| GNSS controls / recovery | Place a 1 km area away from the orbit; then cancel an in-area effect | Outside area has no effect; after cancellation three good samples restore the fix, then >6s quiet recovery clears the incident |
| Uncertain fusion | Apply GNSS loss and a coincident RF/IR signature | Both physical anomalies are detected; invalidly located IR readings cannot form a precise cross-sensor pair |
| Scenario generation | Select each injection type, then Generate anomaly scenario | Relevant fields receive valid anomalous settings without submission; GNSS generator covers the planned aircraft position; bounds and coverage previews update |
| Evaluation report | Open Detection test results; download metrics and dataset | 2,700 scored readings, held-out seeds 101/202/303/404, explicit false alarms and misses, hashes and regeneration commands |
| Duplicate fault | Data quality tests → Duplicate readings → RF-01 → Run | Duplicates count increases; repeated IDs do not become extra analytics observations; journal records handling |
| Malformed fault | Data quality tests → Invalid measurement values → either sensor | Rejections increase, bad values never enter detection; stale values are hidden; valid measurements resume after expiry |
| Delayed fault | Data quality tests → Delayed readings | Pending queue grows and drains; late count increases, old data does not replace current data or reopen incidents |
| Missing fault | Data quality tests → Missing readings → 8 seconds | Sensor health can remain available while measurement age exceeds 3s; attention state clears after valid measurements resume |
| Backend interruption | `docker compose stop ingestion` | Pipeline becomes disconnected/stale; UI retains history without presenting current sensor values |
| Recovery | `docker compose start ingestion` | Analytics reconnects, detects new simulation instance, clears old volatile state and resumes |
| Deterministic replay | `python -m scripts.replay --output artifacts/demo-report.json` | PASS; 3 resolved incidents beginning at T+3, T+34, T+52 |
| Passive geolocation | Run demo, select INC-001, keep Lines of bearing on | Bearings from RF-01 and RF-03 cross at the emitter. Fix ellipse shrinks as cuts accumulate. Evidence shows bearing, partner bearing, cut angle and fix error |
| Frequency plan | Run demo, select INC-001, Approve the retune | NET-B conflict raised at T+03. Approve moves NET-B to 1215 MHz, plan v3 → v4, spectrum strip and map update, decision log records it. Reject leaves the plan unchanged and is also logged |
| Friendly emission | Right-click inside the NET-B square → Unknown emitter → NET-B channel → Inject | Readings are tagged FRIENDLY NET-B and raise no incident |
| Imagery | Run demo, wait 5 s after INC-001 appears, then Task satellite on the map overlay | Archive chip with capture date a few days old. Tasking shows next pass time and is logged |
| Confidence score | Run demo, watch Current Status | Score 0-1 for the lead incident with its incident ID. Benign warming scores low, the demo emitter scores high |
| Demo guide and injections | Click What happens?, then right-click the map | Plain-English sequence. Injection panel offers four scenarios with two or three choices and Generate |

Container and physical network-disconnection checks require Docker and network control on the target workstation. They are provided as explicit follow-up validation, not claimed as completed on a workstation without Docker.
