import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { boundedView, zoomView, covers, sectorPath } from './geometry.mjs';
import { OperatorStatus, QualityDialog, NavigationTelemetry } from './MissionPanels.jsx';
import { InjectionCard } from './InjectionControls.jsx';
import { DEMO_SCENARIOS, scenarioPayload, randomScenario, sensorAtTime } from './injections.mjs';
import { ConfidenceBadge, ConfidenceBlock, DeconflictionCard, DemoGuide, ImageryOverlay, SpectrumPanel } from './DecisionPanels.jsx';
import './styles.css';
import './features.css';
import './decision.css';

const fmt = (n, digits = 1) => typeof n === 'number' ? n.toFixed(digits) : '—';
const clock = t => `${String(Math.floor((t || 0) / 60)).padStart(2, '0')}:${String((t || 0) % 60).padStart(2, '0')}`;
const UNITS = { power_dbm: 'dBm', frequency_mhz: 'MHz', snr_db: 'dB', temperature_k: 'K', cn0_dbhz: 'dB-Hz', fix_age_s: 's', position_uncertainty_km: 'km' };
const LABELS = { power_dbm: 'RF power', frequency_mhz: 'Frequency', snr_db: 'SNR', temperature_k: 'Temperature' };
const BORDER_ROAD = [[41, 10], [43.5, 20], [45.5, 28], [49, 36], [52, 44]];
const ROLE = { fixed: 'Fixed passive ES receiver', mobile: 'Mobile ES vehicle' };
const LOCATION = { 'cross-fix': 'RF cross-fix', bearing: 'Bearing only', ir: 'IR geolocation', reported: 'Reported position' };
const locationText = r => {
  const l = r.location;
  if (!l) return r.sensor_type === 'IR' ? (r.fusion_eligible === false ? 'IR geolocation withheld: aircraft navigation degraded' : 'IR geolocation from aircraft navigation') : null;
  if (l.basis === 'bearing') return `Line of bearing ${l.bearing_deg.toFixed(1)}° ±${(2 * l.bearing_sigma_deg).toFixed(0)}°. No position from one receiver.`;
  if (l.basis === 'cross-fix') return `Bearing ${l.bearing_deg.toFixed(1)}° crossed with ${l.partner.sensor_id} ${l.partner.bearing_deg.toFixed(1)}° (${l.crossing_deg}° cut). Fix ±${l.uncertainty_km} km.`;
  return null;
};
function Glyph({ name = 'radar', size = 22 }) {
  const paths = { radar: <><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 12 19 5M12 3v3M3 12h3M12 18v3M18 12h3"/><circle cx="14" cy="10" r="1" fill="currentColor"/></>,
    plane: <><path d="m12 2 3 7 7 4v2l-8-2v6l3 2v1l-5-1-5 1v-1l3-2v-6l-8 2v-2l7-4Z"/></>,
    layers: <><path d="m2 8 10-6 10 6-10 6ZM2 12l10 6 10-6M2 16l10 6 10-6"/></>,
    pulse: <path d="M2 12h5l3-8 4 16 3-8h5"/>,
    target: <><circle cx="12" cy="12" r="7"/><path d="M12 1v7M12 16v7M1 12h7M16 12h7"/></>,
    truck: <><path d="M2 7h12v9H2zM14 10h4l3 3v3h-7z"/><circle cx="6" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/><path d="M8 3v4M5 4l3 3 3-3"/></>,
    chevron: <path d="m8 5 7 7-7 7"/>, download: <><path d="M12 2v13m-5-5 5 5 5-5M3 16v5h18v-5"/></> };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] || paths.radar}</svg>;
}

async function request(path, method = 'GET', body) {
  const response = await fetch(`/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(6000) });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : JSON.stringify(result.detail));
  return result;
}

function App() {
  const [data, setData] = useState(null), [error, setError] = useState(''), [selected, setSelected] = useState(null);
  const [injectionPoint, setInjectionPoint] = useState(null), [pending, setPending] = useState(false), [notice, setNotice] = useState('');
  const [tab, setTab] = useState('active'), [layers, setLayers] = useState({ coverage: true, territories: true, grid: false, plan: true, bearings: true });
  const [evidenceTab, setEvidenceTab] = useState('explanation'), [bottomTab, setBottomTab] = useState('spectrum');
  const [qualityOpen, setQualityOpen] = useState(false), [guideOpen, setGuideOpen] = useState(false);
  const closeQuality = useCallback(() => setQualityOpen(false), []);
  const mounted = useRef(true);
  const incidentReview = useRef(null), evidencePanel = useRef(null);
  const refresh = useCallback(async () => {
    try { const next = await request('/state'); if (mounted.current) { setData(next); setError(''); } }
    catch (err) { if (mounted.current) setError(`Analytics connection lost. ${err.message}`); }
  }, []);
  useEffect(() => {
    mounted.current = true; let timer;
    const poll = async () => { await refresh(); if (mounted.current) timer = setTimeout(poll, 1000); };
    poll(); return () => { mounted.current = false; clearTimeout(timer); };
  }, [refresh]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 7000); return () => clearTimeout(timer); }, [notice]);
  const mutate = async (path, method = 'POST', body) => {
    setPending(true);
    try { const result = await request(path, method, body); await refresh(); return result; }
    catch (err) { setNotice(`Request failed: ${err.message}`); return null; }
    finally { setPending(false); }
  };
  const sensors = data?.sensors || [], incidents = data?.incidents || [], active = incidents.filter(i => i.status === 'active');
  const incident = incidents.find(i => i.id === selected) || null;
  const imageryFocus = (incident?.imagery ? incident : null) || incidents.find(i => i.status === 'active' && i.imagery) || null;
  const connected = !!data?.pipeline?.connected && !error;
  const choose = id => {
    setSelected(id); setEvidenceTab('explanation');
    requestAnimationFrame(() => {
      const pane = incidentReview.current;
      if (pane && evidencePanel.current && pane.scrollHeight > pane.clientHeight) {
        pane.scrollTo({ top: evidencePanel.current.offsetTop,
          behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      }
    });
  };
  const reset = async demo => {
    if (await mutate(demo ? '/demo' : '/reset')) {
      setSelected(null); setTab('active');
      setNotice(demo ? 'Demo started. T+03 emitter on a friendly channel with heat signature. T+34 interference. T+52 IR outage.' : 'Scenario reset. Plan restored to v3, incidents and decisions cleared.');
    }
  };
  const decide = async (id, decision) => {
    const result = await mutate(`/incidents/${id}/deconfliction`, 'POST', { decision });
    if (result) setNotice(decision === 'approve' ? `${result.recommendation.summary}. Plan updated and logged.` : 'Recommendation rejected. Plan unchanged. Decision logged.');
  };
  const task = async id => { const result = await mutate(`/incidents/${id}/imagery-tasking`, 'POST'); if (result) setNotice(`EO collection queued. Next pass ${result.next_pass_utc} (est.).`); };
  const exportEvidence = () => {
    const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), fictional: true, run_id: data.run_id,
      seed: data.seed, instance_id: data.instance_id, model: data.model, navigation_model: data.navigation_model, correlation_config: data.correlation_config, incident }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `${incident.id}-evidence.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <div className="app-shell">
    <header className="topbar">
      <div className="brand"><div className="brand-symbol"><Glyph size={29}/></div><div><h1>LITTORAL <span>WATCH</span></h1><p>ELECTROMAGNETIC COMMON OPERATING PICTURE</p></div></div>
      <div className="theatre"><span className="eyebrow">EXERCISE AREA</span><strong>North Veyra littoral <span className="muted">/</span> 07</strong></div>
      <div className="top-actions"><span className={`connection ${connected ? '' : 'disconnected'}`}><i/>{connected ? 'LIVE SIMULATION' : 'CONNECTING / STALE'}</span><button className="button guide-button" onClick={() => setGuideOpen(true)}>What happens?</button><button className="button demo-button" disabled={pending || !connected} onClick={() => reset(true)}>▶ Run demo</button></div>
    </header>
    <div className="subbar"><div><span>Local simulation</span><span className="sub-divider">/</span><a href="/pipeline.html" target="_blank" rel="noreferrer">Explore the pipeline ↗</a></div><div><span className="muted">SCENARIO TIME</span><b className="mono">T+{clock(data?.sim_time_s)}</b><span className="seed">PLAN v{data?.frequency_plan?.version ?? '—'}</span><span className="seed">SEED {data?.seed || 42}</span></div></div>
    {(error || data?.pipeline?.error) && <div className="error-banner" role="alert">{error || data.pipeline.error} — last observations retained; do not infer current sensor status.</div>}
    <main className="workspace">
      <aside className="left-rail">
        <div className="section-heading"><h2>Sensor network</h2><span className="count">{String(sensors.length).padStart(2, '0')}</span></div>
        <div className="sensor-list">{sensors.map(sensor => <SensorCard key={sensor.id} sensor={sensor} reading={data.latest[sensor.id]} health={data.sensor_health[sensor.id]} history={data.telemetry.filter(r => r.sensor_id === sensor.id)} connected={connected} freshness={data.quality?.sensors[sensor.id]} thresholds={data.thresholds?.[sensor.type] || []} navigationThresholds={data.thresholds?.GNSS}/>)}</div>
        <section className="layer-panel"><div className="section-heading"><h2>Map layers</h2><Glyph name="layers" size={17}/></div>
          {[['coverage', 'Sensor coverage', 'cyan'], ['bearings', 'Lines of bearing and fixes', 'cyan'], ['plan', 'Friendly frequency plan', 'green'], ['territories', 'Territorial boundaries', 'amber'], ['grid', 'Coordinate grid', 'muted']].map(([key, label, color]) => <label className="layer-row" key={key}><span className={`layer-key ${color}`}/><span>{label}</span><input aria-label={label} type="checkbox" checked={layers[key]} onChange={e => setLayers({ ...layers, [key]: e.target.checked })}/></label>)}
        </section>
        <section className="injection-list"><div className="section-heading"><h2>Scenario injections</h2><span className="count">{data?.injections?.length || 0}</span></div>
          {!data?.injections?.length && <p className="muted small empty-injections">No active injections.<br/>Right-click the map to create one.</p>}
          {data?.injections?.map(event => <InjectionCard key={event.id} event={event} time={data.sim_time_s} pending={pending} onCancel={id => mutate(`/injections/${id}`, 'DELETE')}/>)}
        </section>
        <div className="rail-footer"><a className="pipeline-link" href="/pipeline.html" target="_blank" rel="noreferrer"><span className="eyebrow">PIPELINE <span>↗</span></span><p>Ingestion <span>→</span> Cleaning <span>→</span><br/>Rules + ML <span>→</span> Correlation</p><small>Data flow, detection and test results</small></a><div className="mini-stats"><span>{data?.cleaning?.cleaned || 0} clean</span><span>{data?.cleaning?.rejected || 0} rejected</span></div><div className="technical-actions"><button className="button" onClick={() => setQualityOpen(true)}>Data quality tests</button><a href="/evaluation.html" target="_blank" rel="noreferrer">Detection test results ↗</a></div><button className="text-button" disabled={pending || !connected} onClick={() => reset(false)}>↻ Reset scenario</button></div>
      </aside>

      <section className="map-panel">
        <div className="map-heading"><div><span className="eyebrow">OPERATING PICTURE</span><h2>Veyra coastal corridor</h2></div><div className="map-status"><span className="cyan">{sensors.length} SENSORS</span><span className="amber">{active.length} ACTIVE INCIDENT{active.length === 1 ? '' : 'S'}</span></div></div>
        <TerrainMap sensors={sensors} incidents={incidents} injections={data?.injections || []} time={data?.sim_time_s || 0} layers={layers} onInject={setInjectionPoint} onSelect={choose} selected={selected} plan={data?.frequency_plan} overlay={<ImageryOverlay incident={imageryFocus} time={data?.sim_time_s || 0} pending={pending} onTask={task}/>}/>
      </section>

      <aside className="incident-rail">
        <div className="section-heading"><h2>Incident feed</h2><span className="count amber">{active.length}</span></div>
        <div className="tabs"><button className={tab === 'active' ? 'chosen' : ''} onClick={() => setTab('active')}>Active <span>{active.length}</span></button><button className={tab === 'all' ? 'chosen' : ''} onClick={() => setTab('all')}>All incidents <span>{incidents.length}</span></button></div>
        <div className="incident-review" ref={incidentReview}>
        <div className="incident-list">{(tab === 'active' ? active : incidents).map(i => <button key={i.id} className={`incident-card ${selected === i.id ? 'selected' : ''} ${i.status === 'resolved' ? 'resolved' : ''}`} onClick={() => choose(i.id)}><div className="incident-top"><span className={`severity ${i.severity}`}>{i.status === 'resolved' ? 'RESOLVED' : i.severity.toUpperCase()}</span><ConfidenceBadge confidence={i.confidence}/>{i.deconfliction?.status === 'pending' && <span className="plan-chip conflict">PLAN CONFLICT</span>}<span className="mono">T+{clock(i.last_seen_s)}</span></div><h3>{i.title}</h3><p>{i.id} <span>·</span> {i.sensor_ids.join(' + ')}</p><div className="incident-bottom"><span>{i.correlation ? '◎ Multi-sensor correlation' : i.category === 'health' ? '◇ Sensor health' : i.category === 'navigation' ? '◇ Navigation integrity' : '⌁ Anomalous measurement'}</span><Glyph name="chevron" size={14}/></div></button>)}
          {!(tab === 'active' ? active : incidents).length && <div className="empty-feed"><Glyph name="target" size={38}/><h3>Picture is clear</h3><p>{tab === 'active' ? 'No active incidents.' : 'No incidents recorded.'}<br/>Run the demo or inject a signature.</p><span>Alerts are derived from sensor data.</span></div>}
        </div>
        <div className="evidence-panel" ref={evidencePanel}><div className="section-heading"><h2>Evidence inspector</h2>{incident && <button className="icon-button" title="Export evidence JSON" aria-label="Export evidence JSON" onClick={exportEvidence}><Glyph name="download" size={17}/></button>}</div>
          {!incident ? <div className="empty-evidence"><Glyph name="pulse" size={25}/><p>Select an incident to inspect its measurements, rules and provenance.</p></div> : <>
            <div className="evidence-id"><b>{incident.id}</b><span>{incident.observation_count} observations</span></div>
            <div className="tabs evidence-tabs"><button className={evidenceTab === 'explanation' ? 'chosen' : ''} onClick={() => setEvidenceTab('explanation')}>Assessment</button><button className={evidenceTab === 'provenance' ? 'chosen' : ''} onClick={() => setEvidenceTab('provenance')}>Provenance</button></div>
            <div className="evidence-content">{evidenceTab === 'explanation' ? <>
              <DeconflictionCard item={incident.deconfliction} incidentId={incident.id} pending={pending} onDecide={decide}/>
              <ConfidenceBlock confidence={incident.confidence}/>
              {incident.correlation && <div className="correlation-note"><b>RF + IR associated</b><p>{incident.correlation.geometry === 'line of bearing' ? `IR detection ${incident.correlation.distance_km} km off the RF line of bearing` : `${incident.correlation.distance_km} km apart`} / {incident.correlation.delta_s}s apart.<br/>Within {incident.correlation.radius_km} km and {incident.correlation.window_s}s association window.{incident.rf_fix && incident.location?.basis === 'ir' && <><br/>RF cross-fix ±{incident.rf_fix.uncertainty_km} km ({incident.rf_fix.cuts} cuts) is {Math.hypot(incident.rf_fix.x - incident.x, incident.rf_fix.y - incident.y).toFixed(1)} km from the IR detection.</>}</p><small>Co-occurrence supports association; it does not establish a common cause.</small></div>}
              {Object.values(incident.representative_evidence).map(r => <div key={r.id} className="evidence-reading"><div className="evidence-sensor"><b>{r.sensor_id}</b><span>T+{clock(r.sim_time_s)}</span></div>{locationText(r) && <p className="location-line">{locationText(r)}</p>}{r.plan && r.plan.status !== 'unplanned' && <p className={`plan-line ${r.plan.status}`}>{r.plan.detail}</p>}{r.fusion_eligible === false && <p className="amber small">Location uncertain; this observation cannot form a precise RF/IR correlation.</p>}{r.reasons.map(reason => <div className="reason" key={reason.code}><span className="rule-code">{reason.code}</span><p><b>{String(reason.observed)} {UNITS[reason.field] || ''}</b> {reason.operator} {Array.isArray(reason.threshold) ? reason.threshold.join('–') : String(reason.threshold)} {UNITS[reason.field] || ''}</p><small>{reason.description}</small></div>)}</div>)}
              <p className="small muted">Resolves after more than {data.correlation_config.resolve_after_quiet_s}s without anomalous observations. Simulation time, not wall time.</p>
            </> : <>
              <dl className="provenance"><dt>Origin</dt><dd>synthetic-ingestion/v1</dd><dt>Scenario</dt><dd>Seed {data.seed} / run {data.run_id}</dd><dt>Model</dt><dd>{incident.category === 'navigation' ? data.navigation_model.version : data.model.version}</dd><dt>Training</dt><dd>{incident.category === 'navigation' ? `${data.navigation_model.training_samples} nominal navigation samples; seed ${data.navigation_model.training_seed}; features: ${data.navigation_model.features.join(', ')}` : data.model.training}</dd><dt>Association evidence</dt><dd>{incident.correlation?.evidence_ids.join(', ') || 'Single sensor'}</dd><dt>Position basis</dt><dd>{LOCATION[incident.location?.basis] || '—'}{incident.rf_fix ? ` · RF fix from ${incident.rf_fix.receivers.join(' × ')}` : ''}</dd><dt>Frequency plan</dt><dd>{data.frequency_plan?.name} v{incident.deconfliction?.plan_version ?? data.frequency_plan?.version} at detection</dd></dl>
              {Object.values(incident.representative_evidence).map(r => <div className="raw-evidence" key={r.id}><b>{r.id}</b><span>{r.timestamp}</span><span>Source: {r.injection_ids.join(', ') || 'Nominal background'}</span><span>{r.sensor_type === 'RF' ? `Receiver at ${fmt(r.location?.observer?.x)} E / ${fmt(r.location?.observer?.y)} S km · bearing ${fmt(r.bearing_deg)}°` : `Coordinates: ${fmt(r.x)} E / ${fmt(r.y)} S km`}</span><pre>{JSON.stringify({ raw: r.raw_values, cleaned: r.values, cleaning: r.cleaning }, null, 2)}</pre></div>)}
            </>}</div>
          </>}
        </div>
        </div>
        <OperatorStatus status={data?.operator_status} connected={connected} time={data?.sim_time_s}/>
      </aside>

      <section className="telemetry-panel"><div className="telemetry-heading"><div className="tabs bottom-tabs"><button className={bottomTab === 'spectrum' ? 'chosen' : ''} onClick={() => setBottomTab('spectrum')}><Glyph name="pulse" size={14}/> Spectrum & frequency plan</button><button className={bottomTab === 'telemetry' ? 'chosen' : ''} onClick={() => setBottomTab('telemetry')}>Live telemetry <span className="live-dot"/></button></div><span className="muted small">{bottomTab === 'spectrum' ? 'Plan assignments vs. what the receivers hear' : 'Latest measurements · 1 Hz / sensor · physical units'}</span></div>
        {bottomTab === 'spectrum' ? <SpectrumPanel plan={data?.frequency_plan} telemetry={data?.telemetry} incidents={incidents} audit={data?.audit} time={data?.sim_time_s || 0}/> :
        <div className="telemetry-scroll"><table><thead><tr><th>SIM TIME</th><th>SENSOR</th><th>RF POWER</th><th>FREQUENCY</th><th>SNR</th><th>BEARING</th><th>IR TEMP.</th><th>ASSESSMENT</th></tr></thead><tbody>{(data?.telemetry || []).slice(-9).reverse().map(r => <tr key={r.id}><td className="mono">T+{clock(r.sim_time_s)}</td><td><span className={`sensor-dot ${r.sensor_type.toLowerCase()}`}/>{r.sensor_id}</td><td>{fmt(r.values.power_dbm)}<small> {r.values.power_dbm !== undefined ? 'dBm' : ''}</small></td><td>{fmt(r.values.frequency_mhz)}<small> {r.values.frequency_mhz !== undefined ? 'MHz' : ''}</small></td><td>{fmt(r.values.snr_db)}<small> {r.values.snr_db !== undefined ? 'dB' : ''}</small></td><td>{fmt(r.bearing_deg)}<small> {r.bearing_deg !== undefined ? `° ${r.location?.basis === 'cross-fix' ? 'fix' : ''}` : ''}</small></td><td>{fmt(r.values.temperature_k)}<small> {r.values.temperature_k !== undefined ? 'K' : ''}</small></td><td>{r.plan?.status === 'conflict' ? <span className="anomaly-text">● PLAN CONFLICT {r.plan.net_id}</span> : (r.plan?.status === 'friendly' || r.plan?.status === 'possible') ? <span className="friendly-text">● FRIENDLY {r.plan.net_id}</span> : <span className={r.reasons.length ? 'anomaly-text' : 'nominal-text'}>{r.reasons.length ? '● ANOMALOUS' : '● NOMINAL'}</span>}</td></tr>)}</tbody></table>{!data?.telemetry?.length && <p className="muted small table-empty">Waiting for sensor observations…</p>}</div>}</section>
    </main>
    <footer className="statusbar"><span><i className={connected ? 'status-green' : 'status-red'}/> {connected ? 'Ingestion + analytics connected' : 'Pipeline disconnected'} <span className="muted">·</span> Cursor {data?.pipeline?.cursor || 0} <span className="muted">·</span> Gaps {data?.pipeline?.gap_count || 0}</span><span>Non-operational prototype. Synthetic and public data only. Personal project, not affiliated with any operational system.</span></footer>
    {notice && <div className="toast" role="status">{notice}<button aria-label="Dismiss notification" onClick={() => setNotice('')}>×</button></div>}
    {qualityOpen && <QualityDialog data={data} pending={pending} onClose={closeQuality} onApply={async payload => { const result = await mutate('/quality-faults', 'POST', payload); if (result) setNotice(`${result.id}: ${result.kind} delivery fault accepted for ${result.target_sensor}.`); }} onCancel={id => mutate(`/quality-faults/${id}`, 'DELETE')}/>}
    {guideOpen && <DemoGuide pending={pending || !connected} onClose={() => setGuideOpen(false)} onRun={() => reset(true)}/>}
    {injectionPoint && <InjectionDialog point={injectionPoint} sensors={sensors} plan={data?.frequency_plan} time={data?.sim_time_s || 0} examples={data?.scenario_examples} onClose={() => setInjectionPoint(null)} pending={pending} onSubmit={async payload => { const result = await mutate('/injections', 'POST', payload); if (result) { setInjectionPoint(null); setNotice(`${result.id} accepted. ${result.phases?.length ? 'Signal positions and times are listed in Scenario injections.' : `Target: ${result.affected_sensors.join(' + ') || 'outside coverage'}.`}`); } }}/ >}
  </div>;
}

function Sparkline({ history, type }) {
  const values = history.slice(-35).map(r => r.values[type === 'RF' ? 'power_dbm' : 'temperature_k']);
  const min = type === 'RF' ? -85 : 280, max = type === 'RF' ? -15 : 390;
  const points = values.map((v, i) => `${i / Math.max(values.length - 1, 1) * 200},${38 - Math.max(0, Math.min(1, (v - min) / (max - min))) * 34}`).join(' ');
  return <svg viewBox="0 0 200 42" className={`sparkline ${type.toLowerCase()}`} aria-label={`${type} recent measurements`}><path d="M0 38H200M0 20H200" stroke="currentColor" opacity=".1"/><polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.6"/></svg>;
}

function SensorCard({ sensor, reading, health, history, connected, thresholds, freshness, navigationThresholds }) {
  const down = health?.values.available === false, stale = !connected || !health || freshness?.health_stale || (!down && freshness?.stale);
  const rf = sensor.type === 'RF';
  return <section className={`sensor-card ${sensor.type.toLowerCase()}`}><div className="sensor-card-head"><span className="sensor-icon"><Glyph name={rf ? (sensor.role === 'mobile' ? 'truck' : 'radar') : 'plane'} size={21}/></span><div className="sensor-card-title"><h3>{sensor.id}</h3><span>{sensor.name || (rf ? ROLE[sensor.role] : 'Orbiting airborne IR')}</span></div><span className={`sensor-state ${stale ? 'stale' : down ? 'down' : ''}`}>{stale ? 'STALE' : down ? 'OFFLINE' : 'LIVE'}</span></div>
    <Sparkline history={history} type={sensor.type}/>
    <div className="sensor-values">{(rf ? ['power_dbm', 'snr_db'] : ['temperature_k']).map(key => <div key={key}><span>{LABELS[key]}</span><b>{stale || down ? '—' : fmt(reading?.values[key])}<small> {UNITS[key]}</small></b></div>)}{rf && <div><span>Bearing</span><b>{stale || down || reading?.bearing_deg === undefined ? '—' : fmt(reading.bearing_deg, 0)}<small> °</small></b></div>}{sensor.type === 'IR' && <div><span>Altitude</span><b>6,500<small> m</small></b></div>}</div>
    {sensor.type === 'IR' && <p className="celsius-value">{stale || down || !reading ? '—' : fmt(reading.values.temperature_k - 273.15)} <span>°C</span></p>}
    <p className="sensor-spec">{rf ? `${sensor.range_km} km ${sensor.aperture_deg >= 360 ? 'all-round' : `sector · ${sensor.aperture_deg}°`} · ${sensor.band_mhz.join('–')} MHz · DF ±${2 * sensor.bearing_sigma_deg}°` : '28 × 23 km footprint · nadir view'}<br/>{fmt(sensor.x)} E / {fmt(sensor.y)} S km · {down ? 'Measurements suspended' : stale ? 'Awaiting fresh data' : sensor.patrol ? 'On the move, reporting 1 Hz' : 'Reporting every 1 second'}{sensor.orbit && <><br/>{sensor.orbit.radius_km} km orbit · {sensor.orbit.period_s}s circuit</>}</p>
    <details className="sensor-thresholds"><summary><span className="eyebrow">ALERT THRESHOLDS</span></summary>{thresholds.map(rule => <p key={rule.code}><span>{rule.label}</span><b>{rule.operator} {Array.isArray(rule.value) ? rule.value.join('–') : rule.value} {rule.unit}{rule.celsius !== undefined ? ` / ${fmt(rule.celsius)} °C` : ''}</b></p>)}<small>Fixed demo limits · rules apply to readings</small></details>
    {sensor.type === 'IR' && <NavigationTelemetry health={health} fresh={connected && !!health && !freshness?.health_stale} thresholds={navigationThresholds}/>}
  </section>;
}

const wedge = (l, sigmaScale = 2) => {
  const ox = l.observer.x * 10, oy = l.observer.y * 10, r = l.range_km * 10;
  const end = b => { const a = b * Math.PI / 180; return `${ox + r * Math.sin(a)},${oy - r * Math.cos(a)}`; };
  const s = l.bearing_sigma_deg * sigmaScale;
  return { line: `M${ox},${oy} L${end(l.bearing_deg)}`, area: `M${ox},${oy} L${end(l.bearing_deg - s)} A${r},${r} 0 0 1 ${end(l.bearing_deg + s)} Z` };
};

function BearingLayer({ incidents, selected }) {
  // One incident at a time keeps the map readable: the selected one, else the latest active.
  const pick = incidents.find(i => i.id === selected && i.category === 'signature') || incidents.find(i => i.status === 'active' && i.category === 'signature');
  const shown = pick ? [pick] : [];
  return <g className="bearing-layer" pointerEvents="none">{shown.map(i => <g key={i.id}>
    {Object.values(i.representative_evidence).filter(r => r.location?.observer).map(r => { const w = wedge(r.location); return <g key={r.id}><path d={w.area} className="lob-wedge"/><path d={w.line} className="lob-line"/></g>; })}
    {i.rf_fix && <g transform={`translate(${i.rf_fix.x * 10} ${i.rf_fix.y * 10}) rotate(${i.rf_fix.ellipse.orientation_deg})`}><ellipse rx={Math.max(4, i.rf_fix.ellipse.major_km * 10)} ry={Math.max(3, i.rf_fix.ellipse.minor_km * 10)} className="fix-ellipse"/><path d="M-4 0h8M0-4v8" className="fix-cross"/></g>}
    {i.rf_fix && <text x={i.rf_fix.x * 10 - 12} y={i.rf_fix.y * 10 + 34} className="fix-label">FIX ±{i.rf_fix.uncertainty_km} km</text>}
  </g>)}</g>;
}

function PlanLayer({ plan, incidents }) {
  if (!plan) return null;
  const conflicted = new Set(incidents.filter(i => i.status === 'active' && i.deconfliction?.status === 'pending').map(i => i.deconfliction.net_id));
  return <g className="plan-layer" pointerEvents="none">{plan.nets.filter(net => net.on_map !== false).map(net => <g key={net.id} className={conflicted.has(net.id) ? 'conflict' : ''}>
    <rect x={(net.area.x - net.area.radius_km) * 10} y={(net.area.y - net.area.radius_km) * 10} width={net.area.radius_km * 20} height={net.area.radius_km * 20} className="net-area"><title>{net.id} {net.name}: {net.center_mhz} MHz assigned to this area</title></rect>
    <text x={(net.area.x - net.area.radius_km) * 10 + 6} y={(net.area.y - net.area.radius_km) * 10 + 15} className="net-area-label">FRIENDLY {net.id} · {net.center_mhz} MHz</text>
  </g>)}</g>;
}

function TerrainMap({ sensors, incidents, injections, time, layers, onInject, onSelect, selected, plan, overlay }) {
  const svg = useRef(null), drag = useRef(null);
  const [view, setView] = useState({ x: 0, y: 0, w: 1000, h: 700 }), [pointer, setPointer] = useState({ x: 50, y: 35 });
  const [extent, setExtent] = useState({ width: 700, height: 490 });
  useEffect(() => {
    const element = svg.current;
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      setExtent({ width, height });
    });
    observer.observe(element);
    const wheel = event => {
      event.preventDefault();
      const point = element.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
      const anchor = point.matrixTransform(element.getScreenCTM().inverse());
      setView(v => zoomView(v, event.deltaY > 0 ? 1.15 : 1 / 1.15, anchor));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); element.removeEventListener('wheel', wheel); };
  }, []);
  const position = e => {
    const point = svg.current.createSVGPoint(); point.x = e.clientX; point.y = e.clientY;
    const p = point.matrixTransform(svg.current.getScreenCTM().inverse()); return { x: Math.max(0, Math.min(1000, p.x)), y: Math.max(0, Math.min(700, p.y)) };
  };
  const paths = { coast: 'M0 0H1000V86C966 88 954 111 932 104S916 143 879 136 853 155 863 174 817 193 802 211 799 246 769 254 740 274 735 292 753 312 728 332 749 361 726 386 706 408 710 431 681 465 696 485 704 512 679 533 690 560 663 584 672 612 646 639 641 673 625 700H0Z',
    boundary: 'M432 0C435 27 452 37 447 65S428 96 448 122 480 149 465 181 475 219 493 244 478 277 497 307 520 332 511 361 494 388 520 416 548 444 533 474 523 503 541 532 560 558 546 586 550 626 566 647 549 683 555 700',
    neutral: 'M594 174C621 160 646 175 671 165S715 172 719 195 698 222 703 240 676 258 651 248 616 263 599 240 578 206 594 174Z',
    river: 'M296 -10C300 48 342 43 326 92S385 142 362 191 428 235 414 277 465 308 446 351 497 386 477 424 532 463 545 495 602 522 591 561 648 579 675 602' };
  return <div className="map-stage">
    <svg className="terrain-map" ref={svg} viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`} role="img" aria-label="Interactive fictional terrain map. Right click to inject; drag to pan; wheel or buttons to zoom."
      onContextMenu={e => { e.preventDefault(); const p = position(e); onInject({ x: +(p.x / 10).toFixed(1), y: +(p.y / 10).toFixed(1) }); }}
      onPointerDown={e => { if (e.button !== 0 || e.target.closest('[data-marker]')) return; drag.current = { clientX: e.clientX, clientY: e.clientY, view, ratio: svg.current.getScreenCTM().a }; svg.current.setPointerCapture(e.pointerId); }}
      onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}
      onPointerMove={e => { const p = position(e); setPointer({ x: p.x / 10, y: p.y / 10 }); if (drag.current) { const d = drag.current; setView(boundedView({ ...d.view, x: d.view.x - (e.clientX - d.clientX) / d.ratio, y: d.view.y - (e.clientY - d.clientY) / d.ratio })); } }}>
      <defs><pattern id="water" width="34" height="24" patternUnits="userSpaceOnUse"><path d="M2 12h10m12 6h6" stroke="#315868" strokeWidth=".6" opacity=".45"/></pattern><pattern id="land" width="45" height="39" patternUnits="userSpaceOnUse"><path d="m8 16 3-6 3 6m14 14 3-6 3 6" fill="none" stroke="#50614b" strokeWidth=".6" opacity=".5"/></pattern><pattern id="grid" width="100" height="100" patternUnits="userSpaceOnUse"><path d="M100 0H0V100" fill="none" stroke="#b2c2ad" opacity=".14" strokeWidth=".8"/></pattern><clipPath id="land-clip"><path d={paths.coast}/></clipPath><filter id="sensor-glow"><feGaussianBlur stdDeviation="3"/></filter></defs>
      <rect width="1000" height="700" fill="#1b3541"/><rect width="1000" height="700" fill="url(#water)"/>
      <path d={paths.coast} fill="#35463b" stroke="#77907a" strokeWidth="2"/><path d={paths.coast} fill="url(#land)"/>
      <g clipPath="url(#land-clip)">
        {layers.territories && <g className="territory-fills"><path d={paths.coast} fill="#a45f60" opacity=".22"/><path d={`${paths.boundary}H0V0Z`} fill="#80a47b" opacity=".36"/><path d={paths.neutral} fill="#739dbf" opacity=".46" stroke="#a8c0d1" strokeWidth="1.4" strokeDasharray="5 4"/></g>}
        {Array.from({ length: 12 }, (_, i) => <path key={i} d={`M${-100 + i * 19} ${90 + i * 10} Q${100 + i * 17} ${-75 + i * 30} ${240 + i * 12} ${120 + i * 15} T${260 + i * 19} ${385 + i * 10} T${145 + i * 27} ${780 + i * 14}`} fill="none" stroke="#8a9573" strokeWidth="1" opacity=".12"/>)}
        {Array.from({ length: 7 }, (_, i) => <path key={i} d={`M${550 + i * 15} -20Q${380 + i * 35} ${170 + i * 12} ${575 + i * 12} ${220 + i * 24}T${650 + i * 30} ${530 + i * 19}`} fill="none" stroke="#879878" strokeWidth="1" opacity=".12"/>)}
        <path d="M89 182 203 236 315 213 421 284 580 311 681 256 772 231M203 236 250 530 395 575 547 510 690 459M421 284 395 575 450 700" fill="none" stroke="#b9b492" opacity=".35" strokeWidth="2" strokeDasharray="5 4"/>
        <path d={paths.river} fill="none" stroke="#69909a" strokeWidth="7"/><path d={paths.river} fill="none" stroke="#284b5b" strokeWidth="4"/>
        <path d="M162 76Q256 121 285 176T375 227M563 96Q507 177 414 277M208 409Q383 398 477 424" fill="none" stroke="#557984" strokeWidth="3"/>
        {layers.territories && <><path d={paths.boundary} fill="none" stroke="#d4b898" opacity=".13" strokeWidth="7"/><path d={paths.boundary} fill="none" stroke="#d5baa1" opacity=".75" strokeWidth="1.5" strokeDasharray="8 5"/></>}
      </g>
      <path d="m817 399 15-20 26 5 8 22-16 18-30-8Zm-21 55 8-9 14 3 4 12-18 6Zm97-216 17-11 11 9-7 23-18-2Z" fill="#3d5042" stroke="#6c8471" strokeWidth="1.5"/>
      {layers.grid && <rect width="1000" height="700" fill="url(#grid)"/>}
      <g className="map-labels"><text x="170" y="145" className="territory-label">ARDAVAN</text><text x="570" y="100" className="territory-label">VESK</text>{layers.territories && <><text x="200" y="166" className="affiliation-label friendly-label">FRIENDLY</text><text x="576" y="121" className="affiliation-label adversary-label">ADVERSARIAL</text><text x="615" y="214" className="affiliation-label neutral-label">NEUTRAL ZONE</text></>}<text x="515" y="644" className="territory-label">SOUTH VEYRA</text><text x="850" y="530" className="water-label" transform="rotate(-30 850 530)">VEYRA SEA</text><text x="123" y="340" className="terrain-label">KARST HIGHLANDS</text><text x="354" y="170" className="river-label" transform="rotate(65 354 170)">SABLE RIVER</text>
        {[[203, 236, 'Harrow'], [421, 284, 'Veyra'], [395, 575, 'Osten'], [681, 256, 'Port Aster'], [547, 510, 'Meridian']].map(([x, y, label]) => <g key={label}><rect x={x - 3} y={y - 3} width="6" height="6" fill="#ced0b8"/><text x={x + 10} y={y + 5}>{label}</text></g>)}
      </g>
      {layers.plan && <PlanLayer plan={plan} incidents={incidents}/>}
      <path d={BORDER_ROAD.map(([x, y], i) => `${i ? 'L' : 'M'}${x * 10},${y * 10}`).join(' ')} className="border-road"><title>Border road</title></path>
      {layers.coverage && sensors.filter(s => s.patrol).map(s => <path key={`${s.id}-patrol`} d={s.patrol.route.map(([x, y], i) => `${i ? 'L' : 'M'}${x * 10},${y * 10}`).join(' ')} className="patrol-route"><title>{s.id} patrol section</title></path>)}
      {layers.coverage && sensors.filter(s => s.orbit).map(s => <circle key={`${s.id}-orbit`} cx={s.orbit.center_x * 10} cy={s.orbit.center_y * 10} r={s.orbit.radius_km * 10} fill="none" stroke="#e0be7b" strokeWidth="1.2" strokeOpacity=".6" strokeDasharray="3 6"/>)}
      {layers.coverage && sensors.map(s => s.type === 'RF' ? <path key={s.id} d={sectorPath(s)} fill="#61c8cc" fillOpacity={s.aperture_deg >= 360 ? '.04' : '.075'} stroke="#6fd1d0" strokeOpacity=".65" strokeWidth="1.5" strokeDasharray="8 5"/> : <ellipse key={s.id} cx={s.x * 10} cy={s.y * 10} rx={s.radius_x_km * 10} ry={s.radius_y_km * 10} fill="#d5b777" fillOpacity={s.navigation?.fix_valid === false ? '.02' : '.065'} stroke="#e0be7b" strokeOpacity=".7" strokeWidth="1.5" strokeDasharray={s.navigation?.fix_valid === false ? '2 9' : '6 5'}><title>{s.navigation?.fix_valid === false ? 'Last-known IR footprint; current geolocation unreliable' : 'IR footprint'}</title></ellipse>)}
      {sensors.filter(s => s.navigation?.fix_valid === false).map(s => <g key={`${s.id}-uncertainty`} aria-label="Aircraft last fix and growing position uncertainty"><circle cx={s.x * 10} cy={s.y * 10} r={s.navigation.position_uncertainty_km * 10} fill="#eabf72" fillOpacity=".07" stroke="#eabf72" strokeDasharray="4 4"/><text x={s.x * 10 + 25} y={s.y * 10 + 29} fill="#eabf72" fontSize="10">LAST FIX · ±{s.navigation.position_uncertainty_km.toFixed(2)} km</text></g>)}
      {injections.filter(e => e.kind === 'gnss_jamming').map(event => <circle key={`${event.id}-area`} aria-label="Simulated GNSS affected area" cx={event.x * 10} cy={event.y * 10} r={event.gnss_radius_km * 10} fill="#ba83bf" fillOpacity=".06" stroke="#c491c9" strokeOpacity={event.start_s > time ? '.4' : '.8'} strokeDasharray="7 5"><title>{event.id}: planned GNSS effects area; not a detected emitter location</title></circle>)}
      {injections.filter(e => e.kind !== 'outage').map(event => <g key={event.id}>
        {event.phases?.length === 2 && <line x1={event.phases[0].x * 10} y1={event.phases[0].y * 10} x2={event.phases[1].x * 10} y2={event.phases[1].y * 10} stroke="#e2ba70" opacity=".5" strokeDasharray="2 5"><title>Injection plan only; not an analytics correlation</title></line>}
        {(event.phases?.length ? event.phases : [{ x: event.x, y: event.y, modality: event.kind === 'gnss_jamming' ? 'GNSS' : 'RFI', status: event.start_s > time ? 'scheduled' : 'active' }]).map(phase => <g key={phase.modality} data-injection-phase={`${event.id}:${phase.modality}`} transform={`translate(${phase.x * 10} ${phase.y * 10})`} opacity={phase.status === 'complete' ? .3 : phase.status === 'scheduled' ? .55 : 1}><title>{event.id} / {phase.modality} / {phase.status} / T+{phase.start_s ?? event.start_s}–{phase.end_s ?? event.end_s}s</title><circle r="18" fill="none" stroke="#e2ba70" strokeWidth="1" strokeDasharray="3 3"/><path d="M-5-5 5 5M5-5-5 5" stroke="#e2ba70" strokeWidth="1.5"/><text x="21" y="-13" fill="#e2ba70" fontSize="10">{phase.modality} TRUTH</text></g>)}
      </g>)}
      {layers.bearings && <BearingLayer incidents={incidents} selected={selected}/>}
      {incidents.filter(i => i.status === 'active' || i.id === selected).map(i => <g key={i.id} className={`incident-marker ${i.location?.basis === 'bearing' ? 'bearing-only' : ''}`} data-marker="true" tabIndex="0" role="button" aria-label={`Inspect ${i.id}`} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(i.id); } }} onClick={e => { e.stopPropagation(); onSelect(i.id); }} transform={`translate(${i.x * 10} ${i.y * 10})`}><circle r={i.id === selected ? 28 : 22} fill="#ed9870" fillOpacity=".12" stroke="#ed9870" strokeOpacity=".4"/><path d="M0-12 11 8H-11Z" fill="#eaac75" stroke="#20312e" strokeWidth="2"/><text y="5" textAnchor="middle" fill="#24352d" fontSize="12" fontWeight="bold">{i.location?.basis === 'bearing' ? '?' : '!'}</text><text x="28" y="4" className="incident-map-label">{i.id}{i.location?.basis === 'bearing' ? ' · bearing only' : ''}</text></g>)}
      {sensors.map(s => <g key={s.id} transform={`translate(${s.x * 10} ${s.y * 10})`} className={`map-sensor ${s.type.toLowerCase()}`}><circle r="22" fill="currentColor" opacity=".08"/><circle r="14" fill="#152c31" stroke="currentColor" strokeWidth="1.5"/>{s.type === 'RF' ? (s.role === 'mobile' ? <path d="M-8-3h9v7h-9zM1-1h4l3 3v2H1zM-5 6.5a1.5 1.5 0 1 0 .01 0M5 6.5a1.5 1.5 0 1 0 .01 0" fill="none" stroke="currentColor" strokeWidth="1.5"/> : <><path d="M-7 5 0-7 7 5ZM0-7V7M-5 8H5" fill="none" stroke="currentColor" strokeWidth="1.7"/></>) : <path transform={`rotate(${s.heading_deg + 90})`} d="m0-9 3 6 7 3-1 2-7-1v5l3 2-5-1-5 1 3-2V1l-7 1-1-2 7-3Z" fill="currentColor"/>}<text x="23" y="-3" fill="currentColor" fontSize="12" fontWeight="bold">{s.id}</text><text x="23" y="12" fill="#b6c9bc" fontSize="10">{s.callsign}{s.type === 'IR' ? ' · 6.5 km' : s.role === 'mobile' ? ' · MOBILE ES' : ' · FIXED ES'}</text></g>)}
      {Array.from({ length: 9 }, (_, i) => <text key={i} x={(i + 1) * 100 + 5} y="16" fill="#99b0a4" fontSize="10" opacity=".7">{(i + 1) * 10} E</text>)}
    </svg>
    {overlay}
    <div className="map-north"><span>N</span><svg width="22" height="33" viewBox="0 0 22 33"><path d="m11 2 7 26-7-7-7 7Z" fill="#c6d6c8"/><path d="M11 2v19l7 7Z" fill="#54716a"/></svg></div>
    {layers.territories && <div className="territory-legend" aria-label="Territorial allegiance legend"><span><i className="friendly"/>Friendly</span><span><i className="neutral"/>Neutral</span><span><i className="adversary"/>Adversary</span></div>}
    <div className="map-tools"><button aria-label="Zoom in" disabled={view.w <= 1000 / 3} onClick={() => setView(v => zoomView(v, 0.8))}>+</button><button aria-label="Zoom out" disabled={view.w >= 1000} onClick={() => setView(v => zoomView(v, 1.25))}>−</button><button aria-label="Reset map view" onClick={() => setView({ x: 0, y: 0, w: 1000, h: 700 })}><Glyph name="target" size={17}/></button></div>
    <div className="map-bottom"><div className="map-legend"><span><i className="legend-rf"/> RF coverage</span><span><i className="legend-ir"/> IR footprint</span><span><i className="legend-lob"/> Line of bearing</span><span><i className="legend-fix"/> RF fix</span><span><i className="legend-net"/> Friendly net area</span><span><i className="legend-incident"/> Incident</span></div><div className="scale"><div style={{ width: `${100 * Math.min(extent.width / view.w, extent.height / view.h)}px` }}/><span>10 km</span></div></div>
    <div className="map-caption"><span>Drag to pan · scroll to zoom · <b>right-click to inject</b></span><span className="mono">{fmt(pointer.x)} E / {fmt(pointer.y)} S km</span></div>
    <button className="mobile-inject" onClick={() => onInject({ x: 55, y: 42 })}>＋ Inject signature</button>
  </div>;
}

function InjectionDialog({ point, sensors, plan, time, onClose, onSubmit, pending }) {
  const [form, setForm] = useState({ scenario: 'emitter', channel: 1335, strength: 'strong', heat: true, sensor: 'IR-02', radius_km: 15, duration_s: 20, ...point });
  const first = useRef(null), dialog = useRef(null);
  useEffect(() => {
    const previous = document.activeElement; first.current?.focus();
    const key = e => { if (e.key === 'Escape' && !pending) onClose(); if (e.key === 'Tab') { const nodes = [...dialog.current.querySelectorAll('button:not(:disabled), input, select')]; const a = nodes[0], z = nodes.at(-1); if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); } else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); } } };
    document.addEventListener('keydown', key); return () => { document.removeEventListener('keydown', key); previous?.focus(); };
  }, [pending]);
  const set = (key, value) => setForm(f => ({ ...f, [key]: value }));
  const scenario = DEMO_SCENARIOS[form.scenario];
  const payload = scenarioPayload(form);
  const rf = sensors.filter(s => s.type === 'RF' && covers(s, form.x, form.y)).map(s => s.id);
  const ir = sensors.some(s => s.type === 'IR' && covers(s, form.x, form.y));
  const seen = form.scenario === 'outage' ? [form.sensor] : form.scenario === 'gnss' ? ['IR-02 navigation'] : [...rf, ...(form.scenario === 'emitter' && form.heat && ir ? ['IR-02'] : [])];
  const choice = (key, options) => <div className="segmented" role="group">{options.map(([value, label]) => <button type="button" key={String(value)} className={form[key] === value ? 'chosen' : ''} onClick={() => set(key, value)}>{label}</button>)}</div>;
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !pending) onClose(); }}><section className="injection-dialog injection-editor" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="inject-title">
    <div className="dialog-top"><span className="eyebrow">INJECT AN EVENT</span><button disabled={pending} aria-label="Close injection dialog" onClick={onClose}>×</button></div>
    <h2 id="inject-title">What happens here?</h2><p className="dialog-location"><Glyph name="target" size={16}/>{fmt(form.x)} E / {fmt(form.y)} S km</p>
    <form onSubmit={e => { e.preventDefault(); onSubmit(payload); }}>
      <div className="scenario-picker">{Object.entries(DEMO_SCENARIOS).map(([key, item]) => <button type="button" key={key} ref={key === 'emitter' ? first : null} className={form.scenario === key ? 'chosen' : ''} onClick={() => set('scenario', key)}><b>{item.title}</b><small>{item.hint}</small></button>)}</div>
      {form.scenario === 'emitter' && <>
        <label className="form-label">Channel</label>{choice('channel', [...(plan?.nets || []).map(n => [n.center_mhz, `${n.id} ${n.center_mhz}`]), [1300, 'Unassigned 1300']])}
        <div className="field-pair"><div><label className="form-label">Strength</label>{choice('strength', [['weak', 'Weak'], ['strong', 'Strong']])}</div><div><label className="form-label">Heat signature</label>{choice('heat', [[true, 'Yes'], [false, 'No']])}</div></div>
      </>}
      {form.scenario === 'jammer' && <><label className="form-label">Strength</label>{choice('strength', [['weak', 'Moderate'], ['strong', 'Strong']])}</>}
      {form.scenario === 'outage' && <><label className="form-label">Sensor</label>{choice('sensor', sensors.map(s => [s.id, s.id]))}</>}
      {form.scenario === 'gnss' && <>
        <div className="field-pair"><div><label className="form-label">Radius</label>{choice('radius_km', [[8, '8 km'], [15, '15 km'], [25, '25 km']])}</div><div><label className="form-label">Strength</label>{choice('strength', [['weak', 'Degrade'], ['strong', 'Deny']])}</div></div>
        <button className="text-button" type="button" onClick={() => { const aircraft = sensors.find(s => s.type === 'IR'); if (aircraft) { const f = sensorAtTime(aircraft, time); setForm(v => ({ ...v, x: f.x, y: f.y })); } }}>Centre on the aircraft</button>
      </>}
      <label className="form-label">Duration</label>{choice('duration_s', [[10, '10 s'], [20, '20 s'], [40, '40 s']])}
      <p className="scenario-note">{scenario.note}</p>
      <div className={`coverage-preview ${seen.length ? '' : 'no-coverage'}`}><span className="eyebrow">WHO WILL SEE IT</span><b>{seen.join(' + ') || 'No sensor covers this spot'}</b></div>
      <div className="dialog-actions"><button type="button" className="button generate-scenario" disabled={pending} onClick={() => setForm(f => randomScenario(f, sensors, time))}>✦ Generate</button><span className="spacer"/><button type="button" className="button" disabled={pending} onClick={onClose}>Cancel</button><button className="button primary" disabled={pending} type="submit">{pending ? 'Sending…' : 'Inject →'}</button></div>
    </form>
  </section></div>;
}

const appRoot = import.meta.hot?.data.root || createRoot(document.getElementById('root'));
appRoot.render(<App/>);
if (import.meta.hot) import.meta.hot.data.root = appRoot;
