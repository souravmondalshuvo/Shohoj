// ── js/ui/freeRoomsTab.js ─────────────────────────────────────────────────────
// Free Rooms tab. Reuses the live CONNECT feed (via connectFeedClient's 10-min
// cache) to answer "which rooms are empty on day D at time T", plus per-room
// free windows for the whole day. Pure availability logic lives in
// js/core/freeRooms.js; this file is the picker + rendering + wiring.

import { fetchConnectFeed, clearConnectFeedCache } from '../core/connectFeedClient.js';
import {
  buildRoomBusyIndex,
  busyOnDay,
  listAllRooms,
  occupantAt,
  freeRoomsAt,
  freeWindowsForRoom,
  CAMPUS_START_MIN,
  CAMPUS_END_MIN,
} from '../core/freeRooms.js';
import {
  describeSemester,
  formatSemesterDate,
  semesterCaveat,
  semesterHeadline,
  semesterIsRunning,
  todayISODate,
} from '../core/semesterIdentity.js';
import { escHtml, escAttr, REFRESH_ICON_SVG } from '../core/helpers.js';
import { registerAction } from '../core/dispatch.js';
import { onFeedUpdate, broadcastFeedResult, revalidateFeed } from './feedLive.js';
import { openModal } from './modal.js';
import { getActiveFeedSnapshot, pruneFeedSnapshotCaches } from '../core/activeFeed.js';
import { termDayNote, termDayStatus, termHasClassDates } from '../core/termCalendar.js';
import { withPhysicalRooms } from '../core/snapshotRooms.js';

const FR_DAY_ORDER = ['SATURDAY','SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY'];
const FR_DAY_SHORT = { SATURDAY:'Sat', SUNDAY:'Sun', MONDAY:'Mon', TUESDAY:'Tue', WEDNESDAY:'Wed', THURSDAY:'Thu', FRIDAY:'Fri' };
// Date.getDay() (0=Sun..6=Sat) -> canonical day name.
const FR_WEEKDAY_BY_INDEX = ['SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY'];

// Room type from the code's trailing letter: C=Classroom, L=Lab, T=Theater.
const FR_ROOM_TYPES = { C: 'Classroom', L: 'Lab', T: 'Theater' };
const FR_TYPE_FILTERS = [
  { key: 'ALL', label: 'All' },
  { key: 'C', label: 'Class' },
  { key: 'L', label: 'Lab' },
  { key: 'T', label: 'Theater' },
];
function _frRoomTypeKey(room) {
  const last = room.trim().slice(-1).toUpperCase();
  return FR_ROOM_TYPES[last] ? last : 'C';
}
function _frRoomTypeLabel(room) {
  return FR_ROOM_TYPES[_frRoomTypeKey(room)];
}
// A slot reads as a lab session if the feed tagged it 'lab', OR it's held in a
// lab room. Some lab-only courses (studios, MIC/ARC labs) stuff their whole
// session into classSchedules with a lab roomName and no labSchedules array, so
// it arrives tagged 'theory'; the room type is the reliable signal there.
function _frIsLabOccupant(room, kind) {
  return kind === 'lab' || _frRoomTypeKey(room) === 'L';
}

function _frClampMinute(m) {
  return Math.max(CAMPUS_START_MIN, Math.min(CAMPUS_END_MIN - 1, m));
}
function _frNowMinute() {
  const d = new Date();
  return _frClampMinute(d.getHours() * 60 + d.getMinutes());
}

const _frStore = {
  loading: false,
  error: null,
  source: null,
  fetchedAt: 0,
  index: null,                 // Map<room, BusyInterval[]>
  semester: null,              // SemesterIdentity of the loaded feed (#633)
  day: FR_WEEKDAY_BY_INDEX[new Date().getDay()],
  minute: _frNowMinute(),
  showAll: false,              // false = free-only view, true = all-rooms board
  roomType: 'ALL',            // type filter (all-rooms view only)
};

// A campus change supersedes a load in flight for the previous campus, the
// same way and for the same reason as the Routine tab (js/ui/routineTab.js).
let _frRefreshSeq = 0;
if (typeof window !== 'undefined') {
  window.addEventListener('shohoj:campus-changed', () => {
    _frRefreshSeq++;
    _frStore.loading = false;
    _frStore.error = null;
    _frStore.index = null;
    _frStore.semester = null;
    _frStore.source = null;
    _frStore.roomType = 'ALL';
  });
}

// ── ACTIONS ─────────────────────────────────────────────────────────────────
registerAction('freerooms:refresh',    () => _frRefresh(true));
registerAction('freerooms:clearCache', () => { clearConnectFeedCache(); _frRefresh(true); });
registerAction('freerooms:setDay',     (el) => { _frStore.day = el.dataset.day || _frStore.day; _frRerender(); });
registerAction('freerooms:now',        () => { _frStore.day = FR_WEEKDAY_BY_INDEX[new Date().getDay()]; _frStore.minute = _frNowMinute(); _frRerender(); });
registerAction('freerooms:selectRoom', (el) => {
  const room = el.dataset.room || '';
  if (!_frStore.index || !room) return;
  openModal({ title: `📍 ${room} · weekly availability`, bodyHtml: _frRoomWeekHTML(room) });
});
registerAction('freerooms:setView', (el) => {
  _frStore.showAll = el.dataset.view === 'all';
  _frRerender();
});
registerAction('freerooms:setType', (el) => {
  _frStore.roomType = el.dataset.type || 'ALL';
  _frRerender();
});

// ── DATA ──────────────────────────────────────────────────────────────────
async function _frRefresh(force = false) {
  const seq = ++_frRefreshSeq;
  _frStore.loading = true;
  _frStore.error = null;
  _frRerender();
  // A campus whose sections come from the campus database rather than a live
  // feed (js/core/activeFeed.js): the same file the Routine tab reads, from the
  // same cache slot.
  const snapshot = getActiveFeedSnapshot();
  try {
    // Any saved copy paints at once and refreshes behind it (#761).
    let feedOptions;
    if (snapshot) {
      pruneFeedSnapshotCaches();
      feedOptions = { ...snapshot.fetchOptions, forceRefresh: !!force };
    } else feedOptions = force ? { forceRefresh: true } : { staleWhileRevalidate: true };
    const result = await fetchConnectFeed(feedOptions);
    if (seq !== _frRefreshSeq) return;
    // A snapshot's room names are the university's spellings, some of which
    // are not rooms (js/core/snapshotRooms.js).
    const sections = snapshot ? withPhysicalRooms(result.sections).sections : result.sections;
    _frStore.index = buildRoomBusyIndex(sections);
    _frStore.semester = describeSemester(result.sections, todayISODate());
    _frStore.source = snapshot ? 'snapshot' : result.source;
    _frStore.fetchedAt = result.fetchedAt;
    // One fetch serves every tab: let routine/seats repaint from this result
    // instead of going stale until their own next poll. An expired copy isn't
    // worth sharing — the refresh it triggers reaches every tab.
    //
    // Not a snapshot: it is not the live feed, and the tabs listening are
    // CONNECT's.
    if (!snapshot) {
      if (result.stale) revalidateFeed();
      else broadcastFeedResult(result, _frApplyLiveFeed);
    }
  } catch (e) {
    if (seq !== _frRefreshSeq) return;
    if (snapshot) _frStore.error = 'Failed to load the section list.';
    else _frStore.error = e && e.message ? e.message : 'Failed to load Connect feed.';
  } finally {
    if (seq === _frRefreshSeq) {
      _frStore.loading = false;
      _frRerender();
    }
  }
}

// Apply a live poll (or another tab's manual refresh) in place. Skips the
// repaint while the student is typing in the time field — the store is fresh
// either way, and the next interaction repaints from it.
function _frApplyLiveFeed(result) {
  if (_frStore.loading) return; // our own refresh is mid-flight; it will win
  // The live feed is BRACU's rooms; never over a campus snapshot.
  if (getActiveFeedSnapshot()) return;
  _frStore.index = buildRoomBusyIndex(result.sections);
  _frStore.semester = describeSemester(result.sections, todayISODate());
  _frStore.source = result.source;
  _frStore.fetchedAt = result.fetchedAt;
  const time = document.getElementById('freeRoomsTime');
  if (time && document.activeElement === time) return;
  _frRerender();
}

let _frLiveSubscribed = false;
function _frGoLive() {
  if (_frLiveSubscribed) return;
  _frLiveSubscribed = true;
  onFeedUpdate(_frApplyLiveFeed);
}

// ── RENDER ──────────────────────────────────────────────────────────────────
export async function renderFreeRoomsTab() {
  const root = document.getElementById('freeRoomsContent');
  if (!root) return;
  // Subscribing starts the CONNECT poller; a snapshot campus has nothing to poll.
  if (!getActiveFeedSnapshot()) _frGoLive();
  if (!_frStore.index && !_frStore.loading && !_frStore.error) { _frRefresh(false); return; }
  _frRerender();
}

function _frRerender() {
  const root = document.getElementById('freeRoomsContent');
  if (!root) return;
  // Every interpolation goes through escHtml/escAttr.
  // nosemgrep: javascript.browser.security.insecure-innerhtml.insecure-innerhtml
  root.innerHTML = _frHtml();
  _frAttachHandlers();
}

function _frAttachHandlers() {
  const time = document.getElementById('freeRoomsTime');
  if (time) {
    time.addEventListener('input', (ev) => {
      const m = _frParseTime(ev.target.value);
      if (m !== null) { _frStore.minute = _frClampMinute(m); _frRenderResults(); }
    });
  }
}

function _frHtml() {
  if (_frStore.loading && !_frStore.index) return _frLoadingHTML();
  if (_frStore.error && !_frStore.index)   return _frErrorHTML();
  return _frMainHTML();
}

function _frLoadingHTML() {
  return `
    <div class="freerooms-tab">
      <div class="routine-skeleton" aria-hidden="true">
        <div class="rsk rsk-header"></div>
        <div class="rsk rsk-picker"></div>
        <div class="rsk rsk-block"></div>
      </div>
      <div class="routine-loading-note">${getActiveFeedSnapshot() ? 'Loading this semester’s timetable…' : 'Fetching live section data from CONNECT…'}</div>
    </div>`;
}

function _frErrorHTML() {
  return `
    <div class="freerooms-tab">
      <div class="routine-error">
        <h3>${getActiveFeedSnapshot() ? 'Couldn’t load the timetable' : 'Couldn\'t reach the Connect feed'}</h3>
        <p>${escHtml(_frStore.error || 'Unknown error.')}</p>
        <button class="btn-primary" data-action="freerooms:refresh">Try again</button>
      </div>
    </div>`;
}

function _frMainHTML() {
  return `
    <div class="freerooms-tab">
      ${_frHeaderHTML()}
      ${_frControlsHTML()}
      ${_frOutOfTermHTML()}
      ${_frNoClassDayHTML()}
      ${_frSnapshotNoteHTML()}
      <div id="freeRoomsResults">${_frResultsHTML()}</div>
    </div>`;
}

// The day a snapshot was true, "23 Sep 2026", or '' on the live feed.
function _frCapturedOn() {
  const snapshot = getActiveFeedSnapshot();
  return snapshot ? (formatSemesterDate(snapshot.capturedOn) || snapshot.capturedOn) : '';
}

// semesterCaveat speaks for CONNECT; an undated snapshot has its own reason.
function _frSemesterTitle(isSnapshot) {
  const snapshot = isSnapshot ? getActiveFeedSnapshot() : null;
  return snapshot && !termHasClassDates(snapshot)
    ? "Shohoj does not have this semester's class dates yet."
    : semesterCaveat(_frStore.semester);
}

function _frHeaderHTML() {
  const snapshot = _frStore.source === 'snapshot';
  const sourceLabel = ({ live: 'Live', cache: 'Cached', fallback: 'Offline cache', snapshot: `As of ${_frCapturedOn()}` })[_frStore.source] || '—';
  const age = _frAgeLabel(_frStore.fetchedAt);
  // A snapshot's fetch time says nothing about when it was true (same reason
  // as the Routine tab's badge), so it shows its capture date and no age.
  const badgeText = snapshot ? sourceLabel : `${sourceLabel} · ${age}`;
  const badgeTitle = snapshot
    ? `Source: the university's published timetable as it stood on ${_frCapturedOn()}. It is not live and has not been updated since.`
    : `Source: ${sourceLabel} • Updated ${age}`;
  return `
    <div class="routine-header">
      <div class="routine-header-left">
        <h3>🚪 Free Rooms</h3>
        <span class="routine-source-badge routine-source--${_frStore.source || 'unknown'}" title="${escAttr(badgeTitle)}">
          ${escHtml(badgeText)}
        </span>
        ${_frStore.semester ? `<span class="routine-semester-badge routine-semester--${escAttr(_frStore.semester.status)}" title="${escAttr(_frSemesterTitle(snapshot))}" data-testid="freerooms-semester">${escHtml(semesterHeadline(_frStore.semester))}</span>` : ''}
      </div>
      <div class="routine-header-right">
        ${snapshot ? '' : `<button class="btn-secondary btn-sm" data-action="freerooms:refresh" title="Re-fetch from CONNECT now">${REFRESH_ICON_SVG} Refresh</button>`}
      </div>
    </div>`;
}

// "Free" is a claim about a room right now, and a snapshot can only say what
// the timetable looked like on one day. Unlike a routine — where a stale
// faculty name is an inconvenience — a wrong answer here sends someone to a
// room with a class in it, so the limits are stated on the page every time,
// not behind a hover.
function _frSnapshotNoteHTML() {
  const snapshot = getActiveFeedSnapshot();
  if (!snapshot || _frStore.source !== 'snapshot') return '';
  const untimed = snapshot.untimedCount > 0
    ? ` ${snapshot.untimedCount} sections had no published room or time and are not counted.`
    : '';
  return `
    <p class="freerooms-outofterm" role="status" data-testid="freerooms-snapshot-note">
      Worked out from the class timetable as the university published it on
      ${escHtml(_frCapturedOn())}, not updated since. Rooms are reassigned and sections
      added after that, and bookings, exams and make-up classes never appear in a
      timetable — so a room shown free may have a class in it.${escHtml(untimed)}
    </p>`;
}

// A holiday, or a weekday whose classes have already ended: the term is
// running, so _frOutOfTermHTML stays quiet, but the weekly timetable these
// rooms are read off is not today's (js/core/termCalendar.js).
function _frNoClassDayHTML() {
  const snapshot = getActiveFeedSnapshot();
  if (!snapshot || _frStore.source !== 'snapshot') return '';
  const today = termDayStatus(todayISODate(), snapshot);
  if (today.phase !== 'off') return '';
  const note = termDayNote(today, snapshot, (date) => formatSemesterDate(date) || date);
  return `
    <p class="freerooms-outofterm" role="status" data-testid="freerooms-no-class-day">
      ${escHtml(note)} The rooms below are an ordinary week's timetable, not today's.
    </p>`;
}

// Occupancy is a claim about now, so it is the one answer on this tab that is
// wrong rather than merely stale when the feed carries a semester that is not
// running (#633). Same wording as the shell's RoomsRoute.
function _frOutOfTermHTML() {
  const sem = _frStore.semester;
  if (!sem || semesterIsRunning(sem)) return '';
  // A snapshot can be out before its term's dates are. That is a gap in what
  // Shohoj knows, not a semester known to be over or yet to start.
  const snapshot = _frStore.source === 'snapshot' ? getActiveFeedSnapshot() : null;
  if (snapshot && !termHasClassDates(snapshot)) {
    return `
    <p class="freerooms-outofterm" role="status" data-testid="freerooms-out-of-term">
      These rooms are read off ${escHtml(semesterHeadline(sem))}, and Shohoj does not have that
      semester's class dates yet, so it cannot tell whether these classes are running today.
    </p>`;
  }
  return `
    <p class="freerooms-outofterm" role="status" data-testid="freerooms-out-of-term">
      These rooms are read off ${escHtml(semesterHeadline(sem))}, which is not the semester
      running right now — a room shown free may well have a class in it today.
      ${escHtml(semesterCaveat(sem))}
    </p>`;
}

function _frControlsHTML() {
  const dayChips = FR_DAY_ORDER.map(d =>
    `<button class="freerooms-day ${d === _frStore.day ? 'is-active' : ''}" data-action="freerooms:setDay" data-day="${d}" aria-pressed="${d === _frStore.day ? 'true' : 'false'}">${escHtml(FR_DAY_SHORT[d])}</button>`
  ).join('');
  const viewToggle = `
    <div class="freerooms-view" role="group" aria-label="View">
      <button class="freerooms-view-btn ${!_frStore.showAll ? 'is-active' : ''}" data-action="freerooms:setView" data-view="free" aria-pressed="${!_frStore.showAll}">Free only</button>
      <button class="freerooms-view-btn ${_frStore.showAll ? 'is-active' : ''}" data-action="freerooms:setView" data-view="all" aria-pressed="${_frStore.showAll}">All rooms</button>
    </div>`;
  // Class / Lab / Theater is read off the last letter of a BRACU room code.
  // Another campus's codes do not follow that scheme, so the filter is not
  // offered rather than sorting every room into "Class".
  const typeFilter = (_frStore.showAll && _frStore.source !== 'snapshot') ? `
    <div class="freerooms-types" role="group" aria-label="Room type">
      ${FR_TYPE_FILTERS.map(t =>
        `<button class="freerooms-type ${_frStore.roomType === t.key ? 'is-active' : ''}" data-action="freerooms:setType" data-type="${t.key}" aria-pressed="${_frStore.roomType === t.key}">${escHtml(t.label)}</button>`
      ).join('')}
    </div>` : '';
  return `
    <div class="freerooms-controls">
      <div class="freerooms-days" role="group" aria-label="Day">${dayChips}</div>
      <div class="freerooms-time-wrap">
        <label class="freerooms-time-label" for="freeRoomsTime">at</label>
        <input type="time" id="freeRoomsTime" class="freerooms-time" value="${escAttr(_frHhmm24(_frStore.minute))}"
               min="${_frHhmm24(CAMPUS_START_MIN)}" max="${_frHhmm24(CAMPUS_END_MIN - 1)}" />
        <button class="btn-secondary btn-sm" data-action="freerooms:now" title="Jump to right now">Now</button>
      </div>
    </div>
    <div class="freerooms-controls freerooms-controls--view">
      ${viewToggle}
      ${typeFilter}
    </div>`;
}

function _frResultsHTML() {
  if (!_frStore.index) return '';
  return _frStore.showAll ? _frAllRoomsHTML() : _frFreeOnlyHTML();
}

function _frFreeOnlyHTML() {
  const free = freeRoomsAt(_frStore.index, _frStore.day, _frStore.minute);
  const when = `${FR_DAY_SHORT[_frStore.day]} ${_frMin2hhmm(_frStore.minute)}`;
  if (free.length === 0) {
    return `<div class="freerooms-empty">No rooms are free at ${escHtml(when)}.</div>`;
  }
  const cards = free.map(room => _frRoomCardHTML(room)).join('');
  return `
    <div class="freerooms-summary">${free.length} room${free.length === 1 ? '' : 's'} free · ${escHtml(when)}</div>
    <div class="freerooms-grid">${cards}</div>`;
}

function _frAllRoomsHTML() {
  const all = listAllRooms(_frStore.index);
  const rooms = _frStore.roomType === 'ALL'
    ? all
    : all.filter(r => _frRoomTypeKey(r) === _frStore.roomType);
  const when = `${FR_DAY_SHORT[_frStore.day]} ${_frMin2hhmm(_frStore.minute)}`;
  if (rooms.length === 0) {
    return `<div class="freerooms-empty">No rooms match this filter.</div>`;
  }
  const freeCount = rooms.filter(r => !occupantAt(_frStore.index, r, _frStore.day, _frStore.minute)).length;
  const cards = rooms.map(room => _frRoomCardHTML(room)).join('');
  return `
    <div class="freerooms-summary">${rooms.length} room${rooms.length === 1 ? '' : 's'} · ${freeCount} free · ${escHtml(when)}</div>
    <div class="freerooms-grid">${cards}</div>`;
}

function _frRenderResults() {
  const el = document.getElementById('freeRoomsResults');
  // nosemgrep: javascript.browser.security.insecure-innerhtml.insecure-innerhtml
  if (el) el.innerHTML = _frResultsHTML();
}

function _frRoomCardHTML(room) {
  const occ = occupantAt(_frStore.index, room, _frStore.day, _frStore.minute);
  let stateClass, statusLabel;
  if (!occ) {
    const until = _frFreeUntil(room);
    stateClass = 'is-free';
    statusLabel = (until === null || until >= CAMPUS_END_MIN)
      ? 'free rest of day'
      : `free until ${_frMin2hhmm(until)}`;
  } else {
    const isLab = _frIsLabOccupant(room, occ.kind);
    stateClass = isLab ? 'is-lab' : 'is-class';
    const sec = occ.sectionName ? `${occ.courseCode} Section ${occ.sectionName}` : occ.courseCode;
    statusLabel = `${isLab ? 'in lab' : 'in class'} · ${sec} · until ${_frMin2hhmm(occ.endMin)}`;
  }
  return `
    <button type="button" class="freerooms-card ${stateClass}" data-action="freerooms:selectRoom" data-room="${escAttr(room)}" aria-haspopup="dialog" title="${escAttr(room)} — view weekly availability">
      <span class="freerooms-card-room">${escHtml(room)}${_frStore.source === 'snapshot' ? '' : `<span class="freerooms-card-type">${escHtml(_frRoomTypeLabel(room))}</span>`}</span>
      <span class="freerooms-card-until">${escHtml(statusLabel)}</span>
    </button>`;
}

// Chronological free + busy segments for one day, clamped to campus hours and
// sorted by start (free before busy when they touch at a boundary). Free windows
// are the merged complement; busy segments carry the occupying course/section.
function _frDayTimeline(room, day) {
  const free = freeWindowsForRoom(_frStore.index, room, day)
    .map(w => ({ startMin: w.startMin, endMin: w.endMin, busy: false, label: 'free' }));
  const busy = busyOnDay(_frStore.index, room, day)
    .map(i => {
      const sec = i.sectionName ? `${i.courseCode} Section ${i.sectionName}` : i.courseCode;
      const isLab = _frIsLabOccupant(room, i.kind);
      return {
        startMin: Math.max(i.startMin, CAMPUS_START_MIN),
        endMin: Math.min(i.endMin, CAMPUS_END_MIN),
        busy: true,
        lab: isLab,
        label: isLab ? `${sec} · lab` : sec,
      };
    })
    .filter(s => s.endMin > s.startMin);
  return [...free, ...busy].sort((a, b) => (a.startMin - b.startMin) || (a.busy ? 1 : -1));
}

// Body HTML for the room's weekly-availability modal: a free/busy timeline per
// day, with the currently-selected day highlighted.
function _frRoomWeekHTML(room) {
  const rows = FR_DAY_ORDER.map(day => {
    const segs = _frDayTimeline(room, day);
    const active = day === _frStore.day;
    const segHtml = segs.length === 0
      ? `<li class="freerooms-seg freerooms-seg--none">No class data</li>`
      : segs.map(s => {
          const cls = !s.busy ? 'freerooms-seg--free' : (s.lab ? 'freerooms-seg--lab' : 'freerooms-seg--busy');
          return `<li class="freerooms-seg ${cls}">
             <span class="freerooms-seg-time">${escHtml(_frMin2hhmm(s.startMin))} – ${escHtml(_frMin2hhmm(s.endMin))}</span>
             <span class="freerooms-seg-label">${escHtml(s.label)}</span>
           </li>`;
        }).join('');
    return `
      <div class="freerooms-day-row ${active ? 'is-active' : ''}">
        <div class="freerooms-day-name">${escHtml(FR_DAY_SHORT[day])}</div>
        <ul class="freerooms-day-segs">${segHtml}</ul>
      </div>`;
  }).join('');
  return `<div class="freerooms-week">${rows}</div>`;
}

// Minute the room's current free window ends at, or null if not free now.
function _frFreeUntil(room) {
  const windows = freeWindowsForRoom(_frStore.index, room, _frStore.day);
  const w = windows.find(x => _frStore.minute >= x.startMin && _frStore.minute < x.endMin);
  return w ? w.endMin : null;
}

// ── TIME HELPERS ──────────────────────────────────────────────────────────
function _frParseTime(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value || '');
  if (!m) return null;
  const min = Number(m[1]) * 60 + Number(m[2]);
  return Number.isFinite(min) ? min : null;
}
function _frHhmm24(min) {
  const h = Math.floor(min / 60), mm = min % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
function _frMin2hhmm(min) {
  const h = Math.floor(min / 60), mm = min % 60;
  const hh = ((h + 11) % 12) + 1;
  const ampm = h < 12 ? 'AM' : 'PM';
  return `${hh}:${String(mm).padStart(2, '0')} ${ampm}`;
}
function _frAgeLabel(fetchedAt) {
  if (!fetchedAt) return 'just now';
  const diff = Date.now() - fetchedAt;
  if (diff < 60_000)     return 'just now';
  if (diff < 3_600_000)  return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} hr ago`;
  return new Date(fetchedAt).toLocaleString();
}
