import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedView, zoomView, covers, sectorPath } from '../src/geometry.mjs';
const rf = { type: 'RF', x: 25, y: 53, range_km: 55, heading_deg: -25, aperture_deg: 80 };
const ir = { type: 'IR', x: 61, y: 32, radius_x_km: 28, radius_y_km: 23 };
test('pan remains within the finite theatre at every zoom', () => {
  for (const w of [20, 334, 500, 1000, 5000]) for (const x of [-400, 200, 3000]) {
    const v = boundedView({ w, x, y: x });
    assert.ok(v.w >= 1000 / 3 && v.w <= 1000);
    assert.ok(v.x >= 0 && v.x + v.w <= 1000);
    assert.ok(v.y >= 0 && v.y + v.h <= 700);
  }
});
test('zoom stays between 1x and 3x, anchoring the mouse position', () => {
  let v = { x: 0, y: 0, w: 1000, h: 700 };
  v = zoomView(v, .5, { x: 500, y: 350 });
  assert.deepEqual(v, { x: 250, y: 175, w: 500, h: 350 });
  for (let i = 0; i < 20; i++) v = zoomView(v, .5);
  assert.equal(v.w, 1000 / 3);
  for (let i = 0; i < 20; i++) v = zoomView(v, 2);
  assert.deepEqual(v, { x: 0, y: 0, w: 1000, h: 700 });
});
test('coverage preview agrees with the documented geometry', () => {
  assert.ok(covers(rf, 55, 42)); assert.ok(covers(ir, 55, 42));
  assert.ok(!covers(rf, 5, 60)); assert.ok(!covers(ir, 5, 60));
  assert.ok(!covers(rf, 90, 53)); assert.ok(covers(ir, 89, 32));
  assert.ok(!covers(ir, 89.01, 32)); assert.match(sectorPath(rf), /^M250,530 L/);
});
test('mobile all-round receiver draws a full circle and covers every bearing', () => {
  const mobile = { type: 'RF', x: 31.5, y: 21.3, range_km: 35, heading_deg: 0, aperture_deg: 360 };
  assert.ok(covers(mobile, 55, 42)); assert.ok(covers(mobile, 10, 10)); assert.ok(!covers(mobile, 5, 60));
  assert.match(sectorPath(mobile), /^M-35,213 a350,350/);
});
