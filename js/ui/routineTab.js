// ── js/ui/routineTab.js ───────────────────────────────────────────────────────
// Routine Builder tab. Pulls live BRACU CONNECT section data via the
// connectFeedClient (10-min cache), lets the student pick courses + sections,
// and flags class/exam clashes in real time. Weekly grid + auto-suggest land
// in a follow-up PR; this iteration ships the picker + section rows + clash
// highlighting + a source/age badge that's honest about freshness.

import { fetchConnectFeed, clearConnectFeedCache } from '../core/connectFeedClient.js';
import { indexByCourse, hasClassClash, hasExamClash, parseFeed, slotFaculties } from '../core/connectFeed.js';
import { parseConnectSchedule, picksFromImport } from '../core/connectScheduleImport.js';
import {
  archiveCacheKey,
  archiveGapNotice,
  archivePayloadUrl,
  fetchArchiveListing,
} from '../core/semesterArchive.js';
import {
  describeSemester,
  formatSemesterDate,
  semesterCaveat,
  semesterNameFromSessionId,
  semesterHeadline,
  semesterIsRunning,
  todayISODate,
} from '../core/semesterIdentity.js';
import { buildRoutineICS } from '../core/calendarExport.js';
import { termExamNote, termHasClassDates } from '../core/termCalendar.js';
import qrcode from 'qrcode-generator';
import {
  emptyRoutineBook,
  emptyRoutineState,
  readRoutineBook,
  routineForSession,
  serializeRoutineBook,
  withRoutineForSession,
  pickCourse,
  pickSection,
  unpickCourse,
  clearRoutine,
  pickedCourseCodes,
  selectedSections,
  buildClashMap,
  summarizeRoutine,
  encodeRoutinePicks,
  decodeRoutinePicks,
} from '../core/routineState.js';
import { computeGridLayout } from '../core/routineGrid.js';
import {
  SECTION_SORT_MODES,
  seatsLeft,
  sectionPassesFilters,
  sortRoutineSections,
} from '../core/routineSectionList.js';
import {
  RATING_CACHE_KEY,
  buildFacultyRatingMap,
  getRatingForSection,
  formatRatingScore,
  parseRatingCache,
  serializeRatingCache,
} from '../core/routineFaculty.js';
import { fetchRecentReviews, aggregateByFaculty } from '../core/reviews.js';
import {
  ROUTINE_GAP_WEIGHT,
  formatGapMinutes,
  suggestCombinations,
} from '../core/routineSuggestions.js';
import { resolvePlanImport, summarizePlanImport } from '../core/routinePlannerImport.js';
import { buildExportPlan, paintExportPlan, exportFileName } from '../core/routineExport.js';
import { escHtml, escAttr, REFRESH_ICON_SVG } from '../core/helpers.js';
import { registerAction } from '../core/dispatch.js';
import { onFeedUpdate, broadcastFeedResult, revalidateFeed } from './feedLive.js';
import { saveState } from '../core/state.js';
import { getActiveFeedSnapshot, pruneFeedSnapshotCaches } from '../core/activeFeed.js';

// Named ROUTINE_STORAGE_KEY (not STORAGE_KEY) to avoid colliding with
// js/core/state.js's STORAGE_KEY once build3.py concatenates every module
// into a single scope — a duplicate top-level `const` is a hard parse error
// that takes down the whole bundle.
const ROUTINE_STORAGE_KEY = 'shohoj_routine_v1';
const DAY_ORDER   = ['SATURDAY','SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY'];
const DAY_SHORT   = { SATURDAY:'Sat', SUNDAY:'Sun', MONDAY:'Mon', TUESDAY:'Tue', WEDNESDAY:'Wed', THURSDAY:'Thu', FRIDAY:'Fri' };
// Date.getDay() (0=Sun..6=Sat) -> canonical day name, for the "today" marker.
const WEEKDAY_BY_INDEX = ['SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY'];
// Grid row height in px; one row = layout.rowMinutes. Kept in one place so the
// grid template and the current-time line agree.
const ROW_PX = 14;

// Where the Worker lives, or null on a build with no cloud config. Read at call
// time rather than captured: the runtime config script sets it before the app
// boots, but a stub build leaves it unset and the switcher must simply not appear.
function _workerUrl() {
  const u = typeof window !== 'undefined' ? window._shohoj_papers_worker_url : null;
  return typeof u === 'string' && u.startsWith('http') ? u : null;
}

/** Remembered choice of semester. Absent or unparseable means the live feed. */
// The one semester that is not a semester: a pasted CONNECT schedule. It may
// describe a term the feed never carried and we never archived, so it is a
// sibling of the session ids rather than one of them (#633).
const IMPORTED_SESSION = 'imported';

// The student's own timetable, as pasted. Not a cache of anything public, so it
// is personal data and listed as such in personalData.js.
const ROUTINE_IMPORT_KEY = 'shohoj_routine_import_v1';

function _restoreImportedSections() {
  try {
    const raw = localStorage.getItem(ROUTINE_IMPORT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.sections) ? parsed.sections : [];
  } catch { return []; }
}

function _persistImportedSections(sections) {
  try { localStorage.setItem(ROUTINE_IMPORT_KEY, JSON.stringify({ sections })); }
  catch { /* storage disabled — the paste won't survive a reload */ }
}

const SEMESTER_CHOICE_KEY = 'shohoj_routine_semester';

function _restoreSemesterChoice() {
  try {
    const raw = localStorage.getItem(SEMESTER_CHOICE_KEY);
    if (raw === IMPORTED_SESSION) return IMPORTED_SESSION;
    const n = raw === null ? NaN : Number.parseInt(raw, 10);
    return Number.isInteger(n) ? n : null;
  } catch {
    return null;
  }
}

function _rememberSemesterChoice(sessionId) {
  try {
    if (sessionId === null) localStorage.removeItem(SEMESTER_CHOICE_KEY);
    else localStorage.setItem(SEMESTER_CHOICE_KEY, String(sessionId));
  } catch { /* storage disabled — the choice just won't survive a reload */ }
}

// A campus on a snapshot has one timetable: its own. The semester switcher and
// the CONNECT paste are both BRACU's — the archive holds CONNECT semesters and
// the paste parses CONNECT's page — so a choice remembered from either (an
// admin who viewed BRACU first, say) must not be applied to another campus's
// sections. Read through this rather than _store.chosenSession wherever the
// answer decides WHICH sections are shown.
function _session() {
  return getActiveFeedSnapshot() ? null : _store.chosenSession;
}

const _store = {
  loading: false,
  error: null,
  source: null,        // 'live' | 'cache' | 'fallback'
  fetchedAt: 0,
  semester: null,      // SemesterIdentity for the loaded feed, or null before first load
  archived: [],        // Semesters the Worker kept (#633); empty ⇒ no switcher
  imported: _restoreImportedSections(), // raw sections from a pasted CONNECT schedule
  importOpen: false,   // the paste box
  importNote: '',      // what the last paste could and could not read
  chosenSession: _restoreSemesterChoice(), // null ⇒ live feed; a session id ⇒ one from the archive

  index: null,         // Map<courseCode, NormalizedSection[]>
  courseCodes: [],
  routine: _restoreRoutine(),
  query: '',
  ratingMap: new Map(), // initials -> FacultyRating (built from reviews)
  ratingLoaded: false,
  suggestionsOpen: false,
  suggestionsResult: null, // SuggestionsResult or null
  planImportNote: '',      // last "Import from Planner" summary message
  sortMode: 'section',     // 'section' | 'faculty' | 'seats' | 'time'
  expanded: new Set(),     // courseCodes the user re-opened after picking a section
  hideClashing: false,     // hide (vs. dim) sections that clash with current picks
  shareNote: '',           // transient "link copied" feedback
  qrOpen: false,           // QR-of-share-link panel toggled open
  pendingShare: _captureSharePayload(), // ?routine=… from a shared link, applied once the feed loads
  suggestActive: -1,       // keyboard-highlighted index in the course-search dropdown (-1 = none)
  // `noEarly/noEvening/avoidDays` hard-filter the section list + suggester;
  // `compact` is a suggest-only ranking preference (prefer fewer idle gaps).
  filters: { noEarly: false, noEvening: false, avoidDays: [], compact: true },
};



// Curated, well-separated hues for course blocks, ordered so consecutive
// courses land far apart on the wheel. Red (~0/360) is deliberately absent —
// it's reserved for clash highlighting.
const COURSE_HUES = [210, 160, 275, 40, 190, 320, 95, 250, 130, 300];

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

// The Firestore hook caps at Math.min(n, 1000) (js/auth/firebase.js), so 1000
// is the real ceiling — asking for more just gets clamped.
const REVIEWS_FETCH_LIMIT = 1000;

// Every semester's picks, read once. A routine is picks against ONE semester's
// sections, and the codes carry across while the section ids do not (#633).
function _restoreRoutineBook() {
  try {
    const raw = localStorage.getItem(ROUTINE_STORAGE_KEY);
    return raw ? readRoutineBook(JSON.parse(raw)) : emptyRoutineBook();
  } catch { return emptyRoutineBook(); }
}

function _restoreRoutine() {
  return routineForSession(_restoreRoutineBook(), _restoreSemesterChoice());
}

function _persistRoutine() {
  try {
    // Re-read rather than holding the book in the store: another tab may have
    // written a different semester since, and this must not clobber it.
    const book = withRoutineForSession(
      _restoreRoutineBook(),
      _session(),
      _store.routine,
    );
    localStorage.setItem(ROUTINE_STORAGE_KEY, JSON.stringify(serializeRoutineBook(book)));
  }
  catch {}
  // The routine travels in the cloud snapshot now (#627). Picking a section
  // touches no calculator state, so without this nothing would ever push it and
  // the routine would still be stranded on one device.
  saveState();
}

// Read a `?routine=…` shared-link payload once at startup and strip it from the
// URL (keeping the hash) so a later refresh can't re-apply and clobber edits.
// The payload is held until the feed loads, then validated + applied.
function _captureSharePayload() {
  try {
    if (typeof location === 'undefined') return null;
    const params = new URLSearchParams(location.search);
    const raw = params.get('routine');
    if (!raw) return null;
    if (typeof history !== 'undefined' && history.replaceState) {
      history.replaceState(null, '', location.pathname + location.hash);
    }
    return raw;
  } catch { return null; }
}

// The sections in the store are the previous campus's, and so is the routine
// read against them. Drop both; main.js re-enters the open tab on the same
// event, which reloads from the new campus's feed.
if (typeof window !== 'undefined') {
  window.addEventListener('shohoj:campus-changed', () => {
    _store.index = null;
    _store.courseCodes = [];
    _store.error = null;
    _store.semester = null;
    _store.source = null;
    _store.importOpen = false;
    _store.suggestionsOpen = false;
    _store.suggestionsResult = null;
    _store.expanded = new Set();
    _dataVersion++;
    // Supersede a load already in flight for the previous campus, and let the
    // tab start a new one: renderRoutineTab only loads when nothing is loading.
    _refreshSeq++;
    _store.loading = false;
    // Faculty ratings are the previous campus's too, and the same initials can
    // be a different lecturer at another university.
    _store.ratingMap = new Map();
    _store.ratingLoaded = false;
    try { localStorage.removeItem(RATING_CACHE_KEY); } catch { /* storage disabled */ }
    _store.routine = routineForSession(_restoreRoutineBook(), _session());
  });
}

// ── ACTIONS (delegated via dispatch.js) ─────────────────────────────────────
registerAction('routine:refresh',     () => _refresh(true));
registerAction('routine:clearCache',  () => { clearConnectFeedCache(); _refresh(true); });
registerAction('routine:addCourse',   (el) => _addCourseFromInput(el));
registerAction('routine:removeCourse',(el) => _onRemoveCourse(el.dataset.code));
registerAction('routine:pickSection', (el) => _onPickSection(el.dataset.code, Number(el.dataset.sid)));
registerAction('routine:unpickSection',(el) => _onUnpickSection(el.dataset.code));
registerAction('routine:clearAll',    () => { _onClearAll(); _flashNote('✓ Routine cleared'); });
registerAction('routine:addFromSuggest', (el) => _onAddCourseFromSuggest(el.dataset.code));
registerAction('routine:importPlan',  () => _onImportPlan());
registerAction('routine:toggleConnectImport', () => { _onConnectImportClick(); });
registerAction('routine:cancelConnectImport', () => { _store.importOpen = false; _rerender(); });
registerAction('routine:applyConnectImport', () => _onConnectImport());
registerAction('routine:exportPng',   () => _onExportPng());
registerAction('routine:share',       () => _onShare());
registerAction('routine:calendar',     () => _onAddToCalendar());
registerAction('routine:toggleQr',     () => { _store.qrOpen = !_store.qrOpen; _rerender(); _flashNote(_store.qrOpen ? '📱 QR shown' : '📱 QR hidden'); });
registerAction('routine:suggest',     () => _onSuggest());
registerAction('routine:closeSuggest',() => { _store.suggestionsOpen = false; _store.suggestionsResult = null; _rerender(); });
registerAction('routine:applyCombo',  (el) => _onApplyCombo(Number(el.dataset.idx)));
registerAction('routine:setSort',     (el) => { _store.sortMode = el.dataset.sort || 'section'; _repaintControls(); _repaintList(); });
registerAction('routine:toggleExpand',(el) => _onToggleExpand(el.dataset.code));
registerAction('routine:toggleHideClash', () => { _store.hideClashing = !_store.hideClashing; _repaintControls(); _repaintList(); });
registerAction('routine:toggleFilterEarly',   () => { _store.filters.noEarly = !_store.filters.noEarly; _repaintFilters(); _repaintList(); });
registerAction('routine:toggleFilterEvening', () => { _store.filters.noEvening = !_store.filters.noEvening; _repaintFilters(); _repaintList(); });
registerAction('routine:toggleAvoidDay',      (el) => { _onToggleAvoidDay(el.dataset.day); });
registerAction('routine:toggleCompact',       () => _onToggleCompact());

function _onRemoveCourse(code)         { const c = (code || '').toUpperCase(); _store.expanded.delete(c); _store.routine = unpickCourse(_store.routine, code); _persistRoutine(); _rerender(); }
// Picking a section folds the course down to its summary line so attention
// shifts to the courses still being decided. The user can re-open via "Change".
function _onPickSection(code, sid)     { _store.expanded.delete((code || '').toUpperCase()); _store.routine = pickSection(_store.routine, code, sid); _persistRoutine(); _rerender(); }
function _onUnpickSection(code)        { _store.routine = pickSection(_store.routine, code, null); _persistRoutine(); _rerender(); }
function _onToggleAvoidDay(day) {
  const d = (day || '').toUpperCase();
  if (!DAY_ORDER.includes(d)) return;
  const arr = _store.filters.avoidDays;
  const i = arr.indexOf(d);
  if (i === -1) arr.push(d); else arr.splice(i, 1);
  _repaintFilters();
  _repaintList();
}

// "Compact" is a suggest-only ranking preference, not a section filter, so it
// doesn't touch the list. Re-run suggest live if the panel is already open.
function _onToggleCompact() {
  _store.filters.compact = !_store.filters.compact;
  _repaintFilters();
  if (_store.suggestionsOpen) _onSuggest();
}

// Does a section satisfy the active time-of-day filters? A section with no
// scheduled slots passes (nothing to violate).
function _sectionPassesFilters(section) {
  return sectionPassesFilters(section, _store.filters);
}

function _onToggleExpand(code) {
  const c = (code || '').toUpperCase();
  if (!c) return;
  if (_store.expanded.has(c)) _store.expanded.delete(c);
  else _store.expanded.add(c);
  _repaintList();
}
function _onClearAll()                 {
  _store.routine = clearRoutine(_store.routine);
  _store.suggestionsOpen = false; _store.suggestionsResult = null;
  _persistRoutine(); _rerender();
}
function _onAddCourseFromSuggest(code) {
  if (!code || !_store.index || !_store.index.has(code)) return;
  _store.routine = pickCourse(_store.routine, code);
  _store.query = '';
  _store.suggestActive = -1;
  const input = document.getElementById('routineCourseInput');
  if (input) input.value = '';
  _persistRoutine();
  _rerender();
}

function _onExportPng() {
  const routine = selectedSections(_store.routine, _store.index);
  const layout = computeGridLayout(routine);
  if (!layout) return;
  // Match the on-screen per-course palette: map sectionId -> course hue so the
  // exported PNG colors line up with the grid.
  const hueMap = _buildHueMap(layout.blocks);
  const sidHue = new Map();
  for (const b of layout.blocks) sidHue.set(b.sectionId, hueMap.get(b.courseCode));
  const plan = buildExportPlan(layout, {
    title: 'Shohoj — Weekly Routine',
    hueForSection: (sid) => sidHue.get(sid) ?? COURSE_HUES[0],
  });

  const scale = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(plan.width * scale);
  canvas.height = Math.round(plan.height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(scale, scale);
  ctx.textBaseline = 'alphabetic';
  paintExportPlan(ctx, plan);

  let url;
  try { url = canvas.toDataURL('image/png'); }
  catch { return; } // tainted canvas etc. — nothing drawn from cross-origin here, but be safe
  const a = document.createElement('a');
  a.href = url;
  a.download = exportFileName();
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Validate a decoded shared payload against the live feed and replace the
// current routine with it. Codes/sids that no longer exist are skipped; if
// nothing survives, the existing routine is left untouched.
function _applySharedRoutine(encoded) {
  if (!_store.index) return;
  const decoded = decodeRoutinePicks(encoded);
  let next = emptyRoutineState();
  for (const code of pickedCourseCodes(decoded)) {
    const list = _store.index.get(code);
    if (!list) continue;
    next = pickCourse(next, code);
    const sid = decoded.picks[code];
    if (sid != null && list.some(s => s.sectionId === sid)) {
      next = pickSection(next, code, sid);
    }
  }
  if (pickedCourseCodes(next).length === 0) return;
  _store.routine = next;
  _persistRoutine();
}

function _shareUrl() {
  const payload = encodeRoutinePicks(_store.routine);
  const base = (typeof location !== 'undefined') ? location.origin + location.pathname : '';
  return `${base}?routine=${encodeURIComponent(payload)}#calculator/routine`;
}

// Scannable QR of the share link, generated entirely client-side (offline) by
// the vendored qrcode-generator. The SVG it returns is pure rect/path geometry
// (no embedded text), so injecting it as innerHTML carries no XSS risk.
function _qrSvg(url) {
  try {
    const qr = qrcode(0, 'M');       // type 0 = auto-size, medium error correction
    qr.addData(url);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
  } catch {
    return '';
  }
}

// QR panel under the header — shown only while toggled open and the routine
// has picks (a share link only exists then).
function _qrPanelHTML(picked) {
  if (!_store.qrOpen || !picked || picked.length === 0) return '';
  const svg = _qrSvg(_shareUrl());
  if (!svg) return '';
  return `
    <div class="routine-qr-panel">
      <div class="routine-qr-code" aria-label="QR code for this routine's share link">${svg}</div>
      <div class="routine-qr-cap">📱 Scan with another phone to open this routine in Shohoj.</div>
    </div>
  `;
}

// Transient toast in the header toolbar. Setting shareNote and rerendering
// surfaces the .routine-share-note pill; it clears itself after 2.5s.
function _flashNote(msg) {
  _store.shareNote = msg;
  _rerender();
  setTimeout(() => { _store.shareNote = ''; _rerender(); }, 2500);
}

function _onShare() {
  if (pickedCourseCodes(_store.routine).length === 0) return;
  const url = _shareUrl();
  const flash = (msg) => _flashNote(msg);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(() => flash('✓ Link copied'), () => _fallbackCopy(url, flash));
    } else {
      _fallbackCopy(url, flash);
    }
  } catch { _fallbackCopy(url, flash); }
}

// Download an .ics calendar of the picked sections — weekly class events +
// mid/final exams, each with a 30-min reminder — so the student's own calendar
// app fires the alerts. Uses the resolved sections from the live feed.
function _onAddToCalendar() {
  if (!_store.index) return;
  const sections = selectedSections(_store.routine, _store.index);
  if (sections.length === 0) return;
  // A snapshot campus's calendar is known: its holidays and each day
  // pattern's own last class day keep the export off days with no class.
  const snapshot = _store.source === 'snapshot' ? getActiveFeedSnapshot() : null;
  // Weekly classes need a first and a last day, and a snapshot has no exams to
  // export either: without the dates the file would be empty.
  if (snapshot && !termHasClassDates(snapshot)) {
    _flashNote("Can't add to a calendar yet: this semester's class dates aren't known");
    return;
  }
  const ics = buildRoutineICS(sections, snapshot ? { term: snapshot } : {});
  try {
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'shohoj-routine.ics';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    _flashNote('✓ Calendar downloaded');
  } catch {
    _flashNote('Calendar export failed');
  }
}

// execCommand fallback for browsers without the async clipboard API.
function _fallbackCopy(text, flash) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand && document.execCommand('copy');
    ta.remove();
    flash(ok ? '✓ Link copied' : 'Press Ctrl/⌘+C to copy');
  } catch { flash('Copy failed'); }
}

function _planCourses() {
  // Bridged from the Semester Planner tab (js/main.js sets this).
  try {
    return typeof window._shohoj_getPlanCourses === 'function'
      ? (window._shohoj_getPlanCourses() || [])
      : [];
  } catch { return []; }
}

// Build a routine from a pasted CONNECT "Class and Exam Schedule".
//
// This is the only path that can show the semester a student is actually IN.
// The feed is a catalog of every section on offer with no student in it, so
// their enrolment exists nowhere we can reach — except on the page in front of
// them (#633).
/**
 * Read the clipboard, or '' when we cannot.
 *
 * Every failure is the same failure here — no async clipboard API, an insecure
 * context, a permission the student refused — and all of them mean the same
 * thing to the caller: fall back to the box. None is worth a message, because
 * an empty clipboard is not an error, it is someone who has not copied yet.
 */
async function _readClipboard() {
  try {
    if (!navigator.clipboard || !navigator.clipboard.readText) return '';
    return (await navigator.clipboard.readText()) || '';
  } catch {
    return '';
  }
}

/**
 * The button, which tries the clipboard before it offers a box.
 *
 * The schedule is almost always already on the clipboard — the student just
 * selected the table in CONNECT and copied it — so opening a textarea for them
 * to paste into is three steps where one will do.
 *
 * Anything short of a clean win opens the box exactly as before, in silence. We
 * cannot fetch the routine ourselves (the feed carries every section in the
 * semester and no student identity, so nothing in it says which sections are
 * yours), which makes the manual path the one that always works. It must not
 * degrade to make room for the shortcut.
 */
async function _onConnectImportClick() {
  if (_store.importOpen) {
    _store.importOpen = false;
    _store.importNote = '';
    _rerender();
    return;
  }
  const text = await _readClipboard();
  if (text && _applyConnectText(text, 'clipboard')) return;
  _store.importOpen = true;
  _store.importNote = '';
  _rerender();
}

function _onConnectImport() {
  const box = document.getElementById('routineConnectPaste');
  _applyConnectText(box ? box.value : '', 'box');
}

/**
 * Build the routine from pasted text. True when it took.
 *
 * `origin` decides what a failure costs. Text the student typed into the box is
 * a deliberate attempt and deserves an explanation; the clipboard was read on
 * spec and may hold a URL, so its failure is not news — it just means the box
 * opens, which is where the click was heading anyway.
 */
function _applyConnectText(text, origin) {
  const result = parseConnectSchedule(text);

  if (result.sections.length === 0) {
    if (origin === 'clipboard') return false;
    // Keep the box open and say why. Closing it would look like it worked.
    _store.importNote = result.warnings.join(' ') || 'Nothing recognisable in that paste.';
    _rerender();
    return false;
  }

  _store.imported = result.sections;
  _persistImportedSections(result.sections);
  _store.chosenSession = IMPORTED_SESSION;
  _rememberSemesterChoice(IMPORTED_SESSION);
  _store.routine = { picks: picksFromImport(result) };
  _persistRoutine();
  _store.importOpen = false;

  const n = result.sections.length;
  _store.importNote = [
    `Imported ${n} course${n === 1 ? '' : 's'} from ${origin === 'clipboard' ? 'your clipboard' : 'CONNECT'}.`,
    ...result.warnings,
  ].join(' ');
  _loadImported();
  return true;
}

function _onImportPlan() {
  if (!_store.index) return;
  const result = resolvePlanImport(
    _planCourses(),
    _store.index,
    pickedCourseCodes(_store.routine),
  );
  let next = _store.routine;
  for (const code of result.importable) {
    next = pickCourse(next, code);
  }
  _store.routine = next;
  _store.planImportNote = summarizePlanImport(result);
  _persistRoutine();
  _rerender();
}

function _onSuggest() {
  if (!_store.index) return;
  const codes = pickedCourseCodes(_store.routine);
  if (codes.length === 0) return;
  // Feed the active time filters into enumeration so suggestions respect them,
  // and the compact preference into scoring so packed days rank higher.
  _store.suggestionsResult = suggestCombinations(codes, _store.index, _store.ratingMap, {
    sectionFilter: (s) => _sectionPassesFilters(s),
    gapWeight: _store.filters.compact ? ROUTINE_GAP_WEIGHT : 0,
  });
  _store.suggestionsOpen = true;
  _rerender();
}

function _onApplyCombo(idx) {
  const result = _store.suggestionsResult;
  if (!result || !Number.isFinite(idx)) return;
  const combo = result.suggestions[idx];
  if (!combo) return;
  let next = _store.routine;
  for (const s of combo.sections) {
    next = pickSection(next, s.courseCode, s.sectionId);
  }
  _store.routine = next;
  _store.suggestionsOpen = false;
  _store.suggestionsResult = null;
  _persistRoutine();
  _rerender();
}

function _addCourseFromInput() {
  const input = document.getElementById('routineCourseInput');
  if (!input) return;
  const raw = (input.value || '').trim().toUpperCase();
  if (!raw) return;
  if (!_store.index || !_store.index.has(raw)) {
    input.classList.add('routine-input--err');
    setTimeout(() => input.classList.remove('routine-input--err'), 600);
    return;
  }
  _store.routine = pickCourse(_store.routine, raw);
  _persistRoutine();
  input.value = '';
  _store.query = '';
  _store.suggestActive = -1;
  _rerender();
}

// The course codes currently matching the query (shared by the dropdown render
// and the keyboard handler so they never disagree on what's selectable).
function _currentMatches() {
  const q = _store.query;
  if (!q || q.length < 2 || !_store.index) return [];
  return _store.courseCodes.filter(c => c.startsWith(q)).slice(0, 8);
}

// Live search-as-you-type for the input (no debounce — list is small).
function _onSearchInput(ev) {
  _store.query = (ev.target.value || '').toUpperCase();
  _store.suggestActive = -1; // reset highlight whenever the query changes
  _renderSuggestions();
}

function _attachInputHandlers() {
  // Wired here rather than as an inline onchange: the production CSP drops
  // unsafe-inline and only hashes <script> blocks, so an on* attribute is
  // silently dead in the built page while working fine un-bundled in dev.
  const picker = document.getElementById('routineSemesterPicker');
  if (picker) picker.addEventListener('change', _onSemesterChange);

  const input = document.getElementById('routineCourseInput');
  if (!input) return;
  input.addEventListener('input', _onSearchInput);
  input.addEventListener('keydown', (ev) => {
    const matches = _currentMatches();
    if (ev.key === 'ArrowDown' && matches.length) {
      ev.preventDefault();
      _store.suggestActive = (_store.suggestActive + 1) % matches.length;
      _renderSuggestions();
      _scrollActiveIntoView();
    } else if (ev.key === 'ArrowUp' && matches.length) {
      ev.preventDefault();
      _store.suggestActive = (_store.suggestActive - 1 + matches.length) % matches.length;
      _renderSuggestions();
      _scrollActiveIntoView();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      if (_store.suggestActive >= 0 && matches[_store.suggestActive]) {
        _onAddCourseFromSuggest(matches[_store.suggestActive]);
      } else {
        _addCourseFromInput();
      }
    } else if (ev.key === 'Escape' && _store.query) {
      _store.query = '';
      _store.suggestActive = -1;
      input.value = '';
      _renderSuggestions();
    }
  });
}

function _onSemesterChange(ev) {
  const raw = ev.target.value;
  let chosen = null;
  if (raw === IMPORTED_SESSION) chosen = IMPORTED_SESSION;
  else if (raw !== '') {
    const next = Number.parseInt(raw, 10);
    if (Number.isInteger(next)) chosen = next;
  }
  if (chosen === _store.chosenSession) return;
  _store.chosenSession = chosen;
  _rememberSemesterChoice(chosen);
  // Load that semester's own picks. Carrying them across is what made the
  // switcher show four courses the student was not taking above an empty grid.
  _store.routine = routineForSession(_restoreRoutineBook(), chosen);
  _refresh(false);
}

// The listing decides whether the switcher is offered at all, so it never
// blocks the tab and never raises an error of its own: no Worker, nothing
// archived and a failed request all mean the same thing here — live feed only.
let _archiveListingLoaded = false;
async function _loadArchiveListing() {
  if (_archiveListingLoaded) return;
  _archiveListingLoaded = true;
  const list = await fetchArchiveListing({ workerUrl: _workerUrl() });
  if (list.length === 0) return;
  _store.archived = list;
  _rerender();
}

function _scrollActiveIntoView() {
  const el = document.getElementById(`routine-sugg-${_store.suggestActive}`);
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
}

// Keep the combobox input's ARIA state in sync with the dropdown.
function _syncComboState() {
  const input = document.getElementById('routineCourseInput');
  if (!input) return;
  const matches = _currentMatches();
  input.setAttribute('aria-expanded', matches.length > 0 ? 'true' : 'false');
  if (_store.suggestActive >= 0 && matches[_store.suggestActive]) {
    input.setAttribute('aria-activedescendant', `routine-sugg-${_store.suggestActive}`);
  } else {
    input.removeAttribute('aria-activedescendant');
  }
}

// ── DATA LOADING ────────────────────────────────────────────────────────────

// Build the index straight from a pasted schedule. `parseFeed` is the same
// function the CDN response goes through, because the parser emits the raw feed
// shape on purpose — everything downstream is unaware the routine was imported.
function _loadImported() {
  const { sections } = parseFeed(_store.imported);
  _store.index = indexByCourse(sections);
  _dataVersion++;
  _store.courseCodes = Array.from(_store.index.keys()).sort();
  _store.source = 'imported';
  _store.fetchedAt = 0;
  _store.semester = describeSemester(sections, todayISODate());
  _store.loading = false;
  _store.error = null;
  _rerender();
}

// Each load takes a number; a campus change takes one too. A load that finds a
// later number than its own was started for sections nobody is looking at any
// more — at boot the tab's first load goes out while the page is still on the
// default campus, and without this its failure would land over the next
// campus's timetable.
let _refreshSeq = 0;

async function _refresh(force = false) {
  const seq = ++_refreshSeq;
  _store.loading = true;
  _store.error = null;
  _rerender();

  // Fetch the Connect feed and the review aggregation in parallel.
  // Reviews are best-effort: if they fail, the UI degrades to "no ratings"
  // rather than refusing to render the routine.
  // Same JSON, same parser, a different host — and its own cache slot, so the
  // live feed and an archived semester never evict each other.
  //
  // A pasted schedule needs no fetch at all: the paste IS the data, which is
  // why the import works for a semester we never archived.
  const session = _session();
  if (session === IMPORTED_SESSION) {
    _loadImported();
    _loadFacultyRatings(force);
    return;
  }

  // A campus whose sections come from the campus database (js/core/activeFeed.js).
  // Same JSON, same parser, served from this site — and, like the archive, its
  // own cache slot.
  const snapshot = getActiveFeedSnapshot();
  const archiveUrl = session === null
    ? null
    : archivePayloadUrl(_workerUrl(), session);
  // The live feed paints any saved copy at once, however old, and refreshes
  // behind it — its origin can take 20 s to answer (#761).
  let feedOptions;
  if (snapshot) {
    pruneFeedSnapshotCaches();
    feedOptions = { ...snapshot.fetchOptions, forceRefresh: !!force };
  } else if (archiveUrl === null) feedOptions = force ? { forceRefresh: true } : { staleWhileRevalidate: true };
  else feedOptions = { forceRefresh: !!force, url: archiveUrl, cacheKey: archiveCacheKey(session) };
  const feedPromise = fetchConnectFeed(feedOptions);
  const reviewsPromise = _loadFacultyRatings(force);

  try {
    const result = await feedPromise;
    if (seq !== _refreshSeq) return;
    _store.index = indexByCourse(result.sections);
    _dataVersion++; // new section index ⇒ invalidate the clash memo
    _store.courseCodes = Array.from(_store.index.keys()).sort();
    // `result.source` says how the bytes arrived — and an archived semester
    // always arrives over the network, so it would report itself as "Live".
    // What the badge is asked is where the data came from, and that answer is
    // the archive (#633).
    // A snapshot likewise: when it was fetched says nothing about when it
    // was true, which is the day it was captured.
    if (snapshot) _store.source = 'snapshot';
    else _store.source = archiveUrl === null ? result.source : 'archive';
    _store.fetchedAt = result.fetchedAt;
    _store.semester = describeSemester(result.sections, todayISODate());
    // A shared link's picks are applied here — once we have the feed to
    // validate them against — and only on the first load that carries one.
    if (_store.pendingShare) {
      _applySharedRoutine(_store.pendingShare);
      _store.pendingShare = null;
    }
    // One fetch serves every tab: let seats/free-rooms repaint from this
    // result instead of going stale until their own next poll.
    //
    // Only when this IS the live feed. Broadcasting an archived semester would
    // silently move Seats and Free Rooms onto it too — a student reading last
    // semester's timetable here would find last semester's free rooms there,
    // with nothing on either tab saying why (#633).
    //
    // An expired copy is not news to the other tabs; the revalidation it
    // triggers is, and reaches every tab — this one included.
    //
    // Nor a snapshot: it is another campus's sections, and it is not live.
    if (session === null && !snapshot) {
      if (result.stale) revalidateFeed();
      else broadcastFeedResult(result, _applyLiveFeed);
    }
    if (force) _flashNote(snapshot ? '✓ Reloaded' : '✓ Refreshed from CONNECT');
  } catch {
    if (seq !== _refreshSeq) return;
    // Never surface raw exception text in the DOM (CodeQL js/xss-through-exception):
    // the message isn't actionable for users and can leak internals. Show a fixed string.
    _store.error = snapshot ? 'Failed to load the section list.' : 'Failed to load Connect feed.';
  } finally {
    // A superseded load leaves the store to whichever load replaced it.
    if (seq === _refreshSeq) {
      _store.loading = false;
      _rerender();
    }
  }
  if (seq !== _refreshSeq) return;

  // Don't await reviews inside the loading block — once they arrive, just
  // rerender to surface the badges.
  reviewsPromise
    .then(() => { if (_store.index) _rerender(); })
    .catch(() => { /* silent — ratings stay unloaded */ });
}

async function _loadFacultyRatings(force) {
  if (_store.ratingLoaded && !force) return;
  // Cache hit (unless forced): instant badges, no Firestore read.
  if (!force) {
    const cached = _readRatingCache();
    if (cached) { _store.ratingMap = cached; _store.ratingLoaded = true; return; }
  }
  try {
    const reviews = await fetchRecentReviews(REVIEWS_FETCH_LIMIT);
    const aggregated = aggregateByFaculty(reviews || []);
    _store.ratingMap = buildFacultyRatingMap(aggregated);
    _store.ratingLoaded = true;
    _writeRatingCache(_store.ratingMap);
  } catch {
    // Leave ratingMap empty; UI will render sections without badges.
    _store.ratingLoaded = false;
  }
}

// The cache format lives in core/routineFaculty.js: the shell writes this same
// key, so the shape is shared rather than restated here (#688).
function _readRatingCache() {
  try {
    return parseRatingCache(localStorage.getItem(RATING_CACHE_KEY));
  } catch { return null; }
}

function _writeRatingCache(map) {
  try {
    localStorage.setItem(RATING_CACHE_KEY, JSON.stringify(serializeRatingCache(map)));
  } catch { /* quota / disabled storage — caching is best-effort */ }
}

// ── LIVE UPDATES ────────────────────────────────────────────────────────────
// Apply a live poll (or another tab's manual refresh) in place: fresh seat
// counts in the section rows, fresh clash data, fresh source/age badge.
function _applyLiveFeed(result) {
  if (_store.loading) return; // our own refresh is mid-flight; it will win
  // Another tab's poll is always the live feed. If this tab is showing an
  // archived semester, that poll is about a different semester entirely and
  // must not repaint over it.
  if (_store.chosenSession !== null) return;
  // Nor over a campus snapshot: the live feed is BRACU's sections.
  if (getActiveFeedSnapshot()) return;
  _store.index = indexByCourse(result.sections);
  _dataVersion++; // new section index ⇒ invalidate the clash memo
  _store.courseCodes = Array.from(_store.index.keys()).sort();
  _store.source = result.source;
  _store.fetchedAt = result.fetchedAt;
  _store.semester = describeSemester(result.sections, todayISODate());
  // Don't tear the DOM down mid-search: the course input and its dropdown
  // only survive a full rebuild via the focus dance _rerender doesn't do.
  //
  // But a focused search box is not a student mid-search — adding a course
  // leaves focus there, so it is the tab's resting state, and skipping the
  // repaint outright left the seat counts frozen until the next click. The
  // section list sits outside the picker, so it is redrawn on its own: fresh
  // seats under the box, nothing typed or open in it disturbed. The header and
  // grid wait for the next full render; the store is fresh either way.
  const input = document.getElementById('routineCourseInput');
  if (input && document.activeElement === input) {
    // _repaintList falls back to a full rebuild when there is no list to
    // repaint, which is the one thing this branch must not do.
    const hasList = document.getElementById('routinePickedList')
      && pickedCourseCodes(_store.routine).length > 0;
    if (hasList) _repaintList();
    return;
  }
  _rerender();
}

let _routineLiveSubscribed = false;
function _routineGoLive() {
  if (_routineLiveSubscribed) return;
  _routineLiveSubscribed = true;
  onFeedUpdate(_applyLiveFeed);
}

// ── RENDER ──────────────────────────────────────────────────────────────────
export async function renderRoutineTab() {
  const root = document.getElementById('routineContent');
  if (!root) return;
  // Live polling and the semester archive are the CONNECT feed's. A campus on
  // a snapshot subscribes to neither: subscribing is what starts the poller,
  // and it would fetch BRACU's feed every 90 seconds for nobody.
  if (!getActiveFeedSnapshot()) {
    _routineGoLive();
    // Fire-and-forget: the switcher appears when the answer arrives, and its
    // absence is the correct rendering until then.
    _loadArchiveListing();
  }
  if (!_store.index && !_store.loading && !_store.error) {
    _refresh(false);
    return;
  }
  _rerender();
}

// Full rebuild of the tab. Reserved for structural changes (data load,
// add/remove course, pick/unpick, apply combination) — anything that can add
// or remove whole regions. Sort/expand/hide-clash use the scoped repaints
// below so a single click doesn't tear down the grid and every section row.
function _rerender() {
  const root = document.getElementById('routineContent');
  if (!root) return;
  const scrollY = (typeof window !== 'undefined') ? window.scrollY : 0;
  // All interpolations in _html() go through escHtml/escAttr (same pattern as
  // papersTab.js, difficultyMap.js, etc.). Suppress the static-analysis warning.
  // nosemgrep: javascript.browser.security.insecure-document-method.insecure-document-method
  // nosemgrep: javascript.browser.security.insecure-innerhtml.insecure-innerhtml
  root.innerHTML = _html();
  _attachInputHandlers();
  // window.scrollTo clamps to max scroll, so a shorter page can't overscroll.
  if (typeof window !== 'undefined') window.scrollTo(0, scrollY);
}

// Repaint just the picked-course list (section rows, collapse state, candidate
// clashes, hidden-clash note). Leaves the grid, stats and picker untouched.
// Falls back to a full render if the list container isn't on the page yet
// (e.g. going from zero courses to one adds the region structurally).
function _repaintList() {
  const el = document.getElementById('routinePickedList');
  if (!el) { _rerender(); return; }
  const { picked, selected, clashMap } = _computeViewState();
  if (picked.length === 0) { _rerender(); return; }
  // nosemgrep: javascript.browser.security.insecure-innerhtml.insecure-innerhtml
  el.innerHTML = _pickedListInner(picked, clashMap, selected);
}

// Repaint just the controls bar (stats chips + sort buttons + hide-clash
// toggle active state). Used alongside _repaintList for sort/hide changes.
function _repaintControls() {
  const el = document.getElementById('routineControls');
  if (!el) { _rerender(); return; }
  const { picked, summary, selected } = _computeViewState();
  if (picked.length === 0) { _rerender(); return; }
  // nosemgrep: javascript.browser.security.insecure-innerhtml.insecure-innerhtml
  el.innerHTML = _controlsInner(picked, summary, selected);
}

// Repaint just the filters row (toggle/day-chip active state).
function _repaintFilters() {
  const el = document.getElementById('routineFilters');
  if (!el) { _rerender(); return; }
  // nosemgrep: javascript.browser.security.insecure-innerhtml.insecure-innerhtml
  el.innerHTML = _filtersInner();
}

function _html() {
  if (_store.loading && !_store.index) return _loadingHTML();
  if (_store.error  && !_store.index) return _errorHTML();
  return _mainHTML();
}

function _loadingHTML() {
  return `
    <div class="routine-tab">
      <div class="routine-skeleton" aria-hidden="true">
        <div class="rsk rsk-header"></div>
        <div class="rsk rsk-picker"></div>
        <div class="rsk rsk-block"></div>
        <div class="rsk rsk-block"></div>
      </div>
      <div class="routine-loading-note">${getActiveFeedSnapshot() ? 'Loading this semester’s sections…' : 'Fetching live section data from CONNECT…'}</div>
    </div>
  `;
}

function _errorHTML() {
  return `
    <div class="routine-tab">
      <div class="routine-error">
        <h3>${getActiveFeedSnapshot() ? 'Couldn’t load the section list' : 'Couldn\'t reach the Connect feed'}</h3>
        <p>${escHtml(_store.error || 'Unknown error.')}</p>
        <button class="btn-primary" data-action="routine:refresh">Try again</button>
      </div>
    </div>
  `;
}

// ── CLASH MEMO ──────────────────────────────────────────────────────────────
// Every derived value below (view state + per-section candidate clashes) is a
// pure function of the user's picks and the current section index. Those only
// change on structural actions (add/remove/pick/unpick/applyCombo/clear) and on
// feed refresh — never on a sort/expand/hide click. So we cache on a signature
// of (dataVersion + picks) and reuse it across display-only repaints.
let _dataVersion = 0;
let _memoKey = null;
let _memoView = null;
let _memoCandClash = new Map(); // sectionId -> { cls, exam, codes }

function _picksSignature() {
  const picks = _store.routine.picks;
  const parts = Object.keys(picks).sort().map(k => `${k}:${picks[k]}`);
  return `${_dataVersion}|${parts.join(',')}`;
}

// Invalidate the memo whenever the signature changes. Cheap to call often.
function _ensureMemo() {
  const sig = _picksSignature();
  if (sig !== _memoKey) {
    _memoKey = sig;
    _memoView = null;
    _memoCandClash = new Map();
  }
}

// Shared per-render view state. Centralised so the scoped repaints
// (_repaintList / _repaintControls) derive from exactly the same data as a
// full render. Memoized: recomputed only when picks/index change.
function _computeViewState() {
  _ensureMemo();
  if (_memoView) return _memoView;
  const summary = summarizeRoutine(_store.routine, _store.index);
  const picked  = pickedCourseCodes(_store.routine);
  const selected = selectedSections(_store.routine, _store.index);
  const clashMap = buildClashMap(selected);
  _memoView = { summary, picked, selected, clashMap };
  return _memoView;
}

function _mainHTML() {
  const { summary, picked, selected, clashMap } = _computeViewState();

  return `
    <div class="routine-tab">
      ${_headerHTML(summary)}
      ${_qrPanelHTML(picked)}
      ${_pickerHTML()}
      <div class="routine-suggestions" id="routineSuggestions" role="listbox" aria-label="Course matches">${_suggestionsHTML()}</div>
      ${picked.length > 0 ? _controlsHTML(picked, summary, selected) : ''}
      ${picked.length > 0 ? _filtersHTML() : ''}
      ${selected.length > 0 ? _gridHTML(selected, clashMap) : ''}
      ${picked.length === 0 ? _emptyHTML() : _pickedListHTML(picked, clashMap, selected)}
      ${picked.length >= 1 ? _suggestionsToolbarHTML(picked.length) : ''}
      ${_store.suggestionsOpen ? _suggestionsPanelHTML() : ''}
    </div>
  `;
}

// ── WEEKLY GRID ─────────────────────────────────────────────────────────────
function _gridHTML(routine, clashMap) {
  const layout = computeGridLayout(routine);
  if (!layout) return '';

  // CSS grid: 1 time-label column + N day columns; 1 header row + totalRows rows.
  const gridStyle = `grid-template-columns: 56px repeat(${layout.days.length}, minmax(0, 1fr)); grid-template-rows: 28px repeat(${layout.totalRows}, ${ROW_PX}px);`;

  const today = _liveToday();
  const dayHeaders = layout.days.map((d, i) => {
    const isToday = d === today;
    return `
    <div class="routine-grid-day-header ${isToday ? 'routine-grid-day-header--today' : ''}" style="grid-column: ${i + 2}; grid-row: 1;">${escHtml(DAY_SHORT[d] || d.slice(0, 3))}</div>
  `;
  }).join('');

  // Shade every day *except* today, so the current day reads as the bright one
  // without painting an accent bar on it. When today isn't among the displayed
  // days (e.g. an off-day with no classes), every column gets the wash — a fully
  // lit grid would read as "class today". Screen-only — the PNG export is a
  // static artifact where the viewer's "today" no longer matches.
  const todayIdx = layout.days.indexOf(today);
  const dimCols = layout.days.map((d, i) => i === todayIdx ? ''
      : `<div class="routine-grid-dim-col" style="grid-column: ${i + 2}; grid-row: 1 / -1;" aria-hidden="true"></div>`).join('');

  // Time labels every 2 rows (= every hour).
  const timeLabels = [];
  for (let r = 0; r < layout.totalRows; r++) {
    const min = layout.startMin + r * layout.rowMinutes;
    if (min % 60 !== 0) continue;
    timeLabels.push(`<div class="routine-grid-time" style="grid-column: 1; grid-row: ${r + 2} / span ${Math.min(2, layout.totalRows - r)};">${_hourLabel(min)}</div>`);
  }

  // Background row separators so an empty grid still reads as a schedule.
  const rowSep = [];
  for (let r = 0; r < layout.totalRows; r++) {
    const min = layout.startMin + r * layout.rowMinutes;
    const cls = (min % 60 === 0) ? 'routine-grid-row routine-grid-row--hour' : 'routine-grid-row';
    rowSep.push(`<div class="${cls}" style="grid-column: 1 / -1; grid-row: ${r + 2};"></div>`);
  }

  const hueMap = _buildHueMap(layout.blocks);
  const blocks = layout.blocks.map(b => _gridBlockHTML(b, clashMap, hueMap)).join('');

  return `
    <div class="routine-grid-wrap">
      <div class="routine-grid-head">
        <div class="routine-grid-title">Weekly schedule</div>
        <button class="btn-secondary btn-sm" data-action="routine:exportPng" title="Download this schedule as a PNG image">⬇ Export PNG</button>
      </div>
      <div class="routine-grid" style="${gridStyle}">
        ${rowSep.join('')}
        ${dayHeaders}
        ${timeLabels.join('')}
        ${blocks}
        ${dimCols}
        ${_nowLineHTML(layout)}
      </div>
    </div>
    ${_agendaHTML(layout, clashMap, hueMap)}
  `;
}

// Day-by-day list view of the same layout, shown instead of the grid on narrow
// screens (toggled purely in CSS — no JS viewport detection). Days with no
// classes are omitted; within a day, classes are listed in time order.
function _agendaHTML(layout, clashMap, hueMap) {
  const byDay = new Map();
  for (const b of layout.blocks) {
    const list = byDay.get(b.day);
    if (list) list.push(b);
    else byDay.set(b.day, [b]);
  }
  const today = _liveToday();
  const days = layout.days.filter(d => byDay.has(d));
  const sections = days.map(d => {
    const items = byDay.get(d)
      .sort((a, b) => a.startMin - b.startMin)
      .map(b => _agendaItemHTML(b, clashMap, hueMap))
      .join('');
    return `
      <div class="routine-agenda-day">
        <div class="routine-agenda-dayname ${d === today ? 'routine-agenda-dayname--today' : ''}">${escHtml(DAY_SHORT[d] || d.slice(0, 3))}</div>
        <div class="routine-agenda-items">${items}</div>
      </div>`;
  }).join('');
  return `<div class="routine-agenda">${sections}</div>`;
}

function _agendaItemHTML(block, clashMap, hueMap) {
  const mark = clashMap.get(block.sectionId);
  const isClash = mark && (mark.classClash || mark.examClash);
  const hue = (hueMap && hueMap.get(block.courseCode)) ?? COURSE_HUES[0];
  const clashPill = isClash
    ? ` <span class="routine-clash-pill" title="Clashes with another pick">⚠ clash</span>`
    : '';
  return `
    <div class="routine-agenda-item ${isClash ? 'routine-agenda-item--clash' : ''}" style="--routine-hue: ${hue};">
      <div class="routine-agenda-time">${_min2hhmm(block.startMin)}<span>${_min2hhmm(block.endMin)}</span></div>
      <div class="routine-agenda-body">
        <div class="routine-agenda-code">${escHtml(block.courseCode)} <span class="routine-agenda-sec">Section ${escHtml(block.sectionName)}</span>${clashPill}</div>
        <div class="routine-agenda-meta">${_blockFacultiesHTML(block, (f) => _facultyBadgeHTML({ facultyInitials: f }))} · ${escHtml(block.roomName || '—')}</div>
      </div>
    </div>`;
}

// Thin line across the day columns at the current local time. Returns '' when
// "now" falls outside the grid's displayed hours. The line sits on the right
// grid row and is nudged within that row by the sub-row fraction.
//
// Also '' when the displayed semester is not the one running (#633). A now line
// over next semester's timetable is not a small inaccuracy — it is the whole
// claim the grid makes about being live, asserted against classes that do not
// meet for another month.
function _nowLineHTML(layout) {
  if (!semesterIsRunning(_store.semester)) return '';
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  if (nowMin < layout.startMin || nowMin >= layout.endMin) return '';
  const rowsFromStart = (nowMin - layout.startMin) / layout.rowMinutes;
  const rowIndex = Math.floor(rowsFromStart);     // 0-based data row
  const frac = rowsFromStart - rowIndex;          // position within the row
  // Header is grid-row 1; data rows start at 2. Span day columns (skip labels).
  return `<div class="routine-grid-now" style="grid-column: 2 / -1; grid-row: ${rowIndex + 2}; transform: translateY(calc(${frac.toFixed(4)} * ${ROW_PX}px));" aria-hidden="true"></div>`;
}

function _gridBlockHTML(block, clashMap, hueMap) {
  const mark = clashMap.get(block.sectionId);
  const isClash = mark && (mark.classClash || mark.examClash);
  const hue = (hueMap && hueMap.get(block.courseCode)) ?? COURSE_HUES[0];
  // Overlapping blocks share a day column; tile them side-by-side at 1/N width
  // and offset by sub-column. --sub-x drives the X translate so the hover lift
  // (translateY) can compose with it instead of snapping the block back.
  const isSplit = block.subCols > 1;
  const styleParts = [
    `grid-column: ${block.dayCol + 2}`,
    `grid-row: ${block.gridRowStart + 1} / span ${block.gridRowSpan}`,
    `--routine-hue: ${hue}`,
  ];
  if (isSplit) {
    styleParts.push(`width: calc(100% / ${block.subCols})`);
    styleParts.push(`--sub-x: calc(100% * ${block.subCol})`);
  }
  const styles = styleParts.join('; ');
  const ratingBadge = (f) => {
    const rating = _knownRating(f);
    return rating
      ? ` <span class="routine-grid-block-rating routine-faculty-badge--${rating.tier}">★ ${escHtml(formatRatingScore(rating.overall))}</span>`
      : '';
  };
  const facultyTitle = _blockFaculties(block).map((f) => {
    const rating = _knownRating(f);
    return rating
      ? `${f} ★${formatRatingScore(rating.overall)} (${rating.count} review${rating.count === 1 ? '' : 's'})`
      : f;
  }).join(', ');
  const clashLabel = isClash ? ' — clashes with another class' : '';
  const kindLabel = block.kind === 'lab' ? ' lab' : '';
  const title = `${block.courseCode} Section ${block.sectionName}${kindLabel} — ${_min2hhmm(block.startMin)}–${_min2hhmm(block.endMin)} — ${facultyTitle} — ${block.roomName || ''}${clashLabel}`;
  // Non-color clash cue (⚠) so the state reads without relying on red alone. It
  // rides the time line, not the code line: 12px of mark there would push a
  // 7-character room onto the ellipsis at a 1280 window, and the time line has
  // width to spare. The block's red tint and aria-label carry the state too.
  const clashMark = isClash ? `<span class="routine-grid-block-clashmark" aria-hidden="true">⚠</span>` : '';
  // Room sits on the code line, right-aligned. Sharing the time line cost more
  // width than a block has: room + time measures 116px against the 98-109px an
  // ordinary block gets, so the time was truncating. The code line is the one
  // with space going spare — "⚠CSE260" is 55px — and the two together (96px)
  // fit where the pair on one line did not, leaving the time a line to itself.
  const roomLabel = block.roomName
    ? `<span class="routine-grid-block-room">${escHtml(block.roomName)}</span>`
    : '';
  // The times sit in their own span so a block too narrow to read (a three-way
  // clash on a narrow window: ~34px, less than the course code itself) can drop
  // them and keep the clash mark, which is the only non-colour cue the block
  // has. The width threshold lives in css/style.css (#585).
  return `
    <div class="routine-grid-block ${isClash ? 'routine-grid-block--clash' : ''} ${isSplit ? 'routine-grid-block--split' : ''}" style="${styles}" tabindex="0" role="group" aria-label="${escAttr(title)}" title="${escAttr(title)}">
      <div class="routine-grid-block-code"><span class="routine-grid-block-codetext">${escHtml(block.courseCode)}</span>${roomLabel}</div>
      <div class="routine-grid-block-meta">${_blockFacultiesHTML(block, ratingBadge)} · Sec ${escHtml(block.sectionName)}</div>
      <div class="routine-grid-block-time">${clashMark}<span class="routine-grid-block-timetext">${_min2hhmm(block.startMin)}–${_min2hhmm(block.endMin)}</span></div>
    </div>
  `;
}

// Who teaches one grid block. A lab names its own faculty — often two, and
// "TAP, TBA" until the university assigns them (core/connectFeed.js
// slotFaculties) — so each name is listed with its own rating rather than the
// section's theory faculty standing in for all of them.
function _blockFaculties(block) {
  if (Array.isArray(block.faculties) && block.faculties.length > 0) return block.faculties;
  return [block.facultyInitials || 'TBA'];
}

function _blockFacultiesHTML(block, badgeFor) {
  return _blockFaculties(block)
    .map((f) => `${escHtml(f)}${f === 'TBA' ? '' : badgeFor(f)}`)
    .join(', ');
}

// A faculty's rating when there is one worth showing; null while reviews load,
// for TBA, and for the "unknown" tier the badges never render.
function _knownRating(initials) {
  if (!_store.ratingLoaded || initials === 'TBA') return null;
  const r = getRatingForSection({ facultyInitials: initials }, _store.ratingMap);
  return r && r.tier !== 'unknown' ? r : null;
}

// Build a courseCode -> hue map by walking the grid blocks in first-appearance
// order and assigning successive palette entries (cycling if there are more
// courses than colors). Per-course (not per-section) so every block of a course
// shares one stable, distinct color.
function _buildHueMap(blocks) {
  const map = new Map();
  let i = 0;
  for (const b of blocks) {
    if (!map.has(b.courseCode)) {
      map.set(b.courseCode, COURSE_HUES[i % COURSE_HUES.length]);
      i++;
    }
  }
  return map;
}

// The weekday to mark as "today", or null when marking one would be a lie.
// A grid showing a semester that has not started has no today in it; null takes
// the existing "today is not among the displayed days" path, which washes every
// column rather than lighting one at random.
function _liveToday() {
  return semesterIsRunning(_store.semester) ? WEEKDAY_BY_INDEX[new Date().getDay()] : null;
}

function _hourLabel(min) {
  const h = Math.floor(min / 60);
  const hh = ((h + 11) % 12) + 1;
  const ampm = h < 12 ? 'AM' : 'PM';
  return `${hh} ${ampm}`;
}

function _headerHTML(summary) {
  const age = _ageLabel(_store.fetchedAt);
  const snapshot = getActiveFeedSnapshot();
  const capturedOn = snapshot ? (formatSemesterDate(snapshot.capturedOn) || snapshot.capturedOn) : '';
  const sourceLabel = ({ live: 'Live', cache: 'Cached', fallback: 'Offline cache', imported: 'Pasted from CONNECT', archive: 'Archived', snapshot: `As of ${capturedOn}` })[_store.source] || '—';
  const sourceClass = `routine-source--${_store.source || 'unknown'}`;
  // An age belongs to the fetch, and only three of these are one. An archived
  // semester's fetch is minutes old while its timetable is months old; a pasted
  // schedule was never fetched, so its stamp is 0 and _ageLabel reads that as
  // "just now". Either way the badge would answer the freshness question with a
  // number about something else, so these two say where they came from instead.
  // Mirrors FEED_SOURCE_TITLE / feedSourceHasAge in src/core/feedFreshness.ts.
  const sourceTitles = {
    archive: 'Source: the semester archive, not the live feed — CONNECT no longer carries this semester.',
    imported: 'Source: a schedule you pasted from CONNECT, not the live feed.',
    snapshot: `Source: the university's published section list as it stood on ${capturedOn}. It is not live and has not been updated since.`,
  };
  const sourceText = sourceTitles[_store.source] ? sourceLabel : `${sourceLabel} · ${age}`;
  const sourceTitle = sourceTitles[_store.source] || `Source: ${sourceLabel} • Updated ${age}`;
  // Which semester this timetable belongs to, and whether it is the one running.
  // The freshness badge above answers "how recent is this data", which the feed
  // flip showed is a different question from "is this the semester I am in".
  // semesterCaveat speaks for CONNECT; an undated snapshot has its own reason.
  const undated = snapshot && _store.source === 'snapshot' && !termHasClassDates(snapshot);
  const semesterBadge = _store.semester
    ? `<span class="routine-semester-badge routine-semester--${escAttr(_store.semester.status)}" title="${escAttr(undated ? "Shohoj does not have this semester's class dates yet." : semesterCaveat(_store.semester))}">${escHtml(semesterHeadline(_store.semester))}</span>`
    : '';
  // Offered only when the Worker has something to switch to. A control with
  // nothing behind it is worse than no control.
  // Offered when there is anywhere to switch to: an archived semester, or a
  // schedule the student pasted in.
  const importedOption = _store.imported.length > 0
    ? `<option value="${IMPORTED_SESSION}"${_store.chosenSession === IMPORTED_SESSION ? ' selected' : ''}>My CONNECT schedule</option>`
    : '';
  const semesterPicker = (!snapshot && (_store.archived.length > 0 || _store.imported.length > 0))
    ? `<select class="routine-semester-picker" id="routineSemesterPicker" aria-label="Semester to show">
         <option value=""${_store.chosenSession === null ? ' selected' : ''}>Live feed</option>
         ${importedOption}
         ${_store.archived.map(a => `<option value="${escAttr(String(a.sessionId))}"${a.sessionId === _store.chosenSession ? ' selected' : ''}>${escHtml(semesterNameFromSessionId(a.sessionId) || `Session ${a.sessionId}`)}</option>`).join('')}
       </select>`
    : '';
  const clashWarn = (summary.classClashPairs + summary.examClashPairs) > 0
    ? `<span class="routine-clash-warn" title="Class clashes: ${summary.classClashPairs}, exam clashes: ${summary.examClashPairs}">⚠ ${summary.classClashPairs + summary.examClashPairs} clash${(summary.classClashPairs + summary.examClashPairs) === 1 ? '' : 'es'}</span>`
    : '';
  return `
    <div class="routine-header">
      <div class="routine-header-left">
        <h3>🗓️ Routine Builder</h3>
        <span class="routine-source-badge ${sourceClass}" title="${escAttr(sourceTitle)}">
          ${escHtml(sourceText)}
        </span>
        ${semesterBadge}
        ${semesterPicker}
        ${clashWarn}
      </div>
      <div class="routine-header-right">
        ${_store.shareNote
          ? `<span class="routine-share-note" role="status">${escHtml(_store.shareNote)}</span>`
          : ''}
        ${Object.keys(_store.routine.picks).length > 0
          ? `<button class="btn-secondary btn-sm" data-action="routine:share" title="Copy a shareable link to this routine">🔗 Share</button>`
          : ''}
        ${Object.keys(_store.routine.picks).length > 0
          ? `<button class="btn-secondary btn-sm" data-action="routine:calendar" title="Download an .ics calendar of your classes + exams with reminders">📅 Add to Calendar</button>`
          : ''}
        ${Object.keys(_store.routine.picks).length > 0
          ? `<button class="btn-secondary btn-sm ${_store.qrOpen ? 'is-active' : ''}" data-action="routine:toggleQr" aria-pressed="${_store.qrOpen}" title="Show a scannable QR of the share link">📱 QR</button>`
          : ''}
        ${snapshot
          ? ''
          : `<button class="btn-secondary btn-sm" data-action="routine:refresh" title="Re-fetch from CONNECT now">${REFRESH_ICON_SVG} Refresh</button>`}
        ${Object.keys(_store.routine.picks).length > 0
          ? `<button class="btn-secondary btn-sm" data-action="routine:clearAll" title="Remove all picked courses">Clear</button>`
          : ''}
      </div>
    </div>
  `;
}

function _pickerHTML() {
  const planCount = _planCourses().length;
  const importBtn = planCount > 0
    ? `<button class="btn-secondary btn-sm" data-action="routine:importPlan" title="Add courses from your Semester Planner that are offered in the semester shown above">↧ Import from Planner (${planCount})</button>`
    : '';
  const snapshot = getActiveFeedSnapshot();
  // The other importer, and the one that answers "show me the semester I am
  // actually in": the feed is a catalog with no student in it, so the only
  // place your enrolment exists is the CONNECT page you can already see.
  // CONNECT is BRACU's portal, and the parser reads its page; a campus on a
  // snapshot is not offered it.
  const connectBtn = snapshot ? '' : `<button class="btn-secondary btn-sm ${_store.importOpen ? 'is-active' : ''}" data-action="routine:toggleConnectImport" aria-expanded="${_store.importOpen}" title="Copy your Class and Exam Schedule in CONNECT, then click here">📋 Paste CONNECT schedule</button>`;
  const connectPanel = (_store.importOpen && !snapshot)
    ? `<div class="routine-import-panel">
         <label class="routine-import-label" for="routineConnectPaste">Open CONNECT → Class and Exam Schedule, select the table, copy, and paste it here.</label>
         <textarea id="routineConnectPaste" class="routine-import-box" rows="6" spellcheck="false" placeholder="TIME/DAY&#9;SUNDAY&#9;MONDAY&#9;…"></textarea>
         <div class="routine-import-actions">
           <button class="btn-primary btn-sm" data-action="routine:applyConnectImport">Build my routine</button>
           <button class="btn-secondary btn-sm" data-action="routine:cancelConnectImport">Cancel</button>
         </div>
       </div>`
    : '';
  const importNote = _store.importNote
    ? `<div class="routine-import-note" role="status">${escHtml(_store.importNote)}</div>`
    : '';
  const note = _store.planImportNote
    ? `<div class="routine-plan-note">${escHtml(_store.planImportNote)}</div>`
    : '';
  // What an imported capture cannot tell you. Null for the live feed and for
  // anything the cron pulled itself.
  const gap = snapshot ? null : archiveGapNotice(
    _store.archived.find(a => a.sessionId === _store.chosenSession) || null,
  );
  // A snapshot says what it cannot tell you every time, not on hover: a
  // timetable that looks live and is not is how a student ends up in the
  // wrong room. Class times are the part that holds; the rest moves.
  // A snapshot of some departments' routines has to say whose, or a student
  // in another one is left wondering why their course isn't listed.
  const coverage = snapshot && snapshot.programs
    ? `Only ${_routineProgramList(snapshot.programs)} routines are loaded so far. `
    : '';
  const snapshotNote = snapshot
    ? `${coverage}Sections as the university published them on ${formatSemesterDate(snapshot.capturedOn) || snapshot.capturedOn}, not updated since. Class times rarely change after that; faculty and rooms do, and sections get added or cancelled — check your official portal before relying on one. Seat counts and each course's exam date aren't available. ${termHasClassDates(snapshot) ? termExamNote(snapshot, (date) => formatSemesterDate(date) || date) : "This semester's class dates aren't known yet, so Add to Calendar is unavailable."}`.trim()
    : '';
  const archiveNote = (gap || snapshotNote)
    ? `<div class="routine-archive-note" role="status" data-testid="${snapshot ? 'routine-snapshot-note' : 'routine-archive-note'}">${escHtml(gap || snapshotNote)}</div>`
    : '';
  return `
    <div class="routine-picker">
      <input type="text" id="routineCourseInput" class="routine-input"
             placeholder="Add course (e.g. ${escAttr(_store.courseCodes[0] && snapshot ? _store.courseCodes[0] : 'CSE220')}) — start typing for matches"
             autocomplete="off" spellcheck="false"
             role="combobox" aria-autocomplete="list" aria-expanded="false"
             aria-controls="routineSuggestions" aria-label="Add a course by code" />
      <button class="btn-primary btn-sm" data-action="routine:addCourse">Add</button>
      ${importBtn}
      ${connectBtn}
    </div>
    ${connectPanel}
    ${importNote}
    ${note}
    ${archiveNote}
  `;
}

function _suggestionsHTML() {
  const q = _store.query;
  if (!q || q.length < 2 || !_store.index) return '';
  const matches = _currentMatches();
  if (matches.length === 0) return `<div class="routine-suggest-empty">No course matches "${escHtml(q)}"</div>`;
  return matches.map((code, i) => {
    const list = _store.index.get(code);
    const first = list && list[0];
    const name = first ? first.courseName : '';
    const active = i === _store.suggestActive;
    return `
      <button type="button" role="option" id="routine-sugg-${i}" aria-selected="${active ? 'true' : 'false'}"
              class="routine-suggest-item ${active ? 'is-active' : ''}" data-action="routine:addFromSuggest" data-code="${escAttr(code)}">
        <span class="routine-suggest-code">${escHtml(code)}</span>
        <span class="routine-suggest-name">${escHtml(name)}</span>
        <span class="routine-suggest-count">${list.length} section${list.length===1?'':'s'}</span>
      </button>
    `;
  }).join('');
}

function _emptyHTML() {
  return `
    <div class="routine-empty">
      <p>Add courses to start planning. Try <code>CSE220</code>, <code>MAT215</code>, <code>BUS102</code>.</p>
    </div>
  `;
}

// ── CONTROLS: status bar + sort + clash filter ──────────────────────────────
function _controlsHTML(picked, summary, selected) {
  return `
    <div class="routine-controls" id="routineControls">${_controlsInner(picked, summary, selected)}</div>
  `;
}

function _controlsInner(picked, summary, selected) {
  const credits  = _plannedCredits(picked);
  const clashes  = summary.classClashPairs + summary.examClashPairs;
  const clashChip = clashes > 0
    ? `<span class="routine-stat routine-stat--clash" title="Class clashes: ${summary.classClashPairs}, exam clashes: ${summary.examClashPairs}">⚠ ${clashes} clash${clashes === 1 ? '' : 'es'}</span>`
    : `<span class="routine-stat routine-stat--ok">✓ no clashes</span>`;
  // No seat counts in a snapshot, so nothing to sort by.
  const sortModes = _store.source === 'snapshot'
    ? SECTION_SORT_MODES.filter(([mode]) => mode !== 'seats')
    : SECTION_SORT_MODES;
  const sortBtns = sortModes.map(([mode, label]) =>
    `<button class="routine-sort-btn ${_store.sortMode === mode ? 'is-active' : ''}" data-action="routine:setSort" data-sort="${mode}">${label}</button>`
  ).join('');
  // Hiding clashes only does anything once at least one section is resolved.
  const hideToggle = selected.length > 0
    ? `<button class="routine-chip-toggle ${_store.hideClashing ? 'is-active' : ''}" data-action="routine:toggleHideClash" title="Hide sections that clash with your current picks">${_store.hideClashing ? '◉ Hiding clashes' : '◯ Hide clashes'}</button>`
    : '';
  return `
      <div class="routine-stats">
        <span class="routine-stat">${picked.length} course${picked.length === 1 ? '' : 's'}</span>
        <span class="routine-stat">${credits} cr</span>
        <span class="routine-stat">${summary.resolvedCount}/${picked.length} set</span>
        ${clashChip}
      </div>
      <div class="routine-controls-right">
        ${hideToggle}
        <div class="routine-sort" role="group" aria-label="Sort sections">
          <span class="routine-sort-label">Sort</span>${sortBtns}
        </div>
      </div>
  `;
}

function _filtersHTML() {
  return `<div class="routine-filters" id="routineFilters">${_filtersInner()}</div>`;
}

function _filtersInner() {
  const f = _store.filters;
  const dayChips = DAY_ORDER.map(d => {
    const on = f.avoidDays.includes(d);
    return `<button class="routine-filter-day ${on ? 'is-active' : ''}" data-action="routine:toggleAvoidDay" data-day="${d}" aria-pressed="${on ? 'true' : 'false'}" title="Avoid classes on ${escAttr(DAY_SHORT[d] || d)}">${escHtml(DAY_SHORT[d] || d.slice(0, 3))}</button>`;
  }).join('');
  return `
    <span class="routine-filter-label">Filters</span>
    <button class="routine-filter-toggle ${f.noEarly ? 'is-active' : ''}" data-action="routine:toggleFilterEarly" aria-pressed="${f.noEarly ? 'true' : 'false'}" title="Hide sections starting before 9:00 AM">No early</button>
    <button class="routine-filter-toggle ${f.noEvening ? 'is-active' : ''}" data-action="routine:toggleFilterEvening" aria-pressed="${f.noEvening ? 'true' : 'false'}" title="Hide sections ending after 5:00 PM">No evening</button>
    <span class="routine-filter-sep" aria-hidden="true"></span>
    <span class="routine-filter-label">Avoid</span>
    <div class="routine-filter-days" role="group" aria-label="Avoid days">${dayChips}</div>
    <span class="routine-filter-sep" aria-hidden="true"></span>
    <span class="routine-filter-label">Suggest</span>
    <button class="routine-filter-toggle ${f.compact ? 'is-active' : ''}" data-action="routine:toggleCompact" aria-pressed="${f.compact ? 'true' : 'false'}" title="Prefer compact days (fewer idle gaps between classes) when ranking suggestions">Compact days</button>
  `;
}

function _plannedCredits(picked) {
  let total = 0;
  for (const code of picked) {
    const list = _store.index.get(code) || [];
    if (list.length === 0) continue;
    const sid = _store.routine.picks[code];
    const sec = (sid != null && list.find(s => s.sectionId === sid)) || list[0];
    if (sec && Number.isFinite(sec.credits)) total += sec.credits;
  }
  return total;
}

function _pickedListHTML(picked, clashMap, selected) {
  return `<div class="routine-picked-list" id="routinePickedList">${_pickedListInner(picked, clashMap, selected)}</div>`;
}

function _pickedListInner(picked, clashMap, selected) {
  return picked.map(code => _courseBlockHTML(code, clashMap, selected)).join('');
}

function _courseBlockHTML(courseCode, clashMap, selected) {
  const sections = _store.index.get(courseCode) || [];
  const currentSid = _store.routine.picks[courseCode];
  const name = sections[0] ? sections[0].courseName : courseCode;
  const resolved = currentSid != null ? sections.find(s => s.sectionId === currentSid) : null;

  // A resolved course folds to a one-line summary unless re-opened via "Change".
  if (resolved && !_store.expanded.has(courseCode)) {
    return _collapsedCourseHTML(courseCode, name, resolved, clashMap.get(resolved.sectionId));
  }

  const rows = [];
  let hiddenClash = 0;
  let hiddenFilter = 0;
  for (const s of _sortSections(sections)) {
    const isPicked = currentSid === s.sectionId;
    // A picked section always shows, even if it now fails a filter the user set.
    if (!isPicked && !_sectionPassesFilters(s)) { hiddenFilter++; continue; }
    const cand = isPicked ? null : _candidateClash(s, courseCode, selected);
    if (_store.hideClashing && !isPicked && cand && (cand.cls || cand.exam)) { hiddenClash++; continue; }
    rows.push(_sectionRowHTML(courseCode, s, isPicked, clashMap.get(s.sectionId), cand));
  }
  const body = rows.length > 0
    ? rows.join('')
    : `<div class="routine-section-empty">No sections match your current picks and filters.</div>`;
  const hiddenParts = [];
  if (hiddenClash > 0)  hiddenParts.push(`${hiddenClash} clashing`);
  if (hiddenFilter > 0) hiddenParts.push(`${hiddenFilter} filtered`);
  const hiddenNote = hiddenParts.length > 0
    ? `<div class="routine-section-hidden">${hiddenParts.join(' · ')} section${hiddenClash + hiddenFilter === 1 ? '' : 's'} hidden</div>`
    : '';
  const collapseBtn = resolved
    ? `<button class="routine-change-btn" data-action="routine:toggleExpand" data-code="${escAttr(courseCode)}">Collapse ▴</button>`
    : '';

  return `
    <div class="routine-course-block">
      <div class="routine-course-head">
        <div>
          <span class="routine-course-code">${escHtml(courseCode)}</span>
          <span class="routine-course-name">${escHtml(name)}</span>
        </div>
        <div class="routine-course-actions">
          ${collapseBtn}
          <button class="routine-remove-x" data-action="routine:removeCourse" data-code="${escAttr(courseCode)}" aria-label="Remove ${escAttr(courseCode)}">×</button>
        </div>
      </div>
      <div class="routine-section-list">
        ${_sectionHeadHTML()}
        ${body}
      </div>
      ${hiddenNote}
    </div>
  `;
}

function _collapsedCourseHTML(courseCode, name, section, mark) {
  const clash = mark && (mark.classClash || mark.examClash);
  const clashPill = clash
    ? `<span class="routine-clash-pill" title="This section clashes with another pick">⚠ clash</span>`
    : '';
  return `
    <div class="routine-course-block routine-course-block--collapsed ${clash ? 'routine-course-block--clash' : ''}">
      <div class="routine-course-head">
        <div class="routine-collapsed-main">
          <span class="routine-course-code">${escHtml(courseCode)}</span>
          <span class="routine-course-name">${escHtml(name)}</span>
          <span class="routine-collapsed-pick">
            <span class="routine-collapsed-sec">Section ${escHtml(section.sectionName || '—')}</span>
            <span class="routine-collapsed-fac">${escHtml(section.facultyInitials || 'TBA')}${_facultyBadgeHTML(section)}</span>
            ${_collapsedLabFacultyHTML(section)}
            <span class="routine-collapsed-sched">${_formatSchedule(section)}</span>
            <span class="routine-collapsed-room" title="Room">${escHtml(_formatRooms(section))}</span>
            ${clashPill}
          </span>
        </div>
        <div class="routine-course-actions">
          <button class="routine-change-btn" data-action="routine:toggleExpand" data-code="${escAttr(courseCode)}">Change ▾</button>
          <button class="routine-remove-x" data-action="routine:removeCourse" data-code="${escAttr(courseCode)}" aria-label="Remove ${escAttr(courseCode)}">×</button>
        </div>
      </div>
    </div>
  `;
}

// A snapshot carries no seat counts and no exam dates (scripts/campus_feed.mjs),
// so the two columns that would show them are left out of the list altogether:
// forty rows of "—" and "No exam dates" are noise, and the note above the list
// already says the data has neither. The schedule column takes the room.
function _sectionListIsBare() {
  return _store.source === 'snapshot';
}

function _sectionHeadHTML() {
  const bare = _sectionListIsBare();
  return `
    <div class="routine-section-head ${bare ? 'routine-section-head--bare' : ''}" aria-hidden="true">
      <span>Sec</span>
      <span>Faculty</span>
      <span>Schedule</span>
      <span>Room</span>
      ${bare ? '' : '<span>Seats</span>\n      <span>Mid · Final</span>'}
    </div>
  `;
}

// Ordering lives in core/routineSectionList.js; the store supplies the mode and
// the rating lookup, which is the only part the pure helper cannot know.
function _sortSections(sections) {
  return sortRoutineSections(sections, _store.sortMode, _ratingValue);
}


function _ratingValue(section) {
  if (!_store.ratingLoaded) return -1;
  const r = getRatingForSection(section, _store.ratingMap);
  return r && r.tier !== 'unknown' ? r.overall : -1;
}

// Does this (unpicked) section clash with any resolved pick from another course?
// Memoized per sectionId under the current picks signature — the result depends
// only on this section vs the selected picks of *other* courses, and a section's
// course is fixed, so sectionId is a sufficient key.
function _candidateClash(section, courseCode, selected) {
  _ensureMemo();
  const cached = _memoCandClash.get(section.sectionId);
  if (cached) return cached;
  let cls = false, exam = false;
  const codes = new Set();
  for (const other of selected) {
    if (other.courseCode === courseCode) continue;
    if (hasClassClash(section, other)) { cls = true; codes.add(other.courseCode); }
    if (hasExamClash(section, other))  { exam = true; codes.add(other.courseCode); }
  }
  const result = { cls, exam, codes: Array.from(codes) };
  _memoCandClash.set(section.sectionId, result);
  return result;
}

function _sectionRowHTML(courseCode, section, isPicked, mark, cand) {
  const seatPct = section.capacity > 0 ? (section.consumedSeat / section.capacity) : 0;
  const seatClass = section.isFull ? 'full' : (seatPct > 0.85 ? 'tight' : 'open');
  const action = isPicked ? 'routine:unpickSection' : 'routine:pickSection';
  const data = `data-code="${escAttr(courseCode)}" data-sid="${escAttr(String(section.sectionId))}"`;
  const pickedClash = isPicked && mark && (mark.classClash || mark.examClash);
  const candClash = !isPicked && cand && (cand.cls || cand.exam);
  const bare = _sectionListIsBare();
  const classes = [
    'routine-section-row',
    bare ? 'routine-section-row--bare' : '',
    isPicked ? 'routine-section--picked' : '',
    pickedClash ? 'routine-section--clash' : '',
    candClash ? 'routine-section--candclash' : '',
  ].filter(Boolean).join(' ');
  const candTitle = candClash ? `Clashes with ${cand.codes.join(', ')}` : '';
  let seatTitle = `${section.consumedSeat}/${section.capacity} seats taken · ${seatsLeft(section)} left`;
  if (section.isFull) seatTitle = 'Section full';
  return `
    <button type="button" class="${classes}" data-action="${action}" ${data}>
      <span class="routine-section-name">Section ${escHtml(section.sectionName || '—')}</span>
      <span class="routine-section-faculty" title="${escAttr(_sectionFacultyTitle(section))}">${escHtml(section.facultyInitials || 'TBA')}${_facultyBadgeHTML(section)}${_sectionLabFacultyHTML(section)}</span>
      <span class="routine-section-schedule">${_formatSchedule(section)}</span>
      <span class="routine-section-room" title="Room">${escHtml(section.roomName || '—')}</span>
      ${bare ? '' : `<span class="routine-section-seats routine-seats--${seatClass}" title="${escAttr(seatTitle)}">${escHtml(_seatText(section))}</span>
      <span class="routine-section-exam" title="Mid · Final exam">${_formatExams(section)}</span>`}
      ${isPicked && mark && mark.classClash ? `<span class="routine-clash-pill" title="Class clash">CLASS ✕</span>` : ''}
      ${isPicked && mark && mark.examClash  ? `<span class="routine-clash-pill routine-clash-pill--exam" title="Exam clash">EXAM ✕</span>` : ''}
      ${candClash && cand.cls  ? `<span class="routine-clash-pill routine-clash-pill--cand" title="${escAttr(candTitle)}">clash</span>` : ''}
      ${candClash && cand.exam && !cand.cls ? `<span class="routine-clash-pill routine-clash-pill--cand routine-clash-pill--candexam" title="${escAttr(candTitle)}">exam</span>` : ''}
    </button>
  `;
}

function _facultyBadgeHTML(section) {
  if (!_store.ratingLoaded) return '';
  const r = getRatingForSection(section, _store.ratingMap);
  if (!r) return '';
  if (r.tier === 'unknown') return '';
  const score = formatRatingScore(r.overall);
  const title = r.tier === 'low-sample'
    ? `Low sample (${r.count} review${r.count === 1 ? '' : 's'})`
    : `Faculty rating ${score} from ${r.count} review${r.count === 1 ? '' : 's'}`;
  return ` <span class="routine-faculty-badge routine-faculty-badge--${r.tier}" title="${escAttr(title)}">★ ${escHtml(score)}</span>`;
}

// Who teaches a section's lab, or null when it has none. Its own list — often
// two people, not always the theory faculty — or "TAP, TBA" until assigned
// (core/connectFeed.js slotFaculties), the same names the grid's lab block shows.
function _labFaculties(section) {
  const hasLab = (section.classSlots || []).some((slot) => slot.kind === 'lab');
  return hasLab ? slotFaculties(section, { kind: 'lab' }) : null;
}

// The folded course row has width to spare, so each lab faculty gets a badge.
function _collapsedLabFacultyHTML(section) {
  const lab = _labFaculties(section);
  if (!lab) return '';
  const names = lab
    .map((f) => `${escHtml(f)}${f === 'TBA' ? '' : _facultyBadgeHTML({ facultyInitials: f })}`)
    .join(', ');
  return `<span class="routine-collapsed-labfac" title="Lab faculty"><span class="routine-lab-tag">Lab</span> ${names}</span>`;
}

// The section list's faculty column is 56px — a second, quieter line under the
// theory faculty, names only; their ratings ride the cell's title.
function _sectionLabFacultyHTML(section) {
  const lab = _labFaculties(section);
  if (!lab) return '';
  return `<span class="routine-section-labfac"><span class="routine-lab-tag">Lab</span> ${escHtml(lab.join(', '))}</span>`;
}

function _sectionFacultyTitle(section) {
  const named = (f) => {
    const r = _knownRating(f);
    return r ? `${f} ★${formatRatingScore(r.overall)}` : f;
  };
  const theory = `Faculty: ${named(section.facultyInitials || 'TBA')}`;
  const lab = _labFaculties(section);
  return lab ? `${theory} · Lab: ${lab.map(named).join(', ')}` : theory;
}

// Rooms for a picked section, de-duplicated in slot order — a section with a
// lab meets in two rooms, and the feed repeats the theory room per slot.
function _formatRooms(section) {
  const rooms = [];
  for (const slot of (section.classSlots || [])) {
    const room = (slot.room || '').trim();
    if (room && !rooms.includes(room)) rooms.push(room);
  }
  if (rooms.length === 0) {
    const fallback = (section.roomName || '').trim();
    return fallback || 'Room TBA';
  }
  return rooms.join(' · ');
}

// "CSE, ENG and SWE".
function _routineProgramList(codes) {
  return codes.length < 2 ? codes.join('') : `${codes.slice(0, -1).join(', ')} and ${codes[codes.length - 1]}`;
}

function _formatSchedule(section) {
  if (!section.classSlots || section.classSlots.length === 0) return 'No schedule';
  const byDay = [...section.classSlots].sort((a, b) => DAY_ORDER.indexOf(a.day) - DAY_ORDER.indexOf(b.day));
  return byDay.map(s => `${DAY_SHORT[s.day] || s.day.slice(0,3)} ${_min2hhmm(s.startMin)}–${_min2hhmm(s.endMin)}`).join(' · ');
}

function _formatExams(section) {
  const mid = section.midExam ? `Mid ${_examDate(section.midExam.date)}` : '';
  const fin = section.finalExam ? `Final ${_examDate(section.finalExam.date)}` : '';
  return [mid, fin].filter(Boolean).join(' · ') || 'No exam dates';
}

// "2026-07-26" -> "Jul 26". Parse the parts by hand so a Date timezone shift
// can't roll the day backward.
function _examDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return dateStr || '';
  return `${MONTHS[Number(m[2]) - 1] || m[2]} ${Number(m[3])}`;
}

// Seat count, made actionable: full sections say so, nearly-full sections show
// how many are left, the rest show taken/capacity.
function _seatText(section) {
  if (section.isFull) return 'FULL';
  const left = seatsLeft(section);
  const pct = section.capacity > 0 ? section.consumedSeat / section.capacity : 0;
  if (pct > 0.85) return `${left} left`;
  return `${section.consumedSeat}/${section.capacity}`;
}

function _min2hhmm(m) {
  const h = Math.floor(m / 60), mm = m % 60;
  const hh = ((h + 11) % 12) + 1;
  const ampm = h < 12 ? 'AM' : 'PM';
  return `${hh}:${String(mm).padStart(2,'0')} ${ampm}`;
}

// Idle-gap duration for the suggestion cards: "45m", "1h", "2h 30m".
function _ageLabel(fetchedAt) {
  if (!fetchedAt) return 'just now';
  const diff = Date.now() - fetchedAt;
  if (diff < 60_000)        return 'just now';
  if (diff < 3_600_000)     return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < 86_400_000)    return `${Math.floor(diff / 3_600_000)} hr ago`;
  return new Date(fetchedAt).toLocaleString();
}

function _renderSuggestions() {
  const wrap = document.getElementById('routineSuggestions');
  // _suggestionsHTML escapes every interpolation via escHtml/escAttr.
  // nosemgrep: javascript.browser.security.insecure-document-method.insecure-document-method
  // nosemgrep: javascript.browser.security.insecure-innerhtml.insecure-innerhtml
  if (wrap) wrap.innerHTML = _suggestionsHTML();
  _syncComboState();
}

// ── SUGGESTIONS (PR 6) ──────────────────────────────────────────────────────
function _suggestionsToolbarHTML(pickedCount) {
  return `
    <div class="routine-suggest-toolbar">
      <button class="btn-primary btn-sm" data-action="routine:suggest" title="Find the best clash-free section combinations">
        ✨ Auto-suggest combinations
      </button>
      <span class="routine-suggest-hint">${pickedCount} course${pickedCount === 1 ? '' : 's'} picked</span>
    </div>
  `;
}

function _suggestionsPanelHTML() {
  const r = _store.suggestionsResult;
  if (!r) return '';
  const headerNote = [];
  if (r.skippedCourses.length > 0) {
    headerNote.push(`<span class="routine-suggest-warn">Skipped (no open sections): ${escHtml(r.skippedCourses.join(', '))}</span>`);
  }
  if (r.truncated) {
    headerNote.push(`<span class="routine-suggest-warn">⚠ Search truncated at ${r.enumerated} combos — too many to enumerate.</span>`);
  }
  if (r.suggestions.length === 0) {
    return `
      <div class="routine-suggest-panel">
        <div class="routine-suggest-panel-head">
          <h4>No clash-free combinations found</h4>
          <button class="routine-remove-x" data-action="routine:closeSuggest" aria-label="Close">×</button>
        </div>
        <div class="routine-suggest-empty">
          Try removing a course or relaxing your picker. Enumerated ${r.enumerated}, all had class clashes.
          ${headerNote.join(' ')}
        </div>
      </div>
    `;
  }
  return `
    <div class="routine-suggest-panel">
      <div class="routine-suggest-panel-head">
        <h4>Top ${r.suggestions.length} clash-free combination${r.suggestions.length === 1 ? '' : 's'}</h4>
        <div class="routine-suggest-meta">
          ${r.feasible} feasible of ${r.enumerated} enumerated
          ${headerNote.length ? '· ' + headerNote.join(' · ') : ''}
        </div>
        <button class="routine-remove-x" data-action="routine:closeSuggest" aria-label="Close">×</button>
      </div>
      <div class="routine-suggest-cards">
        ${r.suggestions.map((s, i) => _comboCardHTML(s, i)).join('')}
      </div>
    </div>
  `;
}

function _comboCardHTML(combo, idx) {
  const b = combo.breakdown;
  const rating = b.avgRating === null ? '—' : b.avgRating.toFixed(1);
  const ratingClass = b.avgRating === null ? 'unknown'
    : b.avgRating >= 4.3 ? 'excellent'
    : b.avgRating >= 3.7 ? 'good'
    : b.avgRating >= 3.0 ? 'mid'
    : b.avgRating >= 2.0 ? 'warn' : 'bad';
  const seatNotes = [];
  if (b.fullCount > 0)  seatNotes.push(`${b.fullCount} FULL`);
  if (b.tightCount > 0) seatNotes.push(`${b.tightCount} tight`);
  const examNote = b.examClashPairs > 0
    ? `<span class="routine-suggest-card-warn">⚠ ${b.examClashPairs} exam clash${b.examClashPairs === 1 ? '' : 'es'}</span>` : '';
  const gapNote = b.gapMinutes === 0
    ? `<span class="routine-suggest-card-gap is-compact" title="No idle gaps between classes">compact</span>`
    : `<span class="routine-suggest-card-gap" title="Total idle time between classes across the week">${escHtml(formatGapMinutes(b.gapMinutes))} gaps</span>`;
  return `
    <div class="routine-suggest-card" data-idx="${idx}">
      <div class="routine-suggest-card-head">
        <span class="routine-suggest-card-rank">#${idx + 1}</span>
        <span class="routine-suggest-card-rating routine-faculty-badge--${ratingClass}" title="Average faculty rating">★ ${escHtml(rating)}</span>
        <span class="routine-suggest-card-score" title="Score">score ${combo.score.toFixed(1)}</span>
        ${seatNotes.length ? `<span class="routine-suggest-card-seats">${escHtml(seatNotes.join(' · '))}</span>` : ''}
        ${gapNote}
        ${examNote}
      </div>
      <div class="routine-suggest-card-list">
        ${combo.sections.map(s => _comboSectionLineHTML(s)).join('')}
      </div>
      <div class="routine-suggest-card-actions">
        <button class="btn-primary btn-sm" data-action="routine:applyCombo" data-idx="${idx}">Apply this combination</button>
      </div>
    </div>
  `;
}

function _comboSectionLineHTML(section) {
  return `
    <div class="routine-suggest-line">
      <span class="routine-suggest-line-code">${escHtml(section.courseCode)}</span>
      <span class="routine-suggest-line-sec">Section ${escHtml(section.sectionName)}</span>
      <span class="routine-suggest-line-fac">${escHtml(section.facultyInitials || 'TBA')}</span>
      <span class="routine-suggest-line-sched">${_formatSchedule(section)}</span>
    </div>
  `;
}
