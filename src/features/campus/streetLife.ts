/**
 * The people and vehicles on the campus maps' streets and grounds (#1016):
 * shapes seen at a distance, built from boxes, one instanced draw per kind,
 * tinted per instance. Shared by the city round NSU and BRACU
 * (citySurroundings.ts) and the country round Savar (rsCampusScene.ts).
 */

import { BoxGeometry, type BufferGeometry, Color, Float32BufferAttribute, InstancedMesh, type Material, Matrix4, MeshStandardMaterial, Quaternion, Vector3 } from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

import type { Person, Vehicle, VehicleKind } from '../../core/campusSurroundings.ts';

/** Boxes merged into one geometry, each with a vertex shade (1 = the paint, less = darker). */
export function boxes(parts: Array<{ size: [number, number, number]; at: [number, number, number]; shade: number }>): BufferGeometry {
  const geos = parts.map(({ size, at, shade }) => {
    const g = new BoxGeometry(...size).translate(...at);
    g.deleteAttribute('uv');
    const n = g.getAttribute('position').count;
    g.setAttribute('color', new Float32BufferAttribute(new Array(n * 3).fill(shade), 3));
    return g;
  });
  const merged = mergeGeometries(geos) ?? new BoxGeometry(1, 1, 1);
  for (const g of geos) g.dispose();
  return merged;
}

/**
 * A vehicle at a distance, its length along x, standing on y = 0: blocks of
 * body and darker glass, wheels as dark skirts. Paint comes per instance.
 */
export function vehicleGeometry(kind: VehicleKind): BufferGeometry {
  switch (kind) {
    case 'car':
      return boxes([
        { size: [4.3, 0.75, 1.75], at: [0, 0.6, 0], shade: 1 },
        { size: [2.3, 0.6, 1.6], at: [-0.25, 1.27, 0], shade: 0.28 },
        { size: [3.6, 0.32, 1.8], at: [0, 0.18, 0], shade: 0.12 },
      ]);
    case 'cng':
      return boxes([
        { size: [2.6, 1.05, 1.3], at: [0, 0.95, 0], shade: 1 },
        { size: [2.4, 0.1, 1.38], at: [-0.05, 1.53, 0], shade: 0.2 },
        { size: [2.2, 0.35, 1.3], at: [0, 0.22, 0], shade: 0.12 },
      ]);
    case 'rickshaw':
      // A cycle rickshaw (#1016): two big rear wheels under the passenger
      // seat and its folding hood, a frame running forward to the driver's
      // saddle over a single front wheel. Open underneath, not a block.
      return boxes([
        { size: [0.66, 0.66, 0.05], at: [-0.35, 0.33, 0.5], shade: 0.1 },
        { size: [0.66, 0.66, 0.05], at: [-0.35, 0.33, -0.5], shade: 0.1 },
        { size: [0.6, 0.6, 0.05], at: [0.9, 0.3, 0], shade: 0.1 },
        { size: [1.3, 0.06, 0.06], at: [0.3, 0.55, 0], shade: 0.15 },
        { size: [0.4, 0.05, 0.9], at: [0.05, 0.45, 0], shade: 0.3 },
        { size: [0.62, 0.3, 0.95], at: [-0.38, 0.78, 0], shade: 0.45 },
        { size: [0.12, 0.55, 0.95], at: [-0.7, 1.05, 0], shade: 0.45 },
        { size: [0.7, 0.55, 1.0], at: [-0.5, 1.4, 0], shade: 1 },
        { size: [0.26, 0.08, 0.16], at: [0.62, 0.98, 0], shade: 0.1 },
        { size: [0.05, 0.4, 0.05], at: [0.62, 0.75, 0], shade: 0.15 },
      ]);
    case 'bus':
      return boxes([
        { size: [10.5, 2.3, 2.5], at: [0, 1.65, 0], shade: 1 },
        { size: [10.55, 0.85, 2.53], at: [0, 2.15, 0], shade: 0.22 },
        { size: [9.4, 0.55, 2.52], at: [0, 0.32, 0], shade: 0.12 },
      ]);
  }
}

/**
 * Someone on foot at a distance, 1.67 m tall, facing +x: the clothes (legs a
 * shade darker than the top) tinted per person, and the skin (head and hands,
 * dark hair) toned per person. Two meshes, so a tint never reaches the skin.
 */
export function personGeometry(): { clothes: BufferGeometry; skin: BufferGeometry } {
  return {
    clothes: boxes([
      { size: [0.2, 0.8, 0.34], at: [0, 0.4, 0], shade: 0.55 },
      { size: [0.24, 0.6, 0.42], at: [0, 1.1, 0], shade: 1 },
    ]),
    skin: boxes([
      { size: [0.2, 0.22, 0.18], at: [0.01, 1.52, 0], shade: 1 },
      { size: [0.21, 0.06, 0.19], at: [0, 1.64, 0], shade: 0.18 },
      { size: [0.08, 0.1, 0.08], at: [0, 0.78, 0.24], shade: 1 },
      { size: [0.08, 0.1, 0.08], at: [0, 0.78, -0.24], shade: 1 },
    ]),
  };
}

/** Everyday Dhaka clothes: white and cream panjabis and shirts, saris bright and deep, black burqas, office navy and grey. */
const CLOTHES = ['#f2f0e8', '#f2f0e8', '#d9cfb8', '#7fa6c9', '#2c3e5c', '#6b2430', '#2f6b4f', '#c2307a', '#e07a2a', '#1f8f8f', '#e4c23a', '#1c1c1e', '#1c1c1e', '#8a8f96', '#b5523b'];
const SKIN = ['#8d5a3c', '#a0694a', '#7a4b33', '#b07a58', '#6b4230'];

/** Instanced people: clothes and skin, each tinted per person, standing at `y`. */
export function crowd(people: readonly Person[], y: number, shapes: { clothes: BufferGeometry; skin: BufferGeometry }, mat: Material): InstancedMesh[] {
  if (people.length === 0) return [];
  const clothes = new InstancedMesh(shapes.clothes, mat, people.length);
  const skin = new InstancedMesh(shapes.skin, mat, people.length);
  const q = new Quaternion();
  const up = new Vector3(0, 1, 0);
  people.forEach((p, k) => {
    q.setFromAxisAngle(up, p.turn);
    const s = p.height / 1.67;
    const m = new Matrix4().compose(new Vector3(p.x, y, -p.y), q, new Vector3(s, s, s));
    clothes.setMatrixAt(k, m);
    skin.setMatrixAt(k, m);
    clothes.setColorAt(k, new Color(CLOTHES[Math.floor(p.tone * CLOTHES.length) % CLOTHES.length] ?? '#f2f0e8'));
    skin.setColorAt(k, new Color(SKIN[Math.floor(p.skin * SKIN.length) % SKIN.length] ?? '#8d5a3c'));
  });
  for (const m of [clothes, skin]) {
    m.castShadow = true;
    m.computeBoundingSphere();
  }
  return [clothes, skin];
}

/** Dhaka's paint: mostly white, silver and black cars; green CNGs; bright rickshaw hoods; liveried buses. */
export function paint(kind: VehicleKind, tone: number): Color {
  const pick = (list: readonly string[]): Color => new Color(list[Math.floor(tone * list.length) % list.length] ?? list[0] ?? '#cccccc');
  switch (kind) {
    case 'car':
      return pick(['#e9e9e6', '#e9e9e6', '#e9e9e6', '#b9bcbf', '#b9bcbf', '#1c1d20', '#1c1d20', '#6d7176', '#8a1f22', '#23406b']);
    case 'cng':
      return pick(['#2f7a3c', '#2f7a3c', '#2f7a3c', '#3c8a46']);
    case 'rickshaw':
      return pick(['#2a4f9a', '#b8312f', '#d8a420', '#2f8f5b', '#6a2d84']);
    case 'bus':
      return pick(['#b42a28', '#2b6c3a', '#2b4f8c', '#d4c9a8']);
  }
}

/**
 * Vehicles standing on `groundY`, one instanced mesh per kind, painted per
 * vehicle. The shapes and the material are handed to `keep` to be freed.
 */
export function vehicleMeshes(vehicles: readonly Vehicle[], groundY: number, keep: <T extends { dispose(): void }>(x: T) => T): InstancedMesh[] {
  const mat = keep(new MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.25 }));
  const meshes: InstancedMesh[] = [];
  const up = new Vector3(0, 1, 0);
  const q = new Quaternion();
  for (const kind of ['car', 'cng', 'rickshaw', 'bus'] as const) {
    const list = vehicles.filter((v) => v.kind === kind);
    if (list.length === 0) continue;
    const mesh = new InstancedMesh(keep(vehicleGeometry(kind)), mat, list.length);
    list.forEach((v, k) => {
      q.setFromAxisAngle(up, v.turn);
      mesh.setMatrixAt(k, new Matrix4().compose(new Vector3(v.x, groundY, -v.y), q, new Vector3(1, 1, 1)));
      mesh.setColorAt(k, paint(kind, v.tone));
    });
    mesh.castShadow = true;
    mesh.computeBoundingSphere();
    meshes.push(mesh);
  }
  return meshes;
}

/** People's shapes and their material, made once and handed to `keep`. */
export function personKit(keep: <T extends { dispose(): void }>(x: T) => T): { shapes: { clothes: BufferGeometry; skin: BufferGeometry }; mat: Material } {
  const shapes = personGeometry();
  keep(shapes.clothes);
  keep(shapes.skin);
  return { shapes, mat: keep(new MeshStandardMaterial({ vertexColors: true, roughness: 0.85 })) };
}
