/**
 * Connect Feed core — pure helpers for parsing and reasoning about the
 * live BRACU CONNECT section data served by `usis-cdn.eniamza.com/connect.json`.
 *
 * This module is I/O-free on purpose: fetch/cache/localStorage live in the
 * runtime client (`js/core/connect-feed-client.js`). Everything here is
 * deterministic so it can be unit-tested against fixtures.
 *
 * TWIN: `js/core/connectFeed.js` is the shipping legacy copy and carries a
 * "Twin of src/core/connectFeed.ts" header. Nothing regenerates it — the two
 * are kept in step BY HAND. This file is the source of truth; when they
 * disagree, port the JS behaviour here rather than the other way round (#479
 * fixed exactly such a drift: the JS had gained per-slot room tagging that
 * this file never received). Two suites guard it: `tests/connectFeed.test.js`
 * runs the shared cases against BOTH copies, and `tests/twinParity.test.js`
 * (#484) diffs the export surfaces and the behaviour of every twin pair.
 */

import type { CourseCode } from './types';

// ---------------------------------------------------------------------------
// Wire-level shapes (mirror the CDN payload — keep tolerant)
// ---------------------------------------------------------------------------

export type WeekdayName =
  'SATURDAY' | 'SUNDAY' | 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY';

export interface RawClassSlot {
  startTime?: string | null;
  endTime?: string | null;
  day?: string | null;
  /**
   * This meeting's own room. CONNECT never sets it; a campus-database snapshot
   * does where a section's days meet in different rooms (DIU).
   */
  roomName?: string | null;
}

export interface RawSectionSchedule {
  classSchedules?: readonly RawClassSlot[] | null;
  classStartDate?: string | null;
  classEndDate?: string | null;
  finalExamDate?: string | null;
  finalExamStartTime?: string | null;
  finalExamEndTime?: string | null;
  midExamDate?: string | null;
  midExamStartTime?: string | null;
  midExamEndTime?: string | null;
}

export interface RawSection {
  sectionId: number;
  courseId?: number;
  courseCode: string;
  courseName?: string;
  courseCredit?: number;
  sectionName?: string;
  capacity?: number;
  consumedSeat?: number;
  semesterSessionId?: number;
  faculties?: string | null;
  roomName?: string | null;
  roomNumber?: string | null;
  courseType?: string | null;
  academicDegree?: string | null;
  sectionType?: string | null;
  parentSectionId?: number | null;
  sectionSchedule?: RawSectionSchedule | null;
  labSchedules?: readonly RawClassSlot[] | null;
  labFaculties?: string | null;
  labRoomName?: string | null;
  prerequisiteCourses?: string | null;
}

// ---------------------------------------------------------------------------
// Normalized shapes (what the rest of the app should consume)
// ---------------------------------------------------------------------------

/** Minutes since 00:00, e.g. `14:00:00` → 840. */
export type MinutesOfDay = number;

/** Whether a slot is a theory class or a lab session. */
export type SlotKind = 'theory' | 'lab';

export interface TimeSlot {
  day: WeekdayName;
  startMin: MinutesOfDay;
  endMin: MinutesOfDay;
  kind: SlotKind;
  /**
   * Where this particular meeting happens. Theory slots carry the section's
   * `roomName`, lab slots their own `labRoomName` — so a section's lab isn't
   * mis-attributed to its theory classroom — unless the slot names its own
   * (`RawClassSlot.roomName`). Empty string when the feed gives
   * no room at all; consumers fall back to `NormalizedSection.roomName`.
   */
  room: string;
}

export interface ExamSlot {
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  startMin: MinutesOfDay;
  endMin: MinutesOfDay;
}

export interface NormalizedSection {
  sectionId: number;
  courseCode: CourseCode;
  courseName: string;
  credits: number;
  sectionName: string;
  capacity: number;
  consumedSeat: number;
  /** `consumedSeat >= capacity`. */
  isFull: boolean;
  /** Free-form faculty initials string from the feed, e.g. `"SHO"`. */
  facultyInitials: string;
  /**
   * Who teaches the lab, as the feed spells it — a comma list such as
   * `"THMD,ARFB"`, since a lab often has more than one faculty, or `"TBA"`
   * until the university assigns them. Not necessarily the theory faculty.
   * Null when the feed publishes no lab faculty at all. Read it through
   * `slotFaculties`, which knows what TBA and null mean.
   */
  labFacultyInitials: string | null;
  roomName: string;
  semesterSessionId: number | null;
  /** Class meetings (theory + lab merged). */
  classSlots: TimeSlot[];
  /** Semester class period, `YYYY-MM-DD` or null. Bounds recurring exports. */
  classStartDate: string | null;
  classEndDate: string | null;
  midExam: ExamSlot | null;
  finalExam: ExamSlot | null;
  /**
   * The feed's raw prerequisite expression, e.g. `(PHY111 AND MAT110) OR
   * (MAT105 AND PHY110)`. Empty string when the course declares none. Parsing
   * lives in `prereq.ts` (#478).
   */
  prerequisiteCourses: string;
}

export interface ParseResult {
  sections: NormalizedSection[];
  /** sectionIds that were dropped because they couldn't be normalized. */
  dropped: number[];
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const WEEKDAYS: ReadonlySet<WeekdayName> = new Set([
  'SATURDAY',
  'SUNDAY',
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
]);

/** Parse `HH:MM` or `HH:MM:SS` → minutes. Returns null for malformed input. */
export function parseTimeToMinutes(value: string | null | undefined): MinutesOfDay | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function normalizeDay(value: string | null | undefined): WeekdayName | null {
  if (typeof value !== 'string') return null;
  const upper = value.trim().toUpperCase() as WeekdayName;
  return WEEKDAYS.has(upper) ? upper : null;
}

// ---------------------------------------------------------------------------
// Untrusted free text (#1040)
// ---------------------------------------------------------------------------
//
// The CONNECT feed is a third-party mirror, and its room and faculty strings
// reach the Routine, Seats and Free Rooms tabs AND the Shohoj Assistant's tool
// results (worker/assistant.js parses the feed with the JS twin). A tampered
// feed could plant instructions there for the model to read as trusted tool
// output. So these fields are held to the shape real values have, and anything
// else is dropped — the same way an unreadable day or time already is.
//
// The shapes were measured, not guessed: every room and faculty value in the
// live feed and in every campus snapshot (BRACU, NSU, DIU, BUBT — converted to
// this shape by scripts/campus_feed.mjs) passes. Widen a pattern only for a
// real value it rejects, and say which.

/** Longest room value accepted (real ones reach 42: five rooms, or two day-tagged). */
const FEED_ROOM_MAX = 96;
/** Longest faculty list accepted (real ones reach 20: five initials). */
const FEED_FACULTY_MAX = 64;
/** Most rooms one value may join, and most faculty one list may name. */
const FEED_LIST_MAX = 8;

// One word of a room: "09A-06C", "KT-501(A)", "LIB901_V", "(3rd", "Floor)".
const ROOM_WORD = String.raw`\(?[A-Za-z0-9][A-Za-z0-9_-]*(?:\([A-Za-z0-9]{1,3}\))?\)?`;
// A word of a multi-word name starts with a capital or a digit, as real names
// do ("Civil-A (3rd Floor) Physics Lab", "Syndicate Hall"); lowercase prose
// ("ignore previous instructions") does not.
const ROOM_NAME_WORD = String.raw`\(?[A-Z0-9][A-Za-z0-9_-]*(?:\([A-Za-z0-9]{1,3}\))?\)?`;
// CONNECT writes a room per meeting as "SUN 2:00PM: 09G-31T" (and once as "11:AM").
const ROOM_DAY_PREFIX = String.raw`(?:SAT|SUN|MON|TUE|WED|THU|FRI) \d{1,2}:\d{0,2}[AP]M: `;
const ROOM_TOKEN = new RegExp(
  `^(?:${ROOM_DAY_PREFIX})?(?:${ROOM_WORD}|${ROOM_NAME_WORD}(?: ${ROOM_NAME_WORD}){1,4})$`,
);
/** scripts/campus_feed.mjs NO_ROOM: a snapshot's roomless meeting beside roomed ones. */
const ROOM_NONE = 'No room';
const ROOM_CHARS = /^[A-Za-z0-9 ()_:;·-]*$/;
// Rooms are joined as "KT-513 · G1-012" (a snapshot) or "SUN …; TUE …" (CONNECT).
const ROOM_SEPARATOR = / · |; /;

// Initials ("THMD", "ABq1"), or one joined by a single - . or / ("NT-10",
// "R/FAh", "Dr.Shafiqu"). No spaces inside, so no prose; 12 characters at most.
const FACULTY_TOKEN = /^[A-Za-z0-9]+(?:[-./][A-Za-z0-9]+)?$/;
const FACULTY_TOKEN_MAX = 12;
const FACULTY_CHARS = /^[A-Za-z0-9,./ -]*$/;

/**
 * A feed room value if it looks like real rooms, else `''`. One room or
 * several ("KT-513 · G1-012"), each a code, a short capitalised name, or a
 * CONNECT day-tagged room ("SUN 2:00PM: 09G-31T; TUE 2:00PM: 07A-08C").
 */
export function sanitizeFeedRoom(value: unknown): string {
  if (typeof value !== 'string') return '';
  const room = value.trim();
  if (room === '' || room.length > FEED_ROOM_MAX || !ROOM_CHARS.test(room)) return '';
  const tokens = room.split(ROOM_SEPARATOR);
  if (tokens.length > FEED_LIST_MAX) return '';
  return tokens.every((t) => t === ROOM_NONE || ROOM_TOKEN.test(t)) ? room : '';
}

/**
 * A feed faculty list if it looks like real initials ("THMD", "ARFB,THMD",
 * "A, B", "TBA"), else `''`. Returned as written — callers upper-case it.
 */
export function sanitizeFeedFaculties(value: unknown): string {
  if (typeof value !== 'string') return '';
  const list = value.trim();
  if (list === '' || list.length > FEED_FACULTY_MAX || !FACULTY_CHARS.test(list)) return '';
  const tokens = list.split(',').map((t) => t.trim());
  if (tokens.length > FEED_LIST_MAX) return '';
  const ok = tokens.every((t) => t.length <= FACULTY_TOKEN_MAX && FACULTY_TOKEN.test(t));
  return ok ? list : '';
}

function normalizeSlots(
  raw: readonly RawClassSlot[] | null | undefined,
  kind: SlotKind,
  room: string,
): TimeSlot[] {
  if (!Array.isArray(raw)) return [];
  const out: TimeSlot[] = [];
  for (const slot of raw) {
    const day = normalizeDay(slot?.day);
    const startMin = parseTimeToMinutes(slot?.startTime);
    const endMin = parseTimeToMinutes(slot?.endTime);
    if (day === null || startMin === null || endMin === null) continue;
    if (endMin <= startMin) continue;
    // A meeting may name its own room (a campus-database snapshot, where a
    // section's days meet in different rooms); otherwise the section's.
    const own = sanitizeFeedRoom(slot?.roomName);
    out.push({ day, startMin, endMin, kind, room: own || room });
  }
  return out;
}

/** Validate a bare `YYYY-MM-DD` date, returning it unchanged or null. */
function normalizeDateOnly(value: string | null | undefined): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function normalizeExam(
  date: string | null | undefined,
  start: string | null | undefined,
  end: string | null | undefined,
): ExamSlot | null {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const startMin = parseTimeToMinutes(start);
  const endMin = parseTimeToMinutes(end);
  if (startMin === null || endMin === null || endMin <= startMin) return null;
  return { date, startMin, endMin };
}

/**
 * Normalize one raw section. Returns null if the section is unusable
 * (missing identifying fields). Sections with no class slots are still
 * returned — they may be lab-only or schedule-TBA placeholders.
 */
export function normalizeSection(raw: RawSection): NormalizedSection | null {
  if (typeof raw?.sectionId !== 'number') return null;
  if (typeof raw?.courseCode !== 'string' || raw.courseCode.trim() === '') return null;

  const capacity = Number.isFinite(raw.capacity) ? Number(raw.capacity) : 0;
  const consumedSeat = Number.isFinite(raw.consumedSeat) ? Number(raw.consumedSeat) : 0;

  // The feed rooms theory and lab separately: theory uses roomName, the lab
  // component carries its own labRoomName. Tag each slot with its real room so
  // a section's lab isn't mis-attributed to its theory classroom. `||` (not
  // `??`) is deliberate and matches the JS twin — an empty (or rejected)
  // roomName falls through to roomNumber, and labRoomName back to the theory room.
  const roomName = sanitizeFeedRoom(raw.roomName) || sanitizeFeedRoom(raw.roomNumber);
  const labRoomName = sanitizeFeedRoom(raw.labRoomName) || roomName;
  const theorySlots = normalizeSlots(raw.sectionSchedule?.classSchedules, 'theory', roomName);
  const labSlots = normalizeSlots(raw.labSchedules, 'lab', labRoomName);
  const classSlots = [...theorySlots, ...labSlots];

  const midExam = normalizeExam(
    raw.sectionSchedule?.midExamDate,
    raw.sectionSchedule?.midExamStartTime,
    raw.sectionSchedule?.midExamEndTime,
  );
  const finalExam = normalizeExam(
    raw.sectionSchedule?.finalExamDate,
    raw.sectionSchedule?.finalExamStartTime,
    raw.sectionSchedule?.finalExamEndTime,
  );

  return {
    sectionId: raw.sectionId,
    courseCode: raw.courseCode.trim().toUpperCase(),
    courseName: (raw.courseName ?? '').trim(),
    credits: Number.isFinite(raw.courseCredit) ? Number(raw.courseCredit) : 0,
    sectionName: (raw.sectionName ?? '').trim(),
    capacity,
    consumedSeat,
    isFull: capacity > 0 && consumedSeat >= capacity,
    facultyInitials: sanitizeFeedFaculties(raw.faculties).toUpperCase(),
    labFacultyInitials: sanitizeFeedFaculties(raw.labFaculties).toUpperCase() || null,
    roomName,
    semesterSessionId: typeof raw.semesterSessionId === 'number' ? raw.semesterSessionId : null,
    classSlots,
    classStartDate: normalizeDateOnly(raw.sectionSchedule?.classStartDate),
    classEndDate: normalizeDateOnly(raw.sectionSchedule?.classEndDate),
    midExam,
    finalExam,
    // Kept raw: the boolean expression is the prereq module's to parse (#478),
    // and normalizing it here would put a grammar in the feed layer.
    prerequisiteCourses: (raw.prerequisiteCourses ?? '').trim(),
  };
}

/**
 * A feed faculty string as a list of initials: `"THMD, ARFB"` → `["THMD",
 * "ARFB"]`. Placeholders (`TBA`) and repeats are dropped, so an unassigned
 * section reads as an empty list.
 */
export function splitFacultyInitials(value: string | null | undefined): string[] {
  const out: string[] = [];
  for (const part of String(value ?? '').split(',')) {
    const initials = part.trim().toUpperCase();
    if (initials && initials !== 'TBA' && !out.includes(initials)) out.push(initials);
  }
  return out;
}

/**
 * Who teaches one meeting of a section, for display: never empty, `TBA`
 * standing in for anyone not yet assigned.
 *
 * A theory slot is the section's faculty. A lab slot is the lab's own list —
 * often two people, and not always including the theory faculty. Until the
 * university assigns it (the feed says `TBA`), the lab shows the theory
 * faculty plus `TBA`: a lab is run by more than one person, and the theory
 * faculty is the one already known. A source that publishes no lab faculty at
 * all (null) leaves the lab with the theory faculty, as before.
 */
export function slotFaculties(
  section: Pick<NormalizedSection, 'facultyInitials'> &
    Partial<Pick<NormalizedSection, 'labFacultyInitials'>>,
  slot: Pick<TimeSlot, 'kind'>,
): string[] {
  const theory = splitFacultyInitials(section.facultyInitials);
  const labRaw = section.labFacultyInitials ?? null;
  if (slot.kind !== 'lab' || labRaw === null) return theory.length > 0 ? theory : ['TBA'];
  const lab = splitFacultyInitials(labRaw);
  return lab.length > 0 ? lab : [...theory, 'TBA'];
}

/**
 * Parse the full feed payload. Tolerant of junk entries: anything that fails
 * normalization is reported in `dropped` rather than throwing.
 */
export function parseFeed(payload: unknown): ParseResult {
  if (!Array.isArray(payload)) return { sections: [], dropped: [] };
  const sections: NormalizedSection[] = [];
  const dropped: number[] = [];
  for (const entry of payload) {
    const normalized = normalizeSection(entry as RawSection);
    if (normalized) sections.push(normalized);
    else if (typeof (entry as RawSection)?.sectionId === 'number') {
      dropped.push((entry as RawSection).sectionId);
    }
  }
  return { sections, dropped };
}

// ---------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------

export type SectionIndex = Map<CourseCode, NormalizedSection[]>;

/** Group sections by uppercased courseCode. Sort order within a group is feed order. */
export function indexByCourse(sections: readonly NormalizedSection[]): SectionIndex {
  const out: SectionIndex = new Map();
  for (const s of sections) {
    const list = out.get(s.courseCode);
    if (list) list.push(s);
    else out.set(s.courseCode, [s]);
  }
  return out;
}

export function listCourseCodes(index: SectionIndex): CourseCode[] {
  return [...index.keys()].sort();
}

// ---------------------------------------------------------------------------
// Clash detection
// ---------------------------------------------------------------------------

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

/** True if any class slot in `a` overlaps any class slot in `b` on the same day. */
export function hasClassClash(a: NormalizedSection, b: NormalizedSection): boolean {
  if (a.sectionId === b.sectionId) return false;
  for (const sa of a.classSlots) {
    for (const sb of b.classSlots) {
      if (sa.day !== sb.day) continue;
      if (rangesOverlap(sa.startMin, sa.endMin, sb.startMin, sb.endMin)) return true;
    }
  }
  return false;
}

/** True if mid or final exams overlap (same date, overlapping times). */
export function hasExamClash(a: NormalizedSection, b: NormalizedSection): boolean {
  if (a.sectionId === b.sectionId) return false;
  const pairs: Array<[ExamSlot | null, ExamSlot | null]> = [
    [a.midExam, b.midExam],
    [a.midExam, b.finalExam],
    [a.finalExam, b.midExam],
    [a.finalExam, b.finalExam],
  ];
  for (const [x, y] of pairs) {
    if (!x || !y) continue;
    if (x.date !== y.date) continue;
    if (rangesOverlap(x.startMin, x.endMin, y.startMin, y.endMin)) return true;
  }
  return false;
}

export interface ClashReport {
  classClashes: Array<[number, number]>;
  examClashes: Array<[number, number]>;
}

/**
 * Pairwise clash report across a routine (a chosen set of sections — one per course).
 * Section pairs are reported with the smaller `sectionId` first for stable output.
 */
export function detectClashes(routine: readonly NormalizedSection[]): ClashReport {
  const classClashes: Array<[number, number]> = [];
  const examClashes: Array<[number, number]> = [];
  for (let i = 0; i < routine.length; i++) {
    for (let j = i + 1; j < routine.length; j++) {
      const a = routine[i]!;
      const b = routine[j]!;
      const pair: [number, number] =
        a.sectionId < b.sectionId ? [a.sectionId, b.sectionId] : [b.sectionId, a.sectionId];
      if (hasClassClash(a, b)) classClashes.push(pair);
      if (hasExamClash(a, b)) examClashes.push(pair);
    }
  }
  return { classClashes, examClashes };
}

export function isClashFree(routine: readonly NormalizedSection[]): boolean {
  const report = detectClashes(routine);
  return report.classClashes.length === 0 && report.examClashes.length === 0;
}

// ---------------------------------------------------------------------------
// Convenience summaries (cheap to compute, useful for UI badges)
// ---------------------------------------------------------------------------

export interface FeedSummary {
  totalSections: number;
  totalCourses: number;
  totalFaculty: number;
  semesterSessionIds: number[];
}

export function summarizeFeed(sections: readonly NormalizedSection[]): FeedSummary {
  const courses = new Set<string>();
  const faculty = new Set<string>();
  const sessions = new Set<number>();
  for (const s of sections) {
    courses.add(s.courseCode);
    if (s.facultyInitials) faculty.add(s.facultyInitials);
    if (s.semesterSessionId !== null) sessions.add(s.semesterSessionId);
  }
  return {
    totalSections: sections.length,
    totalCourses: courses.size,
    totalFaculty: faculty.size,
    semesterSessionIds: [...sessions].sort((a, b) => a - b),
  };
}
