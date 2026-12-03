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
