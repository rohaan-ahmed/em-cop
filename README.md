# Littoral Watch / offline EM-COP

Non-operational prototype. It uses synthetic or public data only. This is a personal project and it is not affiliated with any operational system.

Status: substantial working prototype from October to November 2026. It runs offline once built. The detail below is the real run and design documentation, kept because it is useful.

A prototype electromagnetic common operating picture. Two Python/FastAPI services stream and analyse synthetic observations from two passive RF receivers and one airborne IR sensor; a React interface presents a fictional, DATE-inspired coastal theatre. The map, fonts, geometry, models and scenario data are local. No map server, API key, Azure account, CDN or model download is used at runtime.

[Map preview](docs/map-preview.jpg) · [Full interface preview with incident evidence](docs/preview.jpg) · [Interview code map](docs/INTERVIEW_CODE_MAP.md)

## Review features

- **Passive RF geolocation.** RF-01 is a fixed passive ES receiver (55 km, 80° sector, ±3° bearings). RF-03 is a mobile ES vehicle patrolling the border road at 80 km/h (25 km all-round, wider band, ±5° bearings). Each reports a bearing, not a position. One receiver gives a line of bearing, two give a fix with an error ellipse, and an IR detection inside the ellipse confirms it. Ghost fixes that fail a received-power check are rejected. Simulator truth is used only to generate noisy bearings.
- **Friendly frequency plan.** Assignments (net, channel, bandwidth, area) are data in `backend/spectrum_plan.py`. One rule: an unknown signal on a friendly channel, outside that net's area, is a conflict. It raises an incident and a recommended retune to a clear spare. The operator approves or rejects, and the decision log records it. Friendly traffic in its own area raises no alert. NET-A and NET-B areas are drawn on the map. The spectrum panel shows all three nets against what the receivers hear.
- **Confidence score.** 0 to 1, shown in Current Status for the lead incident. A logistic model fitted by `scripts/calibrate_confidence.py` on simulated training runs (seeds 1000-1059) that mix real threats with nuisance alerts. Weights are in `backend/confidence_model.json`. Recalibrate on real data.
- **EO imagery.** Five seconds after an incident is located, the latest archive image appears on the map, dated a few days earlier, with an option to task the next satellite pass. Stock images: openly licensed (CC BY-SA 4.0), see `frontend/public/imagery/CREDITS.md`.
- **Demo controls.** "What happens?" explains the demo sequence in plain English. Right-click the map for four quick injections (unknown emitter, jammer, sensor outage, GNSS jamming) with two or three choices each, or Generate a random one.

- Muted territorial allegiance: Ardavan friendly green, Vesk adversarial red, and a neutral blue area within Vesk. Natural curved borders retain the river and bounded map controls. Allegiance is scenario context and never a detection feature.
- The IR aircraft flies a backend-controlled circle (6 km radius, 180-second circuit). Its footprint and actual source observability move with it. Sensor cards show fixed backend rule thresholds; IR temperature is shown in kelvin and Celsius.
- A separate bottom-right operator signal shows **Normal / Attention / High severity**, with measured reasons. Disconnected data is **Unavailable**, not green. Selecting old evidence does not change current status. The Evidence Inspector and rolling telemetry history retain their existing functions.
- The clickable **Pipeline** area opens a static engineering walkthrough at `/pipeline.html`: actual algorithms, settings, assumptions, worked examples, rationale, tests, limitations and downloadable implementation snapshots.
- **ML evaluation report** opens `/evaluation.html`, comparing rules, ML and their union on 2,700 held-out synthetic measurements across nine scenarios and four seeds. The JSON metrics and scored JSONL data are available for inspection. The combined detector has 90.0% precision and 81.8% recall on this deliberately limited dataset; benign warming produces false alarms and subtle RF disturbances are missed. These are not field-performance claims.
- **Data quality tests** applies duplicate, malformed, six-second-delayed or missing-reading faults to backend delivery for a selected sensor. It exposes handling counts, freshness and a journal of rejection/deduplication/late-archive decisions, with recovery after the fault ends.

All technical pages, metrics, scored data and allowlisted source snapshots are included in the frontend image and require no runtime network access. The two top training labels were removed; the footer still identifies the data as simulated.

## Run with Docker Compose

Prerequisites: Docker Engine/Desktop with Compose v2. The **initial image build needs internet** to acquire base images and pinned Python/npm packages. Once built, runtime works without internet.

```sh
docker compose build
docker compose up -d --wait
```

Open **http://localhost:8080**. Click **Run demo**, or right-click the map to inject a signature, interference or outage. All three containers share an internal Docker network; only the UI is published, on host loopback. The backend containers run as a non-root user. This is a local, single-user prototype with no authentication.

```sh
docker compose logs -f ingestion analytics
docker compose down
```

For a disconnected machine, build on a connected machine with the same CPU architecture, then transfer `compose.yaml` and the images:

```sh
docker save -o emcop-images.tar emcop-backend:1.0 emcop-frontend:1.0
# Copy the archive and compose.yaml to the offline machine, then:
docker load -i emcop-images.tar
docker compose up -d --no-build --pull never --wait
```

Do not use `--build` on the disconnected machine. Dependencies are already inside the application images. The initial Python dependency set is specified in `requirements.txt`; the complete environment is pinned in `requirements.lock.txt`. npm uses the committed `frontend/package-lock.json`.

## Run locally without Docker

Python **3.13** and Node.js **22+** are sufficient. One-time dependency installation needs internet. On PowerShell, from this directory:

```powershell
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.lock.txt
Push-Location frontend
npm.cmd ci
Pop-Location
.venv/Scripts/python.exe scripts/dev.py
```

On macOS/Linux:

```sh
python3.13 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock.txt
npm --prefix frontend ci
.venv/bin/python scripts/dev.py
```

Open **http://127.0.0.1:5173**. The launcher runs ingestion on `127.0.0.1:8001`, analytics on `127.0.0.1:8002`, and Vite on `127.0.0.1:5173`. Ctrl+C stops its children. Do not run multiple launchers on the same ports. No network connection is needed after dependencies are installed.

If your Python installation cannot bootstrap pip into a venv, use `python -m pip --python .venv/Scripts/python.exe install -r requirements.lock.txt` from an installation with pip. If a Windows execution policy blocks `npm.ps1`, use `npm.cmd` as above.

## Reproducible demonstration

**Run demo resets the in-memory scenario.** It schedules three backend injections with seed 42:

| Scenario time | Backend effect | Expected evidence |
| --- | --- | --- |
| T+03–20s | RF +30 dB, 1335 MHz, SNR −17 dB; IR +70 K at 55 E / 42 S | One correlated RF/IR incident located by RF cross-fix and IR. 1335 MHz is friendly NET-B's channel, 13 km outside its area: plan conflict with a recommended retune to 1215 MHz. Archive EO image a few seconds later |
| T+34–45s | Jammer at 56 E / 47 S | A separate RF-only incident, located where the jammer is, with low-SNR evidence |
| T+52–61s | IR-02 outage | Health incident; IR measurements stop while RF continues |
| T+68s onward | All effects expired and quiet period elapsed | All three incidents resolved; all sensors nominal |

Intervals above describe sample times; injections use `[start_s, end_s)` semantics. Select **All incidents** to review recovered incidents. Select an incident or its map marker, inspect **Assessment** and **Provenance**, approve or reject the retune, and watch the archive image appear on the map, and download its evidence as JSON. The inspector shows exact measurements, thresholds and sample IDs, rather than inferred intent or attribution.

Execute the same 75-second scenario immediately, without waiting for real time or launching services:

```powershell
.venv/Scripts/python.exe -m scripts.replay --output artifacts/demo-report.json
```

The script asserts three distinct incidents and recovery. A generated reference report is committed at [docs/demo-report.json](docs/demo-report.json). Model outputs are repeatable with the pinned environment; numerical last digits can vary between numerical-library platforms. Measurement values are deterministic for the same seed and schedule; live human injections are timed by the server's current simulation tick.

Verify the actual running HTTP path (this resets its scenario):

```powershell
# Docker Compose UI:
.venv/Scripts/python.exe -m scripts.smoke --url http://127.0.0.1:8080
# Local Vite UI:
.venv/Scripts/python.exe -m scripts.smoke --url http://127.0.0.1:5173
```

The live smoke check verifies backend-generated RF/IR measurements, red status, orbit movement, an outside-coverage control, real duplicate handling and both static technical pages. For a manual negative control, right-click near **5 E / 60 S**: a strong signature there is outside all sensors and produces no observations or incidents.

## Controls and sensor assumptions

- **Map:** drag to pan; wheel or +/− to zoom. Zoom is bounded to 1–3× and panning remains inside the 100 × 70 km theatre. Reset view restores the full extent. Layer switches control coverage, territorial boundaries and the grid. On narrow touch screens use **Inject signature**, which selects the known overlap point at 55 E / 42 S.
- **Fixed RF-01:** 25 E / 53 S; 55 km maximum range, 80° sector, heading −25° relative to map east with positive angles toward map south. Receiver band 900–1400 MHz. Approximate received power is `−66 − 20 log10(max(range_km, 5)/30)` dBm, plus seeded noise and injected power changes. The 5 km floor avoids a near-field singularity. These are simplified RF receiver/radar observables, not a calibrated radar equation.
- **Orbiting IR-02:** starts at 61 E / 32 S at 6500 m; a circular path centered at 55 E / 32 S, radius 6 km, period 180 seconds. Position is `x = 55 + 6 cos(2πt/180)`, `y = 32 + 6 sin(2πt/180)`. The elliptical nadir footprint has 28 km east-west and 23 km north-south semi-axes. Coverage for active sources is recalculated every tick. Ambient brightness temperature is 296 K plus seeded noise; injected temperature is attenuated by up to 20% toward the footprint edge. Celsius is displayed as K − 273.15.
- **Signatures:** change RF power (−30 to +60 dB), RF frequency (900–1400 MHz), RF SNR (−40 to +30 dB) and IR temperature (−40 to +150 K). Power, SNR and temperature controls are changes; frequency is an absolute value. At least one parameter must change. Coverage and relevant modality determine observability. Duration is 2–180 simulation seconds; optional delay is 0–120 seconds.
- **Combined RF/IR offsets:** RF is the reference position. IR accepts a signed onset offset (−120 to +120 seconds), east/west and north/south offsets in kilometres, and a separate duration. Positive time means IR later; negative means IR first. Positive north reduces the map's southward y coordinate. The scenario delay applies to the earliest signal; neither signal is backdated. Out-of-map IR positions are rejected atomically. Offsets require both modalities to change. A single cancellation stops both phases.
- **Observation timing:** onset offsets are not necessarily observation separation. Sampling is 1 Hz and long durations may overlap. The short-pulse preset uses 2s signals, IR +10s and 2 km east; actual evidence timestamps, not input offsets or shared scenario IDs, decide correlation. Both points and each phase's schedule/status are shown on the map and injection card. Example scenarios are illustrative context, not inferred causes.
- **Interference:** a source inside RF coverage adds 12 dB received power and reduces RF SNR by 20 dB across existing RF observations. Multiple concurrent interference injections saturate at this same degraded state. It does not change IR. The incident location is the affected observation's location, not an estimated jammer location.
- **Outages:** target one named sensor regardless of map location. They suppress its physical measurements and emit an explicit unavailable health observation each second. After expiry, measurements resume. This is an explicit simulated outage, not a missing-heartbeat inference algorithm.
- **Overlap:** signature power/SNR/temperature changes at the exact same coordinate add; the most recently inserted active local signature sets RF frequency. Different locations generate distinct samples, which may subsequently associate inside the analytics window.
- **Time:** both sensors produce nominal measurements at 1 Hz, plus samples at observable active signature positions. Timestamps use a fixed fictional epoch of `2026-01-01T12:00:00Z`. They are not the operator's wall clock. Run demo/reset restarts simulation time and RNG.

No terrain occlusion, atmospheric transport, emissivity, antenna sidelobes, Doppler, target tracking or geolocation uncertainty is modelled. Rivers and contours are visual terrain. Boundaries and all place names are fictional, inspired by the style of training environments; no official DATE dataset is embedded.

## Architecture and analysis

```text
React / local SVG map
       │ same-origin /api requests, 1s snapshot polling
       ▼
analytics (FastAPI :8002 locally / :8000 in Docker)
       │ POST injection requests; GET raw frames every 0.5s
       ▼
ingestion (FastAPI :8001 locally / :8000 in Docker)
       └── seeded simulation clock -> raw sensor observations + bounded replay

Raw frames -> cleaning -> deterministic rules + Isolation Forest
           -> space/time association -> incidents + retained evidence
```

The frontend never manufactures incidents. Injection requests are validated and proxied to ingestion; ingestion changes future sensor observations. Analytics derives incidents solely from measurements or health values. Injection IDs are audit metadata and do not enter detection or association decisions.

Cleaning validates sensor/modality identity, time, coordinates, required fields, finite values and plausible physical ranges; it converts numeric strings, rounds values to two decimals, preserves raw values, and drops duplicate IDs. Rejected/cleaned/duplicate counts are exposed. The simulator emits clean samples by default; malformed-input cleaning is exercised by automated tests.

Quality faults are independent of physical signature injections. Health continues during missing measurements. Source `id` and `seq` retain measurement identity and generation order; a separate `delivery_seq` advances for every delivery, including duplicates and delayed samples. Frames carry both observation and delivery simulation times. A reading delayed by more than 3 seconds, or older than the latest reading from that sensor, is retained and scored as historical evidence but excluded from live incident association. It cannot overwrite a newer latest reading. Freshness is measured from observation time, so delayed arrivals cannot make old measurements appear current.

| Rule | Condition |
| --- | --- |
| RF_POWER | received power > −48 dBm |
| RF_FREQUENCY | frequency outside 1130–1270 MHz |
| RF_LOW_SNR | SNR < 9 dB |
| IR_HEAT | brightness temperature > 335 K |
| SENSOR_OUTAGE | explicit `available == false` health sample |
| ML_OUTLIER | Isolation Forest decision function < −0.08 |

There is one fixed, seeded scikit-learn `IsolationForest` per modality: 64 trees, 512 nominal synthetic training samples, contamination 0.02, random state 42. RF features are power/frequency/SNR; IR uses temperature. No online retraining occurs, so injections cannot poison the nominal training set. The decision score is **not a probability**, confidence estimate or causal label. ML can flag measurements that deterministic rules do not catch.

Anomalous measurements associate to a nearby incident within 8 km of its anchor. An actual pair of anomalous readings from different sensors within 8 km / 12 seconds is required to label cross-sensor correlation; that pair is retained for audit. Health incidents are grouped separately by sensor. Incidents resolve after **more than 6 seconds** with no anomalous observations, while a bounded association buffer retains candidates for the full 12-second event-time window (plus permitted delivery skew for ordering). A qualifying cross-sensor pair can reopen a resolved incident; `reopened_count` and `reopened_at_s` record that transition. Same-sensor observations do not reopen resolved incidents. Correlation indicates co-occurrence, not proof of a common emitter or cause. The demo's stages are spaced beyond this window so they remain separate incidents.

Storage is bounded and in memory: ingestion retains 2400 frames (roughly 10 minutes nominal; less with extra signatures), analytics retains 3600 readings and up to 150 incidents, each with the latest 32 evidence rows, a representative row per sensor and its first correlation pair. Duplicate detection retains 10,000 IDs. At most 100 active/scheduled injections are accepted. Polling catches replay gaps and displays their count. Restart/reset clears volatile history. Export important evidence before restarting. There is no durable event bus, database or operational audit store.

At most 20 active/scheduled quality faults are accepted. The delayed queue is capped at 2400 source rows; overflow counts as dropped. The quality journal retains 30 summaries. Overlapping faults apply missing → malformed → delayed → duplicate delivery. Cancelling a delayed fault does not erase already queued frames. Recent deduplication/rejection/late-archive events keep status yellow for a six-second quiet window; stale measurements or health keep attention active until fresh data arrives. Explicit sensor outages and cross-sensor incidents take higher red priority.

Ingestion connectivity and snapshot age are displayed separately from simulated sensor outages. On connection failure, the UI retains observations but marks the pipeline stale and hides current numeric sensor values. No sensor outage is inferred from an unavailable analytics service.

## API

Browser-facing analytics endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/state` | simulation time, sensor geometry, injections, cleaned telemetry, incidents/evidence, model metadata, pipeline state |
| `POST /api/injections` | validated injection; returns the ingestion-created ID and affected sensors (201) |
| `DELETE /api/injections/{id}` | end an injection at current simulation time |
| `POST /api/quality-faults` | create a backend delivery fault: duplicate, malformed, delayed or missing |
| `DELETE /api/quality-faults/{id}` | stop new fault effects; already queued frames still drain |
| `POST /api/demo` | reset and schedule the three-stage demonstration |
| `POST /api/reset` | reset the scenario and analytics history |
| `GET /health` | analytics process health and ingestion connectivity (internal in Compose) |

Ingestion exposes `GET /frames?after=<cursor>`, `/health`, and matching `/injections`, `/demo` and `/reset` mutation endpoints without the `/api` prefix. FastAPI schemas are available at `/docs` on the local backend ports. `GET /frames` includes cursor, run/instance identifiers and a replay-gap flag. The API is intended for trusted localhost use; external exposure is outside this prototype's scope.

Example injection through the Compose frontend:

```sh
curl -X POST http://localhost:8080/api/injections \
  -H "Content-Type: application/json" \
  -d '{"kind":"signature","x":55,"y":42,"duration_s":20,"rf_power_delta_db":30,"frequency_mhz":1335,"snr_delta_db":-17,"ir_temperature_delta_k":70,"label":"Overlap signature"}'
```

## Tests and verification

```powershell
.venv/Scripts/python.exe -m pytest -q
npm.cmd --prefix frontend test
npm.cmd --prefix frontend run build
.venv/Scripts/python.exe -m scripts.replay --output artifacts/demo-report.json
.venv/Scripts/python.exe -m scripts.evaluate
.venv/Scripts/python.exe -m scripts.build_docs
```

Backend tests cover nominal streaming, reproducibility, coverage, actual measurement changes, out-of-coverage negative controls, modality isolation, interference, outage recovery, cleaning/rejection/deduplication, ML-only detection, time/space association, duration/delay, replay gaps, API proxying and unavailable ingestion. Frontend tests cover zoom/pan bounds and sensor geometry. The smoke script additionally exercises real localhost HTTP across both streaming services and the frontend proxy.

Regenerate `scripts.evaluate` and then `scripts.build_docs` after changing model/simulation/settings code. Tests compare source and dataset hashes to catch stale artifacts; re-run tests after regeneration. The walkthrough has no JavaScript or live API dependency. Source snapshots intentionally export only an explicit allowlist of implementation and test files.

The current implementation was checked with **81 passing backend tests**, **8 passing frontend tests**, a successful Vite production build, the deterministic replay and expanded live HTTP smoke. **Docker was not installed on the build workstation**, so Compose/container execution remains unverified there; the same Python modules and React build were exercised locally. See [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) for the manual offline and container checklist.

The technical brief now follows the role's four areas: Data pipeline & integration; Applied ML; Visualization & decision interfaces; Systems integration & deployment. It includes an overview, a compact description of implemented capability and review artifacts, and a collapsed settings appendix. **Proposed Microservices Architectures on Cloud** compares Azure Container Apps, Amazon ECS on Fargate and Google Cloud Run, including network/identity/data boundaries and Dev → Test → Stage → Prod. Production deployment is explicitly TBD; these diagrams do not provision cloud resources or claim production validation.

## Aircraft GNSS degradation

Right-click the map, select **GNSS jamming / aircraft navigation**, then set radius (1–60 km), severity (0.1–1), delay and duration. **Center on aircraft's planned position** places the area on the planned orbit. **Generate anomaly scenario** fills the selected injection's controls with varied, bounded anomalous settings; it does not submit. GNSS generation may recenter a distant map point to keep the aircraft within the generated area. Review the displayed center and settings, then Apply.

GNSS is a subsystem of IR-02, not a third sensing platform. The backend tests the true aircraft position against a uniform circular effects area each tick. It reduces C/N₀ using `43 − 35 × strongest active severity` plus independently seeded noise. Below 28 dB-Hz, the receiver loses its fix: reported position freezes, fix age increases and uncertainty grows by 0.25 km/s from 0.03 km. True flight, physical IR coverage and thermal collection continue. The map shows the last reported position, uncertainty and last-known footprint. The fixed RF station is unaffected. This is a simplified receiver-effects model, not calibrated propagation, spoofing, aircraft flight-control failure or a real transmitted signal.

Analytics cleans navigation telemetry and applies rules for low C/N₀, invalid fix, fix age >3s and uncertainty >0.5 km. A separate 64-tree Isolation Forest trains on 512 nominal navigation samples with seed 43, using C/N₀, fix age and uncertainty; score cutoff remains −0.08. No injection ID or simulator truth enters detection. Navigation incidents are separate from thermal/RF signatures, and explanations do not assert jamming as a proven cause. Invalid-fix or high-uncertainty IR observations still undergo thermal detection but cannot form precise RF/IR associations. Previously recorded valid pairs remain historical evidence.

After cancellation, expiry or leaving the area, three consecutive good receiver samples restore the fix. The navigation incident resolves after the usual >6s quiet period. Reset also clears the receiver state. The evaluation report includes 700 navigation samples across five cases and four held-out seeds, separately from the 2,700 RF/IR measurements; [navigation-evaluation.json](frontend/public/navigation-evaluation.json) includes every label and score.
