import React, { useEffect, useRef, useState } from 'react';
import { StatusConfidence } from './DecisionPanels.jsx';

export function NavigationTelemetry({ health, fresh, thresholds }) {
  const nav = fresh && health?.values.available ? health?.values.navigation : null;
  const show = (value, digits = 1) => typeof value === 'number' ? value.toFixed(digits) : '—';
  return <section className={`navigation-telemetry ${nav && !nav.fix_valid ? 'degraded' : ''}`} aria-label="Aircraft GNSS telemetry">
    <div><b>AIRCRAFT GNSS</b><span>{!nav ? 'UNAVAILABLE' : nav.fix_valid ? 'FIX VALID' : nav.reacquiring ? 'REACQUIRING' : 'FIX LOST'}</span></div>
    <dl><dt>C/N₀</dt><dd>{show(nav?.cn0_dbhz)} dB-Hz</dd><dt>Fix age</dt><dd>{show(nav?.fix_age_s, 0)} s</dd><dt>Position uncertainty</dt><dd>{show(nav?.position_uncertainty_km, 2)} km</dd></dl>
    {nav && !nav.fix_valid && <p>Position held at the last valid fix (T+{nav.last_fix_s}s). IR collection continues; precise fusion is withheld.</p>}
    <small>Demo thresholds: {thresholds?.map(rule => `${rule.label} ${rule.operator} ${rule.value} ${rule.unit}`).join(' · ')} · Invalid fix also alerts.</small>
  </section>;
}

export function OperatorStatus({ status, connected, time }) {
  const current = connected && status ? status : {
    level: 'unknown', label: 'Unavailable', reasons: ['Pipeline disconnected or stale. Current conditions cannot be assessed.'],
  };
  return <section className={`operator-panel operator-level-${current.level}`} aria-label="Current operator status" role="region">
    <div className="operator-top"><span className="eyebrow">CURRENT STATUS</span><span className="mono">T+{time || 0}s</span></div>
    <div className="operator-signal"><div className="signal-lights" aria-hidden="true">{['green', 'yellow', 'red'].map(color => <i className={`${color} ${current.level === color ? 'lit' : ''}`} key={color}/>)}</div><div><h2 aria-live="polite">{current.label}</h2><span>{current.level === 'green' ? 'No active anomalies' : current.level === 'red' ? 'High-severity incident active' : current.level === 'yellow' ? 'Review evidence or data quality' : 'Await fresh data'}</span></div></div>
    {current.level !== 'unknown' && <StatusConfidence focus={current.confidence}/>}
    <ul className="operator-reasons">{current.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
    <p className="operator-note">Current evidence · independent of history selection</p>
  </section>;
}

const FAULTS = {
  duplicate: { label: 'Duplicate readings', description: 'Send each measurement twice with the same ID. Expected: count the second copy and ignore it, without creating extra detection evidence.' },
  malformed: { label: 'Invalid measurement values', description: 'Replace a required measurement with invalid text. Expected: reject the reading before detection and record why it was rejected.' },
  delayed: { label: 'Delayed readings', description: 'Deliver measurements six simulation seconds late. Expected: flag stale data, then keep late readings as history without replacing current values or creating live incidents.' },
  missing: { label: 'Missing readings', description: 'Drop measurements while sensor health messages continue. Expected: show stale data after three seconds, then recover when valid measurements resume.' },
};
const HANDLING = { deduplicated: ['Duplicate ignored', 'This source ID was already processed; the extra copy was discarded.'], rejected: ['Invalid reading rejected', 'Required fields or measurement values failed validation. The reading did not enter detection.'], archived_late: ['Late reading kept as history', 'This reading could not update live incidents or replace newer measurements.'] };

export function QualityDialog({ data, pending, onClose, onApply, onCancel }) {
  const [kind, setKind] = useState('duplicate'), [sensor, setSensor] = useState('RF-01'), [duration, setDuration] = useState(8);
  const dialog = useRef(null), first = useRef(null);
  useEffect(() => {
    const previous = document.activeElement;
    first.current?.focus();
    const key = event => {
      if (event.key === 'Escape' && !pending) onClose();
      if (event.key === 'Tab') {
        const controls = [...dialog.current.querySelectorAll('button:not(:disabled), input, select, a')];
        if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1).focus(); }
        else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
      }
    };
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); previous?.focus(); };
  }, [pending, onClose]);
  const quality = data?.quality, transport = data?.transport || {};
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !pending) onClose(); }}>
    <section className="quality-dialog injection-dialog" role="dialog" aria-modal="true" aria-labelledby="quality-title" ref={dialog}>
      <div className="dialog-top"><span className="eyebrow">DATA DELIVERY TESTS</span><button aria-label="Close data quality tests" disabled={pending} onClick={onClose}>×</button></div>
      <h2 id="quality-title">Data quality & recovery tests</h2><p className="quality-intro">Choose a sensor, introduce a data problem, then watch how the pipeline handles it. The selected fault changes measurement delivery in the backend; sensor health messages continue.</p>
      <form onSubmit={async event => { event.preventDefault(); await onApply({ kind, target_sensor: sensor, duration_s: duration, delivery_delay_s: 6 }); }}>
        <label className="form-label">Data problem<select ref={first} value={kind} onChange={event => setKind(event.target.value)}>{Object.entries(FAULTS).map(([value, fault]) => <option key={value} value={value}>{fault.label}</option>)}</select></label>
        <p className="form-note">{FAULTS[kind].description}</p>
        <div className="field-grid"><label className="form-label">Target sensor<select value={sensor} onChange={event => setSensor(event.target.value)}>{(data?.sensors?.length ? data.sensors.map(item => item.id) : ['RF-01', 'IR-02', 'RF-03']).map(id => <option key={id}>{id}</option>)}</select></label><label className="form-label">Duration (seconds)<input required type="number" min="2" max="30" value={duration} onChange={event => setDuration(Number(event.target.value))}/></label></div>
        <div className="quality-submit"><button className="button primary" type="submit" disabled={pending || !data?.pipeline?.connected}>{pending ? 'Applying…' : 'Run selected test →'}</button></div>
      </form>
      <div className="quality-metrics">{[['Accepted', data?.cleaning?.cleaned], ['Rejected', data?.cleaning?.rejected], ['Duplicates', data?.cleaning?.duplicates], ['Late', quality?.late], ['Dropped', transport.dropped], ['Queued', transport.pending]].map(([label, value]) => <div key={label}><b>{value || 0}</b><span>{label}</span></div>)}</div><p className="small muted">Totals since scenario reset. Accepted includes measurements and sensor health reports. Queued means delayed readings still waiting to arrive.</p>
      <div className="freshness-cards">{Object.entries(quality?.sensors || {}).map(([id, state]) => <div key={id}><b>{id}</b><span className={state.stale ? 'amber' : 'cyan'}>{state.stale ? 'STALE' : 'FRESH'}</span><small>Measurement age: {state.measurement_age_s ?? '—'}s · limit {quality.freshness_limit_s}s</small></div>)}</div>
      {!!data?.quality_faults?.length && <div className="quality-active"><h3>Active / scheduled faults</h3>{data.quality_faults.map(fault => <div key={fault.id}><span><b>{fault.id}</b> · {fault.kind} · {fault.target_sensor} · {Math.max(0, fault.end_s - data.sim_time_s)}s left</span><button className="text-button" disabled={pending} onClick={() => onCancel(fault.id)}>End</button></div>)}</div>}
      <section className="quality-journal"><h3>What the pipeline did</h3>{!quality?.recent?.length && <p>No rejected, duplicate or late readings recorded yet. Missing readings appear in the Dropped total and freshness cards.</p>}{quality?.recent?.slice(0, 8).map((issue, index) => <article key={`${issue.id}-${issue.arrival_s}-${index}`}><div><b>{HANDLING[issue.action]?.[0] || issue.action.replaceAll('_', ' ')}</b><span>{issue.sensor_id} · T+{issue.arrival_s}s</span></div><p title={issue.description}>{HANDLING[issue.action]?.[1] || issue.description}</p><code>{issue.id}</code></article>)}</section>
      <p className="small muted">The fault ends automatically after its duration, or use End to stop it. Already-queued readings still arrive. The status can take more than six simulation seconds to settle after the last issue; other active incidents can keep it raised.</p>
      <div className="dialog-actions"><a className="button" href="/pipeline.html#cleaning" target="_blank" rel="noreferrer">Read the handling policy ↗</a><button className="button" onClick={onClose}>Close</button></div>
    </section>
  </div>;
}
