export function isCombined(form) {
  return form.kind === 'signature' && !!Number(form.ir_temperature_delta_k) &&
    !!(Number(form.rf_power_delta_db) || Number(form.snr_delta_db) || Number(form.frequency_mhz) !== 1200);
}

export function injectionPayload(form) {
  return isCombined(form) ? { ...form } : {
    ...form, ir_time_offset_s: 0, ir_offset_east_km: 0, ir_offset_north_km: 0, ir_duration_s: null,
  };
}

export function signaturePlan(form, now) {
  if (form.kind !== 'signature') return [];
  const request = injectionPayload(form);
  const base = now + Number(request.delay_s), offset = Number(request.ir_time_offset_s || 0);
  const result = [];
  if (Number(request.rf_power_delta_db) || Number(request.snr_delta_db) || Number(request.frequency_mhz) !== 1200) {
    const start = base + Math.max(0, -offset);
    result.push({ modality: 'RF', x: request.x, y: request.y, start_s: start, end_s: start + Number(request.duration_s) });
  }
  if (Number(request.ir_temperature_delta_k)) {
    const start = base + Math.max(0, offset);
    result.push({ modality: 'IR', x: +(request.x + Number(request.ir_offset_east_km || 0)).toFixed(6),
      y: +(request.y - Number(request.ir_offset_north_km || 0)).toFixed(6), start_s: start,
      end_s: start + Number(request.ir_duration_s ?? request.duration_s) });
  }
  return result;
}

export function sensorAtTime(sensor, time) {
  if (!sensor.orbit) return sensor;
  const { center_x, center_y, radius_km, period_s } = sensor.orbit;
  const angle = 2 * Math.PI * time / period_s;
  return { ...sensor, x: +(center_x + radius_km * Math.cos(angle)).toFixed(6),
    y: +(center_y + radius_km * Math.sin(angle)).toFixed(6) };
}

export const planInBounds = plan => plan.every(p => Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 70);

export function generateAnomalyScenario(form, sensors, time, rng = Math.random) {
  const integer = (low, high) => low + Math.floor(rng() * (high - low + 1));
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const next = { ...form, label: `Generated ${form.kind === 'gnss_jamming' ? 'GNSS degradation' : form.kind} scenario`, duration_s: integer(20, 40), delay_s: integer(0, 5),
    ir_time_offset_s: 0, ir_offset_east_km: 0, ir_offset_north_km: 0, ir_duration_s: null };
  if (form.kind === 'signature') {
    Object.assign(next, { rf_power_delta_db: integer(25, 40), frequency_mhz: integer(1300, 1380), snr_delta_db: -integer(14, 23),
      ir_temperature_delta_k: integer(65, 105), ir_time_offset_s: integer(-6, 6),
      ir_offset_east_km: clamp(integer(-30, 30) / 10, Math.ceil(-form.x * 10) / 10, Math.floor((100 - form.x) * 10) / 10),
      ir_offset_north_km: clamp(integer(-30, 30) / 10, Math.ceil((form.y - 70) * 10) / 10, Math.floor(form.y * 10) / 10), ir_duration_s: next.duration_s });
  } else if (form.kind === 'outage') {
    next.target_sensor = rng() < 0.5 ? 'RF-01' : 'IR-02';
  } else if (form.kind === 'gnss_jamming') {
    const aircraft = sensors.find(sensor => sensor.type === 'IR');
    const forecast = aircraft && sensorAtTime(aircraft, time + next.delay_s);
    let distance = forecast ? Math.hypot(form.x - forecast.x, form.y - forecast.y) : 0;
    if (forecast && distance > 50) { next.x = forecast.x; next.y = forecast.y; distance = 0; }
    next.gnss_radius_km = clamp(Math.ceil(distance + integer(7, 14)), 1, 60);
    next.gnss_severity = integer(65, 100) / 100;
    next.target_sensor = 'IR-02';
  }
  return next;
}

// Demo injection panel: four scenarios, two or three choices each.
export const DEMO_SCENARIOS = {
  emitter: { title: 'Unknown emitter', hint: 'Transmitter switches on',
    note: 'On a friendly channel outside that net\'s area, it is a conflict. Inside the net\'s own area it counts as friendly and raises no alert.' },
  jammer: { title: 'Jammer', hint: 'Strong noise',
    note: 'A strong, noise-like transmitter. The RF receivers locate it like any other emitter.' },
  outage: { title: 'Sensor outage', hint: 'Sensor drops out',
    note: 'The chosen sensor stops measuring. Health messages continue so the outage is visible.' },
  gnss: { title: 'GNSS jamming', hint: 'Aircraft navigation',
    note: 'Degrades the aircraft\'s GNSS. Its reported position freezes and RF/IR fusion is held back until the fix returns.' },
};

export function scenarioPayload(form) {
  const base = { x: form.x, y: form.y, duration_s: form.duration_s, delay_s: 0 };
  const strong = form.strength === 'strong';
  if (form.scenario === 'jammer') return { ...base, kind: 'interference', rf_power_delta_db: strong ? 25 : 15, snr_delta_db: strong ? -22 : -16, frequency_mhz: 1250, label: `${strong ? 'Strong' : 'Moderate'} jammer` };
  if (form.scenario === 'outage') return { ...base, kind: 'outage', target_sensor: form.sensor, label: `${form.sensor} outage` };
  if (form.scenario === 'gnss') return { ...base, kind: 'gnss_jamming', gnss_radius_km: form.radius_km, gnss_severity: strong ? 1 : 0.5, label: `GNSS ${strong ? 'denial' : 'degradation'} · ${form.radius_km} km` };
  return { ...base, kind: 'signature', frequency_mhz: form.channel, rf_power_delta_db: strong ? 30 : 8, snr_delta_db: 0,
    ir_temperature_delta_k: form.heat ? 70 : 0, label: `Emitter ${form.channel} MHz${form.heat ? ' + heat' : ''}` };
}

export function randomScenario(form, sensors, time, rng = Math.random) {
  const pick = list => list[Math.floor(rng() * list.length)];
  const scenario = pick(['emitter', 'emitter', 'emitter', 'jammer', 'outage', 'gnss']);
  const next = { ...form, scenario, strength: pick(['weak', 'strong']), duration_s: pick([10, 20, 40]),
    channel: pick([1180, 1335, 1240, 1300]), heat: rng() < 0.6, sensor: pick(sensors.map(s => s.id).concat('IR-02')), radius_km: pick([8, 15, 25]) };
  if (scenario === 'gnss') {
    const aircraft = sensors.find(s => s.type === 'IR');
    if (aircraft) { const f = sensorAtTime(aircraft, time); next.x = f.x; next.y = f.y; }
  }
  return next;
}
