/**
 * tests/campusRsStreets.test.js
 * Street life at the Residential Campus, Savar (#1020): students stay inside
 * the wall, out of its buildings and ponds; walkers and traffic keep to the
 * roads outside; rickshaws wait at the east gate. Seeded, so it repeats, and
 * thinner on a small device.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RS_BUILDINGS,
  RS_GATE,
  RS_ROADS,
  RS_WALL,
  RS_WATER,
  pointInPolygon,
} from '../src/core/campusBracuRs.ts';
import {
  RS_GATE_YARD,
  rsRoadWidth,
  rsStreetLife,
  rsSurroundings,
} from '../src/core/campusRsStreets.ts';

function segmentDistance(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = dx * dx + dy * dy;
  const t =
    len === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
}
const outside = RS_ROADS.filter((r) => !r.inside);
/** Within `slack` metres of a road outside the wall's carriageway. */
const nearRoad = (p, slack) =>
  outside.some((r) =>
    r.path.some(
      (q, i) => i > 0 && segmentDistance(p, r.path[i - 1], q) <= rsRoadWidth(r) / 2 + slack,
    ),
  );

test('the extract is the roads outside the wall, at the widths the ground is painted', () => {
  const data = rsSurroundings();
  assert.equal(data.roads.length, outside.length);
  assert.ok(data.roads.every((r) => r.width > 0));
  assert.equal(rsRoadWidth({ kind: 'trunk', inside: false }), 7.5);
  assert.ok(data.buildings.length >= RS_BUILDINGS.length);
  assert.equal(data.water.length, RS_WATER.length);
});

test('students stay inside the wall, out of the buildings and ponds', () => {
  const { students } = rsStreetLife();
  assert.deepEqual(rsStreetLife().students, students);
  assert.equal(students.length, 150);
  for (const p of students) {
    const at = [p.x, p.y];
    assert.ok(pointInPolygon(at, RS_WALL), `outside the wall at ${at}`);
    for (const b of RS_BUILDINGS)
      assert.ok(!pointInPolygon(at, b.footprint), `in ${b.id} at ${at}`);
    for (const w of RS_WATER) assert.ok(!pointInPolygon(at, w.outline), `in a pond at ${at}`);
  }
});

test('walkers and traffic keep to the roads outside the wall', () => {
  const { walkers, vehicles } = rsStreetLife();
  assert.ok(walkers.length > 50, `walkers: ${walkers.length}`);
  assert.ok(vehicles.length > 100, `vehicles: ${vehicles.length}`);
  for (const p of walkers)
    assert.ok(nearRoad([p.x, p.y], 2.5), `walker off the road at ${p.x},${p.y}`);
  for (const v of vehicles) {
    assert.ok(nearRoad([v.x, v.y], 0.01), `${v.kind} off the road at ${v.x},${v.y}`);
    assert.ok(!pointInPolygon([v.x, v.y], RS_WALL), `${v.kind} inside the wall at ${v.x},${v.y}`);
    assert.notEqual(v.kind, 'bus');
  }
});

test('rickshaws wait in a row at the east gate', () => {
  const { vehicles } = rsStreetLife();
  const atGate = vehicles.filter(
    (v) => v.kind === 'rickshaw' && Math.hypot(v.x - RS_GATE[0], v.y - RS_GATE[1]) < 25,
  );
  assert.ok(atGate.length >= 8, `${atGate.length} rickshaws at the gate`);
  for (const v of atGate)
    assert.ok(
      !(
        v.x > RS_GATE_YARD.x1 &&
        v.x < RS_GATE_YARD.x2 &&
        v.y > RS_GATE_YARD.y1 &&
        v.y < RS_GATE_YARD.y2
      ),
    );
});

test('a small device gets fewer of everything', () => {
  const full = rsStreetLife();
  const light = rsStreetLife(2);
  assert.ok(light.students.length < full.students.length);
  assert.ok(light.walkers.length < full.walkers.length);
  assert.ok(light.vehicles.length < full.vehicles.length);
});
