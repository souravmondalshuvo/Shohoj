// tests/questGround.test.js
//
// The ground of Shohoj Quest's 3D zone (#981, src/features/quest/game/
// ground3d.ts). The surface is drawn from one path through the field (a
// vertex's height and colour together, made fast because the zone is built
// while the page holds still) and everything that stands on it asks another,
// heightAt. These hold the two to each other: if they drift, people and props
// float above the drawn ground or sink into it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BEYOND, buildGround } from '../src/features/quest/game/ground3d.ts';
import { describeScene } from '../src/features/quest/world/sceneKinds.ts';
import { buildBridgeMap } from '../scripts/quest_bridge_map.mjs';

const bridge = describeScene(buildBridgeMap());

for (const quality of ['low', 'high']) {
  test(`${quality}: every vertex of the surface is as high as heightAt says`, () => {
    const ground = buildGround(bridge, { quality, occupied: new Set() });
    try {
      const [surface] = ground.objects;
      const position = surface.geometry.attributes.position;
      const per = quality === 'high' ? 4 : 2;
      assert.equal(
        position.count,
        ((bridge.width + BEYOND * 2) * per + 1) * ((bridge.height + BEYOND * 2) * per + 1),
      );
      for (let i = 0; i < position.count; i += 1) {
        const x = position.getX(i);
        const z = position.getZ(i);
        // Stored as 32-bit floats, so compared as one.
        const expected = Math.fround(ground.heightAt(x, z));
        if (position.getY(i) !== expected) {
          assert.fail(`(${x}, ${z}): drawn at ${position.getY(i)}, heightAt says ${expected}`);
        }
      }
    } finally {
      ground.dispose();
    }
  });
}

test('the drawn ground lies at each kind of square’s own height', () => {
  // Checked against the map, not against heightAt, so a field gone flat (or
  // wrong everywhere alike) fails here. At the middle of a square only that
  // square counts; a path, a bank or the river bed has no roll added, so it
  // lies at its kind's height exactly (ground3d.ts, HEIGHT).
  const ground = buildGround(bridge, { quality: 'low', occupied: new Set() });
  try {
    const [surface] = ground.objects;
    const position = surface.geometry.attributes.position;
    const heights = new Map();
    for (let i = 0; i < position.count; i += 1) {
      heights.set(`${position.getX(i)},${position.getZ(i)}`, position.getY(i));
    }
    const drawn = (x, z) => {
      const y = heights.get(`${x},${z}`);
      assert.notEqual(y, undefined, `no vertex at (${x}, ${z})`);
      return y;
    };
    for (const [x, y, kind, height] of [
      [3, 11, 'road', -0.04],
      [13, 16, 'sand', -0.06],
      [4, 17, 'mud', -0.12],
      [16, 5, 'bank-west', -0.45],
      [20, 5, 'water', -0.9],
    ]) {
      assert.equal(bridge.ground[y * bridge.width + x], kind, `(${x}, ${y}) is ${kind}`);
      assert.ok(
        Math.abs(drawn(x + 0.5, y + 0.5) - height) < 1e-6,
        `${kind} at (${x}, ${y}) is drawn at ${drawn(x + 0.5, y + 0.5)}, not ${height}`,
      );
    }
    // Open grass rolls: within its 0.12 of level, and not flat.
    const grass = [];
    for (let y = 1; y < 9; y += 1) {
      for (let x = 1; x < 12; x += 1) {
        if (bridge.ground[y * bridge.width + x] === 'grass') grass.push(drawn(x + 0.5, y + 0.5));
      }
    }
    assert.ok(grass.length > 20, `${grass.length} grass squares sampled`);
    assert.ok(
      grass.every((h) => Math.abs(h) <= 0.12 + 1e-6),
      'grass stays near level',
    );
    assert.ok(
      Math.max(...grass) - Math.min(...grass) > 0.05,
      `grass rolls (${Math.min(...grass)} to ${Math.max(...grass)})`,
    );
  } finally {
    ground.dispose();
  }
});

test('the road is drawn in its own colour, grass in green', () => {
  const ground = buildGround(bridge, { quality: 'low', occupied: new Set() });
  try {
    const [surface] = ground.objects;
    const position = surface.geometry.attributes.position;
    const colour = surface.geometry.attributes.color;
    const at = (x, z) => {
      for (let i = 0; i < position.count; i += 1) {
        if (position.getX(i) === x && position.getZ(i) === z) {
          return [colour.getX(i), colour.getY(i), colour.getZ(i)];
        }
      }
      return assert.fail(`no vertex at (${x}, ${z})`);
    };
    // The middle of a road square (3, 11) and of a grass one (2, 2).
    const [rr, rg, rb] = at(3.5, 11.5);
    assert.ok(rr > rg && rg > rb, `road (${rr}, ${rg}, ${rb}) is brown`);
    const [gr, gg, gb] = at(2.5, 2.5);
    assert.ok(gg > gr && gg > gb, `grass (${gr}, ${gg}, ${gb}) is green`);
  } finally {
    ground.dispose();
  }
});
