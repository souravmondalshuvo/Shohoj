// src/app/routes/CampusRoute.tsx
//
// Campus Map — Phase 3 flagship (#370). A procedural 3D view of the Merul
// Badda tower generated live from the CONNECT feed: floors from room codes,
// rooms colored free/busy from the class schedule (same engine as the
// free-rooms tab). The Three.js canvas is presentation-only enhancement —
// every floor/room is equally reachable through the DOM controls below it,
// which double as the fallback when WebGL is unavailable.
//
// Location is handled honestly (#370 acceptance): GPS cannot resolve floors
// inside a concrete high-rise, so the map never plots an indoor dot. A
// permission-gated button answers "am I on campus?" via a geofence, and the
// floor you're on is a manual selector persisted across visits.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';

import { fetchConnectFeed, type FeedSource } from '../../core/connectFeedClient';
import type { WeekdayName } from '../../core/connectFeed';
import {
  buildRoomBusyIndex,
  busyOnDay,
  occupantAt,
  listAllRooms,
  type BusyInterval,
} from '../../core/freeRooms';
import {
  buildCampusModel,
  parseRoomCode,
  roomKindLabel,
  distanceMeters,
  onCampusStatus,
  CAMPUS_LAT,
  CAMPUS_LNG,
  type CampusModel,
} from '../../core/campusRooms';
import {
  BASEMENT_LEVEL,
  GROUND_LEVEL,
  UPPER_ROOF_LEVEL,
  levelLabel,
  placeKindLabel,
  placesByLevel,
  searchPlaces,
  type CampusPlace,
} from '../../core/campusPlaces';
import {
  createCampusScene,
  type CampusSceneHandle,
  type RoomStatus,
  type RoomTooltip,
} from '../../features/campus/campusScene';
import type { ExteriorModelState } from '../../features/campus/campusModel';
// The revision-4 BRACU exterior (#750): a hashed, base-aware asset URL, so the
// same import works in the shell and on the standalone /campus/ page.
import exteriorModelUrl from '../../features/campus/assets/bracu-exterior.glb.gz?url';

const WEEKDAY_BY_INDEX: readonly WeekdayName[] = [
  'SUNDAY',
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
];

/**
 * The weekday name for a date.
 *
 * `getDay()` is 0–6 by specification, so the lookup always lands — but its type
 * is plain `number`, which `noUncheckedIndexedAccess` cannot narrow. The
 * fallback exists for the type, not for a case that happens.
 */
function weekdayOf(date: Date): WeekdayName {
  return WEEKDAY_BY_INDEX[date.getDay()] ?? 'SUNDAY';
}

const FLOOR_STORAGE_KEY = 'shohoj_campus_floor_v1';

// Scene palette — matches the shell's green/red semantics; the canvas keeps
// a transparent background so the page theme shows through.
const SCENE_COLORS = {
  slab: '#a9cdb8',
  slabInactive: '#d8ded9',
  slabSelected: '#5ecb8b',
  roomFree: '#27ae60',
  roomBusy: '#e74c3c',
  roomUnknown: '#9aa59e',
  highlight: '#2d5a8a',
};

interface NowStamp {
  day: WeekdayName;
  minute: number;
}

function nowStamp(): NowStamp {
  const d = new Date();
  return { day: weekdayOf(d), minute: d.getHours() * 60 + d.getMinutes() };
}

function fmtTime(minute: number): string {
  const h24 = Math.floor(minute / 60);
  const m = minute % 60;
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

function titleCaseDay(day: WeekdayName): string {
  return day.charAt(0) + day.slice(1).toLowerCase();
}

function readStoredFloor(): number | null {
  try {
    const raw = localStorage.getItem(FLOOR_STORAGE_KEY);
    const parsed = raw === null ? NaN : parseInt(raw, 10);
    // Checked against the building's levels once the feed is in (a feed floor
    // can lie beyond the published thirteen) — see the effect that drops it.
    return Number.isInteger(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function storeFloor(floor: number | null): void {
  try {
    if (floor === null) localStorage.removeItem(FLOOR_STORAGE_KEY);
    else localStorage.setItem(FLOOR_STORAGE_KEY, String(floor));
  } catch {
    // Storage full/blocked — the selector simply won't persist.
  }
}

type LocationState =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'done'; distance: number }
  | { phase: 'error'; message: string };

interface FeedState {
  index: Map<string, BusyInterval[]>;
  model: CampusModel;
  source: FeedSource;
  fetchedAt: number;
}

const SOURCE_LABEL: Record<FeedSource, string> = {
  live: 'Live',
  cache: 'Cached',
  fallback: 'Offline copy',
};

// Place directory (#748): static Campus 360 data, so it renders whether or not
// the schedule feed has loaded. Search results are capped so a one-letter
// query doesn't dump the whole directory above the fold.
const PLACE_LEVELS = placesByLevel();

/**
 * Every level of the building, bottom to top — each one can be opened, with or
 * without scheduled rooms: the basements, the ground floor, floors 1–13 and the
 * upper roof. Floors the feed knows beyond 13 are added in buildingLevels().
 */
const BUILDING_LEVELS: readonly number[] = [
  BASEMENT_LEVEL,
  GROUND_LEVEL,
  ...Array.from({ length: 13 }, (_, i) => i + 1),
  UPPER_ROOF_LEVEL,
];

function buildingLevels(model: CampusModel | null): number[] {
  const levels = new Set(BUILDING_LEVELS);
  for (const f of model?.floors ?? []) levels.add(f.floor);
  return [...levels].sort((a, b) => a - b);
}
const PLACE_RESULT_LIMIT = 12;

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export interface BracuCampusProps {
  /**
   * Where the Residential Campus map (#978) is, from the page this map is
   * mounted in. The default is built from the build's base, not the current
   * route, so the shell's /app/campus and /app/campus/ both reach the site's
   * /campus/ page; the legacy page, which mounts this at the site root,
   * passes its own.
   */
  residentialHref?: string;
}

export function Component({
  residentialHref = `${import.meta.env.BASE_URL}../campus/?campus=bracu-rs`,
}: BracuCampusProps = {}) {
  const [feed, setFeed] = useState<FeedState | null>(null);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [now, setNow] = useState<NowStamp>(nowStamp);
  const [floor, setFloor] = useState<number | null>(readStoredFloor);
  const [selectedRoom, setSelectedRoom] = useState<string | null>(null);
  const [location, setLocation] = useState<LocationState>({ phase: 'idle' });
  const [webglOk, setWebglOk] = useState(true);
  // Exterior model lifecycle (#750); null until a scene has been created.
  const [modelState, setModelState] = useState<ExteriorModelState | null>(null);
  // v2 interaction (#385): a room search and an "only free" filter over the
  // DOM room list — the accessible layer the 3D view mirrors.
  const [search, setSearch] = useState('');
  const [onlyFree, setOnlyFree] = useState(false);
  const [evening, setEvening] = useState(false);
  // A brief shimmer over the map while a manual refresh is in flight (#385
  // liveness) — the feed is honest about being live, so refetching shows it.
  const [refreshing, setRefreshing] = useState(false);
  // Place directory (#748): offices and facilities by floor, from Campus 360.
  const [placeQuery, setPlaceQuery] = useState('');
  const [selectedPlace, setSelectedPlace] = useState<CampusPlace | null>(null);
  const pendingPlaceFloor = useRef<number | null>(null);

  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkConsumed = useRef(false);

  const canvasHost = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<CampusSceneHandle | null>(null);
  // Latest tooltip describer, read through a ref so the scene (created once per
  // model) always sees current feed/time data without being torn down.
  const describeRoomRef = useRef<(code: string) => RoomTooltip | null>(() => null);

  const load = useCallback((forceRefresh: boolean) => {
    let live = true;
    setFeedError(null);
    if (forceRefresh) setRefreshing(true);
    fetchConnectFeed({ forceRefresh })
      .then((result) => {
        if (!live) return;
        const index = buildRoomBusyIndex(result.sections);
        setFeed({
          index,
          model: buildCampusModel(listAllRooms(index)),
          source: result.source,
          fetchedAt: result.fetchedAt,
        });
        setNow(nowStamp());
      })
      .catch(() => {
        if (live) setFeedError('Could not load the class schedule feed.');
      })
      .finally(() => {
        if (live) setRefreshing(false);
      });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => load(false), [load]);

  // Free/busy is time-derived; tick once a minute so colors stay honest.
  useEffect(() => {
    const timer = setInterval(() => setNow(nowStamp()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const model = feed?.model ?? null;

  // Feed room names keyed by canonical code (the feed is uppercase today,
  // but the busy index must be queried with its own keys, not ours).
  const feedNameByCode = useMemo(() => {
    const map = new Map<string, string>();
    if (feed) {
      for (const name of feed.index.keys()) {
        const parsed = parseRoomCode(name);
        if (parsed) map.set(parsed.code, name);
      }
    }
    return map;
  }, [feed]);

  const statusByCode = useMemo(() => {
    const map = new Map<string, RoomStatus>();
    if (feed) {
      for (const [code, name] of feedNameByCode) {
        map.set(code, occupantAt(feed.index, name, now.day, now.minute) ? 'busy' : 'free');
      }
    }
    return map;
  }, [feed, feedNameByCode, now]);

  // Live tower-wide free/busy tally for the legend (#385 liveness). Recomputes
  // whenever the minute tick flips a room's status.
  const towerCounts = useMemo(() => {
    let free = 0;
    let busy = 0;
    for (const status of statusByCode.values()) {
      if (status === 'free') free += 1;
      else if (status === 'busy') busy += 1;
    }
    return { free, busy };
  }, [statusByCode]);

  // Consume a ?room=09G-31T deep link once the model can resolve it. A bare
  // ?floor=N link (used by the cafeteria guide, #373) focuses a whole floor
  // when no specific room is given and the model actually has that floor.
  useEffect(() => {
    if (!model || deepLinkConsumed.current) return;
    deepLinkConsumed.current = true;
    const parsed = parseRoomCode(searchParams.get('room'));
    if (parsed && model.roomsByCode.has(parsed.code)) {
      setFloor(parsed.floor);
      setSelectedRoom(parsed.code);
      return;
    }
    const raw = searchParams.get('floor');
    const floorParam = raw === null || raw.trim() === '' ? NaN : Number(raw);
    if (buildingLevels(model).includes(floorParam)) setFloor(floorParam);
  }, [model, searchParams]);

  const selectFloor = useCallback((next: number | null) => {
    setFloor(next);
    storeFloor(next);
    // Keep the selected room only when it lives on the newly focused floor.
    setSelectedRoom((current) =>
      current !== null && next !== null && parseRoomCode(current)?.floor === next ? current : null,
    );
  }, []);

  const selectRoom = useCallback((code: string) => {
    const parsed = parseRoomCode(code);
    if (!parsed) return;
    // An explicit choice outranks a place picked while the feed was loading.
    pendingPlaceFloor.current = null;
    setFloor(parsed.floor);
    storeFloor(parsed.floor);
    setSelectedRoom(parsed.code);
  }, []);

  // Search submit (#385): jump to the room whose code the query resolves to.
  // A full code (e.g. "07A-01C") wins; otherwise the single tower room whose
  // code starts with the query is focused. No match leaves the list filtered.
  const submitSearch = useCallback(() => {
    if (!model) return;
    const query = search.trim().toUpperCase();
    if (!query) return;
    const exact = parseRoomCode(query);
    if (exact && model.roomsByCode.has(exact.code)) {
      selectRoom(exact.code);
      return;
    }
    const matches = [...model.roomsByCode.keys()].filter((code) => code.startsWith(query));
    const onlyMatch = matches.length === 1 ? matches[0] : undefined;
    if (onlyMatch !== undefined) selectRoom(onlyMatch);
  }, [model, search, selectRoom]);

  // A level the reader picks themselves — a button, the map, the Tower. It
  // outranks a place chosen while the feed was loading, which would otherwise
  // be replayed over it when the feed arrives.
  const chooseFloor = useCallback(
    (next: number | null) => {
      pendingPlaceFloor.current = null;
      selectFloor(next);
    },
    [selectFloor],
  );

  // A stored level the building turns out not to have is dropped once the
  // feed says which levels it has.
  useEffect(() => {
    if (model && floor !== null && !buildingLevels(model).includes(floor)) selectFloor(null);
  }, [model, floor, selectFloor]);

  // A level the 3D map can open: every level of the building, now — not only
  // the floors with scheduled rooms.
  const isMapFloor = useCallback((f: number) => buildingLevels(model).includes(f), [model]);
  const levels = useMemo(() => buildingLevels(model), [model]);
  const levelPlaces = useMemo(
    () => (floor === null ? [] : (PLACE_LEVELS.find((l) => l.floor === floor)?.places ?? [])),
    [floor],
  );

  // Choose a place (#748): always say which floor it's on; when the map has that
  // floor, focus it and bring the map into view so the answer is visible.
  const choosePlace = useCallback(
    (place: CampusPlace) => {
      setSelectedPlace(place);
      // Chosen before the feed resolved: remember the floor so the effect
      // below can focus it once the map knows which floors it has.
      pendingPlaceFloor.current = model ? null : place.floor;
      if (!isMapFloor(place.floor)) return;
      selectFloor(place.floor);
      canvasHost.current?.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'center',
      });
    },
    [model, isMapFloor, selectFloor],
  );

  // Replay a place chosen during the initial load (or on the error screen
  // before a retry) once the feed arrives. Declared after the deep-link effect
  // so the user's later, explicit choice wins over an inbound ?floor= link.
  useEffect(() => {
    const pending = pendingPlaceFloor.current;
    if (!model || pending === null) return;
    pendingPlaceFloor.current = null;
    if (isMapFloor(pending)) selectFloor(pending);
  }, [model, isMapFloor, selectFloor]);

  const placeResults = useMemo(() => searchPlaces(placeQuery), [placeQuery]);

  // Mirror the selection into ?room= so it's shareable — but only after the
  // inbound deep link (if any) has been consumed, so we never clear it while
  // the feed is still loading.
  useEffect(() => {
    if (!deepLinkConsumed.current) return;
    if ((selectedRoom ?? null) !== (searchParams.get('room') ?? null)) {
      setSearchParams(selectedRoom ? { room: selectedRoom } : {}, { replace: true });
    }
  }, [selectedRoom, searchParams, setSearchParams]);

  // Tooltip text for a hovered 3D room (#385). Lives here because only the
  // route holds the schedule feed; the scene calls it through describeRoomRef.
  const describeRoom = useCallback(
    (code: string): RoomTooltip | null => {
      const parsed = model?.roomsByCode.get(code);
      if (!parsed) return null;
      const status = statusByCode.get(code) ?? 'unknown';
      const feedName = feedNameByCode.get(code);
      let detail: string;
      if (feed && feedName) {
        const occupant = occupantAt(feed.index, feedName, now.day, now.minute);
        if (occupant) {
          detail = `In class · ${occupant.courseCode} until ${fmtTime(occupant.endMin)}`;
        } else {
          const next = busyOnDay(feed.index, feedName, now.day).find(
            (i) => i.startMin > now.minute,
          );
          detail = next
            ? `Free until ${fmtTime(next.startMin)} · then ${next.courseCode}`
            : 'Free for the rest of today';
        }
      } else {
        detail = 'No classes scheduled here';
      }
      return { title: `${parsed.code} · ${roomKindLabel(parsed.kind)}`, status, detail };
    },
    [model, feed, feedNameByCode, now, statusByCode],
  );
  describeRoomRef.current = describeRoom;

  // Scene lifecycle — create once per model, tear down cleanly (StrictMode
  // double-mount safe: dispose removes the canvas and stops the loop).
  useEffect(() => {
    const host = canvasHost.current;
    if (!model || !host) return;
    const handle = createCampusScene(host, model, {
      colors: SCENE_COLORS,
      onFloorClick: (f) => chooseFloor(f),
      onRoomClick: (code) => selectRoom(code),
      describeRoom: (code) => describeRoomRef.current(code),
      exteriorModelUrl,
      onModelState: setModelState,
    });
    if (!handle) {
      setWebglOk(false);
      return;
    }
    setWebglOk(true);
    sceneRef.current = handle;
    return () => {
      sceneRef.current = null;
      handle.dispose();
    };
  }, [model, chooseFloor, selectRoom]);

  useEffect(() => {
    sceneRef.current?.setFloor(floor);
  }, [floor, model]);
  useEffect(() => {
    sceneRef.current?.setRoomStatus(statusByCode);
  }, [statusByCode]);
  useEffect(() => {
    sceneRef.current?.setHighlight(selectedRoom);
  }, [selectedRoom]);
  useEffect(() => {
    sceneRef.current?.setOnlyFree(onlyFree);
  }, [onlyFree, model]);
  useEffect(() => {
    sceneRef.current?.setEvening(evening);
  }, [evening, model]);

  const checkLocation = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setLocation({ phase: 'error', message: 'Location is not available in this browser.' });
      return;
    }
    setLocation({ phase: 'checking' });
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const distance = distanceMeters(
          position.coords.latitude,
          position.coords.longitude,
          CAMPUS_LAT,
          CAMPUS_LNG,
        );
        setLocation({ phase: 'done', distance });
      },
      (error) => {
        setLocation({
          phase: 'error',
          message:
            error.code === error.PERMISSION_DENIED
              ? 'Location permission was denied.'
              : 'Could not get a location fix.',
        });
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  }, []);

  const selectedParsed =
    selectedRoom && model ? (model.roomsByCode.get(selectedRoom) ?? null) : null;
  const selectedFeedName = selectedRoom ? (feedNameByCode.get(selectedRoom) ?? null) : null;
  const selectedToday: BusyInterval[] =
    feed && selectedFeedName ? busyOnDay(feed.index, selectedFeedName, now.day) : [];
  const selectedOccupant =
    feed && selectedFeedName ? occupantAt(feed.index, selectedFeedName, now.day, now.minute) : null;
  const selectedNextClass = selectedToday.find((i) => i.startMin > now.minute) ?? null;

  const currentFloor =
    model && floor !== null ? (model.floors.find((f) => f.floor === floor) ?? null) : null;

  // Apply the search + "only free" filters to the focused floor's room list
  // (#385). Zones with no surviving rooms drop out; an all-empty result drives
  // the "no rooms match" hint below.
  const visibleZones = useMemo(() => {
    if (!currentFloor) return [];
    const needle = search.trim().toUpperCase();
    return currentFloor.zones
      .map((zone) => ({
        zone: zone.zone,
        rooms: zone.rooms.filter((room) => {
          if (onlyFree && statusByCode.get(room.code) !== 'free') return false;
          if (needle && !room.code.includes(needle)) return false;
          return true;
        }),
      }))
      .filter((zone) => zone.rooms.length > 0);
  }, [currentFloor, search, onlyFree, statusByCode]);

  return (
    <section className="shell-page campus-page" data-testid="campus-page">
      <h1>Campus Map</h1>
      <p className="shell-muted">
        A public-reference reconstruction of BRACU&apos;s Merul Badda campus, connected to the live
        class schedule — pick a floor to see its rooms and what&apos;s free right now.
      </p>
      <p className="shell-muted">
        Off to the Residential Semester?{' '}
        <a href={residentialHref} data-testid="campus-residential-link">
          See the Savar campus in 3D
        </a>
      </p>

      {feedError !== null ? (
        <div className="campus-error" data-testid="campus-error">
          <p>{feedError}</p>
          <button type="button" className="shell-btn" onClick={() => load(true)}>
            Retry
          </button>
        </div>
      ) : !feed || !model ? (
        <p role="status">Loading the schedule feed…</p>
      ) : (
        <>
          <div className="campus-meta">
            <span className="campus-meta-item">
              {SOURCE_LABEL[feed.source]} feed · as of {fmtTime(now.minute)} {titleCaseDay(now.day)}
            </span>
            <button type="button" className="shell-btn campus-meta-btn" onClick={() => load(true)}>
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                style={{ marginRight: 6 }}
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
              Refresh
            </button>
            <button
              type="button"
              className="shell-btn campus-meta-btn"
              onClick={checkLocation}
              disabled={location.phase === 'checking'}
            >
              {location.phase === 'checking' ? 'Checking…' : 'Am I on campus?'}
            </button>
            <span className="campus-location" data-testid="campus-location" role="status">
              {location.phase === 'done'
                ? onCampusStatus(location.distance) === 'on-campus'
                  ? `On campus (~${Math.round(location.distance)} m from center)`
                  : `Off campus (${(location.distance / 1000).toFixed(1)} km away)`
                : location.phase === 'error'
                  ? location.message
                  : ''}
            </span>
          </div>

          <div className="campus-floors" role="group" aria-label="Floor">
            <button
              type="button"
              className={
                floor === null ? 'campus-floor-btn campus-floor-btn--active' : 'campus-floor-btn'
              }
              aria-pressed={floor === null}
              onClick={() => chooseFloor(null)}
            >
              Tower
            </button>
            {levels.map((level) => (
              <button
                key={level}
                type="button"
                className={
                  floor === level ? 'campus-floor-btn campus-floor-btn--active' : 'campus-floor-btn'
                }
                aria-pressed={floor === level}
                onClick={() => chooseFloor(level)}
              >
                {levelLabel(level)}
              </button>
            ))}
          </div>

          <form
            className="campus-controls"
            role="search"
            aria-label="Find a room"
            onSubmit={(e) => {
              e.preventDefault();
              submitSearch();
            }}
          >
            <label className="campus-search-field">
              <span className="shell-muted">Room</span>
              <input
                type="search"
                className="campus-search-input"
                data-testid="campus-search-input"
                placeholder="e.g. 07A-01C"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                autoComplete="off"
                autoCapitalize="characters"
              />
            </label>
            <button
              type="submit"
              className="shell-btn campus-meta-btn"
              data-testid="campus-search-btn"
            >
              Find
            </button>
            <label className="campus-freefilter">
              <input
                type="checkbox"
                data-testid="campus-onlyfree"
                checked={onlyFree}
                onChange={(e) => setOnlyFree(e.target.checked)}
              />
              Only free rooms
            </label>
            {webglOk && (
              <label className="campus-freefilter">
                <input
                  type="checkbox"
                  data-testid="campus-evening"
                  checked={evening}
                  onChange={(e) => setEvening(e.target.checked)}
                />
                Evening
              </label>
            )}
          </form>

          {webglOk ? (
            <div
              className="campus-canvas"
              ref={canvasHost}
              aria-hidden="true"
              data-refreshing={refreshing ? 'true' : undefined}
              data-testid="campus-canvas"
              data-model-state={modelState ?? undefined}
            />
          ) : (
            <p className="shell-muted" data-testid="campus-no-webgl">
              3D view isn&apos;t available on this device — the floor lists below show everything
              the map does.
            </p>
          )}
          {/* The surroundings are drawn only round the loaded model. */}
          {webglOk && modelState === 'loaded' && (
            <p className="shell-muted" data-testid="campus-attribution">
              Map data © OpenStreetMap contributors · satellite reading: Esri World Imagery
            </p>
          )}

          {refreshing && (
            <p className="campus-room-sr" data-testid="campus-refreshing" role="status">
              Refreshing the schedule feed…
            </p>
          )}

          <div
            className="campus-legend"
            data-testid="campus-legend"
            role="status"
            aria-live="polite"
          >
            <span className="campus-legend-key">
              <i className="campus-dot campus-dot--free" />
              <span
                className="campus-legend-count"
                data-testid="campus-free-count"
                key={towerCounts.free}
              >
                {towerCounts.free}
              </span>{' '}
              free now
            </span>
            <span className="campus-legend-key">
              <i className="campus-dot campus-dot--busy" />
              <span
                className="campus-legend-count"
                data-testid="campus-busy-count"
                key={towerCounts.busy}
              >
                {towerCounts.busy}
              </span>{' '}
              in class
            </span>
            <span className="campus-legend-key" aria-hidden="true">
              <i className="campus-dot campus-dot--selected" /> Selected
            </span>
          </div>

          <details className="campus-evidence" data-testid="campus-evidence">
            <summary>Model accuracy &amp; public sources</summary>
            <p>
              Building form and amenities follow BRAC University&apos;s published campus information
              and WOHA&apos;s project record. Room codes and availability come from CONNECT. Exact
              room footprints, doors, lift and escalator positions, and internal circulation remain
              schematic and drawing-pending until approved BRACU plans are available. This model is
              not suitable for emergency navigation.
            </p>
            <p>
              Round the campus, the buildings&apos; outlines, the roads, water and green land within
              about 500 m are from OpenStreetMap, and so is the university&apos;s plot.
              OpenStreetMap does not map the tower itself: where it stands in the plot is read from
              a satellite image, to within about 10 m, and the model is smaller in plan than the
              real building, so it leaves more of the plot open than there is. Each neighbour is as
              tall as OpenStreetMap says where it has a storey count (few do) and otherwise a likely
              height for its plot. Their finishes, balconies, shops, signboards and rooftops, the
              weathering on the tower, the paving on the plot, the street trees, the traffic, the
              waiting rickshaws, the people, the poles and cables, the evening&apos;s lit windows,
              shops and street lamps, and the city past 500 m out to the horizon are illustrative.
            </p>
            <div className="campus-evidence-links">
              <a href="https://www.bracu.ac.bd/campus-360" target="_blank" rel="noreferrer">
                BRACU Campus 360
              </a>
              <a
                href="https://www.bracu.ac.bd/student-life/brac-university-campus"
                target="_blank"
                rel="noreferrer"
              >
                BRACU campus information
              </a>
              <a href="https://woha.net/project/brac-university/" target="_blank" rel="noreferrer">
                WOHA project record
              </a>
            </div>
          </details>

          {selectedParsed && (
            <div className="campus-room-panel" data-testid="campus-room-panel">
              <div className="campus-room-head">
                <strong>{selectedParsed.code}</strong>
                <span className="shell-muted">
                  {roomKindLabel(selectedParsed.kind)} · Floor {selectedParsed.floor} · Zone{' '}
                  {selectedParsed.zone}
                </span>
              </div>
              <p className="campus-room-status">
                {selectedOccupant
                  ? `In class now — ${selectedOccupant.courseCode} until ${fmtTime(selectedOccupant.endMin)}`
                  : selectedNextClass
                    ? `Free until ${fmtTime(selectedNextClass.startMin)} (then ${selectedNextClass.courseCode})`
                    : 'Free for the rest of today'}
              </p>
              {selectedToday.length > 0 && (
                <ul className="campus-room-schedule">
                  {selectedToday.map((slot) => (
                    <li key={`${slot.startMin}-${slot.courseCode}-${slot.sectionName}`}>
                      {fmtTime(slot.startMin)}–{fmtTime(slot.endMin)} · {slot.courseCode} (
                      {slot.kind})
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {floor !== null && levelPlaces.length > 0 && (
            <div className="campus-room-list" data-testid="campus-level-places">
              <h2 className="campus-zone-title">On {levelLabel(floor)}</h2>
              <ul className="campus-place-list">
                {levelPlaces.map((place) => (
                  <li key={place.id}>
                    <button
                      type="button"
                      className="campus-place-btn"
                      aria-pressed={selectedPlace?.id === place.id}
                      onClick={() => choosePlace(place)}
                    >
                      <span className="campus-place-name">{place.name}</span>
                      <span className="campus-place-meta">{placeKindLabel(place.kind)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {floor !== null && !currentFloor ? (
            <p className="shell-muted" data-testid="campus-floor-empty">
              No classes are scheduled on {levelLabel(floor)}
              {levelPlaces.length > 0 ? ' — the places above are what Campus 360 lists here.' : '.'}
            </p>
          ) : currentFloor ? (
            visibleZones.length === 0 ? (
              <p className="shell-muted" data-testid="campus-no-matches">
                No rooms on this floor match{onlyFree ? ' the “only free” filter' : ''}
                {search.trim() ? ` “${search.trim()}”` : ''}.
              </p>
            ) : (
              <div className="campus-room-list" data-testid="campus-room-list">
                {visibleZones.map((zone) => (
                  <div key={zone.zone} className="campus-zone">
                    <h2 className="campus-zone-title">Zone {zone.zone}</h2>
                    <div className="campus-zone-rooms">
                      {zone.rooms.map((room) => {
                        const status = statusByCode.get(room.code);
                        return (
                          <button
                            key={room.code}
                            type="button"
                            className={
                              room.code === selectedRoom
                                ? 'campus-room-btn campus-room-btn--selected'
                                : 'campus-room-btn'
                            }
                            onClick={() => selectRoom(room.code)}
                          >
                            <i
                              className={
                                status === 'free'
                                  ? 'campus-dot campus-dot--free'
                                  : status === 'busy'
                                    ? 'campus-dot campus-dot--busy'
                                    : 'campus-dot'
                              }
                              aria-hidden="true"
                            />
                            {room.code}
                            <span className="campus-room-sr">
                              {' '}
                              — {roomKindLabel(room.kind)},{' '}
                              {status === 'busy'
                                ? 'in class now'
                                : status === 'free'
                                  ? 'free now'
                                  : 'status unknown'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : (
            <p className="shell-muted" data-testid="campus-floor-hint">
              Select a floor to list its rooms.
            </p>
          )}

          {model.otherVenues.length > 0 && (
            <details className="campus-other">
              <summary>Other venues ({model.otherVenues.length})</summary>
              <p className="shell-muted">
                These appear in the schedule but are outside the tower&apos;s room-code system:{' '}
                {model.otherVenues.join(', ')}
              </p>
            </details>
          )}
        </>
      )}

      <section
        className="campus-places"
        data-testid="campus-places"
        aria-labelledby="campus-places-title"
      >
        <h2 className="campus-places-title" id="campus-places-title">
          Find a place
        </h2>
        <p className="shell-muted campus-places-lede">
          Offices, departments and facilities by floor, from{' '}
          <a href="https://www.bracu.ac.bd/campus-360" target="_blank" rel="noreferrer">
            BRACU Campus 360
          </a>
          . Floors only — Campus 360 doesn&apos;t say where on a floor each place is.
        </p>
        <form
          className="campus-controls"
          role="search"
          aria-label="Find a place"
          onSubmit={(e) => {
            e.preventDefault();
            const first = placeResults[0];
            if (first) choosePlace(first);
          }}
        >
          <label className="campus-search-field">
            <span className="shell-muted">Place</span>
            <input
              type="search"
              className="campus-search-input campus-search-input--text"
              data-testid="campus-place-input"
              placeholder="e.g. Registrar, exam, prayer"
              value={placeQuery}
              onChange={(e) => setPlaceQuery(e.target.value)}
              autoComplete="off"
            />
          </label>
        </form>

        {selectedPlace && (
          <p className="campus-place-status" data-testid="campus-place-status" role="status">
            <strong>{selectedPlace.name}</strong> is on {levelLabel(selectedPlace.floor)}.
            {/* Until the feed loads, no floor is known to be a map floor —
                say nothing rather than claim this one isn't. */}
            {!model
              ? ''
              : !isMapFloor(selectedPlace.floor)
                ? ''
                : floor === selectedPlace.floor
                  ? ` Showing ${levelLabel(selectedPlace.floor)} on the map.`
                  : ''}
          </p>
        )}

        {placeQuery.trim() !== '' && (
          <div data-testid="campus-place-results">
            <p className="campus-room-sr" role="status">
              {placeResults.length === 0
                ? 'No places match.'
                : `${placeResults.length} place${placeResults.length === 1 ? '' : 's'} found.`}
            </p>
            {placeResults.length === 0 ? (
              <p className="shell-muted campus-places-lede">
                No places match “{placeQuery.trim()}”.
              </p>
            ) : (
              <ul className="campus-place-list">
                {placeResults.slice(0, PLACE_RESULT_LIMIT).map((place) => (
                  <li key={place.id}>
                    <button
                      type="button"
                      className="campus-place-btn"
                      data-testid="campus-place-result"
                      aria-pressed={selectedPlace?.id === place.id}
                      onClick={() => choosePlace(place)}
                    >
                      <span className="campus-place-name">{place.name}</span>
                      <span className="campus-place-meta">
                        {levelLabel(place.floor)} · {placeKindLabel(place.kind)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {placeResults.length > PLACE_RESULT_LIMIT && (
              <p className="shell-muted campus-places-lede">
                {placeResults.length - PLACE_RESULT_LIMIT} more — keep typing to narrow it down.
              </p>
            )}
          </div>
        )}

        <details className="campus-place-directory" data-testid="campus-place-directory">
          <summary>All places by floor</summary>
          {PLACE_LEVELS.map((level) => (
            <div key={level.floor}>
              <h3 className="campus-zone-title">{level.label}</h3>
              <ul className="campus-place-list">
                {level.places.map((place) => (
                  <li key={place.id}>
                    <button
                      type="button"
                      className="campus-place-btn"
                      aria-pressed={selectedPlace?.id === place.id}
                      onClick={() => choosePlace(place)}
                    >
                      <span className="campus-place-name">{place.name}</span>
                      <span className="campus-place-meta">{placeKindLabel(place.kind)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      </section>
    </section>
  );
}
