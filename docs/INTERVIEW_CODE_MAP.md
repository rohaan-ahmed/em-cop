# EM-COP interview code map

Use this as a quick reference during the interview. File links point to the implementation, not generated copies.

## System in 30 seconds

```text
React dashboard
      │  GET /api/state and operator actions
      ▼
FastAPI analytics service
  cleaning → rules + Isolation Forest → RF geolocation → time/space correlation
      │  polls /frames and forwards injection requests
      ▼
FastAPI ingestion service
  deterministic sensor simulation → data-quality transport effects → replay buffer
```

The frontend never creates an alert. An injection is posted through analytics to ingestion, changes simulated sensor readings, and only then can backend analytics create an incident.

## Core source files

| Area | Source file | What it does | Key implementation or algorithm | Fast interview answer |
|---|---|---|---|---|
| Shared sensor model | [`backend/common.py`](../backend/common.py) | Defines the three sensors, coverage, movement, injection contracts and RF/IR offsets. | Elliptical IR footprint; sector or circular RF coverage; circular UAV orbit; constant-speed interpolation along a road polyline for the mobile receiver; Pydantic request validation. | “This is the shared data contract and simplified world geometry. Invalid or impossible injections are rejected before simulation.” |
| Threshold configuration | [`backend/config.py`](../backend/config.py) | Holds the versioned RF, IR, GNSS, ML, freshness and correlation limits. | RF power > −48 dBm; frequency outside 1130–1270 MHz; SNR < 9 dB; IR > 335 K; ML score < −0.08; 8 km / 12 s association window. | “Thresholds are centralized, versioned demonstration assumptions and are visible to the operator. They are not presented as field-calibrated limits.” |
| Synthetic sensors | [`backend/simulation.py`](../backend/simulation.py) | Generates 1 Hz RF, IR, health and navigation observations. Applies injections to sensor physics before analytics sees the data. | Fixed random seeds; Gaussian measurement noise; inverse-distance RF power term `−20 log10(d/30)`; noisy direction finding; thermal attenuation away from image centre; bounded replay buffer. | “The simulator emits observations, not incidents. Injection truth is retained for audit but is never used by detection.” |
| Ingestion API | [`backend/ingestion.py`](../backend/ingestion.py) | Owns the simulation clock, sensor stream, injection endpoints, data-quality faults and replay endpoint. | FastAPI lifespan task ticks once per second; `/frames?after=cursor` supports incremental delivery and recovery. | “Ingestion is deliberately separate so a real connector can replace the simulator without rewriting analytics or the UI.” |
| Analytics API | [`backend/analytics.py`](../backend/analytics.py) | Polls ingestion, feeds the engine, exposes `/api/state`, proxies injections, and records operator actions. | Polls every 0.5 s; uses stream instance/run identity plus delivery cursors; replays from zero after a restart; reports stale/disconnected state. | “This is the integration boundary. It confirms mutations against backend state and never assumes that a requested injection succeeded.” |
| Cleaning and detection | [`backend/engine.py`](../backend/engine.py) | Cleans observations, applies rules and ML, creates incidents, tracks freshness, builds explanations and operator status. | Schema/type/range checks; finite-number validation; numeric-string conversion; ID deduplication; late-data handling; deterministic rules; three Isolation Forest models. | “Rules catch known hazards; Isolation Forest catches unusual combinations. Every flag includes observed value, threshold, model version and provenance.” |
| Time-space correlation | [`backend/engine.py`](../backend/engine.py) `associate()` | Groups anomalous evidence into incidents and retains the actual evidence pair used for fusion. | Geometry-aware separation; 8 km and 12 s windows; modality and navigation eligibility checks; 6 s quiet-time resolution; incidents can reopen on valid new evidence. | “Correlation is deterministic, not ML. It requires compatible location geometry and event time, and it stores the pair that justified the association.” |
| Passive RF geolocation | [`backend/geolocation.py`](../backend/geolocation.py) | Converts bearings from the fixed and mobile RF receivers into a position and uncertainty ellipse. | Two-line intersection; rejects cuts below 15°; same-emitter match within 1.5 MHz; rejects power residual > 6 dB; linearized covariance creates a 2σ ellipse. | “One receiver produces a line of bearing. Two suitable bearings produce a cross-fix with explicit uncertainty; poor geometry is rejected.” |
| GNSS degradation | [`backend/navigation.py`](../backend/navigation.py) | Models GNSS effects on the SkyRanger and validates navigation telemetry. | `C/N₀ = 43 + noise − 35 × severity`; fix lost below 28 dB-Hz; last position freezes; uncertainty grows `0.03 + 0.25 × fix age`; reacquires after three good samples. | “GNSS interference degrades aircraft navigation, not the IR detector itself. Thermal collection continues, but uncertain positions are withheld from precise fusion.” |
| Frequency plan | [`backend/spectrum_plan.py`](../backend/spectrum_plan.py) | Compares RF detections with friendly channel assignments and proposes deconfliction actions. | Frequency guard bands; assigned geographic areas; clear-spare search using plan overlap and a 60 s activity lookback; operator approval before retuning. | “The system can recommend a response, but the operator remains in control and every decision is audited.” |
| Incident confidence | [`backend/confidence_model.json`](../backend/confidence_model.json) and [`backend/engine.py`](../backend/engine.py) `confidence()` | Converts incident-level evidence into a 0–1 confidence score with human-readable reasons. | Logistic regression over RF/IR agreement, receiver count, location, rule/ML evidence and persistence; output clipped to 0.01–0.99. | “Confidence is a separate calibrated decision-support model. It is not the Isolation Forest anomaly score and it is not certainty.” |

## Frontend and operator workflow

| Area | Source file | What it does | Key implementation or algorithm | Fast interview answer |
|---|---|---|---|---|
| Main dashboard | [`frontend/src/main.jsx`](../frontend/src/main.jsx) | Polls live state and renders sensor cards, map, telemetry, incidents, evidence and provenance. | React state/effects; SVG terrain and sensor layers; backend-derived status; bounded pan/zoom; evidence drill-down. | “The dashboard is a decision interface over backend state. It does not contain detection logic.” |
| Map geometry | [`frontend/src/geometry.mjs`](../frontend/src/geometry.mjs) | Keeps zoom and panning inside the fictional theatre and mirrors sensor coverage for previews. | View-box clamping; cursor-anchored 1×–3× zoom; SVG sector construction. | “Frontend geometry is for display and preview. Backend coverage remains authoritative.” |
| Injection controls | [`frontend/src/InjectionControls.jsx`](../frontend/src/InjectionControls.jsx) | Shows scenario examples, planned RF/IR phases and active injections. | Presents timing, position, coverage and affected sensors returned by the backend. | “The operator sees what was requested and what the backend says will actually be observed.” |
| Injection payloads | [`frontend/src/injections.mjs`](../frontend/src/injections.mjs) | Builds validated payloads for signatures, interference, outages and GNSS degradation. Generates realistic anomalous examples. | Independent RF/IR start, location and duration; bounded generated values; predicted sensor position at future start time. | “The generator fills valid anomalous values for demonstration. Detection still happens from resulting backend telemetry.” |
| Status and data quality | [`frontend/src/MissionPanels.jsx`](../frontend/src/MissionPanels.jsx) | Displays green/yellow/red operator status, GNSS telemetry and the Data Quality Lab. | Backend-derived freshness and explanations; duplicate, malformed, delayed and missing-reading experiments. | “The Data Quality Lab injects transport faults in ingestion and shows how analytics rejects, deduplicates, archives or recovers.” |
| Decision panels | [`frontend/src/DecisionPanels.jsx`](../frontend/src/DecisionPanels.jsx) | Displays confidence, frequency plan, recommendations, audit history, archive imagery and demo guidance. | Confidence bands are presentation only; approval/rejection calls backend APIs; spectrum chart uses live RF measurements. | “Recommendations are evidence-linked and require a human decision. The interface preserves the audit trail.” |
| Visual design | [`frontend/src/styles.css`](../frontend/src/styles.css), [`features.css`](../frontend/src/features.css), [`decision.css`](../frontend/src/decision.css) | Defines the responsive COP layout, terrain, cards, evidence panels, dialogs and decision-support styling. | CSS Grid/Flexbox, responsive breakpoints and accessible focus states. | “The visual hierarchy is designed for one-glance status with deeper evidence available on demand.” |

## ML evaluation and reproducibility

| Source file | What it proves | Method or artifact | Fast interview answer |
|---|---|---|---|
| [`scripts/evaluate.py`](../scripts/evaluate.py) | Compares rules, ML, and their combination on held-out scenarios. | Seeds 101, 202, 303 and 404 are separate from training seed 42; calculates TP/FP/FN/TN, precision, recall, F1, false alarms per 1,000 normal readings and detection delay. | “The evaluation is repeatable and held out from training, but it is still synthetic and scenario-dependent.” |
| [`scripts/calibrate_confidence.py`](../scripts/calibrate_confidence.py) | Fits the incident confidence model separately from anomaly detection. | Scikit-learn logistic regression on simulated incident evidence from seeds 1000–1059; exports coefficients, reliability bins and Brier score. | “Anomaly detection asks whether a reading is unusual. Confidence asks how often incidents with this body of evidence were real in calibration runs.” |
| [`scripts/navigation_evaluation.py`](../scripts/navigation_evaluation.py) | Evaluates GNSS rules and Isolation Forest behaviour. | Five cases over four held-out seeds, including nominal, inside/outside interference area and reacquisition. | “The test measures receiver-effect detection and explicitly does not claim to distinguish jamming from obstruction.” |
| [`scripts/replay.py`](../scripts/replay.py) | Produces a deterministic end-to-end demonstration report. | Replays the fixed three-stage scenario and serializes incidents and evidence. | “The demo is scripted, while incidents are generated live by analytics from the resulting observations.” |
| [`scripts/build_docs.py`](../scripts/build_docs.py) | Keeps the static technical walkthrough aligned with code and settings. | Substitutes live thresholds and evaluation values; creates SHA-256 hashes and an allowlisted source snapshot. | “The walkthrough is generated from implementation settings, which reduces documentation drift.” |
| [`scripts/render_evaluation.py`](../scripts/render_evaluation.py) | Turns evaluation JSON into the human-readable evaluation page. | Renders metrics, failure modes and source hashes into the HTML template. | “The HTML is a readable view over frozen machine-readable results, not hand-entered metrics.” |
| [`docs/pipeline-template.html`](pipeline-template.html) | Source template for the technical pipeline walkthrough and proposed cloud architecture. | Covers data pipeline and integration, applied ML, decision interfaces, and systems integration/deployment. | “This is the editable source. `frontend/public/pipeline.html` is generated output.” |
| [`docs/evaluation-template.html`](evaluation-template.html) | Source template for the readable model evaluation. | Shows overall comparison, scenario results, failures and validation limits. | “It emphasizes where the model helps, where it fails and what production validation remains.” |

## Tests and operational proof

| Source file | Main coverage | Useful question it answers |
|---|---|---|
| [`tests/test_pipeline.py`](../tests/test_pipeline.py) | Nominal streaming, reproducibility, coverage, physical injection effects, rules, ML-only anomalies, outages, correlation and replay gaps. | “How do you prove alerts come from sensor changes rather than injection metadata?” |
| [`tests/test_api.py`](../tests/test_api.py) | Real FastAPI boundaries, proxying, restart identity, replay, backend-derived quality state and failure responses. | “What happens if ingestion restarts or becomes unavailable?” |
| [`tests/test_quality_and_motion.py`](../tests/test_quality_and_motion.py) | UAV orbit, moving coverage, duplicate/malformed/missing/delayed data, freshness and green/yellow/red recovery. | “How does the pipeline behave under bad or late data?” |
| [`tests/test_geolocation_and_plan.py`](../tests/test_geolocation_and_plan.py) | Bearing privacy, cross-fix uncertainty, RF/IR fusion, frequency-plan conflict, confidence, mobile receiver and operator audit. | “How do you locate a passive emitter and keep the recommendation explainable?” |
| [`tests/test_navigation.py`](../tests/test_navigation.py) | GNSS loss, frozen reported position, reacquisition, uncertain fusion and API recovery. | “What exactly does GNSS jamming affect?” |
| [`tests/test_offsets.py`](../tests/test_offsets.py) | Independent RF/IR timing, spatial offsets, durations, coverage and negative correlation controls. | “Can two signatures be related without being simultaneous or co-located?” |
| [`frontend/tests/geometry.test.mjs`](../frontend/tests/geometry.test.mjs) and [`frontend/tests/injections.test.mjs`](../frontend/tests/injections.test.mjs) | Bounded map interaction, coverage preview, offset planning and generated scenario validity. | “How do you keep operator inputs and map behaviour predictable?” |
| [`docs/ACCEPTANCE.md`](ACCEPTANCE.md) | Manual demonstration and failure-recovery checklist. | “How would you demonstrate the system to a reviewer?” |

## Deployment and startup

| Source file | What it does | Current production position |
|---|---|---|
| [`compose.yaml`](../compose.yaml) | Runs separate ingestion, analytics and frontend containers on an internal Docker network. Only Nginx is exposed on `127.0.0.1:8080`. | Good prototype isolation and repeatability. Production deployment, durable storage, identity, secrets, observability and scaling remain TBD. |
| [`Dockerfile.backend`](../Dockerfile.backend) | Builds a pinned Python service image and runs it as a non-root user. | The same image is used for ingestion and analytics with different Compose commands. |
| [`frontend/Dockerfile`](../frontend/Dockerfile) | Multi-stage React build followed by a small Nginx runtime image. | Keeps Node and build tools out of the runtime image. |
| [`frontend/nginx.conf`](../frontend/nginx.conf) | Serves the SPA and proxies `/api/` to analytics. | The browser has one origin and cannot call ingestion directly. |
| [`scripts/start-windows.ps1`](../scripts/start-windows.ps1) and [`Start EM-COP.cmd`](../Start%20EM-COP.cmd) | Stops the previous local instance, checks dependencies/ports, starts all three development processes and opens the browser when healthy. | Convenience launcher for the offline prototype; Docker Compose is the reproducible packaging path. |
| [`requirements.lock.txt`](../requirements.lock.txt) and [`frontend/package-lock.json`](../frontend/package-lock.json) | Pin backend and frontend dependencies. | Supports reproducible builds and provides inputs for dependency/security scanning. |

## Jacqueline quick-answer table

| Likely question | Concise answer | Show this code |
|---|---|---|
| Why two backend services? | Ingestion owns connectors, ordering and replay; analytics owns cleaning, models, fusion and decisions. Either side can change independently. | [`backend/ingestion.py`](../backend/ingestion.py), [`backend/analytics.py`](../backend/analytics.py) |
| What ML is used? | Separate 64-tree Isolation Forests for RF, IR and GNSS, trained once on 512 seeded nominal samples with 2% contamination. A fixed decision score threshold of −0.08 raises an outlier reason. | [`backend/engine.py`](../backend/engine.py) `train_models()` and `evaluate()` |
| Why Isolation Forest? | It is lightweight, fast on a small feature set, does not require labelled threats and complements explicit rules. Its limitation is sensitivity to synthetic training assumptions. | [`backend/engine.py`](../backend/engine.py), [`scripts/evaluate.py`](../scripts/evaluate.py) |
| Is the anomaly score a probability? | No. It is the Isolation Forest decision score. Incident confidence comes from a separate logistic model and is labelled with its method and evidence. | [`backend/engine.py`](../backend/engine.py) `confidence()` |
| How is correlation done? | Deterministic event-time and geometry association within 12 seconds and 8 km. Bearing wedges, RF fixes and IR points are compared differently. | [`backend/engine.py`](../backend/engine.py) `associate()`, [`backend/geolocation.py`](../backend/geolocation.py) `separation()` |
| How is an emitter located? | Each passive RF receiver produces a noisy bearing. Compatible bearings from different receivers are intersected, screened for geometry/frequency/power consistency, then expressed as a 2σ error ellipse. | [`backend/geolocation.py`](../backend/geolocation.py), [`backend/engine.py`](../backend/engine.py) `geolocate()` |
| How is bad data handled? | Validate identity, modality, time, coordinates, structure, finite values and physical bounds; deduplicate by source ID; archive late data without allowing it to change current incidents. | [`backend/engine.py`](../backend/engine.py) `clean()` and `process()` |
| What does the Data Quality Lab do? | It creates duplicate, malformed, delayed or missing deliveries inside ingestion. Analytics then handles them through the real cleaning/freshness path. | [`backend/simulation.py`](../backend/simulation.py) `_transport()`, [`frontend/src/MissionPanels.jsx`](../frontend/src/MissionPanels.jsx) |
| How do you know the frontend is not fabricating alerts? | Tests remove injection IDs and still detect from measurements; out-of-coverage injections produce no affected measurements or incidents. The UI only reads `/api/state`. | [`tests/test_pipeline.py`](../tests/test_pipeline.py), [`frontend/src/main.jsx`](../frontend/src/main.jsx) |
| What is reproducible? | Seeds, thresholds, scenarios, dependency versions, evaluation dataset hashes and source hashes are fixed. Docker Compose packages the services. | [`scripts/evaluate.py`](../scripts/evaluate.py), [`scripts/build_docs.py`](../scripts/build_docs.py), [`compose.yaml`](../compose.yaml) |
| What is deliberately simplified? | Synthetic propagation, terrain occlusion, thermal localization, jamming waveforms and in-memory storage. The UI and documentation state these limits. | [`backend/simulation.py`](../backend/simulation.py), [`docs/pipeline-template.html`](pipeline-template.html) |
| What would you productionize first? | Replace the simulator with authenticated connectors, add a durable event bus and databases, instrument latency/quality, validate on representative recordings, establish model governance, and deploy through Dev/Test/Stage/Prod with workload identity and network isolation. | [`compose.yaml`](../compose.yaml), [`docs/pipeline-template.html`](pipeline-template.html) |

## Numbers worth remembering

| Setting | Value |
|---|---:|
| Sensor rate | 1 Hz per sensor, plus health |
| Analytics poll | 0.5 s |
| Correlation | 8 km and 12 s |
| Incident resolution | More than 6 quiet simulation seconds |
| Freshness limit | 3 s |
| Isolation Forest | 64 trees, 2% contamination |
| ML training | 512 nominal samples per RF, IR and GNSS model |
| ML threshold | Decision score < −0.08 |
| RF bearing match | Within 1.5 MHz and 1 s |
| Minimum bearing cut | 15° |
| RF power-consistency rejection | More than 6 dB residual |
| Fixed receiver | 55 km, 80° sector, 900–1400 MHz, 1.5° 1σ bearing error |
| Mobile receiver | 25 km, 360°, 400–2700 MHz, 2.5° 1σ bearing error, 80 km/h patrol |
| IR UAV | 28 × 23 km footprint, 6 km orbit, 180 s circuit, 6,500 m simulated altitude |
| GNSS fix loss | C/N₀ < 28 dB-Hz |
| GNSS reacquisition | 3 consecutive good samples |

## Generated files versus source of truth

- Edit `docs/pipeline-template.html`, `docs/evaluation-template.html` and the Python generators.
- `frontend/public/pipeline.html`, `frontend/public/evaluation.html`, evaluation JSON/JSONL and `frontend/public/reference/` are generated review artifacts.
- Regenerate them with `python -m scripts.evaluate`, `python -m scripts.navigation_evaluation` and `python -m scripts.build_docs` after changing algorithms, settings or documentation templates.
