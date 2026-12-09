// Twin of src/core/connectFeed.ts — hand-maintained, not generated.
// src/core/connectFeed.ts is the source of truth: change it there first, then mirror the
// change here. tests/twinParity.test.js fails if the two drift.
//
// Pure helpers for parsing and reasoning about the live BRACU CONNECT section
// data served by `usis-cdn.eniamza.com/connect.json`. I/O-free on purpose —
// fetch/cache live in the runtime client.

const WEEKDAYS = new Set([
    'SATURDAY',
    'SUNDAY',
    'MONDAY',
    'TUESDAY',
    'WEDNESDAY',
    'THURSDAY',
    'FRIDAY',
]);

export function parseTimeToMinutes(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
    return hours * 60 + minutes;
}

function normalizeDay(value) {
    if (typeof value !== 'string') return null;
    const upper = value.trim().toUpperCase();
    return WEEKDAYS.has(upper) ? upper : null;
}

// Untrusted free text (#1040). The CONNECT feed is a third-party mirror, and
// its room and faculty strings reach the Routine, Seats and Free Rooms tabs AND
// the Shohoj Assistant's tool results (worker/assistant.js parses the feed with
// this module). A tampered feed could plant instructions there for the model
// to read as trusted tool output, so these fields are held to the shape real
// values have and anything else is dropped. Measured: every room and faculty
// value in the live feed and in every campus snapshot passes. Widen a pattern
// only for a real value it rejects.
const FEED_ROOM_MAX = 96;
const FEED_FACULTY_MAX = 64;
const FEED_LIST_MAX = 8;
const ROOM_WORD = String.raw`\(?[A-Za-z0-9][A-Za-z0-9_-]*(?:\([A-Za-z0-9]{1,3}\))?\)?`;
// A word of a multi-word name starts with a capital or a digit, as real names
// do ("Syndicate Hall"); lowercase prose does not.
const ROOM_NAME_WORD = String.raw`\(?[A-Z0-9][A-Za-z0-9_-]*(?:\([A-Za-z0-9]{1,3}\))?\)?`;
const ROOM_DAY_PREFIX = String.raw`(?:SAT|SUN|MON|TUE|WED|THU|FRI) \d{1,2}:\d{0,2}[AP]M: `;
const ROOM_TOKEN = new RegExp(
    `^(?:${ROOM_DAY_PREFIX})?(?:${ROOM_WORD}|${ROOM_NAME_WORD}(?: ${ROOM_NAME_WORD}){1,4})$`,
);
// scripts/campus_feed.mjs NO_ROOM: a snapshot's roomless meeting beside roomed ones.
const ROOM_NONE = 'No room';
const ROOM_CHARS = /^[A-Za-z0-9 ()_:;·-]*$/;
const ROOM_SEPARATOR = / · |; /;
const FACULTY_TOKEN = /^[A-Za-z0-9]+(?:[-./][A-Za-z0-9]+)?$/;
const FACULTY_TOKEN_MAX = 12;
const FACULTY_CHARS = /^[A-Za-z0-9,./ -]*$/;

// A feed room value if it looks like real rooms, else ''.
export function sanitizeFeedRoom(value) {
    if (typeof value !== 'string') return '';
    const room = value.trim();
    if (room === '' || room.length > FEED_ROOM_MAX || !ROOM_CHARS.test(room)) return '';
    const tokens = room.split(ROOM_SEPARATOR);
    if (tokens.length > FEED_LIST_MAX) return '';
    return tokens.every((t) => t === ROOM_NONE || ROOM_TOKEN.test(t)) ? room : '';
}

// A feed faculty list if it looks like real initials, else ''. As written —
// callers upper-case it.
export function sanitizeFeedFaculties(value) {
    if (typeof value !== 'string') return '';
    const list = value.trim();
    if (list === '' || list.length > FEED_FACULTY_MAX || !FACULTY_CHARS.test(list)) return '';
    const tokens = list.split(',').map((t) => t.trim());
    if (tokens.length > FEED_LIST_MAX) return '';
    const ok = tokens.every((t) => t.length <= FACULTY_TOKEN_MAX && FACULTY_TOKEN.test(t));
    return ok ? list : '';
}

function normalizeSlots(raw, kind, room) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const slot of raw) {
        const day = normalizeDay(slot && slot.day);
        const startMin = parseTimeToMinutes(slot && slot.startTime);
        const endMin = parseTimeToMinutes(slot && slot.endTime);
        if (day === null || startMin === null || endMin === null) continue;
        if (endMin <= startMin) continue;
        // A meeting may name its own room (a campus-database snapshot, where a
        // section's days meet in different rooms); otherwise the section's.
        const own = sanitizeFeedRoom(slot && slot.roomName);
        out.push({ day, startMin, endMin, kind, room: own || room });
    }
    return out;
}

function normalizeDateOnly(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function normalizeExam(date, start, end) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const startMin = parseTimeToMinutes(start);
    const endMin = parseTimeToMinutes(end);
    if (startMin === null || endMin === null || endMin <= startMin) return null;
    return { date, startMin, endMin };
}

export function normalizeSection(raw) {
    if (!raw || typeof raw.sectionId !== 'number') return null;
    if (typeof raw.courseCode !== 'string' || raw.courseCode.trim() === '') return null;

    const capacity = Number.isFinite(raw.capacity) ? Number(raw.capacity) : 0;
    const consumedSeat = Number.isFinite(raw.consumedSeat) ? Number(raw.consumedSeat) : 0;

    const schedule = raw.sectionSchedule || null;
    // The feed rooms theory and lab separately: theory uses roomName, the lab
    // component carries its own labRoomName. Tag each slot with its real room
    // so a section's lab isn't mis-attributed to its theory classroom.
    // An empty or rejected roomName falls through to roomNumber.
    const roomName = sanitizeFeedRoom(raw.roomName) || sanitizeFeedRoom(raw.roomNumber);
    const labRoomName = sanitizeFeedRoom(raw.labRoomName) || roomName;
    const theorySlots = normalizeSlots(schedule && schedule.classSchedules, 'theory', roomName);
    const labSlots = normalizeSlots(raw.labSchedules, 'lab', labRoomName);
    const classSlots = theorySlots.concat(labSlots);

    const midExam = schedule
        ? normalizeExam(schedule.midExamDate, schedule.midExamStartTime, schedule.midExamEndTime)
        : null;
    const finalExam = schedule
        ? normalizeExam(schedule.finalExamDate, schedule.finalExamStartTime, schedule.finalExamEndTime)
        : null;

    return {
        sectionId: raw.sectionId,
        courseCode: raw.courseCode.trim().toUpperCase(),
        courseName: (raw.courseName || '').trim(),
        credits: Number.isFinite(raw.courseCredit) ? Number(raw.courseCredit) : 0,
        sectionName: (raw.sectionName || '').trim(),
        capacity,
        consumedSeat,
        isFull: capacity > 0 && consumedSeat >= capacity,
        facultyInitials: sanitizeFeedFaculties(raw.faculties).toUpperCase(),
        // The lab's own faculty list ("THMD,ARFB", or "TBA" until assigned);
        // null when the feed publishes none. Read through slotFaculties.
        labFacultyInitials: sanitizeFeedFaculties(raw.labFaculties).toUpperCase() || null,
        roomName,
        semesterSessionId:
            typeof raw.semesterSessionId === 'number' ? raw.semesterSessionId : null,
        classSlots,
        classStartDate: normalizeDateOnly(schedule && schedule.classStartDate),
        classEndDate: normalizeDateOnly(schedule && schedule.classEndDate),
        midExam,
        finalExam,
        // Kept raw: the boolean expression is the prereq module's to parse
        // (#478), and normalizing it here would put a grammar in the feed layer.
        prerequisiteCourses: (raw.prerequisiteCourses ?? '').trim(),
    };
}

// A feed faculty string as a list of initials: "THMD, ARFB" → ["THMD", "ARFB"].
// Placeholders (TBA) and repeats are dropped, so an unassigned section reads as
// an empty list.
export function splitFacultyInitials(value) {
    const out = [];
    for (const part of String(value ?? '').split(',')) {
        const initials = part.trim().toUpperCase();
        if (initials && initials !== 'TBA' && !out.includes(initials)) out.push(initials);
    }
    return out;
}

// Who teaches one meeting of a section, for display: never empty, TBA standing
// in for anyone not yet assigned. A theory slot is the section's faculty; a lab
// slot is the lab's own list — often two people, not always including the
// theory faculty. Until the university assigns it (TBA), the lab shows the
// theory faculty plus TBA. A source with no lab faculty at all (null) leaves
// the lab with the theory faculty, as before.
export function slotFaculties(section, slot) {
    const theory = splitFacultyInitials(section.facultyInitials);
    const labRaw = section.labFacultyInitials ?? null;
    if (slot.kind !== 'lab' || labRaw === null) return theory.length > 0 ? theory : ['TBA'];
    const lab = splitFacultyInitials(labRaw);
    return lab.length > 0 ? lab : [...theory, 'TBA'];
}

export function parseFeed(payload) {
    if (!Array.isArray(payload)) return { sections: [], dropped: [] };
    const sections = [];
    const dropped = [];
    for (const entry of payload) {
        const normalized = normalizeSection(entry);
        if (normalized) sections.push(normalized);
        else if (entry && typeof entry.sectionId === 'number') {
            dropped.push(entry.sectionId);
        }
    }
    return { sections, dropped };
}

export function indexByCourse(sections) {
    const out = new Map();
    for (const s of sections) {
        const list = out.get(s.courseCode);
        if (list) list.push(s);
        else out.set(s.courseCode, [s]);
    }
    return out;
}

export function listCourseCodes(index) {
    return Array.from(index.keys()).sort();
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
    return aStart < bEnd && bStart < aEnd;
}

export function hasClassClash(a, b) {
    if (a.sectionId === b.sectionId) return false;
    for (const sa of a.classSlots) {
        for (const sb of b.classSlots) {
            if (sa.day !== sb.day) continue;
            if (rangesOverlap(sa.startMin, sa.endMin, sb.startMin, sb.endMin)) return true;
        }
    }
    return false;
}

export function hasExamClash(a, b) {
    if (a.sectionId === b.sectionId) return false;
    const pairs = [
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

export function detectClashes(routine) {
    const classClashes = [];
    const examClashes = [];
    for (let i = 0; i < routine.length; i++) {
        for (let j = i + 1; j < routine.length; j++) {
            const a = routine[i];
            const b = routine[j];
            const pair = a.sectionId < b.sectionId
                ? [a.sectionId, b.sectionId]
                : [b.sectionId, a.sectionId];
            if (hasClassClash(a, b)) classClashes.push(pair);
            if (hasExamClash(a, b)) examClashes.push(pair);
        }
    }
    return { classClashes, examClashes };
}

export function isClashFree(routine) {
    const report = detectClashes(routine);
    return report.classClashes.length === 0 && report.examClashes.length === 0;
}

export function summarizeFeed(sections) {
    const courses = new Set();
    const faculty = new Set();
    const sessions = new Set();
    for (const s of sections) {
        courses.add(s.courseCode);
        if (s.facultyInitials) faculty.add(s.facultyInitials);
        if (s.semesterSessionId !== null) sessions.add(s.semesterSessionId);
    }
    return {
        totalSections: sections.length,
        totalCourses: courses.size,
        totalFaculty: faculty.size,
        semesterSessionIds: Array.from(sessions).sort((a, b) => a - b),
    };
}
