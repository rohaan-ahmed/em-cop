import test from 'node:test';
import assert from 'node:assert/strict';
import { injectionPayload, isCombined, signaturePlan, sensorAtTime, planInBounds } from '../src/injections.mjs';

const form = { kind: 'signature', x: 55, y: 42, delay_s: 5, duration_s: 2, rf_power_delta_db: 30,
  frequency_mhz: 1335, snr_delta_db: -17, ir_temperature_delta_k: 70,
  ir_time_offset_s: 10, ir_offset_east_km: 2, ir_offset_north_km: 1, ir_duration_s: 3 };

test('signed onset offsets and map north use the documented coordinate convention', () => {
  assert.ok(isCombined(form));
  assert.deepEqual(signaturePlan(form, 100), [
    { modality: 'RF', x: 55, y: 42, start_s: 105, end_s: 107 },
    { modality: 'IR', x: 57, y: 41, start_s: 115, end_s: 118 },
  ]);
  const phases = signaturePlan({ ...form, ir_time_offset_s: -10 }, 100);
  assert.equal(phases[0].start_s, 115); assert.equal(phases[1].start_s, 105);
});

test('hidden offsets are cleared when changing injection type or disabling a modality', () => {
  for (const modified of [{ ...form, kind: 'outage' }, { ...form, ir_temperature_delta_k: 0 }]) {
    const payload = injectionPayload(modified);
    assert.equal(payload.ir_time_offset_s, 0);
    assert.equal(payload.ir_offset_east_km, 0);
    assert.equal(payload.ir_duration_s, null);
  }
});

test('the preview rejects points outside the world instead of silently clamping them', () => {
  assert.ok(planInBounds(signaturePlan(form, 0)));
  assert.ok(!planInBounds(signaturePlan({ ...form, ir_offset_east_km: 60 }, 0)));
  assert.ok(!planInBounds(signaturePlan({ ...form, ir_offset_north_km: 60 }, 0)));
});

test('planned IR coverage uses the position at signature start time', () => {
  const sensor = { type: 'IR', x: 61, y: 32, orbit: { center_x: 55, center_y: 32, radius_km: 6, period_s: 180 } };
  const later = sensorAtTime(sensor, 90);
  assert.equal(later.x, 49); assert.equal(later.y, 32);
  assert.equal(sensor.x, 61);
});
import { generateAnomalyScenario } from '../src/injections.mjs';

test('generated scenarios stay valid, anomalous and do not mutate the form', () => {
  const sensors = [{ type: 'IR', x: 61, y: 32, orbit: { center_x: 55, center_y: 32, radius_km: 6, period_s: 180 } }];
  for (const kind of ['signature', 'gnss_jamming', 'interference', 'outage']) {
    for (const edge of [{ x: 0, y: 0 }, { x: 100, y: 70 }, { x: 0.05, y: 69.95 }, { x: 55, y: 32 }]) {
      for (const sample of [0, 0.2, 0.5, 0.99999]) {
        const form = { kind, ...edge, duration_s: 20, delay_s: 0 };
        const next = generateAnomalyScenario(form, sensors, 30, () => sample);
        assert.equal(form.duration_s, 20);
        assert.ok(next.duration_s >= 20 && next.duration_s <= 40);
        assert.ok(next.delay_s >= 0 && next.delay_s <= 5);
        if (kind === 'signature') {
          assert.ok(planInBounds(signaturePlan(next, 30)));
          assert.ok(Math.abs(next.ir_offset_east_km * 10 - Math.round(next.ir_offset_east_km * 10)) < 1e-8);
          assert.ok(Math.abs(next.ir_offset_north_km * 10 - Math.round(next.ir_offset_north_km * 10)) < 1e-8);
          assert.ok(next.frequency_mhz > 1270 && next.snr_delta_db <= -14 && next.ir_temperature_delta_k >= 65);
        }
        if (kind === 'gnss_jamming') {
          const aircraft = sensorAtTime(sensors[0], 30 + next.delay_s);
          assert.ok(next.gnss_radius_km >= 1 && next.gnss_radius_km <= 60);
          assert.ok(Math.hypot(next.x - aircraft.x, next.y - aircraft.y) <= next.gnss_radius_km);
          assert.ok(next.gnss_severity >= 0.65 && next.gnss_severity <= 1);
        }
      }
    }
  }
});
import { scenarioPayload, randomScenario } from '../src/injections.mjs';
test('demo injection panel maps each scenario to a valid backend payload', () => {
  const base = { x: 55, y: 42, duration_s: 20, channel: 1335, strength: 'strong', heat: true, sensor: 'RF-03', radius_km: 15 };
  assert.deepEqual([...new Set(['emitter', 'jammer', 'outage', 'gnss'].map(s => scenarioPayload({ ...base, scenario: s }).kind))], ['signature', 'interference', 'outage', 'gnss_jamming']);
  const emitter = scenarioPayload({ ...base, scenario: 'emitter', heat: false, strength: 'weak' });
  assert.equal(emitter.frequency_mhz, 1335); assert.equal(emitter.ir_temperature_delta_k, 0); assert.equal(emitter.rf_power_delta_db, 8);
  assert.equal(scenarioPayload({ ...base, scenario: 'outage' }).target_sensor, 'RF-03');
  let seed = 1; const rng = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 20; i++) assert.ok(scenarioPayload(randomScenario(base, [{ id: 'RF-01', type: 'RF' }, { id: 'IR-02', type: 'IR', x: 61, y: 32 }], 0, rng)).kind);
});
