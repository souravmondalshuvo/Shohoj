/**
 * Evening on the city campus maps.
 *
 * The NSU and BRACU maps stand in daylight with the models in neutral white
 * light. Evening is the reader's choice, not the clock's: the sun gone below
 * the roofs, the sky deep blue overhead and still glowing in the west, the
 * haze darkening, and the city lighting up — windows, shops and signboards,
 * street lamps, and the lamps of the traffic.
 *
 * Nothing is rebuilt to switch: every glow is a shader reading one shared
 * uniform, or a light's colour and strength, so flipping it costs a frame.
 */

import { type Material, Mesh, type MeshStandardMaterial, type Object3D, Vector3, type WebGLProgramParametersWithUniforms } from 'three';

/** A uniform the evening shaders share: 0 by day, 1 in the evening. */
export interface EveningUniform {
  value: number;
}

export function eveningUniform(): EveningUniform {
  return { value: 0 };
}

/**
 * The light after sunset. The sun's own light becomes the sky's: dim and
 * cool from where it was, so the shadow map stays as it is (a low western
 * sun would throw shadows past its camera); the fill turns blue overhead and
 * dark underfoot; the haze is the colour of a Dhaka dusk.
 */
export const EVENING_LIGHT = {
  ambient: 0.05,
  sky: '#6f7ea8',
  ground: '#2b2824',
  hemisphere: 0.55,
  sunColor: '#a7b6dc',
  sun: 0.3,
  haze: '#4b556b',
  /** The daylight environment, turned down to this fraction of the day's. */
  environment: 0.3,
} as const;

/** Lit windows: warm lamps mostly, a few cold tube lights. */
export const WINDOW_WARM = [1.0, 0.64, 0.32] as const;
export const WINDOW_COLD = [0.78, 0.86, 1.0] as const;

/** How high the sky's sun sits at dusk, radians: a degree and a half, behind the roofs of the city. */
export const DUSK_ELEVATION = 0.026;

/**
 * Where the sky's glow sits at dusk: the morning sun's bearing turned round
 * to the opposite side of the sky, a whisker over the horizon, so it is down
 * behind the city's roofs from anywhere on the map. The maps'
 * morning sun is in the south-east, so the glow is in the north-west, near
 * enough to where Dhaka's sun sets.
 */
export function duskSun(morning: Vector3): Vector3 {
  const flat = new Vector3(-morning.x, 0, -morning.z);
  if (flat.lengthSq() < 1e-6) flat.set(-1, 0, 0);
  flat.normalize();
  return flat.multiplyScalar(Math.cos(DUSK_ELEVATION)).setY(Math.sin(DUSK_ELEVATION)).normalize();
}

/**
 * GLSL: whether a window is lit, from a hash of which window it is. About
 * half are lit, and of those about one in seven by a cold tube light; each
 * one a little brighter or dimmer than the next.
 */
export const WINDOW_GLSL = `
vec3 eveningWindow( vec2 cell ) {
  float h = fract( sin( dot( cell, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
  float lit = step( 0.5, h );
  vec3 colour = mix( vec3( ${WINDOW_WARM.join(', ')} ), vec3( ${WINDOW_COLD.join(', ')} ), step( 0.93, h ) );
  return colour * lit * ( 0.65 + 0.35 * fract( h * 13.0 ) );
}`;

/** Chain a shader patch after whatever `mat` already patches, and key the program by both. */
function chain(mat: MeshStandardMaterial, key: string, patch: (shader: WebGLProgramParametersWithUniforms) => void): MeshStandardMaterial {
  const before = mat.onBeforeCompile.bind(mat);
  const beforeKey = mat.customProgramCacheKey.bind(mat);
  mat.onBeforeCompile = (shader, renderer) => {
    before(shader, renderer);
    patch(shader);
  };
  mat.customProgramCacheKey = () => `${beforeKey()}|${key}`;
  mat.needsUpdate = true;
  return mat;
}

/**
 * Light `mat` in the evening, `strength` times its own colour (map and
 * instance tint included: a signboard glows in its own paint) or, given
 * `colour`, that colour instead (a shop's dim inside, lit warm).
 */
export function eveningGlow(
  mat: MeshStandardMaterial,
  evening: EveningUniform,
  strength: number,
  colour?: readonly [number, number, number],
  windows = false,
): MeshStandardMaterial {
  const glow = windows ? 'eveningWindow( floor( vec2( dot( vEveWorld.xz, vec2( 0.7071 ) ) / 3.3, vEveWorld.y / 3.6 ) ) + floor( vEveWorld.xz / 40.0 ) )' : colour ? `vec3( ${colour.map((c) => c.toFixed(3)).join(', ')} )` : 'diffuseColor.rgb';
  return chain(mat, `evening-glow-${strength}-${colour ? colour.join(',') : 'own'}${windows ? '-windows' : ''}`, (shader) => {
    shader.uniforms['cityEvening'] = evening;
    if (windows) {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vEveWorld;')
        .replace(
          '#include <project_vertex>',
          `#include <project_vertex>
  {
    vec4 eveWorld = vec4( transformed, 1.0 );
    #ifdef USE_INSTANCING
      eveWorld = instanceMatrix * eveWorld;
    #endif
    vEveWorld = ( modelMatrix * eveWorld ).xyz;
  }`,
        );
    }
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float cityEvening;${windows ? `\nvarying vec3 vEveWorld;\n${WINDOW_GLSL}` : ''}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n  totalEmissiveRadiance += ${glow} * ${strength.toFixed(3)} * cityEvening;`);
  });
}

/**
 * Light the windows painted on a façade map in the evening: the map tiles a
 * window per bay and storey (rsTextures facadeOver), so where its window is
 * in each tile is known — `window` gives its extent in the tile, 0–1 — and
 * which tile a fragment is in says which window it is. The grille's bars,
 * pale over the glass, stay unlit.
 */
export function eveningWindows(
  mat: MeshStandardMaterial,
  evening: EveningUniform,
  window: { u1: number; u2: number; v1: number; v2: number },
): MeshStandardMaterial {
  const f = (x: number): string => x.toFixed(4);
  return chain(mat, 'evening-windows', (shader) => {
    shader.uniforms['cityEvening'] = evening;
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\nuniform float cityEvening;\n${WINDOW_GLSL}`).replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
  if ( cityEvening > 0.0 ) {
    vec2 tile = fract( vMapUv );
    float pane = step( ${f(window.u1)}, tile.x ) * step( tile.x, ${f(window.u2)} ) * step( ${f(window.v1)}, tile.y ) * step( tile.y, ${f(window.v2)} );
    float glass = 1.0 - smoothstep( 0.06, 0.2, dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ) );
    totalEmissiveRadiance += eveningWindow( floor( vMapUv ) ) * pane * glass * 0.9 * cityEvening;
  }`,
    );
  });
}

/** What a model's material glows as in the evening: how strongly, and in what colour (its own, without one). */
export interface ModelGlow {
  strength: number;
  colour?: readonly [number, number, number];
  /** Lit room by room, from where it is: some rooms lit warm, some cold, some dark. */
  windows?: boolean;
}

/** NSU's model: its classrooms' glass lit by tube lights, its lamps lit. */
export const NSU_GLOWS: Readonly<Record<string, ModelGlow>> = {
  Glass: { strength: 0.45, windows: true },
  Screen: { strength: 0.3, windows: true },
  Light: { strength: 1.6 },
};

/**
 * BRACU's tower: the lift's ceiling light. Its rooms light through their
 * plaster (modelSurfaces), seen through the lattice; its dark glassy
 * materials are the roof's solar canopy and its pool, which stay dark.
 */
export const BRACU_GLOWS: Readonly<Record<string, ModelGlow>> = {
  'Lift | ceiling light': { strength: 1.4 },
};

/** Light a model's materials named in `glows` in the evening, each once however many meshes share it. Returns how many. */
export function glowModel(root: Object3D, evening: EveningUniform, glows: Readonly<Record<string, ModelGlow>>): number {
  const done = new Set<Material>();
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    const materials: Material[] = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      const glow = glows[material.name.trim()];
      if (!glow || done.has(material) || !('isMeshStandardMaterial' in material)) continue;
      done.add(material);
      eveningGlow(material as MeshStandardMaterial, evening, glow.strength, glow.colour, glow.windows);
    }
  });
  return done.size;
}
