// src/features/quest/game/ground3d.ts
//
// The ground of the 3D zone (#981): rolling earth, grass that moves in the
// wind, rice standing in shallow water. Built for zoneGame3d.ts from the map's
// description (world/sceneKinds.ts), so the same map drives it.
//
// The first prototype drew each square as flat facets coloured one by one,
// and the squares showed through as a zig-zag. Here the ground is one smooth
// surface: heights and colours are blended between squares, a little noise
// breaks up the grass into patches, and a road, the ghat's sand or a field's
// mud keeps a clean edge where it meets grass.
//
// `heightAt` answers how high the ground is anywhere, so people, props and the
// hero stand on it rather than at a fixed height.
//
// Grass and rice are instanced: a few thousand tufts are one draw each. Their
// sway is done on the graphics card (a few lines added to the standard
// material's vertex shader), so it costs nothing per frame here but a clock.

import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  PlaneGeometry,
  Quaternion,
  Vector3,
  type IUniform,
} from 'three';

import type { GroundKind, ZoneScene } from '../world/sceneKinds.ts';

export type Quality = 'high' | 'low';

export interface Ground {
  readonly objects: readonly Object3D[];
  /** The ground's height at a point, in the zone's units (one square is one). */
  heightAt(x: number, z: number): number;
  /** Advance the wind. */
  update(time: number): void;
  /** Draw a third of the grass, for a device moved to "low" quality. */
  lower(): void;
  dispose(): void;
}

// ── Noise ────────────────────────────────────────────────────────────────────

const hash = (x: number, y: number, salt = 0) => {
  let h = Math.imul(x * 374761393 + y * 668265263 + salt * 2147483647, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
};

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Smooth value noise in 0..1: the same everywhere for the same point. */
function noise(x: number, y: number, salt = 0): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = smooth(x - x0);
  const fy = smooth(y - y0);
  const a = hash(x0, y0, salt);
  const b = hash(x0 + 1, y0, salt);
  const c = hash(x0, y0 + 1, salt);
  const d = hash(x0 + 1, y0 + 1, salt);
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}

const fbm = (x: number, y: number, salt = 0) =>
  noise(x, y, salt) * 0.6 +
  noise(x * 2.1, y * 2.1, salt + 1) * 0.3 +
  noise(x * 4.3, y * 4.3, salt + 2) * 0.1;

// ── What each kind of ground is like ─────────────────────────────────────────

const HEIGHT: Readonly<Record<GroundKind, number>> = {
  grass: 0,
  road: -0.04,
  sand: -0.06,
  mud: -0.12,
  'bank-west': -0.45,
  'bank-east': -0.45,
  water: -0.9,
};

const PATHS: ReadonlySet<GroundKind> = new Set(['road', 'sand', 'mud']);

const COLOUR: Readonly<Record<GroundKind, Color>> = {
  grass: new Color('#5f9638'),
  road: new Color('#b27a48'),
  sand: new Color('#dcc390'),
  mud: new Color('#5d4029'),
  'bank-west': new Color('#5e6a35'),
  'bank-east': new Color('#5e6a35'),
  water: new Color('#4a6b45'),
};
const GRASS_LUSH = new Color('#4d872c');
const GRASS_DRY = new Color('#8fa648');

// ── The surface ──────────────────────────────────────────────────────────────

/**
 * The ground as a smooth field over the map's squares.
 *
 * It is asked about every vertex of the surface and every tuft of grass, tens
 * of thousands of times while the zone is built, and that build holds the
 * page still: on an iPhone it took half a second. So nothing here makes an
 * object per call. The four squares around the last point asked about are
 * kept in fields (`at`), and the sums are taken over them in the same order
 * as before, so the ground comes out the same to the last bit.
 */
class Field {
  private readonly scene: ZoneScene;
  // The four squares around the point `at` was last called for, in the order
  // (x0, z0), (x0 + 1, z0), (x0, z0 + 1), (x0 + 1, z0 + 1).
  private readonly kinds: GroundKind[] = ['grass', 'grass', 'grass', 'grass'];
  private readonly weights = new Float64Array(4);

  constructor(scene: ZoneScene) {
    this.scene = scene;
  }

  kind(x: number, y: number): GroundKind {
    const { width, height, ground } = this.scene;
    const cx = Math.min(width - 1, Math.max(0, x));
    const cy = Math.min(height - 1, Math.max(0, y));
    return ground[cy * width + cx] ?? 'grass';
  }

  /** Find the four squares around a point, and how much each counts there. */
  private at(x: number, z: number): void {
    const u = x - 0.5;
    const v = z - 0.5;
    const x0 = Math.floor(u);
    const z0 = Math.floor(v);
    const fx = smooth(Math.min(1, Math.max(0, u - x0)));
    const fz = smooth(Math.min(1, Math.max(0, v - z0)));
    const { kinds, weights } = this;
    kinds[0] = this.kind(x0, z0);
    kinds[1] = this.kind(x0 + 1, z0);
    kinds[2] = this.kind(x0, z0 + 1);
    kinds[3] = this.kind(x0 + 1, z0 + 1);
    weights[0] = (1 - fx) * (1 - fz);
    weights[1] = fx * (1 - fz);
    weights[2] = (1 - fx) * fz;
    weights[3] = fx * fz;
  }

  /** How much of the squares found last are path. */
  private paths(): number {
    let sum = 0;
    for (let i = 0; i < 4; i += 1) sum += PATHS.has(this.kinds[i]!) ? this.weights[i]! : 0;
    return sum;
  }

  /** The height at a point whose squares `at` has just found. */
  private heightHere(x: number, z: number): number {
    let blended = 0;
    for (let i = 0; i < 4; i += 1) blended += HEIGHT[this.kinds[i]!] * this.weights[i]!;
    // Land rolls a little; paths are worn flat; the river bed is left alone.
    const land = Math.min(1, Math.max(0, (blended + 0.25) / 0.25));
    const flat = 1 - Math.min(1, this.paths() * 1.6);
    return blended + (fbm(x * 0.32, z * 0.32, 7) - 0.5) * 0.24 * land * flat;
  }

  pathWeight(x: number, z: number): number {
    this.at(x, z);
    return this.paths();
  }

  heightAt(x: number, z: number): number {
    this.at(x, z);
    return this.heightHere(x, z);
  }

  /** The height and colour of one vertex of the surface: `out` takes the colour. */
  vertex(x: number, z: number, out: Color): number {
    this.at(x, z);
    const height = this.heightHere(x, z);
    const { kinds, weights } = this;
    // Grass: lush and dry patches, so a field is not one flat green.
    const patch = fbm(x * 0.22, z * 0.22, 3);
    const dry = smooth(Math.min(1, Math.max(0, patch * 1.6 - 0.45)));
    let gr = GRASS_LUSH.r + (GRASS_DRY.r - GRASS_LUSH.r) * dry;
    let gg = GRASS_LUSH.g + (GRASS_DRY.g - GRASS_LUSH.g) * dry;
    let gb = GRASS_LUSH.b + (GRASS_DRY.b - GRASS_LUSH.b) * dry;
    gr += (COLOUR.grass.r - gr) * 0.35;
    gg += (COLOUR.grass.g - gg) * 0.35;
    gb += (COLOUR.grass.b - gb) * 0.35;
    out.setRGB(0, 0, 0);
    // The path counting most here, if any: on a tie, the first of the four.
    let path = -1;
    for (let i = 0; i < 4; i += 1) {
      const kind = kinds[i]!;
      const weight = weights[i]!;
      if (kind === 'grass') {
        out.r += gr * weight;
        out.g += gg * weight;
        out.b += gb * weight;
      } else {
        const base = COLOUR[kind];
        out.r += base.r * weight;
        out.g += base.g * weight;
        out.b += base.b * weight;
      }
      if (PATHS.has(kind) && (path < 0 || weight > weights[path]!)) path = i;
    }
    // A path keeps a clean edge: past halfway it is the path's own colour.
    if (path >= 0) {
      const kind = kinds[path]!;
      let weight = 0;
      for (let i = 0; i < 4; i += 1) if (kinds[i] === kind) weight += weights[i]!;
      const edge = smooth(Math.min(1, Math.max(0, (weight - 0.32) / 0.22)));
      out.lerp(COLOUR[kind], edge);
    }
    // Fine grain, so close up the ground is not plastic.
    out.multiplyScalar(0.94 + noise(x * 3.7, z * 3.7, 11) * 0.12);
    return height;
  }
}

/**
 * Squares of ground drawn past each edge of the map. The edge squares carry
 * on outwards (a road off the map's side keeps going), so the world runs on
 * into the haze instead of stopping at a line.
 */
export const BEYOND = 12;

function buildSurface(field: Field, scene: ZoneScene, quality: Quality): Mesh {
  const per = quality === 'high' ? 4 : 2;
  const geometry = new PlaneGeometry(
    scene.width + BEYOND * 2,
    scene.height + BEYOND * 2,
    (scene.width + BEYOND * 2) * per,
    (scene.height + BEYOND * 2) * per,
  );
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(scene.width / 2, 0, scene.height / 2);
  const position = geometry.attributes['position'] as BufferAttribute;
  const colours = new Float32Array(position.count * 3);
  const colour = new Color();
  const xyz = position.array as Float32Array;
  for (let i = 0; i < position.count; i += 1) {
    xyz[i * 3 + 1] = field.vertex(xyz[i * 3]!, xyz[i * 3 + 2]!, colour);
    colours[i * 3] = colour.r;
    colours[i * 3 + 1] = colour.g;
    colours[i * 3 + 2] = colour.b;
  }
  geometry.setAttribute('color', new BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  const mesh = new Mesh(
    geometry,
    new MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 }),
  );
  mesh.receiveShadow = true;
  return mesh;
}

// ── Grass and rice ───────────────────────────────────────────────────────────

/** A tuft: blades fanned round a point, dark at the root and light at the tip. */
function tuftGeometry(
  blades: number,
  height: number,
  width: number,
  base: string,
  tip: string,
): BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];
  const root = new Color(base);
  const top = new Color(tip);
  for (let i = 0; i < blades; i += 1) {
    const angle = (i / blades) * Math.PI + hash(i, blades) * 0.6;
    const lean = 0.25 + hash(i, 7) * 0.35;
    const h = height * (0.7 + hash(i, 3) * 0.5);
    const dx = Math.cos(angle) * width;
    const dz = Math.sin(angle) * width;
    const tx = Math.cos(angle + Math.PI / 2) * lean * h * 0.5;
    const tz = Math.sin(angle + Math.PI / 2) * lean * h * 0.5;
    positions.push(-dx, 0, -dz, dx, 0, dz, tx, h, tz);
    colours.push(root.r, root.g, root.b, root.r, root.g, root.b, top.r, top.g, top.b);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new Float32BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  return geometry;
}

/** A material whose vertices sway with the wind, more the higher they are. */
function windMaterial(time: IUniform<number>, strength: number): MeshStandardMaterial {
  const material = new MeshStandardMaterial({
    vertexColors: true,
    side: DoubleSide,
    roughness: 0.85,
    metalness: 0,
  });
  material.onBeforeCompile = (shader) => {
    shader.uniforms['uTime'] = time;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec4 rootWorld = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        #else
          vec4 rootWorld = vec4(0.0);
        #endif
        float gust = sin(uTime * 1.7 + rootWorld.x * 0.55 + rootWorld.z * 0.35)
          + 0.4 * sin(uTime * 3.3 + rootWorld.x * 1.7);
        transformed.x += gust * ${strength.toFixed(3)} * position.y;
        transformed.z += gust * ${(strength * 0.4).toFixed(3)} * position.y;`,
      );
  };
  return material;
}

function scatter(
  geometry: BufferGeometry,
  material: MeshStandardMaterial,
  spots: readonly { x: number; z: number; scale: number; turn: number }[],
  heightAt: (x: number, z: number) => number,
): InstancedMesh {
  const mesh = new InstancedMesh(geometry, material, Math.max(1, spots.length));
  const matrix = new Matrix4();
  const turn = new Quaternion();
  const up = new Vector3(0, 1, 0);
  spots.forEach((spot, i) => {
    turn.setFromAxisAngle(up, spot.turn);
    matrix.compose(
      new Vector3(spot.x, heightAt(spot.x, spot.z), spot.z),
      turn,
      new Vector3(spot.scale, spot.scale, spot.scale),
    );
    mesh.setMatrixAt(i, matrix);
  });
  mesh.count = spots.length;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  return mesh;
}

/** Shallow water standing in the paddy, catching the sky. */
function paddyWater(
  cells: readonly { x: number; y: number }[],
  heightAt: (x: number, z: number) => number,
): Mesh {
  const positions: number[] = [];
  for (const { x, y } of cells) {
    // Above the highest ground anywhere in the square, so no bump of mud
    // shows through the water.
    let top = -Infinity;
    for (let i = 0; i <= 4; i += 1) {
      for (let j = 0; j <= 4; j += 1) top = Math.max(top, heightAt(x + i / 4, y + j / 4));
    }
    const h = top + 0.02;
    positions.push(x, h, y, x, h, y + 1, x + 1, h, y, x + 1, h, y, x, h, y + 1, x + 1, h, y + 1);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  const mesh = new Mesh(
    geometry,
    new MeshStandardMaterial({
      color: '#4f7468',
      roughness: 0.06,
      metalness: 0.05,
      transparent: true,
      opacity: 0.62,
    }),
  );
  mesh.receiveShadow = true;
  return mesh;
}

export interface GroundOptions {
  readonly quality: Quality;
  /** Squares where something stands already, kept clear of grass. */
  readonly occupied: ReadonlySet<string>;
}

export function buildGround(scene: ZoneScene, options: GroundOptions): Ground {
  const field = new Field(scene);
  const heightAt = (x: number, z: number) => field.heightAt(x, z);
  const time: IUniform<number> = { value: 0 };
  const objects: Object3D[] = [];
  const disposables: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(thing: T): T => {
    disposables.push(thing);
    return thing;
  };

  const surface = buildSurface(field, scene, options.quality);
  keep(surface.geometry);
  keep(surface.material as MeshStandardMaterial);
  objects.push(surface);

  // Grass: tufts across open grass, kept off paths, the water's edge and
  // anything standing.
  const perSquare = options.quality === 'high' ? 6 : 2;
  const grassSpots: { x: number; z: number; scale: number; turn: number }[] = [];
  for (let y = 0; y < scene.height; y += 1) {
    for (let x = 0; x < scene.width; x += 1) {
      if (field.kind(x, y) !== 'grass' || options.occupied.has(`${x},${y}`)) continue;
      for (let k = 0; k < perSquare; k += 1) {
        const px = x + hash(x, y, k * 2 + 31);
        const pz = y + hash(x, y, k * 2 + 32);
        if (field.pathWeight(px, pz) > 0.25 || field.heightAt(px, pz) < -0.12) continue;
        grassSpots.push({
          x: px,
          z: pz,
          scale: 0.7 + hash(x, y, k + 50) * 0.7,
          turn: hash(x, y, k + 60) * 6.28,
        });
      }
    }
  }
  // In an order that thins evenly, so drawing the first third of them covers
  // the whole field more sparsely rather than a third of it fully.
  grassSpots.sort(
    (a, b) =>
      hash(Math.floor(a.x * 97), Math.floor(a.z * 89), 5) -
      hash(Math.floor(b.x * 97), Math.floor(b.z * 89), 5),
  );
  const grass = scatter(
    keep(tuftGeometry(5, 0.26, 0.03, '#3d7a26', '#a7d060')),
    keep(windMaterial(time, 0.22)),
    grassSpots,
    heightAt,
  );
  objects.push(grass);

  // Rice: clumps in rows across each paddy square, standing in water.
  const riceCells = scene.props.filter((prop) => prop.kind === 'rice');
  if (riceCells.length > 0) {
    const riceSpots: { x: number; z: number; scale: number; turn: number }[] = [];
    for (const cell of riceCells) {
      for (let row = 0; row < 3; row += 1) {
        for (let col = 0; col < 3; col += 1) {
          riceSpots.push({
            x: cell.x + 0.18 + col * 0.32 + (hash(cell.x, cell.y, row * 3 + col) - 0.5) * 0.06,
            z: cell.y + 0.18 + row * 0.32 + (hash(cell.y, cell.x, row * 3 + col) - 0.5) * 0.06,
            scale: 0.85 + hash(cell.x, row, col) * 0.3,
            turn: hash(col, row, cell.x) * 6.28,
          });
        }
      }
    }
    const rice = scatter(
      keep(tuftGeometry(7, 0.42, 0.02, '#4c8a2c', '#b8d86a')),
      keep(windMaterial(time, 0.16)),
      riceSpots,
      heightAt,
    );
    objects.push(rice);
    const water = paddyWater(riceCells, heightAt);
    keep(water.geometry);
    keep(water.material as MeshStandardMaterial);
    objects.push(water);
  }

  return {
    objects,
    heightAt,
    update(now) {
      time.value = now;
    },
    lower() {
      grass.count = Math.ceil(grassSpots.length / 3);
    },
    dispose() {
      for (const thing of disposables) thing.dispose();
    },
  };
}
