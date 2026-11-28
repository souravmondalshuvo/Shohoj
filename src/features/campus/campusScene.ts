/**
 * Procedural 3D campus scene for the /campus route (#370, visuals #385).
 *
 * Renders a reference-aligned reconstruction of the completed Merul Badda
 * campus: the park/lake ground plane, porous civic stack, WOHA's elevated
 * academic ring and atrium, façade screens, garden terraces, lift/escalator
 * circulation, university green, pool, jogging loop and PV canopy. The public
 * Campus 360 programme and official project photography support those layers;
 * exact plan positions remain deliberately schematic until BRACU releases the
 * indexed as-built drawings.
 *
 * Selecting a floor "explodes" the stack — floors above lift and fade — and
 * the selected slab grows room boxes, one per room, clustered by zone in a
 * ring around the slab's center (the tower is built around a central void).
 * Room boxes recolor live from the free/busy status map.
 *
 * The scene stays procedural: PBR materials under a sun + sky rig with soft
 * shadows, a translucent interactive floor locator inside the architecture,
 * and a landscaped campus base. The
 * sky/sun mood follows the viewer's real clock (day / golden hour / night) —
 * honest, like the free/busy data. Floors carry canvas-drawn number labels and
 * a per-floor occupancy heat tint, and rooms answer to hover (a DOM tooltip)
 * and the "only free" glow filter. Every label/texture is generated in code.
 *
 * Real building model (#750, #755): #370's "no binary 3D assets" rule was
 * lifted for the revision-4 BRACU model — the whole building minus furniture.
 * When the route passes `exteriorModelUrl`, the scene streams that gzipped GLB
 * in after first paint and, once parsed, hides the procedural architecture and
 * glass shell in its favour and switches to neutral lighting (MODEL_LIGHTING),
 * so the model keeps its Blender colours at any hour. The procedural building,
 * with its time-of-day mood, remains the complete fallback (no
 * DecompressionStream, fetch/parse failure), so the scene never depends on the
 * asset.
 *
 * React-free on purpose: the route owns state and calls the returned handle;
 * the scene only reports clicks and asks the route to describe a hovered room.
 * The canvas is presentation-only — every interaction here is mirrored by
 * accessible DOM controls in the route.
 */

import {
    ACESFilmicToneMapping,
    AdditiveBlending,
    AmbientLight,
    BackSide,
    BoxGeometry,
    CanvasTexture,
    CircleGeometry,
    Color,
    CylinderGeometry,
    DirectionalLight,
    EdgesGeometry,
    Group,
    HemisphereLight,
    InstancedMesh,
    LineBasicMaterial,
    LineSegments,
    type Material,
    Mesh,
    MeshStandardMaterial,
    NeutralToneMapping,
    Object3D,
    PCFShadowMap,
    PerspectiveCamera,
    Plane,
    Raycaster,
    RingGeometry,
    Scene,
    Shape,
    ShapeGeometry,
    ShaderMaterial,
    Sprite,
    SpriteMaterial,
    SRGBColorSpace,
    Vector2,
    Vector3,
    WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

import type { CampusModel, ParsedRoom } from '../../core/campusRooms';
import { BASEMENT_LEVEL, GROUND_LEVEL, UPPER_ROOF_LEVEL } from '../../core/campusPlaces.ts';
import {
    canDecompressGzip,
    fetchExteriorGlb,
    isSoftwareRenderer,
    MODEL_FLOOR_PLATE,
    MODEL_GROUND_Y,
    type ExteriorModelState,
} from './campusModel.ts';
import type { City, Daylight } from './citySurroundings.ts';
import { bracuSurfaceKind, detailModel } from './modelSurfaces.ts';
import { BRACU_GLOWS, EVENING_LIGHT, eveningUniform, glowModel } from './evening.ts';

export type RoomStatus = 'free' | 'busy';

/**
 * What a hovered room shows in its tooltip. The route builds this from the
 * schedule feed (the scene has no access to it), so the "next class" line stays
 * honest and in one place.
 */
export interface RoomTooltip {
    /** Heading, e.g. "09G-31T · Theater". */
    title: string;
    status: RoomStatus | 'unknown';
    /** One-line status detail, e.g. "In class · CSE220 until 12:20 PM". */
    detail: string;
}

export interface CampusSceneColors {
    slab: string;
    slabInactive: string;
    slabSelected: string;
    roomFree: string;
    roomBusy: string;
    roomUnknown: string;
    highlight: string;
}

export interface CampusSceneOptions {
    colors: CampusSceneColors;
    onFloorClick?: (floor: number) => void;
    onRoomClick?: (code: string) => void;
    /** Describe a room for its hover tooltip, or null to suppress it. */
    describeRoom?: (code: string) => RoomTooltip | null;
    /**
     * URL of the gzipped exterior GLB (#750). When set, the scene streams it in
     * after first paint and swaps out the procedural architecture on success;
     * any failure keeps the procedural building.
     */
    exteriorModelUrl?: string;
    /** Exterior model lifecycle, for the route (tests, diagnostics). */
    onModelState?: (state: ExteriorModelState) => void;
}

export interface CampusSceneHandle {
    /** Focus a floor (explode the stack there) or null to show the tower. */
    /**
     * Focus a level (explode the drawn stack there, or cut the model away above
     * it) or null to show the tower. Any level opens, not only those with
     * scheduled rooms: BASEMENT_LEVEL, GROUND_LEVEL, 1–13 and the upper roof.
     */
    setFloor(floor: number | null): void;
    /** Recolor the focused floor's rooms from a code → status map. */
    setRoomStatus(status: ReadonlyMap<string, RoomStatus>): void;
    /** Emphasize one room (deep link / selection), or clear with null. */
    setHighlight(code: string | null): void;
    /** Mirror the "only free rooms" filter: busy rooms dim, free rooms glow. */
    setOnlyFree(onlyFree: boolean): void;
    /** Day, or evening: the sun down, the tower's rooms and the city lit. */
    setEvening(on: boolean): void;
    dispose(): void;
}

// World units are schematic, but the proportions and architectural hierarchy
// follow the public WOHA/BRACU references instead of the former generic tower.
const SLAB_W = 48;
const SLAB_D = 34;
const SLAB_H = 0.42;
const FLOOR_GAP = 3.1;
const EXPLODE_LIFT = 8;
const ROOM_SIZE = 1.45;
const ROOM_H = 1.15;
const ZONE_RING_RADIUS = 12.2;
const PODIUM_FLOORS_MIN = 1;    // render context floors from 1 upward
const PUBLISHED_TOP_FLOOR = 13;
const GROUND_RADIUS = 62;
const SHELL_MARGIN = 1.6;
const EASE_RATE = 7;            // exponential-damping rate for all transitions
const ROOM_POP_SECONDS = 0.35;  // per-room pop-in duration
// Below this, an eased value is visually settled and stops asking for frames.
const SETTLE_EPSILON = 1e-3;
const ROOM_STAGGER_SECONDS = 0.018; // spawn delay between successive rooms
// The sun's shadow map is drawn only when the scene changes (#781), never for
// a camera move, so it can afford the resolution the façade detail deserves.
const SHADOW_MAP_SIZE = 2048;
const MAX_PIXEL_RATIO = 2;      // a settled frame: full sharpness up to 2x
const MOTION_PIXEL_RATIO = 1.5; // while the camera moves, where motion hides it
const HEAT_MAX_MIX = 0.55;      // how far a fully-busy floor tints toward "hot"
const MODEL_FOCUSED_SLAB_OPACITY = 0.45; // the open floor's locator plate, over the model's own floor
const CLIP_CLEARANCE = 0.3;            // the cut runs this far below the next slab's centre
const CLIP_OFF = 1e4;                  // a cut above everything: the whole model shows
const FRAMING_REFERENCE_ASPECT = 1.25; // canvases at least this wide keep the default framing
const FRAMING_MAX_SCALE = 1.85;        // 101 m default distance x 1.85 stays under maxDistance 190

function easeOutCubic(x: number): number {
    return 1 - Math.pow(1 - x, 3);
}

/**
 * Blend a floor's base slab color toward a "hot" color by its busy fraction —
 * the per-floor occupancy heat tint (#385 liveness). Pure and exported so the
 * ramp can be unit-tested without WebGL. `fraction` is clamped to [0, 1] and
 * never mixes past HEAT_MAX_MIX, so even a packed floor stays legibly green.
 */
export function floorHeatColor(baseHex: string, hotHex: string, fraction: number): string {
    const mix = Math.max(0, Math.min(1, fraction)) * HEAT_MAX_MIX;
    return `#${new Color(baseHex).lerp(new Color(hotHex), mix).getHexString()}`;
}

/**
 * How much farther than the desktop framing the camera should sit for a given
 * canvas aspect (width / height). The default framing was tuned on a wide
 * canvas; a portrait phone canvas has far less horizontal field of view and
 * clips the building, so the camera backs off — capped so it stays inside the
 * orbit controls' max distance. Pure and exported for unit tests.
 */
export function framingDistanceScale(aspect: number): number {
    if (!Number.isFinite(aspect) || aspect <= 0) return 1;
    return Math.min(Math.max(FRAMING_REFERENCE_ASPECT / aspect, 1), FRAMING_MAX_SCALE);
}

/**
 * The same white light as MODEL_LIGHTING, rebalanced once the city stands
 * round the model: a weaker fill and a stronger sun, so shadows read. The
 * colours stay white; only the contrast changes. Exported for unit tests.
 */
export const CITY_LIGHTING = {
    ambient: 0.4,
    hemisphere: 0.75,
    sun: 2.9,
} as const;

/**
 * Lighting for the real BRACU model (#755): neutral white light, independent
 * of the clock, so the model shows the colours its author set in Blender. The
 * time-of-day mood below tinted its light beige-grey materials orange-tan at
 * golden hour and dim blue at night. Exported for unit tests.
 */
export const MODEL_LIGHTING = {
    ambient: 0.9,
    sky: '#ffffff',
    ground: '#c9ccc6',
    hemisphere: 1.1,
    sunColor: '#ffffff',
    sun: 1.9,
    exposure: 1.0,
} as const;

/**
 * Where the model is cut away to open a level: everything above this height
 * (scene y) is hidden, so the level's own floor, walls and furniture-free rooms
 * show with the levels below intact — the way a section drawing shows a floor.
 * `null` means no cut (the upper roof: there is nothing above it).
 *
 * Floor f's slab is centred at (f - 1) * FLOOR_GAP, so the cut sits just under
 * the slab of the floor above it. The ground floor's ceiling is floor 1's slab;
 * the basements' is the ground itself, at MODEL_GROUND_Y. Pure and exported so
 * the levels can be unit-tested without WebGL.
 */
export function floorClipHeight(level: number): number | null {
    if (level === BASEMENT_LEVEL) return MODEL_GROUND_Y - CLIP_CLEARANCE;
    if (level === GROUND_LEVEL) return -CLIP_CLEARANCE;
    // The upper roof has nothing above it. Any other level — including a floor
    // the feed knows beyond the published thirteen — is cut over itself.
    if (level === UPPER_ROOF_LEVEL) return null;
    return level * FLOOR_GAP - CLIP_CLEARANCE;
}

/**
 * The level a point at scene height `y` belongs to — what a click on the
 * model opens. Inverse of the slab layout: floor f spans from just under its
 * own slab to just under the next. Below floor 1 is the ground floor, below the
 * ground the basements (one level in the directory), and above floor 13 the
 * upper roof. Pure and exported for unit tests.
 */
export function levelAtHeight(y: number): number {
    if (y < MODEL_GROUND_Y - CLIP_CLEARANCE) return BASEMENT_LEVEL;
    if (y < -CLIP_CLEARANCE) return GROUND_LEVEL;
    const floor = Math.floor((y + CLIP_CLEARANCE) / FLOOR_GAP) + 1;
    return floor > PUBLISHED_TOP_FLOOR ? UPPER_ROOF_LEVEL : floor;
}

/**
 * Sky/sun mood for the viewer's local hour — day, golden hour, night. Pure
 * and exported so the palette can be unit-tested without WebGL.
 */
export interface SkyMood {
    /** Hemisphere sky color (also tints the glass envelope). */
    sky: string;
    /** Hemisphere ground bounce color. */
    horizon: string;
    sunColor: string;
    sunIntensity: number;
}

export function skyMoodForHour(hour: number): SkyMood {
    if (hour >= 20 || hour < 5) {
        return { sky: '#42507a', horizon: '#232a3d', sunColor: '#b9ccff', sunIntensity: 0.55 };
    }
    if (hour < 8 || hour >= 17) {
        return { sky: '#ffd9a0', horizon: '#efe6da', sunColor: '#ffc37a', sunIntensity: 1.05 };
    }
    return { sky: '#cfe8ff', horizon: '#edf4ee', sunColor: '#fff6e2', sunIntensity: 1.3 };
}

interface FloorEntry {
    floor: number;
    interactive: boolean;
    baseY: number;
    mesh: Mesh<BoxGeometry, MeshStandardMaterial>;
    // Edge label sprite ("7", "9", …) parented to the slab so it lifts with it.
    label: Sprite;
    labelMaterial: SpriteMaterial;
    labelTexture: CanvasTexture;
    // Animation targets — the render loop eases position/opacity/color here.
    targetY: number;
    targetOpacity: number;
    targetLabelOpacity: number;
    targetColor: Color;
}

interface RoomEntry {
    room: ParsedRoom;
    mesh: Mesh<BoxGeometry, MeshStandardMaterial>;
    // Pop-in animation state (ms clock of the render loop) and pulse phase.
    spawnAt: number;
    stagger: number;
    phase: number;
    pulsing: boolean;
}

/** Draw "N" onto a small canvas texture for a floor's edge label sprite. */
function makeFloorLabelTexture(floor: number, interactive: boolean): CanvasTexture {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
        const r = size * 0.36;
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, r, 0, Math.PI * 2);
        ctx.fillStyle = interactive ? 'rgba(18,40,26,0.82)' : 'rgba(60,66,62,0.55)';
        ctx.fill();
        ctx.lineWidth = size * 0.045;
        ctx.strokeStyle = interactive ? 'rgba(94,203,139,0.9)' : 'rgba(210,216,210,0.5)';
        ctx.stroke();
        ctx.fillStyle = '#f2f7f3';
        ctx.font = `700 ${size * 0.44}px "DM Sans", system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(floor), size / 2, size / 2 + size * 0.03);
    }
    const texture = new CanvasTexture(canvas);
    texture.anisotropy = 4;
    return texture;
}

const FRESNEL_VERTEX = /* glsl */ `
    varying vec3 vNormalView;
    varying vec3 vViewDir;
    void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDir = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
    }
`;

const FRESNEL_FRAGMENT = /* glsl */ `
    uniform vec3 uColor;
    uniform float uPower;
    uniform float uOpacity;
    varying vec3 vNormalView;
    varying vec3 vViewDir;
    void main() {
        float rim = pow(1.0 - abs(dot(normalize(vNormalView), normalize(vViewDir))), uPower);
        gl_FragColor = vec4(uColor, rim * uOpacity);
    }
`;

/**
 * Create the scene inside `container`. Returns null when WebGL is
 * unavailable — the route then keeps only the DOM list view.
 */
export function createCampusScene(
    container: HTMLElement,
    model: CampusModel,
    options: CampusSceneOptions,
): CampusSceneHandle | null {
    let renderer: WebGLRenderer;
    try {
        renderer = new WebGLRenderer({ antialias: true, alpha: true });
    } catch {
        return null;
    }

    const colors = options.colors;
    const heatHot = new Color(colors.roomBusy);
    const scene = new Scene();

    // One flag drives every animation decision: under prefers-reduced-motion
    // all transitions snap, rooms appear at full size, and nothing pulses.
    const reducedMotion =
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const topDataFloor = model.floors[model.floors.length - 1];
    const maxDataFloor = topDataFloor ? topDataFloor.floor : PODIUM_FLOORS_MIN;
    const maxFloor = Math.max(PUBLISHED_TOP_FLOOR, maxDataFloor);
    const dataFloors = new Map(model.floors.map((f) => [f.floor, f]));
    const towerHeight = (maxFloor - PODIUM_FLOORS_MIN) * FLOOR_GAP;

    // --- Lights ------------------------------------------------------------
    // Low ambient so the sun + hemisphere carry the modeling; the mood tracks
    // the viewer's clock, so the building looks different at night than noon.
    const mood = skyMoodForHour(new Date().getHours());
    const ambient = new AmbientLight(0xffffff, 0.35);
    scene.add(ambient);
    const hemi = new HemisphereLight(new Color(mood.sky), new Color(mood.horizon), 0.7);
    scene.add(hemi);
    const sun = new DirectionalLight(new Color(mood.sunColor), mood.sunIntensity);
    sun.position.set(40, 70, 25);
    sun.castShadow = true;
    sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    sun.shadow.camera.left = -48;
    sun.shadow.camera.right = 48;
    sun.shadow.camera.top = 64;
    sun.shadow.camera.bottom = -48;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 220;
    sun.shadow.bias = -0.0005;
    scene.add(sun);

    // --- Ground plaza --------------------------------------------------------
    const groundGeometry = new CircleGeometry(GROUND_RADIUS, 56).rotateX(-Math.PI / 2);
    const groundMaterial = new MeshStandardMaterial({
        color: new Color('#f2f7f3'),
        roughness: 1,
        metalness: 0,
        transparent: true,
        opacity: 0.55,
    });
    const ground = new Mesh(groundGeometry, groundMaterial);
    ground.position.y = -SLAB_H * 1.6;
    ground.receiveShadow = true;
    scene.add(ground);

    // --- Reference-aligned campus architecture -----------------------------
    // This visual layer never owns room data or click state. It gives the live
    // feed-driven locator the real campus hierarchy while remaining visually
    // subordinate whenever a floor is opened.
    const architecture = new Group();
    scene.add(architecture);
    const architectureMaterials: Array<{
        material: MeshStandardMaterial;
        baseOpacity: number;
    }> = [];
    let architectureTargetFactor = 1;

    function archMaterial(
        color: string,
        roughness: number,
        metalness = 0,
        opacity = 1,
        emissive?: string,
    ): MeshStandardMaterial {
        const material = new MeshStandardMaterial({
            color: new Color(color),
            roughness,
            metalness,
            transparent: true,
            opacity,
            // Every architecture material participates in the focus fade. A
            // transparent material must not keep writing an invisible wall to
            // the depth buffer while the live room layer is open.
            depthWrite: false,
            emissive: new Color(emissive ?? '#000000'),
            emissiveIntensity: emissive ? 0.12 : 0,
        });
        architectureMaterials.push({ material, baseOpacity: opacity });
        return material;
    }

    const arch = {
        concrete: archMaterial('#d8d6ca', 0.76),
        concreteLight: archMaterial('#ece9df', 0.68),
        frame: archMaterial('#46534f', 0.52, 0.4),
        glass: archMaterial('#557f82', 0.2, 0.12, 0.45),
        glassDark: archMaterial('#294f53', 0.22, 0.22, 0.82),
        screen: archMaterial('#3e7468', 0.46, 0.38),
        screenDark: archMaterial('#254f49', 0.42, 0.42),
        bronze: archMaterial('#aa9b78', 0.58, 0.2),
        rail: archMaterial('#68756f', 0.38, 0.55),
        green: archMaterial('#477b50', 0.94),
        greenLight: archMaterial('#78a258', 0.96),
        earth: archMaterial('#80694f', 1),
        water: archMaterial('#3d8589', 0.18, 0.05, 0.82),
        paver: archMaterial('#a7a39a', 0.9),
        road: archMaterial('#4b5351', 0.98),
        track: archMaterial('#9b6249', 0.88),
        field: archMaterial('#426c59', 0.9),
        solar: archMaterial('#183c4e', 0.25, 0.72),
        light: archMaterial('#ddd39f', 0.42, 0, 1, '#f3be63'),
    };

    function addBox(
        size: [number, number, number],
        position: [number, number, number],
        material: MeshStandardMaterial,
        parent: Group = architecture,
        cast = true,
        receive = true,
    ): Mesh<BoxGeometry, MeshStandardMaterial> {
        const mesh = new Mesh(new BoxGeometry(...size), material);
        mesh.position.set(...position);
        mesh.castShadow = cast;
        mesh.receiveShadow = receive;
        parent.add(mesh);
        return mesh;
    }

    type BoxInstance = {
        size: [number, number, number];
        position: [number, number, number];
        rotation?: [number, number, number];
    };

    const instanceTransform = new Object3D();

    function addInstancedBoxes(
        instances: BoxInstance[],
        material: MeshStandardMaterial,
        cast = true,
        receive = true,
    ): InstancedMesh<BoxGeometry, MeshStandardMaterial> | null {
        if (instances.length === 0) return null;
        const mesh = new InstancedMesh(new BoxGeometry(1, 1, 1), material, instances.length);
        for (const [index, instance] of instances.entries()) {
            instanceTransform.position.set(...instance.position);
            instanceTransform.rotation.set(...(instance.rotation ?? [0, 0, 0]));
            instanceTransform.scale.set(...instance.size);
            instanceTransform.updateMatrix();
            mesh.setMatrixAt(index, instanceTransform.matrix);
        }
        mesh.instanceMatrix.needsUpdate = true;
        mesh.computeBoundingSphere();
        mesh.castShadow = cast;
        mesh.receiveShadow = receive;
        architecture.add(mesh);
        return mesh;
    }

    // Road edge, lake and cleansing-biotope cells around the raised park.
    addBox([128, 0.24, 15], [0, -0.55, 43], arch.road, architecture, false, true);
    const roadMarkings: BoxInstance[] = [];
    for (let x = -56; x <= 56; x += 13) {
        roadMarkings.push({ size: [6, 0.025, 0.18], position: [x, -0.4, 43] });
    }
    addInstancedBoxes(roadMarkings, arch.concreteLight, false, false);
    const lakeShape = new Shape();
    lakeShape.moveTo(-37, 27);
    lakeShape.bezierCurveTo(-49, 14, -48, -23, -30, -30);
    lakeShape.bezierCurveTo(-10, -37, 25, -34, 39, -23);
    lakeShape.bezierCurveTo(49, -7, 47, 17, 35, 29);
    lakeShape.bezierCurveTo(14, 36, -20, 36, -37, 27);
    const lake = new Mesh(new ShapeGeometry(lakeShape, 16), arch.water);
    lake.rotation.x = -Math.PI / 2;
    lake.position.y = -0.4;
    lake.receiveShadow = true;
    architecture.add(lake);
    for (let i = 0; i < 5; i += 1) {
        addBox(
            [5.2, 0.12, 7.6],
            [-29 + i * 7.2, -0.2, -30 + (i % 2) * 0.8],
            arch.water,
            architecture,
            false,
            true,
        );
        for (let reed = 0; reed < 3; reed += 1) {
            const stalk = new Mesh(
                new CylinderGeometry(0.08, 0.11, 0.85 + reed * 0.14, 5),
                arch.greenLight,
            );
            stalk.position.set(-30.4 + i * 7.2 + reed * 1.35, 0.18, -30.6);
            architecture.add(stalk);
        }
    }

    // Park island, public maidan and the shaded entrance stair.
    addBox([54, 0.62, 38], [0, -0.08, 0], arch.concrete, architecture, false, true);
    addBox([49, 0.25, 33], [0, 0.37, -0.5], arch.green, architecture, false, true);
    addBox([24, 0.12, 16], [0, 0.57, -4], arch.field, architecture, false, true);
    addBox([15, 0.12, 29], [0, 0.58, 5], arch.paver, architecture, false, true);
    addInstancedBoxes(
        Array.from({ length: 5 }, (_, step) => ({
            size: [19 - step * 1.35, 0.26, 1.7],
            position: [0, 0.75 + step * 0.24, 18 - step * 1.65],
        })),
        arch.concreteLight,
    );

    // G–6 civic stack: thin perimeter bars keep the multi-storey void porous.
    const lowerTop = 6 * FLOOR_GAP;
    const lowerSlabs: BoxInstance[] = [];
    const lowerGlass: BoxInstance[] = [];
    const lowerEarth: BoxInstance[] = [];
    const lowerGreenLight: BoxInstance[] = [];
    const lowerGreen: BoxInstance[] = [];
    for (let floor = 1; floor <= 6; floor += 1) {
        const y = (floor - 1) * FLOOR_GAP + 0.9;
        for (const z of [-13.1, 13.1]) {
            lowerSlabs.push({ size: [48, 0.25, 6.4], position: [0, y, z] });
            lowerGlass.push({
                size: [43.5, 2.35, 0.34],
                position: [0, y + 1.35, z + Math.sign(z) * 3.05],
            });
        }
        for (const x of [-20.8, 20.8]) {
            lowerSlabs.push({ size: [6.5, 0.25, 20], position: [x, y, 0] });
            lowerGlass.push({
                size: [0.34, 2.35, 17],
                position: [x + Math.sign(x) * 3.05, y + 1.35, 0],
            });
        }
        if (floor === 3 || floor === 5) {
            for (const x of [-16, -9, 9, 16]) {
                lowerEarth.push({ size: [5.2, 0.5, 1], position: [x, y + 0.47, 9.5] });
                (floor === 3 ? lowerGreenLight : lowerGreen).push({
                    size: [4.7, 0.42, 0.8],
                    position: [x, y + 0.87, 9.5],
                });
            }
        }
    }
    addInstancedBoxes(lowerSlabs, arch.concreteLight);
    addInstancedBoxes(lowerGlass, arch.glass, false, true);
    addInstancedBoxes(lowerEarth, arch.earth, false, true);
    addInstancedBoxes(lowerGreenLight, arch.greenLight, false, true);
    addInstancedBoxes(lowerGreen, arch.green, false, true);
    const lowerColumns: BoxInstance[] = [];
    for (let x = -21; x <= 21; x += 7) {
        for (const z of [-13, 13]) {
            lowerColumns.push({
                size: [0.58, lowerTop + 1.5, 0.58],
                position: [x, lowerTop / 2 + 0.8, z],
            });
        }
    }
    for (let z = -7; z <= 7; z += 7) {
        for (const x of [-21, 21]) {
            lowerColumns.push({
                size: [0.58, lowerTop + 1.5, 0.58],
                position: [x, lowerTop / 2 + 0.8, z],
            });
        }
    }
    addInstancedBoxes(lowerColumns, arch.frame);
    addBox([50, 0.72, 35], [0, lowerTop + 0.38, 0], arch.frame);

    // Floors 7–12: the elevated academic ring around the ventilated atrium.
    const academicSlabs: BoxInstance[] = [];
    const academicGlass: BoxInstance[] = [];
    const academicEarth: BoxInstance[] = [];
    const academicGreenLight: BoxInstance[] = [];
    const academicGreen: BoxInstance[] = [];
    for (let floor = 7; floor <= 12; floor += 1) {
        const y = (floor - 1) * FLOOR_GAP + 0.9;
        for (const z of [-12.4, 12.4]) {
            academicSlabs.push({ size: [50, 0.28, 8.4], position: [0, y, z] });
            academicGlass.push({ size: [47, 2.36, 6.6], position: [0, y + 1.38, z] });
        }
        for (const x of [-20.8, 20.8]) {
            academicSlabs.push({ size: [8.4, 0.28, 16.4], position: [x, y, 0] });
            academicGlass.push({ size: [6.6, 2.36, 14.5], position: [x, y + 1.38, 0] });
        }
        if (floor === 8 || floor === 11) {
            for (const x of [-17, -10, -3, 4, 11, 18]) {
                academicEarth.push({
                    size: [4.7, 0.55, 1.05],
                    position: [x, y + 0.5, 7.75],
                });
                (floor === 8 ? academicGreenLight : academicGreen).push({
                    size: [4.2, 0.46, 0.8],
                    position: [x, y + 0.93, 7.75],
                });
            }
        }
    }
    addInstancedBoxes(academicSlabs, arch.concreteLight);
    addInstancedBoxes(academicGlass, arch.glass, false, true);
    addInstancedBoxes(academicEarth, arch.earth, false, true);
    addInstancedBoxes(academicGreenLight, arch.greenLight, false, true);
    addInstancedBoxes(academicGreen, arch.green, false, true);

    // Deep green-bronze solar-control skin seen in the official elevations.
    const academiaBottom = 6 * FLOOR_GAP + 1;
    const academiaTop = 12 * FLOOR_GAP + 2.7;
    const academiaHeight = academiaTop - academiaBottom;
    const academiaMid = academiaBottom + academiaHeight / 2;
    const screenFins: BoxInstance[] = [];
    const bronzeFins: BoxInstance[] = [];
    const sideFins: BoxInstance[] = [];
    for (let x = -23.6; x <= 23.6; x += 2.1) {
        for (const z of [-16.95, 16.95]) {
            (Math.abs(x) < 3 ? bronzeFins : screenFins).push({
                size: [0.24, academiaHeight, 0.9],
                position: [x, academiaMid, z],
                rotation: [0, x % 4.2 === 0 ? 0.14 : -0.07, 0],
            });
        }
    }
    for (let z = -7.5; z <= 7.5; z += 2.1) {
        for (const x of [-25.05, 25.05]) {
            sideFins.push({
                size: [0.9, academiaHeight, 0.24],
                position: [x, academiaMid, z],
                rotation: [0, z % 4.2 === 0 ? -0.12 : 0.07, 0],
            });
        }
    }
    addInstancedBoxes(screenFins, arch.screen, true, false);
    addInstancedBoxes(bronzeFins, arch.bronze, true, false);
    addInstancedBoxes(sideFins, arch.screenDark, true, false);

    // Central bridges, visible lift cores and paired escalators. These elements
    // are deliberately unlabelled: exact positions await approved plan files.
    const bridgeDecks: BoxInstance[] = [];
    const bridgeRails: BoxInstance[] = [];
    for (const [index, floor] of [3, 5, 8, 10, 12].entries()) {
        const y = (floor - 1) * FLOOR_GAP + 1;
        const alongX = index % 2 === 0;
        bridgeDecks.push({
            size: alongX ? [15, 0.35, 2.5] : [2.5, 0.35, 17],
            position: [0, y, 0],
        });
        for (const side of [-1, 1]) {
            bridgeRails.push({
                size: alongX ? [15, 0.1, 0.1] : [0.1, 0.1, 17],
                position: alongX ? [0, y + 1, side * 1.15] : [side * 1.15, y + 1, 0],
            });
        }
    }
    addInstancedBoxes(bridgeDecks, arch.concreteLight);
    addInstancedBoxes(bridgeRails, arch.rail, false, false);
    const liftCores: BoxInstance[] = [];
    const liftGlass: BoxInstance[] = [];
    const liftLights: BoxInstance[] = [];
    for (const x of [-13.5, 13.5]) {
        liftCores.push({
            size: [5.4, towerHeight + 1.8, 5.4],
            position: [x, towerHeight / 2 + 0.7, 0],
        });
        liftGlass.push({
            size: [3.9, towerHeight - 0.5, 5.55],
            position: [x, towerHeight / 2 + 0.9, 0.05],
        });
        for (let floor = 2; floor <= 12; floor += 1) {
            liftLights.push({
                size: [2.7, 0.1, 0.1],
                position: [x, (floor - 1) * FLOOR_GAP + 2.05, 2.82],
            });
        }
    }
    addInstancedBoxes(liftCores, arch.concrete);
    addInstancedBoxes(liftGlass, arch.glassDark, false, true);
    addInstancedBoxes(liftLights, arch.light, false, false);
    function addEscalator(x: number, y: number, direction: 1 | -1): void {
        const rise = FLOOR_GAP;
        const run = 6.1;
        const length = Math.hypot(rise, run);
        const escalator = new Group();
        const ramp = addBox([1.55, 0.28, length], [0, 0, 0], arch.frame, escalator);
        ramp.rotation.x = direction * Math.atan2(rise, run);
        for (const side of [-0.8, 0.8]) {
            const rail = addBox(
                [0.09, 0.42, length],
                [side, 0.28, 0],
                arch.rail,
                escalator,
                false,
                false,
            );
            rail.rotation.x = direction * Math.atan2(rise, run);
        }
        escalator.position.set(x, y + rise / 2, direction * -1.1);
        architecture.add(escalator);
    }
    for (const floor of [1, 3, 5, 7, 9, 11]) {
        const y = (floor - 1) * FLOOR_GAP + 1.1;
        addEscalator(-1.55, y, 1);
        addEscalator(1.55, y + FLOOR_GAP, -1);
    }

    // 13th-floor university green and upper photovoltaic roof.
    const roofY = (PUBLISHED_TOP_FLOOR - 1) * FLOOR_GAP + 1;
    addBox([50, 0.72, 35], [0, roofY, 0], arch.concreteLight);
    addBox([45.5, 0.2, 30.5], [0, roofY + 0.5, 0], arch.green, architecture, false, true);
    addBox([27, 0.12, 16], [-4, roofY + 0.67, -1], arch.field, architecture, false, true);
    addBox(
        [14.8, 0.3, 7.4],
        [16, roofY + 0.73, 5.5],
        arch.concreteLight,
        architecture,
        false,
        true,
    );
    addBox([13.6, 0.18, 6.2], [16, roofY + 0.94, 5.5], arch.water, architecture, false, true);
    const poolLaneMarkers: BoxInstance[] = [];
    for (let lane = -4.5; lane <= 4.5; lane += 3) {
        poolLaneMarkers.push({
            size: [0.04, 0.02, 5.7],
            position: [16 + lane, roofY + 1.05, 5.5],
        });
    }
    addInstancedBoxes(poolLaneMarkers, arch.concreteLight, false, false);
    addBox([10.5, 3, 6.5], [-17, roofY + 2.1, -8], arch.glassDark);
    addBox([11.3, 0.28, 7.2], [-17, roofY + 3.72, -8], arch.concreteLight);
    const yogaPosts: BoxInstance[] = [];
    for (const x of [-19.5, -15.8, -12.1]) {
        for (const z of [7.4, 11.5]) {
            yogaPosts.push({ size: [0.18, 2.5, 0.18], position: [x, roofY + 1.9, z] });
        }
    }
    addInstancedBoxes(yogaPosts, arch.frame);
    addBox([10, 0.25, 6.6], [-15.8, roofY + 3.2, 9.5], arch.bronze);
    const joggingTrack = new Mesh(new RingGeometry(18, 19, 72), arch.track);
    joggingTrack.scale.y = 0.67;
    joggingTrack.rotation.x = -Math.PI / 2;
    joggingTrack.position.y = roofY + 0.87;
    architecture.add(joggingTrack);

    const canopyY = roofY + 6;
    const canopyPosts: BoxInstance[] = [];
    for (const x of [-20, -10, 0, 10, 20]) {
        for (const z of [-14.5, 14.5]) {
            canopyPosts.push({ size: [0.28, 5.3, 0.28], position: [x, roofY + 3.2, z] });
        }
    }
    addInstancedBoxes(canopyPosts, arch.frame);
    const solarPanels: BoxInstance[] = [];
    for (let row = 0; row < 6; row += 1) {
        for (let col = 0; col < 10; col += 1) {
            solarPanels.push({
                size: [4.5, 0.14, 4.45],
                position: [-21.3 + col * 4.72, canopyY, -11.8 + row * 4.72],
                rotation: [-0.065, 0, 0],
            });
        }
    }
    addInstancedBoxes(solarPanels, arch.solar, false, false);

    // --- Floor slabs ---------------------------------------------------------
    const slabGeometry = new RoundedBoxGeometry(SLAB_W, SLAB_H, SLAB_D, 2, 0.28);
    const floorGroup = new Group();
    scene.add(floorGroup);

    // Per-floor busy fraction, filled by setRoomStatus and drives the heat tint.
    let floorBusyFraction = new Map<number, number>();

    const floors: FloorEntry[] = [];
    for (let floor = PODIUM_FLOORS_MIN; floor <= maxFloor; floor++) {
        const interactive = dataFloors.has(floor);
        const material = new MeshStandardMaterial({
            color: new Color(interactive ? colors.slab : colors.slabInactive),
            roughness: 0.8,
            metalness: 0.05,
            transparent: true,
        });
        const mesh = new Mesh(slabGeometry, material);
        const baseY = (floor - PODIUM_FLOORS_MIN) * FLOOR_GAP;
        mesh.position.set(0, baseY, 0);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData['floor'] = floor;
        mesh.userData['interactive'] = interactive;
        floorGroup.add(mesh);

        // Number label billboarded at the slab's front-right edge — always
        // camera-facing so it stays readable as the view orbits.
        const labelTexture = makeFloorLabelTexture(floor, interactive);
        const labelMaterial = new SpriteMaterial({
            map: labelTexture,
            transparent: true,
            depthWrite: false,
        });
        const label = new Sprite(labelMaterial);
        label.scale.set(3, 3, 1);
        label.position.set(SLAB_W / 2 + 1.4, 0.2, SLAB_D / 2 + 1.4);
        mesh.add(label);

        floors.push({
            floor,
            interactive,
            baseY,
            mesh,
            label,
            labelMaterial,
            labelTexture,
            targetY: baseY,
            targetOpacity: 0.1,
            targetLabelOpacity: interactive ? 0.86 : 0.3,
            targetColor: material.color.clone(),
        });
    }

    // --- Glass envelope ------------------------------------------------------
    // A translucent skin + a fresnel edge glow + crisp architectural edge lines
    // make the slab stack read as one building. All three fade almost out when
    // a floor is focused so the exploded view stays legible. Kept out of
    // floorGroup/roomGroup so the click raycaster never sees them.
    const shellGeometry = new BoxGeometry(
        SLAB_W + SHELL_MARGIN,
        towerHeight + FLOOR_GAP * 2,
        SLAB_D + SHELL_MARGIN,
    );
    const shellMaterial = new MeshStandardMaterial({
        color: new Color(mood.sky),
        transparent: true,
        opacity: 0.1,
        roughness: 0.15,
        metalness: 0.25,
        depthWrite: false,
    });
    const shell = new Mesh(shellGeometry, shellMaterial);
    shell.position.y = towerHeight / 2;
    shell.renderOrder = 2;
    scene.add(shell);

    // Fresnel rim: a back-side additive skin that lights up at grazing angles,
    // giving the glass a lit edge instead of a flat wash. Shares the shell
    // geometry (disposed once, with the shell).
    const fresnelMaterial = new ShaderMaterial({
        uniforms: {
            uColor: { value: new Color(mood.sunColor) },
            uPower: { value: 2.4 },
            uOpacity: { value: 0.5 },
        },
        vertexShader: FRESNEL_VERTEX,
        fragmentShader: FRESNEL_FRAGMENT,
        transparent: true,
        blending: AdditiveBlending,
        side: BackSide,
        depthWrite: false,
    });
    const fresnel = new Mesh(shellGeometry, fresnelMaterial);
    fresnel.position.copy(shell.position);
    fresnel.renderOrder = 2;
    scene.add(fresnel);

    const shellEdgesGeometry = new EdgesGeometry(shellGeometry);
    const shellEdgesMaterial = new LineBasicMaterial({
        color: new Color('#7fa9c9'),
        transparent: true,
        opacity: 0.35,
    });
    const shellEdges = new LineSegments(shellEdgesGeometry, shellEdgesMaterial);
    shellEdges.position.copy(shell.position);
    shellEdges.renderOrder = 3;
    scene.add(shellEdges);

    const SHELL_OPACITY = { tower: 0.025, focused: 0 };
    const SHELL_EDGE_OPACITY = { tower: 0.1, focused: 0 };
    const FRESNEL_OPACITY = { tower: 0.12, focused: 0 };
    let shellTargetOpacity = SHELL_OPACITY.tower;
    let shellEdgesTargetOpacity = SHELL_EDGE_OPACITY.tower;
    let fresnelTargetOpacity = FRESNEL_OPACITY.tower;

    // --- Exterior model (#750) ----------------------------------------------
    // The revision-4 BRACU exterior, streamed in after first paint. Everything
    // above stays on screen until the model has parsed, and for good if it
    // can't load — the scene is complete either way. The model joins the same
    // focus fade as the procedural architecture; it is never in floorGroup or
    // roomGroup, so the click raycaster never sees it.
    const modelGroup = new Group();
    scene.add(modelGroup);
    const modelMaterials: Array<{
        material: Material;
        baseOpacity: number;
        baseTransparent: boolean;
        baseDepthWrite: boolean;
    }> = [];
    let modelSlabGeometry: RoundedBoxGeometry | null = null;
    // The section cut (#nsu parity): one plane shared by every model material.
    // Only its constant ever changes, so moving the cut never recompiles.
    const clipPlane = new Plane(new Vector3(0, -1, 0), CLIP_OFF);
    function clipModel(root: Object3D): void {
        root.traverse((object) => {
            if (!(object instanceof Mesh)) return;
            const list: Material[] = Array.isArray(object.material)
                ? object.material
                : [object.material];
            for (const material of list) {
                material.clippingPlanes = [clipPlane];
                // A cut-away floor must not keep throwing its shadow.
                material.clipShadows = true;
            }
        });
    }
    let modelAdopted = false;
    const modelAbort = new AbortController();
    let disposed = false;

    function disposeObjectTree(root: Object3D): void {
        root.traverse((object) => {
            if (!(object instanceof Mesh)) return;
            object.geometry.dispose();
            const list: Material[] = Array.isArray(object.material)
                ? object.material
                : [object.material];
            for (const material of list) material.dispose();
        });
    }

    function adoptExteriorModel(root: Object3D): void {
        root.traverse((object) => {
            if (!(object instanceof Mesh)) return;
            object.castShadow = true;
            object.receiveShadow = true;
            const list: Material[] = Array.isArray(object.material)
                ? object.material
                : [object.material];
            for (const material of list) {
                if (modelMaterials.some((entry) => entry.material === material)) continue;
                modelMaterials.push({
                    material,
                    baseOpacity: material.opacity,
                    baseTransparent: material.transparent,
                    baseDepthWrite: material.depthWrite,
                });
            }
        });
        modelGroup.add(root);

        // Hand over from the drawn building: its massing and the glass shell
        // would z-fight the real façade.
        architecture.visible = false;
        shell.visible = false;
        fresnel.visible = false;
        shellEdges.visible = false;
        // The model carries its own site; drop the plaza disc beneath it.
        ground.position.y = MODEL_GROUND_Y - 1.2;
        // Neutral light and colour-preserving tone mapping (#755): the model
        // should look like the building in Blender at any hour. ACES shifts
        // and darkens base colours; Khronos PBR Neutral keeps them. Changing
        // toneMapping recompiles affected programs on the next frame.
        renderer.toneMapping = NeutralToneMapping;
        renderer.toneMappingExposure = MODEL_LIGHTING.exposure;
        ambient.intensity = MODEL_LIGHTING.ambient;
        hemi.color.set(MODEL_LIGHTING.sky);
        hemi.groundColor.set(MODEL_LIGHTING.ground);
        hemi.intensity = MODEL_LIGHTING.hemisphere;
        sun.color.set(MODEL_LIGHTING.sunColor);
        sun.intensity = MODEL_LIGHTING.sun;
        relight();
        // Slabs grow to the model's floor plate so the live room layer sits
        // inside the building rather than floating in its atrium.
        modelSlabGeometry = new RoundedBoxGeometry(
            MODEL_FLOOR_PLATE.width,
            SLAB_H,
            MODEL_FLOOR_PLATE.depth,
            2,
            0.28,
        );
        for (const f of floors) {
            f.mesh.geometry = modelSlabGeometry;
            f.label.position.set(
                MODEL_FLOOR_PLATE.width / 2 + 1.4,
                0.2,
                MODEL_FLOOR_PLATE.depth / 2 + 1.4,
            );
        }
        // Spread the room ring (and widen each room) with the plate. Rooms sit
        // at absolute heights, so a plan-only scale leaves them on their slab.
        const planScale = MODEL_FLOOR_PLATE.width / SLAB_W;
        roomGroup.scale.set(planScale, 1, planScale);
        modelAdopted = true;
        applyCut();
        // Re-derive slab targets now that outlines are hidden. Called directly
        // rather than via applyFloorFocus so an open floor's rooms aren't rebuilt.
        for (const f of floors) {
            const isFocused = focusedFloor !== null && f.floor === focusedFloor;
            if (!isFocused) {
                f.targetOpacity = 0;
                f.mesh.material.depthWrite = false;
            } else {
                // A floor opened while the model was still loading took the
                // drawn stack's plate: make it the model's lighter one.
                f.targetOpacity = MODEL_FOCUSED_SLAB_OPACITY;
                f.mesh.castShadow = false;
            }
            // Numbers floating over the cut-away floors would mark nothing.
            if (focusedFloor !== null && f.floor > focusedFloor) f.targetLabelOpacity = 0;
        }
    }

    // See-through twins of the model's opaque materials, kept alive only so
    // the shader programs compiled for them stay cached (disposing a material
    // releases its program). Their geometry is the model's own.
    const modelProbeMaterials: Material[] = [];

    /**
     * Compile every shader the model will need before it is shown (#781). The
     * focus fade flips each opaque material to `transparent`, and `opaque` is
     * part of a three.js program's key — without this, opening the first floor
     * compiled the see-through programs synchronously on the fade's first
     * frame. The adopted model renders under NeutralToneMapping, which is also
     * part of the key, so compilation runs under it; nothing draws in between,
     * since compile() is synchronous and frames only come from the animation
     * loop.
     */
    function precompileModel(root: Object3D): Promise<unknown> {
        const probes = new Group();
        root.updateMatrixWorld(true);
        root.traverse((object) => {
            if (!(object instanceof Mesh)) return;
            const list: Material[] = Array.isArray(object.material)
                ? object.material
                : [object.material];
            if (list.every((material) => material.transparent)) return;
            const twins = list.map((material) => {
                const twin = material.clone();
                twin.transparent = true;
                twin.depthWrite = false;
                modelProbeMaterials.push(twin);
                return twin;
            });
            const probe = object.clone(false) as Mesh;
            probe.material = Array.isArray(object.material) ? twins : twins[0]!;
            probes.add(probe);
        });
        const toneMapping = renderer.toneMapping;
        renderer.toneMapping = NeutralToneMapping;
        const ready = Promise.all([
            renderer.compileAsync(root, camera, scene),
            renderer.compileAsync(probes, camera, scene),
            // The slabs and labels switch tone mapping along with the model.
            renderer.compileAsync(floorGroup, camera, scene),
        ]);
        renderer.toneMapping = toneMapping;
        return ready;
    }

    // --- The city round the campus -------------------------------------------
    // Merul Badda from OpenStreetMap (see citySurroundings.ts), only with the
    // model: the drawn building's clock-driven mood has night in it, and the
    // city is daylight. Its code and data load alongside the model; the sky
    // and haze go up before the model's shaders are compiled, since fog and
    // the sky light are part of every program's key.
    let daylight: Daylight | null = null;
    let city: City | null = null;
    // Evening: the reader's switch, read by every glowing shader in the tower
    // and the city. The day's light is kept while it is on, to go back to.
    const evening = eveningUniform();
    let eveningOn = false;
    let dayRig: { ambient: number; sky: Color; ground: Color; hemisphere: number; sunColor: Color; sun: number } | null = null;
    function applyEvening(): void {
        evening.value = eveningOn ? 1 : 0;
        if (eveningOn) {
            dayRig ??= { ambient: ambient.intensity, sky: hemi.color.clone(), ground: hemi.groundColor.clone(), hemisphere: hemi.intensity, sunColor: sun.color.clone(), sun: sun.intensity };
            ambient.intensity = EVENING_LIGHT.ambient;
            hemi.color.set(EVENING_LIGHT.sky);
            hemi.groundColor.set(EVENING_LIGHT.ground);
            hemi.intensity = EVENING_LIGHT.hemisphere;
            sun.color.set(EVENING_LIGHT.sunColor);
            sun.intensity = EVENING_LIGHT.sun;
        } else if (dayRig) {
            ambient.intensity = dayRig.ambient;
            hemi.color.copy(dayRig.sky);
            hemi.groundColor.copy(dayRig.ground);
            hemi.intensity = dayRig.hemisphere;
            sun.color.copy(dayRig.sunColor);
            sun.intensity = dayRig.sun;
            dayRig = null;
        }
        daylight?.setEvening(eveningOn);
        city?.setEvening(eveningOn);
    }
    /** The day's light was just set anew (the model, then the city, arriving): keep it, and stay in the evening if it is. */
    function relight(): void {
        dayRig = null;
        applyEvening();
    }
    const small = Math.min(window.innerWidth, window.innerHeight) < 600;
    type CityModule = typeof import('./citySurroundings.ts');
    type CityData = typeof import('../../core/surroundingsBracu.generated.ts');
    let cityParts: Promise<[CityModule, CityData] | null> = Promise.resolve(null);

    /** A dry-season morning sun, low in the south-east (the model's +x is north, +z east). */
    const SUN_SOUTH_EAST = new Vector3(-0.5, 0.66, 0.56).normalize();

    function addSky(module: CityModule): void {
        if (disposed || daylight) return;
        daylight = module.addDaylight(scene, renderer, {
            sunDirection: SUN_SOUTH_EAST,
            hazeFrom: 260,
            hazeTo: 1700,
            skyScale: 5000,
        });
        daylight.setEvening(eveningOn);
    }

    async function addCity(module: CityModule, data: CityData): Promise<void> {
        const plot = data.BRACU_SURROUNDINGS.plot ?? [];
        const xs = plot.map((p) => p[0]);
        const ys = plot.map((p) => p[1]);
        const built = await module.buildCity({
            evening,
            data: data.BRACU_SURROUNDINGS,
            // The whole plot is the campus's; only the model's own site, which
            // the section cut can open, is cut out of the city's ground.
            site: { x1: Math.min(...xs) - 2, x2: Math.max(...xs) + 2, y1: Math.min(...ys) - 2, y2: Math.max(...ys) + 2 },
            cut: { x1: -45, x2: 45, y1: -35, y2: 38 },
            extent: 560,
            mappedRadius: 520,
            farOuter: 1500,
            groundY: MODEL_GROUND_Y - 0.12,
            light: small,
            // People about the plot's paving, clear of the model's own site (#1016).
            plazas: [{ area: plot, avoid: [], keepOut: { x1: -45, x2: 45, y1: -35, y2: 38 }, count: 120, y: MODEL_GROUND_Y - 0.1 }],
        });
        if (disposed) {
            built.dispose();
            return;
        }
        city = built;
        scene.add(city.group);
        // The sun moves to where Dhaka's is, and its shadows reach over the
        // plot and the blocks round it at much the same sharpness as before.
        sun.position.copy(SUN_SOUTH_EAST).multiplyScalar(320);
        const size = small ? SHADOW_MAP_SIZE : SHADOW_MAP_SIZE * 2;
        sun.shadow.mapSize.set(size, size);
        sun.shadow.map?.dispose();
        sun.shadow.map = null;
        const sc = sun.shadow.camera;
        sc.left = -115;
        sc.right = 115;
        sc.top = 115;
        sc.bottom = -115;
        sc.near = 120;
        sc.far = 560;
        sc.updateProjectionMatrix();
        sun.shadow.normalBias = 0.2;
        // Still white light, so the model keeps its colours; but less of it
        // from everywhere and more from the sun, so the campus and the city
        // stand in daylight with shadows rather than in a light box.
        ambient.intensity = CITY_LIGHTING.ambient;
        hemi.intensity = CITY_LIGHTING.hemisphere;
        sun.intensity = CITY_LIGHTING.sun;
        relight();
        invalidate();
    }

    function loadExteriorModel(url: string): void {
        const report = (state: ExteriorModelState) => options.onModelState?.(state);
        if (!canDecompressGzip()) {
            report('unavailable');
            return;
        }
        report('loading');
        // The city's code and data, fetched while the model is; a failure
        // leaves the campus as it was. Not on a software renderer, which
        // cannot draw it at a usable rate.
        if (!isSoftwareRenderer(renderer.getContext())) cityParts = Promise.all([import('./citySurroundings.ts'), import('../../core/surroundingsBracu.generated.ts')]).catch(
            (error: unknown) => {
                console.warn('Campus map: surroundings unavailable; keeping the campus alone.', error);
                return null;
            },
        );
        fetchExteriorGlb(url, modelAbort.signal)
            .then((glb) => new GLTFLoader().parseAsync(glb, ''))
            .then((gltf) => {
                // Before precompiling: the clipping plane is part of each
                // material's shader, so it has to be there when they compile.
                clipModel(gltf.scene);
                // Also before: the tower is flat colour, so weather its
                // concrete, lay its podium in brick and pave its forecourt in
                // the shader (#1016).
                detailModel(
                    gltf.scene,
                    // The tower's floor plate (its plaster's extent): the rooms inside it stay clean.
                    { tile: 0.6, groundY: MODEL_GROUND_Y, indoors: { x1: -32, x2: 32, z1: -29.2, z2: 26.7, top: 13 * FLOOR_GAP }, evening },
                    bracuSurfaceKind,
                );
                // Its glazing and the lift's light glow in the evening.
                glowModel(gltf.scene, evening, BRACU_GLOWS);
                return gltf;
            })
            .then((gltf) =>
                disposed
                    ? gltf
                    : cityParts
                          .then((parts) => {
                              if (parts) addSky(parts[0]);
                          })
                          .then(() => precompileModel(gltf.scene))
                          .then(() => gltf),
            )
            .then((gltf) => {
                if (disposed) {
                    disposeObjectTree(gltf.scene);
                    return;
                }
                adoptExteriorModel(gltf.scene);
                invalidate();
                report('loaded');
                void cityParts.then((parts) => (parts ? addCity(parts[0], parts[1]) : undefined)).catch((error: unknown) => {
                    if (disposed) return;
                    console.warn('Campus map: surroundings unavailable; keeping the campus alone.', error);
                });
            })
            .catch((error: unknown) => {
                if (disposed) return;
                console.warn('Campus map: exterior model unavailable; keeping the drawn building.', error);
                report('failed');
            });
    }

    // --- Rooms (built per focused floor) ------------------------------------
    const roomGeometry = new RoundedBoxGeometry(ROOM_SIZE, ROOM_H, ROOM_SIZE, 2, 0.18);
    const roomGroup = new Group();
    scene.add(roomGroup);

    let roomEntries: RoomEntry[] = [];
    let focusedFloor: number | null = null;
    let statusByCode: ReadonlyMap<string, RoomStatus> = new Map();
    let highlightCode: string | null = null;
    let onlyFree = false;

    function roomColor(room: ParsedRoom): string {
        if (room.code === highlightCode) return colors.highlight;
        const status = statusByCode.get(room.code);
        if (status === 'free') return colors.roomFree;
        if (status === 'busy') return colors.roomBusy;
        return colors.roomUnknown;
    }

    function clearRooms(): void {
        for (const entry of roomEntries) {
            roomGroup.remove(entry.mesh);
            entry.mesh.material.dispose();
        }
        roomEntries = [];
    }

    /** Zone clusters ring the slab; rooms grid up in twos inside a cluster. */
    function buildRooms(floor: number): void {
        clearRooms();
        const data = dataFloors.get(floor);
        const slab = floors.find((f) => f.floor === floor);
        if (!data || !slab) return;

        const zoneCount = data.zones.length;
        data.zones.forEach((zone, zoneIndex) => {
            const angle = (zoneIndex / zoneCount) * Math.PI * 2 - Math.PI / 2;
            const cx = Math.cos(angle) * ZONE_RING_RADIUS;
            const cz = Math.sin(angle) * ZONE_RING_RADIUS;
            zone.rooms.forEach((room, roomIndex) => {
                const col = roomIndex % 2;
                const row = Math.floor(roomIndex / 2);
                const color = new Color(roomColor(room));
                const material = new MeshStandardMaterial({
                    color,
                    roughness: 0.55,
                    metalness: 0.05,
                    emissive: color.clone(),
                    emissiveIntensity: 0.12,
                    transparent: true,
                });
                const mesh = new Mesh(roomGeometry, material);
                mesh.position.set(
                    cx + (col - 0.5) * (ROOM_SIZE + 0.5),
                    // Rooms ride the slab's TARGET height so they land where
                    // the eased slab settles instead of its mid-flight position.
                    slab.targetY + SLAB_H / 2 + ROOM_H / 2,
                    cz + (row - (zone.rooms.length / 2 - 0.5) / 2) * (ROOM_SIZE + 0.5),
                );
                mesh.castShadow = true;
                mesh.userData['roomCode'] = room.code;
                if (!reducedMotion) mesh.scale.setScalar(0.001);
                roomGroup.add(mesh);
                roomEntries.push({
                    room,
                    mesh,
                    spawnAt: performance.now(),
                    stagger: Math.min(roomEntries.length * ROOM_STAGGER_SECONDS, 0.5),
                    phase: roomEntries.length * 0.7,
                    pulsing: false,
                });
            });
        });
        refreshRoomColors();
    }

    function refreshRoomColors(): void {
        for (const entry of roomEntries) {
            const color = roomColor(entry.room);
            const highlighted = entry.room.code === highlightCode;
            const status = statusByCode.get(entry.room.code);
            // "Only free" glow filter: busy (or unknown) rooms dim right back so
            // the free ones read at a glance; free rooms glow a touch brighter.
            const dimmed = onlyFree && status !== 'free' && !highlighted;
            entry.mesh.material.color.set(color);
            entry.mesh.material.emissive.set(color);
            entry.mesh.material.opacity = dimmed ? 0.12 : 1;
            entry.mesh.material.emissiveIntensity = dimmed
                ? 0
                : highlighted
                    ? 0.55
                    : onlyFree && status === 'free'
                        ? 0.4
                        : 0.12;
            // "In class" rooms breathe gently (render loop); highlight beats it,
            // and a dimmed room never pulses.
            entry.pulsing = !highlighted && !dimmed && status === 'busy';
        }
    }

    /** Slab color for the current state: selected > inactive > heat-tinted. */
    function slabTargetColor(f: FloorEntry): Color {
        if (focusedFloor !== null && f.floor === focusedFloor) {
            return new Color(colors.slabSelected);
        }
        if (!f.interactive) return new Color(colors.slabInactive);
        const fraction = floorBusyFraction.get(f.floor) ?? 0;
        return new Color(floorHeatColor(colors.slab, `#${heatHot.getHexString()}`, fraction));
    }

    /** Re-target every slab's color (used after a status refresh, no rebuild). */
    function refreshFloorTints(): void {
        for (const f of floors) f.targetColor.copy(slabTargetColor(f));
    }

    /** Scene y of a level's floor; the basements are drawn as one level. */
    function levelBaseY(level: number): number {
        if (level === BASEMENT_LEVEL) return MODEL_GROUND_Y - 2 * FLOOR_GAP;
        if (level === GROUND_LEVEL) return MODEL_GROUND_Y;
        return (level - PODIUM_FLOORS_MIN) * FLOOR_GAP;
    }

    /**
     * Cut the model away above the open level (#nsu parity). The model is
     * never faded any more: a level reads as the building's own floor, with
     * the floors below it intact. Without the model there is nothing to cut,
     * and the drawn stack keeps its exploded view.
     */
    function applyCut(): void {
        const cut = focusedFloor === null || !modelAdopted ? null : floorClipHeight(focusedFloor);
        clipPlane.constant = cut ?? CLIP_OFF;
        // Look at the open level, not the middle of the tower; the render loop
        // eases the camera there along whatever bearing the reader has.
        cameraTargetY =
            focusedFloor === null || !modelAdopted
                ? towerTargetY
                : focusedFloor === BASEMENT_LEVEL
                  ? // Basements 1–3 open together: aim at the middle of the three.
                    MODEL_GROUND_Y - 1.5 * FLOOR_GAP
                  : levelBaseY(focusedFloor) + FLOOR_GAP / 2;
    }

    function applyFloorFocus(): void {
        // The level the drawn stack shows. Without the model, a level with no
        // slab of its own (basements, ground floor, upper roof) cannot be
        // opened in the drawing, so the drawing stays on the tower — the DOM
        // lists that level's places, and the model, if it arrives, cuts to it.
        const shownFloor =
            focusedFloor !== null && !modelAdopted && !floors.some((f) => f.floor === focusedFloor)
                ? null
                : focusedFloor;
        for (const f of floors) {
            const lifted = shownFloor !== null && f.floor > shownFloor;
            f.targetY = f.baseY + (lifted ? EXPLODE_LIFT : 0);
            const isFocused = shownFloor !== null && f.floor === shownFloor;
            f.targetOpacity =
                shownFloor === null
                    ? 0.1
                    : isFocused
                        ? modelAdopted ? MODEL_FOCUSED_SLAB_OPACITY : 0.78
                        : lifted ? 0.04 : 0.07;
            // With the exterior model in, the model's own floors read as the
            // building, and the plate-sized slabs only poke out past its set-back
            // west façade — so every slab but the focused one goes fully clear.
            // It stays in floorGroup (the raycaster ignores visibility, so the
            // building still answers floor clicks) and its label still shows.
            if (modelAdopted && !isFocused) f.targetOpacity = 0;
            // A clear slab must not write depth, or it walls off what's behind it.
            f.mesh.material.depthWrite = f.targetOpacity > 0;
            f.targetLabelOpacity =
                shownFloor === null
                    ? f.interactive ? 0.86 : 0.3
                    : isFocused ? 1 : lifted ? (modelAdopted ? 0 : 0.08) : 0.18;
            // Faded slabs must not throw full-strength shadows (shadow maps
            // ignore opacity), so shadow casting follows the settled state.
            f.mesh.castShadow = f.targetOpacity > 0.5;
            f.targetColor.copy(slabTargetColor(f));
        }
        const focused = shownFloor !== null;
        architectureTargetFactor = focused ? 0.1 : 1;
        applyCut();
        shellTargetOpacity = focused ? SHELL_OPACITY.focused : SHELL_OPACITY.tower;
        shellEdgesTargetOpacity = focused ? SHELL_EDGE_OPACITY.focused : SHELL_EDGE_OPACITY.tower;
        fresnelTargetOpacity = focused ? FRESNEL_OPACITY.focused : FRESNEL_OPACITY.tower;
        if (focusedFloor !== null) buildRooms(focusedFloor);
        else clearRooms();
        hideTooltip();
    }

    // --- Renderer / camera / controls ---------------------------------------
    // Adaptive sharpness (#781): full resolution whenever the view is still,
    // a little less while the camera moves. On a 1x screen both are 1.
    const fullPixelRatio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
    const motionPixelRatio = Math.min(fullPixelRatio, MOTION_PIXEL_RATIO);
    renderer.setPixelRatio(fullPixelRatio);
    renderer.shadowMap.enabled = true;
    // PCF, not PCFSoft: three r185 deprecated PCFSoftShadowMap and swaps it for
    // PCF at the first shadow render. Naming it up front keeps the shaders the
    // model precompiles (#781) keyed like the ones that will draw it.
    renderer.shadowMap.type = PCFShadowMap;
    // The sun and the building never move, so a camera move leaves the shadow
    // map exactly as it was. It is redrawn only when the scene itself changes;
    // before this, every orbit frame drew the whole model twice.
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    renderer.outputColorSpace = SRGBColorSpace;
    // The section cut lives on the model's materials (clipModel).
    renderer.localClippingEnabled = true;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.domElement.setAttribute('aria-hidden', 'true');
    container.appendChild(renderer.domElement);

    // Hover tooltip: a DOM overlay above the canvas (the accessible room list
    // carries the same facts). Positioned inside `container`, which the CSS
    // makes position:relative.
    const tooltip = document.createElement('div');
    tooltip.className = 'campus-tooltip';
    tooltip.setAttribute('data-testid', 'campus-tooltip');
    tooltip.setAttribute('role', 'status');
    tooltip.hidden = true;
    const tooltipTitle = document.createElement('strong');
    tooltipTitle.className = 'campus-tooltip-title';
    const tooltipDetail = document.createElement('span');
    tooltipDetail.className = 'campus-tooltip-detail';
    tooltip.append(tooltipTitle, tooltipDetail);
    container.appendChild(tooltip);

    function hideTooltip(): void {
        if (!tooltip.hidden) {
            tooltip.hidden = true;
            renderer.domElement.style.cursor = '';
        }
    }

    // Far enough for the sky and the city to the horizon; near enough for the
    // closest the controls allow (18 m), and no nearer, for depth precision
    // out at the city's edge.
    const camera = new PerspectiveCamera(45, 1, 0.5, 6000);
    camera.position.set(68, 54, 68);

    const controls = new OrbitControls(camera, renderer.domElement);
    const towerTargetY = towerHeight / 2 + 4;
    let cameraTargetY = towerTargetY;
    controls.target.set(0, towerTargetY, 0);
    controls.enableDamping = !reducedMotion;
    controls.maxPolarAngle = Math.PI * 0.52;
    controls.minDistance = 18;
    controls.maxDistance = 190;
    // No idle auto-orbit (#781): an untouched page stays still and costs
    // nothing. The camera moves only when the viewer moves it.

    // Aspect-aware framing: until the viewer orbits or zooms themselves, keep
    // the camera at the default distance scaled for the canvas shape, along
    // whatever bearing it currently has.
    const defaultCameraDistance = camera.position.distanceTo(controls.target);
    let cameraTouched = false;
    // A drag or wheel gesture is in progress (between 'start' and 'end').
    let gesturing = false;
    controls.addEventListener('start', () => {
        cameraTouched = true;
        gesturing = true;
    });
    controls.addEventListener('end', () => {
        gesturing = false;
    });

    // Render on demand (#769). A settled scene redrawn every frame cost the
    // full building model per frame for nothing — battery on phones, and on a
    // software GPU enough main-thread time to starve the rest of the page. The
    // loop still runs every frame (it is where easing lives), but draws only
    // when something moved or something outside the loop asked for a frame.
    let needsRender = true;
    // Whether that frame must also redraw the shadow map: true for any change
    // to the scene, false when only the camera (or a room's glow) changed.
    let shadowsStale = true;
    const invalidate = (): void => {
        needsRender = true;
        shadowsStale = true;
    };
    // Without damping (reduced motion) OrbitControls moves the camera inside
    // its own pointer handlers, so the loop's controls.update() never sees the
    // change; 'change' catches both paths.
    let cameraChanged = false;
    controls.addEventListener('change', () => {
        cameraChanged = true;
    });

    function resize(): void {
        const width = Math.max(container.clientWidth, 1);
        const height = Math.max(container.clientHeight, 1);
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        if (!cameraTouched) {
            const offset = camera.position.clone().sub(controls.target);
            offset.setLength(defaultCameraDistance * framingDistanceScale(camera.aspect));
            camera.position.copy(controls.target).add(offset);
        }
        // setSize clears the canvas, so a resize always needs a fresh frame.
        invalidate();
    }
    resize();
    const resizeObserver = typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(resize)
        : null;
    resizeObserver?.observe(container);

    let lastTime = performance.now();
    renderer.setAnimationLoop((time: number) => {
        // Frame-rate-independent exponential damping; snaps under reduced motion.
        const dt = Math.min((time - lastTime) / 1000, 0.1);
        lastTime = time;
        const k = reducedMotion ? 1 : 1 - Math.exp(-dt * EASE_RATE);

        // Every eased value goes through step(), which notes whether it still
        // had visible distance to cover; a frame is drawn only if something did.
        let moving = false;
        const step = (current: number, target: number): number => {
            const delta = target - current;
            if (Math.abs(delta) > SETTLE_EPSILON) moving = true;
            return current + delta * k;
        };

        for (const f of floors) {
            f.mesh.position.y = step(f.mesh.position.y, f.targetY);
            f.mesh.material.opacity = step(f.mesh.material.opacity, f.targetOpacity);
            const c = f.mesh.material.color;
            const t = f.targetColor;
            if (Math.abs(c.r - t.r) + Math.abs(c.g - t.g) + Math.abs(c.b - t.b) > SETTLE_EPSILON) {
                moving = true;
            }
            c.lerp(t, k);
            // Labels ride their slab's opacity so they fade with the exploded view.
            f.labelMaterial.opacity = step(f.labelMaterial.opacity, f.targetLabelOpacity);
        }
        for (const entry of architectureMaterials) {
            const targetOpacity = entry.baseOpacity * architectureTargetFactor;
            entry.material.opacity = step(entry.material.opacity, targetOpacity);
        }
        // The exterior model is no longer faded to open a level — it is cut
        // away above it (applyCut) — so its materials hold their own opacity.
        // An opaque one blends only if it ever drops below that: an opaque
        // façade keeps depth-writing (no sorting artefacts across 180k
        // triangles).
        for (const entry of modelMaterials) {
            const { material } = entry;
            // Never faded now (the cut opens a level), so this settles at once;
            // it stays for a material the model itself ships translucent.
            material.opacity = step(material.opacity, entry.baseOpacity);
            const blend = entry.baseTransparent || material.opacity < 0.995;
            if (material.transparent !== blend) {
                material.transparent = blend;
                material.depthWrite = blend ? false : entry.baseDepthWrite;
                material.needsUpdate = true;
            }
        }
        shellMaterial.opacity = step(shellMaterial.opacity, shellTargetOpacity);
        shellEdgesMaterial.opacity = step(shellEdgesMaterial.opacity, shellEdgesTargetOpacity);
        const fresnelOpacity = fresnelMaterial.uniforms['uOpacity'] as { value: number };
        fresnelOpacity.value = step(fresnelOpacity.value, fresnelTargetOpacity);

        // The pulse only changes a glow, never what casts a shadow, so it asks
        // for a frame without asking for a shadow pass.
        let pulsed = false;
        if (!reducedMotion) {
            for (const entry of roomEntries) {
                const age = (time - entry.spawnAt) / 1000 - entry.stagger;
                const scale = easeOutCubic(Math.min(Math.max(age / ROOM_POP_SECONDS, 0), 1));
                entry.mesh.scale.setScalar(Math.max(0.001, scale));
                if (age < ROOM_POP_SECONDS) moving = true;
                if (entry.pulsing) {
                    // The pulse is the one deliberate perpetual animation.
                    pulsed = true;
                    entry.mesh.material.emissiveIntensity =
                        0.1 + 0.08 * (0.5 + 0.5 * Math.sin(time / 420 + entry.phase));
                }
            }
        }

        // A level opened or closed: glide the view up or down to it, keeping
        // the camera's offset (and so the reader's bearing and distance).
        const targetY = step(controls.target.y, cameraTargetY);
        if (targetY !== controls.target.y) {
            camera.position.y += targetY - controls.target.y;
            controls.target.y = targetY;
            cameraChanged = true;
        }

        // update() reports whether the camera moved: a drag, or damping
        // settling after one.
        const cameraMoved = controls.update() || cameraChanged;
        cameraChanged = false;

        // Drop sharpness while the camera moves; restore it — and draw a sharp
        // frame — as soon as it comes to rest.
        const pixelRatio = gesturing || cameraMoved ? motionPixelRatio : fullPixelRatio;
        if (renderer.getPixelRatio() !== pixelRatio) {
            renderer.setPixelRatio(pixelRatio);
            needsRender = true;
        }

        if (!needsRender && !moving && !pulsed && !cameraMoved) return;
        renderer.shadowMap.needsUpdate = shadowsStale || moving;
        needsRender = false;
        shadowsStale = false;
        renderer.render(scene, camera);
    });

    // --- Picking -------------------------------------------------------------
    // Click = pointerdown/up pair that barely moved, so orbit drags don't pick.
    const raycaster = new Raycaster();
    const pointer = new Vector2();
    let downAt: { x: number; y: number } | null = null;

    function roomCodeAt(event: PointerEvent): string | null {
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.set(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1,
        );
        raycaster.setFromCamera(pointer, camera);
        const roomHit = raycaster.intersectObjects(roomGroup.children, false)[0];
        const code = roomHit?.object.userData['roomCode'];
        return typeof code === 'string' ? code : null;
    }

    function pick(event: PointerEvent): void {
        const code = roomCodeAt(event);
        if (code !== null) {
            options.onRoomClick?.(code);
            return;
        }
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.set(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1,
        );
        raycaster.setFromCamera(pointer, camera);
        // With the model in, a click on the building opens the level it lands
        // on — any level, the ground floor, basements and roof included. The
        // raycaster ignores the cut, so a hit above it is not a hit.
        if (modelAdopted) {
            const modelHit = raycaster
                .intersectObjects(modelGroup.children, true)
                .find(
                    (hit) =>
                        hit.point.y <= clipPlane.constant &&
                        // The building, not the park round it: a click on the
                        // lawn is not a click on the ground floor.
                        Math.abs(hit.point.x) <= MODEL_FLOOR_PLATE.width / 2 + 2 &&
                        Math.abs(hit.point.z) <= MODEL_FLOOR_PLATE.depth / 2 + 2,
                );
            if (modelHit) {
                options.onFloorClick?.(levelAtHeight(modelHit.point.y));
                return;
            }
        }
        // Any level opens now, not only those with scheduled rooms — but a
        // slab above the cut is not there to click, even though the raycaster
        // still sees its (invisible) mesh.
        const floorHit = raycaster.intersectObjects(floorGroup.children, false).find((hit) => {
            const level = hit.object.userData['floor'];
            return (
                typeof level === 'number' &&
                (focusedFloor === null || !modelAdopted || level <= focusedFloor)
            );
        });
        const floor = floorHit?.object.userData['floor'];
        if (typeof floor === 'number') options.onFloorClick?.(floor);
    }

    const onPointerDown = (event: PointerEvent) => {
        downAt = { x: event.clientX, y: event.clientY };
    };
    const onPointerUp = (event: PointerEvent) => {
        if (!downAt) return;
        const moved = Math.hypot(event.clientX - downAt.x, event.clientY - downAt.y);
        downAt = null;
        if (moved < 6) pick(event);
    };
    // Hover: only meaningful over a focused floor's rooms. A drag (button held)
    // is an orbit, not a hover, so the tooltip stays hidden then.
    const onPointerMove = (event: PointerEvent) => {
        if (downAt || focusedFloor === null || roomEntries.length === 0) {
            hideTooltip();
            return;
        }
        const code = roomCodeAt(event);
        const info = code !== null ? options.describeRoom?.(code) ?? null : null;
        if (!info) {
            hideTooltip();
            return;
        }
        tooltipTitle.textContent = info.title;
        tooltipDetail.textContent = info.detail;
        tooltip.dataset['status'] = info.status;
        const rect = renderer.domElement.getBoundingClientRect();
        tooltip.style.left = `${event.clientX - rect.left}px`;
        tooltip.style.top = `${event.clientY - rect.top}px`;
        tooltip.hidden = false;
        renderer.domElement.style.cursor = 'pointer';
    };
    const onPointerLeave = () => hideTooltip();
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerleave', onPointerLeave);

    applyFloorFocus();

    // Last, so the procedural scene is fully built (and painting) first.
    if (options.exteriorModelUrl) loadExteriorModel(options.exteriorModelUrl);

    return {
        setFloor(floor) {
            focusedFloor = floor;
            applyFloorFocus();
            invalidate();
        },
        setRoomStatus(status) {
            statusByCode = status;
            // Recompute each floor's busy fraction for the heat tint, then
            // recolor the focused floor's rooms.
            const fractions = new Map<number, number>();
            for (const [floor, data] of dataFloors) {
                let total = 0;
                let busy = 0;
                for (const zone of data.zones) {
                    for (const room of zone.rooms) {
                        const s = statusByCode.get(room.code);
                        if (s === 'free' || s === 'busy') {
                            total += 1;
                            if (s === 'busy') busy += 1;
                        }
                    }
                }
                fractions.set(floor, total > 0 ? busy / total : 0);
            }
            floorBusyFraction = fractions;
            refreshFloorTints();
            refreshRoomColors();
            invalidate();
        },
        setHighlight(code) {
            highlightCode = code ? code.trim().toUpperCase() : null;
            refreshRoomColors();
            invalidate();
        },
        setOnlyFree(next) {
            onlyFree = next;
            refreshRoomColors();
            invalidate();
        },
        setEvening(on) {
            if (on === eveningOn) return;
            eveningOn = on;
            applyEvening();
            invalidate();
        },
        dispose() {
            disposed = true;
            modelAbort.abort();
            city?.dispose();
            daylight?.dispose();
            renderer.setAnimationLoop(null);
            resizeObserver?.disconnect();
            renderer.domElement.removeEventListener('pointerdown', onPointerDown);
            renderer.domElement.removeEventListener('pointerup', onPointerUp);
            renderer.domElement.removeEventListener('pointermove', onPointerMove);
            renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
            controls.dispose();
            clearRooms();
            for (const f of floors) {
                f.mesh.material.dispose();
                f.labelMaterial.dispose();
                f.labelTexture.dispose();
            }
            architecture.traverse((object) => {
                if (object instanceof Mesh) object.geometry.dispose();
            });
            for (const entry of architectureMaterials) entry.material.dispose();
            disposeObjectTree(modelGroup);
            for (const material of modelProbeMaterials) material.dispose();
            modelSlabGeometry?.dispose();
            slabGeometry.dispose();
            roomGeometry.dispose();
            groundGeometry.dispose();
            groundMaterial.dispose();
            shellGeometry.dispose();
            shellMaterial.dispose();
            fresnelMaterial.dispose();
            shellEdgesGeometry.dispose();
            shellEdgesMaterial.dispose();
            tooltip.remove();
            renderer.dispose();
            renderer.domElement.remove();
        },
    };
}
