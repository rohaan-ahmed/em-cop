import React from 'react';
import { covers } from './geometry.mjs';
import { sensorAtTime } from './injections.mjs';

const pointText = phase => `${phase.x.toFixed(1)} E / ${phase.y.toFixed(1)} S km`;

export function ScenarioExample({ example }) {
  if (!example) return null;
  return <div className="scenario-example"><span className="eyebrow">EXAMPLE SCENARIO</span><b>{example.title}</b><p>{example.description}</p><small>Illustrative context; incident explanations still come from measurements.</small></div>;
}

export function SignaturePlan({ phases, sensors }) {
  return <section className="signature-plan" aria-label="RF and IR injection plan"><span className="eyebrow">SIGNAL LOCATIONS & SCHEDULE</span>
    {phases.map(phase => {
      const observable = sensors.some(sensor => sensor.type === phase.modality && covers(sensorAtTime(sensor, phase.start_s), phase.x, phase.y));
      return <div className="phase-preview" key={phase.modality}><b className={phase.modality.toLowerCase()}>{phase.modality}</b><div><span>{pointText(phase)}</span><span>T+{phase.start_s}–{phase.end_s}s · {phase.end_s - phase.start_s}s duration</span></div><small className={observable ? 'cyan' : 'amber'}>{observable ? 'In coverage' : 'Outside coverage'}<br/>at planned start</small></div>;
    })}
    <p>Offsets change signal onset and location, not delivery latency. Readings arrive at 1 Hz; overlapping durations may still correlate even with a large onset offset. Analytics uses actual observations.</p>
  </section>;
}

export function InjectionCard({ event, time, pending, onCancel }) {
  const scheduled = time < event.start_s;
  return <div className="injection-mini"><span className={`tiny-dot ${scheduled ? 'waiting' : ''}`}/><div><b>{event.label}</b><span>{event.id} · {scheduled ? `starts T+${event.start_s}s` : `${event.end_s - time}s remaining`}</span>
    {event.example && <span className="injection-example">Example: {event.example.title}</span>}
    {event.kind === 'gnss_jamming' && <span className="phase-line">Aircraft GNSS · {event.gnss_radius_km} km radius · severity {event.gnss_severity}<br/>{event.observing_sensors?.length ? 'Aircraft currently inside effects area' : 'Await aircraft entry / scheduled start'}</span>}
    {event.phases?.map(phase => <span className="phase-line" key={phase.modality}><strong>{phase.modality}</strong> {pointText(phase)}<br/>T+{phase.start_s}–{phase.end_s}s · {phase.status}{phase.status === 'active' && !phase.covered_now ? ' / outside coverage' : ''}</span>)}
    {!event.phases?.length && <span>{event.affected_sensors.join(' + ') || 'Outside relevant coverage'}</span>}
  </div><button title={`Cancel ${event.id} and all its phases`} aria-label={`Cancel ${event.id}`} disabled={pending} onClick={() => onCancel(event.id)}>×</button></div>;
}
