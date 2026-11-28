/**
 * tests/campusEvening.test.js
 * Evening on the city campus maps: the sky's glow sits low on the far side
 * from the morning sun; the campus models' glass and lamps, and BRACU's
 * rooms, light from one shared switch, chained after whatever detail they
 * already draw; nothing else on them glows.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Vector3 } from 'three';

import { BRACU_GLOWS, DUSK_ELEVATION, NSU_GLOWS, duskSun, eveningGlow, eveningUniform, glowModel } from '../src/features/campus/evening.ts';
import { detailSurface } from '../src/features/campus/modelSurfaces.ts';

/** Run a material's patch over a stand-in for a standard material's shader. */
function compile(mat) {
    const shader = {
        uniforms: {},
        vertexShader: '#include <common>\n#include <begin_vertex>\n#include <project_vertex>',
        fragmentShader: '#include <common>\n#include <map_fragment>\n#include <color_fragment>\n#include <emissivemap_fragment>',
    };
    mat.onBeforeCompile(shader, null);
    return shader;
}

test('the dusk glow is low in the sky, opposite the morning sun', () => {
    const morning = new Vector3(0.62, 0.62, 0.48).normalize();
    const dusk = duskSun(morning);
    assert.ok(Math.abs(dusk.length() - 1) < 1e-9);
    assert.ok(Math.abs(Math.asin(dusk.y) - DUSK_ELEVATION) < 1e-9);
    // Same bearing, turned round: the horizontal parts point the other way.
    const flat = new Vector3(morning.x, 0, morning.z).normalize();
    assert.ok(new Vector3(dusk.x, 0, dusk.z).normalize().dot(flat) < -0.999);
});

test("NSU's glass and lamps glow, once each, and its brick does not", () => {
    const evening = eveningUniform();
    const glass = new MeshStandardMaterial({ name: 'Glass' });
    const light = new MeshStandardMaterial({ name: 'Light' });
    const brick = new MeshStandardMaterial({ name: 'Brick' });
    const box = new BoxGeometry(1, 1, 1);
    const root = new Group();
    root.add(new Mesh(box, glass), new Mesh(box, glass), new Mesh(box, [light, brick]));
    assert.equal(glowModel(root, evening, NSU_GLOWS), 2);
    assert.match(glass.customProgramCacheKey(), /evening-glow-.*-windows$/);
    assert.match(light.customProgramCacheKey(), /evening-glow-1\.6-own$/);
    assert.doesNotMatch(brick.customProgramCacheKey(), /evening/);
    // Glass is lit room by room, from where each fragment is.
    const shader = compile(glass);
    assert.equal(shader.uniforms.cityEvening, evening);
    assert.match(shader.vertexShader, /vEveWorld =/);
    assert.match(shader.fragmentShader, /totalEmissiveRadiance \+= eveningWindow/);
});

test("BRACU's dark roof canopy and pool stay dark; only the lift's light glows", () => {
    assert.deepEqual(Object.keys(BRACU_GLOWS), ['Lift | ceiling light']);
});

test('a glow chains after the detail a material already draws, under both keys', () => {
    const evening = eveningUniform();
    const mat = detailSurface(new MeshStandardMaterial(), 'masonry', { tile: 0.6, groundY: 0 });
    eveningGlow(mat, evening, 0.5, [1, 0.5, 0.25]);
    assert.equal(mat.customProgramCacheKey(), 'model-surface-masonry-0.6|evening-glow-0.5-1,0.5,0.25');
    const shader = compile(mat);
    assert.match(shader.fragmentShader, /vMsWorld/);
    assert.match(shader.fragmentShader, /totalEmissiveRadiance \+= vec3\( 1\.000, 0\.500, 0\.250 \) \* 0\.500 \* cityEvening/);
    // One switch for all: flipping it is a uniform, never a recompile.
    evening.value = 1;
    assert.equal(shader.uniforms.cityEvening.value, 1);
});

test("BRACU's rooms light through their plaster, under the roof and inside the plate only", () => {
    const evening = eveningUniform();
    const indoors = { x1: -32, x2: 32, z1: -29.2, z2: 26.7, top: 40.3 };
    const plaster = detailSurface(new MeshStandardMaterial(), 'render', { tile: 0.6, groundY: -3.17, indoors, evening });
    assert.equal(plaster.customProgramCacheKey(), 'model-surface-render-0.6-indoors-lit');
    const shader = compile(plaster);
    assert.equal(shader.uniforms.cityEvening, evening);
    assert.match(shader.fragmentShader, /step\( 40\.30, p\.y \)/);
    // Concrete outside never lights, evening or not.
    const concrete = detailSurface(new MeshStandardMaterial(), 'concrete', { tile: 0.6, groundY: -3.17, indoors, evening });
    assert.equal(concrete.customProgramCacheKey(), 'model-surface-concrete-0.6-indoors');
    assert.doesNotMatch(compile(concrete).fragmentShader, /cityEvening/);
});
