/**
 * Street life at the Residential Campus, Savar.
 *
 * The city maps have people on their footpaths and plazas, traffic on their
 * roads and rickshaws waiting at the campus edge (#1016); Savar's map had
 * none of it. This reads Savar's own OpenStreetMap extract (campusBracuRs.ts)
 * in the shape the city's placement works on (campusSurroundings.ts), and
 * places the same things, thinner, as fits a campus in the country:
 *
 * - students about the campus, inside the wall, clear of its buildings and
 *   ponds, some in twos and threes;
 * - people walking the roads outside;
 * - traffic on the Birulia–Akran road and the lanes off it;
 * - rickshaws waiting outside the east gate, and where a lane runs by the wall.
 *
 * All of it is seeded and illustrative.
 */

import {
  RS_BUILDINGS,
  RS_NEIGHBOURS,
  RS_ROADS,
  RS_WALL,
  RS_WATER,
  rsSiteBounds,
  type RsRoad,
} from './campusBracuRs.ts';
import {
  pedestrians,
  plazaPeople,
  rickshawStands,
  roadTraffic,
  type Person,
  type SiteRect,
  type SPoint,
  type Surroundings,
  type Vehicle,
} from './campusSurroundings.ts';

/** How wide each road is drawn on Savar's ground (rsGround.ts), metres. */
export function rsRoadWidth(road: Pick<RsRoad, 'kind' | 'inside'>): number {
  if (road.kind === 'trunk') return 7.5;
  if (road.inside) return road.kind === 'footway' ? 1.8 : 3.6;
  return road.kind === 'service' ? 3.2 : 4.8;
}

/** Just inside the east gate (RS_GATE): where the rickshaws outside it wait for fares. */
export const RS_GATE_YARD: SiteRect = { x1: 140, x2: 158, y1: -30, y2: -2 };

/** The box round an outline, grown by `pad` metres. */
function bounds(outline: readonly SPoint[], pad: number): SiteRect {
  const xs = outline.map((p) => p[0]);
  const ys = outline.map((p) => p[1]);
  return {
    x1: Math.min(...xs) - pad,
    x2: Math.max(...xs) + pad,
    y1: Math.min(...ys) - pad,
    y2: Math.max(...ys) + pad,
  };
}

/**
 * Savar's extract as the city's placement reads it: the roads outside the
 * wall at their drawn widths, the neighbours' and the campus's buildings
 * (people and rickshaws keep out of both), and the ponds.
 */
export function rsSurroundings(): Surroundings {
  return {
    buildings: [...RS_NEIGHBOURS, ...RS_BUILDINGS.map((b) => b.footprint)].map((outline) => ({
      outline,
      levels: null,
    })),
    roads: RS_ROADS.filter((r) => !r.inside).map((r) => ({
      kind: r.kind,
      width: rsRoadWidth(r),
      path: r.path,
    })),
    water: RS_WATER.map((w) => w.outline),
    green: [],
    trees: [],
  };
}

export interface RsStreetLife {
  /** Moving traffic, and rickshaws parked waiting. */
  vehicles: Vehicle[];
  /** Walking the roads outside the wall. */
  walkers: Person[];
  /** About the campus inside the wall. */
  students: Person[];
}

/**
 * Everything that moves about the campus and the roads round it, thinned by
 * `density` (2 on a small or slow device). The country's roads are quieter
 * than Dhaka's: a third of the city's traffic, half its walkers.
 */
export function rsStreetLife(density = 1): RsStreetLife {
  const data = rsSurroundings();
  const site = rsSiteBounds();
  // Rickshaws wait at the east gate, on the Birulia–Akran road's near kerb
  // (the stand is found against the gate's own yard, as the wall's box takes
  // in that stretch of road), and along a lane or two that runs by the wall.
  // Only the roads outside the wall are in `data`, so traffic and walkers
  // need keeping off nothing but the gate's yard: the wall's box would also
  // empty the stretch of road that passes inside it, by the gate.
  const vehicles = [
    ...roadTraffic(data, RS_GATE_YARD, density * 3),
    ...rickshawStands(data, RS_GATE_YARD, 1),
    ...rickshawStands(data, site, 2),
  ];
  const walkers = pedestrians(data, RS_GATE_YARD, 450, density * 2);
  const avoid = [
    ...RS_BUILDINGS.map((b) => bounds(b.footprint, 2)),
    ...RS_WATER.map((w) => bounds(w.outline, 1)),
  ];
  const students = plazaPeople(RS_WALL, avoid, null, Math.round(150 / density), 5100);
  return { vehicles, walkers, students };
}
