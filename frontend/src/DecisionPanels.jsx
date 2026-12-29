import React, { useState } from 'react';

const clock = t => `${String(Math.floor((t || 0) / 60)).padStart(2, '0')}:${String((t || 0) % 60).padStart(2, '0')}`;
const SPAN = [900, 1400];

const pct = score => `${Math.round(score * 100)}%`;
const level = score => score >= 0.8 ? 'high' : score >= 0.5 ? 'medium' : 'low';

export function ConfidenceBadge({ confidence }) {
  if (!confidence) return null;
  return <span className={`confidence-badge ${level(confidence.score)}`} title={confidence.basis.join(' · ')}>CONF {confidence.score.toFixed(2)}</span>;
}

export function ConfidenceBlock({ confidence }) {
  if (!confidence) return null;
  return <section className={`confidence-block ${level(confidence.score)}`}>
    <div><span className="eyebrow">CONFIDENCE SCORE</span><b>{confidence.score.toFixed(2)}</b></div>
    <p>{confidence.basis.join(' · ')}</p>
  </section>;
}

export function StatusConfidence({ focus }) {
  if (!focus) return <div className="status-confidence idle"><span className="eyebrow">CONFIDENCE SCORE</span><b>—</b><small>No active incident</small></div>;
  return <div className={`status-confidence ${level(focus.score)}`}>
    <span className="eyebrow">CONFIDENCE SCORE</span>
    <div className="confidence-meter"><b>{focus.score.toFixed(2)}</b><i><span style={{ width: pct(focus.score) }}/></i></div>
    <small>{focus.incident_id} · {focus.title}. Based on training data.</small>
  </div>;
}

export function DeconflictionCard({ item, incidentId, pending, onDecide }) {
  if (!item) return null;
  const rec = item.recommendation;
  const decided = item.status !== 'pending';
  return <section className={`deconfliction-card ${item.status}`}>
    <div className="deconfliction-top"><span className="eyebrow">FREQUENCY PLAN</span><span className={`plan-chip ${decided ? item.status : 'conflict'}`}>{decided ? item.status.toUpperCase() : 'CONFLICT'}</span></div>
    <h4>{item.net_id} · {item.net_name}</h4>
    <p>{item.detail} Observed {item.observed_mhz.toFixed(1)} MHz, assigned {item.assigned_mhz} MHz.</p>
    <div className="recommendation"><span className="eyebrow">RECOMMENDED ACTION</span><b>{rec.summary}</b><small>{rec.basis}</small></div>
    {!decided ? <div className="decision-actions">
      <button className="button primary" disabled={pending} onClick={() => onDecide(incidentId, 'approve')}>Approve</button>
      <button className="button" disabled={pending} onClick={() => onDecide(incidentId, 'reject')}>Reject</button>
      <small>Operator decides. Logged either way.</small>
    </div> : <p className="decision-note">{item.status === 'approved' ? 'Approved' : 'Rejected'} at T+{clock(item.decided_at_s)} by {item.decided_by}. See decision log.</p>}
  </section>;
}

// Openly licensed stock aerial images, rotated between incidents. Illustrative only.
const ARCHIVE = [
  { src: '/imagery/archive-coast.jpg', credit: 'C messier, CC BY-SA 4.0, Wikimedia Commons' },
  { src: '/imagery/archive-rural.jpg', credit: 'Saiphani02, CC BY-SA 4.0, Wikimedia Commons' },
  { src: '/imagery/archive-field.jpg', credit: 'Reinhold Möller, CC BY-SA 4.0, Wikimedia Commons' },
  { src: '/imagery/archive-village.jpg', credit: 'Reinhold Möller, CC BY-SA 4.0, Wikimedia Commons' },
];

export function ImageryOverlay({ incident, time, pending, onTask }) {
  const [hidden, setHidden] = useState(null), [failed, setFailed] = useState([]);
  const imagery = incident?.imagery;
  if (!imagery || hidden === incident.id) return null;
  const number = Number(incident.id.split('-')[1]) || 0;
  const candidates = ARCHIVE.filter(image => !failed.includes(image.src));
  const image = candidates.length ? candidates[number % candidates.length] : null;
  const ready = time >= imagery.available_at_s, archive = imagery.archive, tasking = imagery.tasking;
  return <section className="imagery-overlay" aria-label={`Archive imagery for ${incident.id}`}>
    <div className="overlay-top"><span className="eyebrow">EO ARCHIVE · {incident.id}</span><button aria-label="Hide imagery" onClick={() => setHidden(incident.id)}>×</button></div>
    {!ready ? <div className="imagery-loading"><span className="spinner"/>Retrieving archive…</div> : <>
      <figure>
        {image ? <img src={image.src} alt="Archive aerial image of the incident area (illustrative stock image)" onError={() => setFailed(list => [...list, image.src])}/> : <div className="image-missing">Archive image unavailable</div>}
        <svg className="crosshair" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="9"/><path d="M50 32v10M50 58v10M32 50h10M58 50h10"/></svg>
        <figcaption><b>{archive.captured_utc}</b><span>{archive.age_days} days old · {archive.center.x.toFixed(1)} E / {archive.center.y.toFixed(1)} S</span></figcaption>
      </figure>
      <div className="tasking">{tasking ? <span className="tasked">Tasked · next pass {tasking.next_pass_utc}</span> :
        <button className="button" disabled={pending} onClick={() => onTask(incident.id)}>Task satellite for next pass</button>}</div>
      {image && <small className="credit">Stock image, illustrative · {image.credit}</small>}
    </>}
  </section>;
}

export function SpectrumPanel({ plan, telemetry, incidents, audit, time }) {
  const width = 760, height = 104, left = 8, right = 8, top = 40, base = 86;
  const sx = f => left + (f - SPAN[0]) / (SPAN[1] - SPAN[0]) * (width - left - right);
  const recent = (telemetry || []).filter(r => r.sensor_type === 'RF' && time - r.sim_time_s <= 6);
  const conflicts = new Set(incidents.filter(i => i.status === 'active' && i.deconfliction?.status === 'pending').map(i => i.deconfliction.net_id));
  const powerHeight = p => Math.max(6, Math.min(48, (p + 95) / 70 * 48));
  const nets = [...(plan?.nets || [])].sort((a, b) => a.center_mhz - b.center_mhz);
  // Alternate label heights when neighbouring channels are close.
  const tiers = nets.reduce((list, net, i) => [...list, i && sx(net.center_mhz) - sx(nets[i - 1].center_mhz) < 64 ? 1 - list[i - 1] : 0], []);
  return <div className="spectrum-layout">
    <div className="spectrum-main">
      <svg className="spectrum-strip" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Friendly channels and signals heard, 900 to 1400 MHz">
        <defs><marker id="arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0 6 3 0 6Z" fill="#a8d8b0"/></marker></defs>
        {nets.map((net, index) => {
          const x0 = sx(net.center_mhz - net.bandwidth_mhz / 2), x1 = sx(net.center_mhz + net.bandwidth_mhz / 2), mid = (x0 + x1) / 2;
          const conflict = conflicts.has(net.id), raise = tiers[index] === 1;
          return <g key={net.id} className={`net ${conflict ? 'conflict' : ''}`}>
            {net.previous_mhz && <path d={`M${sx(net.previous_mhz)} ${base - 4} L${mid + 4} ${base - 4}`} className="retune-arrow" markerEnd="url(#arrow)"/>}
            <rect x={x0} y={top} width={Math.max(4, x1 - x0)} height={base - top} className="net-band"/>
            <text x={mid} y={top - (raise ? 31 : 13)} textAnchor="middle" className="net-tag">{conflict ? 'CONFLICT' : 'FRIENDLY'}</text>
            <text x={mid} y={top - (raise ? 22 : 4)} textAnchor="middle" className="net-label">{net.id} {net.center_mhz}</text>
          </g>;
        })}
        {recent.map(r => {
          const status = r.plan?.status;
          const cls = status === 'conflict' ? 'conflict' : status === 'friendly' || status === 'possible' ? 'friendly' : 'other';
          const h = powerHeight(r.values.power_dbm), x = sx(Math.max(SPAN[0], Math.min(SPAN[1], r.values.frequency_mhz)));
          return <path key={r.id} d={`M${x} ${base}V${base - h}`} className={`detection ${cls}`} opacity={1 - (time - r.sim_time_s) / 8}><title>{r.sensor_id} heard {r.values.frequency_mhz} MHz at {r.values.power_dbm} dBm</title></path>;
        })}
        <path d={`M${left} ${base}H${width - right}`} className="axis"/>
        {[900, 1000, 1100, 1200, 1300, 1400].map(f => <g key={f}><path d={`M${sx(f)} ${base}v4`} className="axis"/><text x={sx(f)} y={base + 14} textAnchor={f === 900 ? 'start' : f === 1400 ? 'end' : 'middle'} className="axis-label">{f}{f === 1400 ? ' MHz' : ''}</text></g>)}
      </svg>
      <div className="spectrum-key"><span><i className="k-net"/>Friendly channel</span><span><i className="k-conflict"/>Unknown signal on a friendly channel</span><span><i className="k-other"/>Other signals heard</span><span className="muted">Bar height = signal strength</span></div>
    </div>
    <aside className="decision-log"><div className="section-heading"><h2>Decision log</h2><span className="count">{plan ? `PLAN v${plan.version}` : '—'}</span></div>
      {!audit?.length ? <p className="muted small">Operator approvals, rejections and satellite tasking appear here.</p> :
        <ol>{audit.slice(0, 6).map(entry => <li key={entry.seq}><div><b>{entry.action}</b><span className="mono">T+{clock(entry.sim_time_s)}</span></div><p>{entry.incident_id} · {entry.detail}</p></li>)}</ol>}
    </aside>
  </div>;
}

export function DemoGuide({ onClose, onRun, pending }) {
  const steps = [
    ['T+03', 'Unknown transmitter, friendly channel', 'A vehicle in Vesk starts transmitting on 1335 MHz, the channel our NET-B datalink uses. Both RF receivers hear it. Their bearings cross, giving a position. The aircraft\'s IR camera sees a hot vehicle at the same spot. One incident, high confidence.'],
    ['T+03', 'Recommended action', 'The system flags the clash with NET-B and recommends moving NET-B to a clear channel, 1215 MHz. Nothing changes until the operator clicks Approve or Reject. Either way it goes in the decision log.'],
    ['T+08', 'Archive imagery', 'The latest archive image of the spot appears on the map, dated a few days ago. The operator can task a satellite for a fresh image on its next pass.'],
    ['T+34', 'Jammer', 'A jammer switches on further south in Vesk. The receivers hear strong noise, locate it and raise a second incident.'],
    ['T+52', 'Sensor outage', 'The aircraft\'s IR sensor drops out for 10 seconds. The system marks it unavailable and keeps working with the RF receivers.'],
    ['T+68', 'All clear', 'Every effect has ended. Incidents resolve and the status returns to Normal.'],
  ];
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="injection-dialog demo-guide" role="dialog" aria-modal="true" aria-labelledby="guide-title">
      <div className="dialog-top"><span className="eyebrow">DEMO SEQUENCE · ABOUT 70 SECONDS</span><button aria-label="Close demo guide" onClick={onClose}>×</button></div>
      <h2 id="guide-title">What the demo shows</h2>
      <ol className="guide-steps">{steps.map(([time, title, text]) => <li key={time + title}><span className="mono">{time}</span><div><b>{title}</b><p>{text}</p></div></li>)}</ol>
      <p className="guide-note">Everything is simulated. Right-click the map at any time to inject your own event.</p>
      <div className="dialog-actions"><button className="button" onClick={onClose}>Close</button><button className="button primary" disabled={pending} onClick={() => { onClose(); onRun(); }}>▶ Run demo</button></div>
    </section>
  </div>;
}
