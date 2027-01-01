// js/ui/assistantFab.js
//
// Shohoj Assistant (#533) on the legacy page: a floating launcher pill in the
// bottom-right plus a chat drawer. Mounted once on <body>, so it follows the
// student across every calculator tab — the Seats and Routine tabs are where
// "are there seats in MAT216?" actually gets asked, not the hero.
//
// The Worker side already exists and is untouched (#435): POST /api/assistant
// verifies the Firebase token, bakes the uid into its own loaders, and answers
// only from that student's data. This module is transport + DOM.
//
// Gating mirrors the React shell exactly, and the third condition is the #455
// lesson — the drawer once shipped while ANTHROPIC_API_KEY was unset and failed
// on every single turn. The launcher appears only when:
//   - the Worker URL is configured,
//   - the student is signed in (the endpoint requires a token),
//   - their campus has the `assistant` feature — it is built on BRACU's rules
//     and data, and would give anyone else another university's CGPA and
//     prerequisites as their own; the Worker refuses them too — and
//   - GET /ready affirmatively reports the assistant configured.
// An inconclusive probe keeps the launcher hidden. Signed-out visitors get no
// launcher at all rather than a button that dead-ends in an auth wall.
//
// Everything is built with createElement + textContent and wired with
// addEventListener: model output is never parsed as HTML, and prod CSP drops
// inline on* attributes anyway (script-src-attr). Replies go through
// assistantFormat, which renders the model's markdown as real elements rather
// than printing its punctuation (#730) — still node by node, never innerHTML.

import {
  examplePromptsForTab,
  fetchAssistantAvailability,
  sendAssistantTurn,
} from '../core/assistantClient.js';
import { getActiveCampus } from '../core/activeCampus.js';
import { renderAssistantReply } from '../core/assistantFormat.js';
import { hasFeature } from '../core/university.js';
// The transcript moved from sessionStorage (dies with the tab) to a device-local
// IndexedDB record that survives a new tab and a new day (#543). Still local,
// still uid-stamped, still deletable from the drawer.
import {
  clearStoredHistory,
  loadStoredHistory,
  saveStoredHistory,
} from '../core/assistantHistory.js';
import { ASSISTANT_MORPH_CLOSE_MS, morphPanel } from '../core/assistantMorph.js';

// Kept honest as the tools grow: since #579 the Assistant also reads the
// faculty ratings your campus already sees in the Reviews tab, so "only your
// own saved data" would no longer be true. Twin of the note in
// src/features/assistant/AssistantDrawer.tsx — change both.
const DRAWER_NOTE =
  'Answers use your own saved data and Shohoj’s faculty ratings. Chats stay on this device — nothing is uploaded, and “Clear chat” deletes them.';

let _fab = null;
let _drawer = null;
let _logEl = null;
let _inputEl = null;
let _sendEl = null;
let _quotaHintEl = null;
let _transcript = [];
let _pending = false;
// The answer so far while a turn streams (#924); '' when nothing is written yet.
let _partial = '';
let _error = null;
// The Worker's daily allowance for this student (#746), last known from a
// turn's response. Null until the first turn — the drawer opens with no
// pre-emptive count, since GET /ready is unauthenticated and cannot carry
// one. Twin of the state in src/features/assistant/AssistantDrawer.tsx —
// change both.
let _quota = null;
let _availability = 'unknown';
// The readiness probe runs at most once per page load. refreshLauncher() is
// called on every auth change (which flaps repeatedly while Firestore settles),
// so a probe that re-armed itself on a non-ready answer would spin: fail →
// refresh → probe → fail. An inconclusive probe therefore keeps the launcher
// hidden until the next reload rather than retrying in a loop.
let _probed = false;
// Whose chat is in _transcript. Campus machines are shared, so a change of uid
// — including a sign-out — has to drop the previous student's turns rather than
// let them show up in the drawer, or be replayed as the next student's context.
let _owner = null;
// Invalidates history loads and replies across account changes and Clear chat.
let _assistantGeneration = 0;

// ── Environment ───────────────────────────────────────────────────────────────

function workerUrl() {
  const u = window._shohoj_papers_worker_url;
  return typeof u === 'string' && u.startsWith('http') ? u.replace(/\/$/, '') : null;
}

function currentUid() {
  return (typeof window._shohoj_currentUid === 'function' && window._shohoj_currentUid()) || null;
}

function signedIn() {
  return !!currentUid();
}

// The active campus is BRACU for anyone no campus claims (an admin on an
// outside address), and whatever an admin has chosen to view the site as.
function offeredOnCampus() {
  return hasFeature(getActiveCampus(), 'assistant');
}

function authReady() {
  return typeof window._shohoj_isAuthReady === 'function' ? !!window._shohoj_isAuthReady() : true;
}

function getToken() {
  return typeof window._shohoj_idToken === 'function'
    ? window._shohoj_idToken()
    : Promise.resolve(null);
}

// The Routine Builder's picks, for the routine tool. They live only in this
// browser — the cloud snapshot the Worker reads carries semesters, never these
// — so they travel with the turn (#543). Same key routineTab.js persists to.
const ROUTINE_PICKS_KEY = 'shohoj_routine_v1';

function readRoutinePicks() {
  try {
    const raw = localStorage.getItem(ROUTINE_PICKS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.picks ? { picks: parsed.picks } : null;
  } catch {
    // Unreadable storage, or junk left by an older build: the routine tool
    // reports "nothing picked" rather than the turn failing.
    return null;
  }
}

/** Which calculator tab the student is on, for the starter prompts. */
function activeTab() {
  const el = document.querySelector('#calcTabs [data-tab].active');
  if (el?.dataset?.tab) return el.dataset.tab;
  try {
    return sessionStorage.getItem('shohoj_active_tab') || '';
  } catch (_e) {
    return '';
  }
}

// Fire and forget: the student's next keystroke must not wait on a write, and
// the store never throws — a browser with no IndexedDB (private mode) simply
// does not persist.
function persist() {
  const owner = _owner;
  saveStoredHistory(owner, _transcript);
}

// ── Drawer rendering ──────────────────────────────────────────────────────────

function bubble(role, text, extraClass) {
  const div = document.createElement('div');
  const isUser = role === 'user';
  div.className =
    'assistant-bubble ' +
    (isUser ? 'assistant-bubble--user' : 'assistant-bubble--reply assistant-bubble--rich') +
    (extraClass ? ' ' + extraClass : '');
  if (isUser) {
    // The student's own message is shown exactly as typed: their newlines are
    // theirs, and there is no markdown in it to render.
    div.textContent = text;
  } else {
    div.appendChild(renderAssistantReply(text, document));
  }
  return div;
}

function renderEmptyState() {
  const wrap = document.createElement('div');
  wrap.className = 'assistant-empty';
  const p = document.createElement('p');
  p.textContent = 'Ask about your CGPA goals, your routine, degree progress, prerequisites, seats, free rooms, or faculty ratings. Try one:';
  wrap.appendChild(p);
  examplePromptsForTab(activeTab()).forEach(prompt => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'assistant-example';
    btn.textContent = prompt;
    btn.addEventListener('click', () => ask(prompt));
    wrap.appendChild(btn);
  });
  return wrap;
}

// A live indicator, not the word "Thinking…" sitting still. Several seconds of
// static text reads as a frozen panel, which makes the wait feel longer than it
// is (#553). The dots animate; the word stays for screen readers, which cannot
// see a pulse.
function pendingBubble() {
  const div = document.createElement('div');
  div.className = 'assistant-bubble assistant-bubble--reply assistant-bubble--pending';

  const label = document.createElement('span');
  label.className = 'assistant-sr-only';
  label.textContent = 'Thinking…';

  const dots = document.createElement('span');
  dots.className = 'assistant-typing';
  dots.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 3; i++) dots.appendChild(document.createElement('i'));

  div.append(label, dots);
  return div;
}

function renderLog() {
  if (!_logEl) return;
  _logEl.replaceChildren();

  if (_transcript.length === 0 && !_pending) {
    _logEl.appendChild(renderEmptyState());
  } else {
    _transcript.forEach(m => _logEl.appendChild(bubble(m.role, m.content)));
    if (_pending) {
      _logEl.appendChild(
        _partial ? bubble('assistant', _partial, 'assistant-bubble--streaming') : pendingBubble(),
      );
    }
  }
  setStreamingBusy();

  if (_error) {
    const err = document.createElement('div');
    err.className = 'assistant-error';
    err.setAttribute('role', 'alert');
    err.textContent = _error;
    _logEl.appendChild(err);
  }

  _logEl.scrollTo({ top: _logEl.scrollHeight });
  const exhausted = _quota != null && _quota.remaining <= 0;
  if (_sendEl) _sendEl.disabled = _pending || exhausted || !_inputEl?.value.trim();
  if (_inputEl) _inputEl.disabled = _pending;
  renderQuotaHint();
}

// While an answer streams the log is busy, so a screen reader waits for the
// finished reply instead of reading every fragment as it lands. Only then:
// "Thinking…" before the first word is still announced, as it always was.
function setStreamingBusy() {
  if (!_logEl) return;
  if (_pending && _partial) _logEl.setAttribute('aria-busy', 'true');
  else _logEl.removeAttribute('aria-busy');
}

// Show the answer so far (#924). The growing bubble is rewritten in place:
// rebuilding the whole log for every fragment would re-render the transcript
// many times a second and hand a screen reader the whole chat each time.
function renderPartial() {
  const live = _logEl?.querySelector('.assistant-bubble--streaming');
  if (!live || !_partial) {
    renderLog();
    return;
  }
  live.replaceChildren(renderAssistantReply(_partial, document));
  _logEl.scrollTo({ top: _logEl.scrollHeight });
}

// A quiet reminder once the allowance is running low, and the reason the send
// button is disabled once it hits zero — otherwise a greyed-out button with no
// explanation reads as broken, not as "come back tomorrow".
function renderQuotaHint() {
  if (!_quotaHintEl) return;
  if (_quota == null || _quota.remaining > 5) {
    _quotaHintEl.textContent = '';
    _quotaHintEl.hidden = true;
    return;
  }
  _quotaHintEl.hidden = false;
  _quotaHintEl.textContent =
    _quota.remaining <= 0
      ? "You've used today's free messages. More open up tomorrow."
      : `${_quota.remaining} free message${_quota.remaining === 1 ? '' : 's'} left today.`;
}

async function ask(question) {
  const content = String(question || '').trim();
  if (!content || _pending || !_owner || _owner !== currentUid()) return;
  const owner = _owner;
  const generation = ++_assistantGeneration;
  const isCurrent = () => generation === _assistantGeneration && _owner === owner && currentUid() === owner;
  const next = [..._transcript, { role: 'user', content }];
  _transcript = next;
  if (_inputEl) _inputEl.value = '';
  _error = null;
  _pending = true;
  persist();
  renderLog();

  try {
    // The Worker answers from users/{uid} in Firestore. Push anything still
    // sitting in the local debounce window first, or a student who just typed
    // their grades is told they have no saved semesters. This runs before every
    // turn, not just the first: edits made between questions sit in the same
    // debounce window, and a stale answer to a later question is just as wrong.
    if (typeof window._shohoj_flushCloudSave === 'function') {
      await window._shohoj_flushCloudSave();
    }
    if (!isCurrent()) return;
    const result = await sendAssistantTurn(next, {
      workerUrl: workerUrl(),
      getToken: async () => {
        if (!isCurrent()) return null;
        const token = await getToken();
        return isCurrent() ? token : null;
      },
      routine: readRoutinePicks(),
      onPartialReply: text => {
        if (!isCurrent()) return;
        _partial = text;
        renderPartial();
      },
    });
    if (!isCurrent()) return;
    if (result.ok) {
      // The signature rides with the reply, untouched, so the Worker will trust
      // this turn as history next time (#1042). Twin of AssistantDrawer.tsx.
      _transcript = [
        ...next,
        result.signature
          ? { role: 'assistant', content: result.reply, signature: result.signature }
          : { role: 'assistant', content: result.reply },
      ];
      persist();
      if (result.quota) _quota = result.quota;
    } else {
      _error = result.error;
      if (result.code === 'quota-exhausted') {
        _quota = { remaining: 0, limit: _quota?.limit ?? 0, resetsAt: result.resetsAt ?? null };
      }
    }
  } finally {
    if (isCurrent()) {
      _pending = false;
      _partial = '';
      renderLog();
      _inputEl?.focus();
    }
  }
}

function buildDrawer() {
  const aside = document.createElement('aside');
  aside.className = 'assistant-drawer';
  aside.id = 'assistantDrawer';
  aside.setAttribute('role', 'dialog');
  aside.setAttribute('aria-label', 'Shohoj Assistant');
  aside.setAttribute('aria-modal', 'false');

  const header = document.createElement('header');
  header.className = 'assistant-drawer-header';
  const title = document.createElement('h2');
  title.className = 'assistant-drawer-title';
  title.textContent = 'Shohoj Assistant';
  // Chats now outlive the tab, so deleting them has to be reachable from the
  // drawer itself — a device-local record with no visible delete is a record
  // the student cannot get rid of (#543).
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'assistant-drawer-clear';
  clear.setAttribute('aria-label', 'Clear chat history');
  clear.textContent = 'Clear chat';
  clear.addEventListener('click', () => {
    _assistantGeneration += 1;
    _pending = false;
    _partial = '';
    if (_inputEl) _inputEl.value = '';
    _transcript = [];
    _error = null;
    clearStoredHistory();
    renderLog();
    _inputEl?.focus();
  });
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'assistant-drawer-close';
  close.setAttribute('aria-label', 'Close assistant');
  close.textContent = '✕';
  close.addEventListener('click', () => closeDrawer());
  header.append(title, clear, close);

  const note = document.createElement('p');
  note.className = 'assistant-drawer-note';
  note.textContent = DRAWER_NOTE;

  _logEl = document.createElement('div');
  _logEl.className = 'assistant-log';
  _logEl.setAttribute('aria-live', 'polite');

  const form = document.createElement('form');
  form.className = 'assistant-composer';
  _inputEl = document.createElement('textarea');
  _inputEl.className = 'assistant-input';
  _inputEl.rows = 2;
  _inputEl.maxLength = 4000;
  _inputEl.placeholder = 'Ask about your courses…';
  _inputEl.setAttribute('aria-label', 'Message the assistant');
  _sendEl = document.createElement('button');
  _sendEl.type = 'submit';
  _sendEl.className = 'assistant-send';
  _sendEl.textContent = 'Send';
  _sendEl.disabled = true;
  form.append(_inputEl, _sendEl);

  form.addEventListener('submit', e => {
    e.preventDefault();
    ask(_inputEl.value);
  });
  _inputEl.addEventListener('input', () => {
    const exhausted = _quota != null && _quota.remaining <= 0;
    _sendEl.disabled = _pending || exhausted || !_inputEl.value.trim();
  });
  _inputEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      ask(_inputEl.value);
    }
  });

  _quotaHintEl = document.createElement('p');
  _quotaHintEl.className = 'assistant-quota-hint';
  _quotaHintEl.hidden = true;

  aside.append(header, note, _logEl, form, _quotaHintEl);
  renderQuotaHint();
  return aside;
}

function onKeydown(e) {
  if (e.key === 'Escape' && _drawer) closeDrawer();
}

/** The panel on its way out, still in the DOM only for its exit animation. */
let _exiting = null;
/** The opening morph, kept so a quick close can call it off mid-flight. */
let _openMorph = null;

/** Drop a closing panel immediately — used when it is in the way. */
function dropExiting() {
  _exiting?.remove();
  _exiting = null;
}

function openDrawer() {
  if (_drawer) return;
  // Reopening mid-exit would stack two panels in the same corner.
  dropExiting();
  // IndexedDB is async, so the drawer opens empty and fills in. Guarded on the
  // way back: a student who signs out, or types before the read lands, must not
  // have the stored record dropped on top of what is on screen.
  _transcript = [];
  const hydratingFor = _owner;
  const generation = ++_assistantGeneration;
  loadStoredHistory(hydratingFor).then((stored) => {
    if (!_drawer || generation !== _assistantGeneration || _owner !== hydratingFor || currentUid() !== hydratingFor || _transcript.length > 0) return;
    if (stored.length === 0) return;
    _transcript = stored;
    renderLog();
  });
  _error = null;
  // Measured while the pill is still on screen — a display:none launcher has an
  // empty rect, and this rect is the whole starting shape of the morph.
  const pill = _fab ? _fab.getBoundingClientRect() : null;
  _drawer = buildDrawer();
  _drawer.classList.add('assistant-drawer--morphing');
  document.body.appendChild(_drawer);
  document.addEventListener('keydown', onKeydown);
  renderLog();

  const node = _drawer;
  const morph = morphPanel(node, pill, 'open');
  _openMorph = morph;
  if (!morph) {
    // No morph to run (reduced motion, or no Web Animations API): the panel
    // simply appears, as it did before the move existed.
    node.classList.remove('assistant-drawer--morphing');
    if (_fab) _fab.style.display = 'none';
  } else {
    // The pill rides above the panel and fades on its own schedule (CSS), so
    // the handover is visible rather than a cut. It only leaves the layout once
    // the shape has finished travelling.
    _fab?.classList.add('assistant-fab--morphing');
    const settle = () => {
      node.classList.remove('assistant-drawer--morphing');
      morph.cancel();
      if (_fab) {
        _fab.classList.remove('assistant-fab--morphing');
        // Guard the case where the student closed again mid-morph: the pill is
        // back on duty by then and must not be hidden out from under them.
        if (_drawer === node) _fab.style.display = 'none';
      }
    };
    morph.finished.then(settle, () => {});
  }
  _inputEl?.focus();
}

function closeDrawer() {
  _assistantGeneration += 1;
  _pending = false;
  _partial = '';
  if (!_drawer) return;
  const node = _drawer;
  document.removeEventListener('keydown', onKeydown);
  // Detach the state refs up front: from here on the panel is scenery, and a
  // turn that resolves during the animation must not render into it.
  _drawer = null;
  _logEl = null;
  _inputEl = null;
  _sendEl = null;
  _quotaHintEl = null;
  // A close landing mid-open: drop the opening shape so the two morphs don't
  // fight over the same clip.
  _openMorph?.cancel();
  _openMorph = null;
  node.classList.remove('assistant-drawer--morphing');

  // The pill has to be back in the layout before it can be measured, and it is
  // the target the panel shrinks into, so it comes back first either way.
  if (_fab) _fab.style.display = '';
  const pill = _fab ? _fab.getBoundingClientRect() : null;

  dropExiting();
  const morph = morphPanel(node, pill, 'close');
  if (!morph) {
    node.remove();
    _fab?.focus();
    return;
  }

  _exiting = node;
  node.classList.add('assistant-drawer--closing');
  _fab?.classList.add('assistant-fab--returning');
  const finish = () => {
    if (_exiting !== node) return;
    _exiting = null;
    node.remove();
    _fab?.classList.remove('assistant-fab--returning');
  };
  // finished settles on its own; the timer is the safety net for the cases
  // where it never does (a backgrounded tab pauses the animation), so a dead
  // panel can't be left sitting on the page.
  morph.finished.then(finish, finish);
  setTimeout(finish, ASSISTANT_MORPH_CLOSE_MS + 400);
  _fab?.focus();
}

// ── Launcher gate ─────────────────────────────────────────────────────────────

function mountFab() {
  if (_fab) return;
  _fab = document.createElement('button');
  _fab.type = 'button';
  _fab.className = 'assistant-fab';
  _fab.id = 'assistantFab';
  _fab.setAttribute('aria-label', 'Open Shohoj Assistant');
  const spark = document.createElement('span');
  spark.setAttribute('aria-hidden', 'true');
  spark.textContent = '✦';
  _fab.append(spark, document.createTextNode(' Assistant'));
  _fab.addEventListener('click', () => openDrawer());
  document.body.appendChild(_fab);
}

function unmountFab() {
  closeDrawer();
  _fab?.remove();
  _fab = null;
}

function probe() {
  if (_probed) return;
  const base = workerUrl();
  if (!base) return;
  _probed = true;
  fetchAssistantAvailability({ workerUrl: base }).then(next => {
    _availability = next;
    // Only a 'ready' answer has anything to show. Re-entering refreshLauncher()
    // on any other result would just call probe() again — see _probed above.
    if (next === 'ready') refreshLauncher();
  });
}

/** Re-evaluate the three gate conditions and mount/unmount accordingly. */
export function refreshLauncher() {
  const uid = currentUid();
  if (uid !== _owner) {
    const previous = _owner;
    // Remove the old panel immediately, including any closing animation: even
    // its draft and quota belong only to the previous student.
    closeDrawer();
    dropExiting();
    _quota = null;
    _owner = uid;
    _transcript = [];
    _error = null;
    // A sign-out, or a different student on a shared machine: drop the stored
    // record as well, so nothing of theirs is left in the tab. Going from "not
    // known yet" to a uid is just auth resolving after boot — the stored record
    // is uid-stamped and only reads back for its owner, so it can be adopted.
    if (previous !== null || uid === null) clearStoredHistory();
  }
  if (!workerUrl() || !authReady() || !signedIn() || !offeredOnCampus()) {
    unmountFab();
    return;
  }
  if (_availability !== 'ready') {
    probe();
    unmountFab();
    return;
  }
  mountFab();
}

export function initAssistantFab() {
  refreshLauncher();
  // Auth resolves after boot and can flap while Firestore settles, so the
  // launcher follows the auth state rather than the first frame's answer.
  window.addEventListener('shohoj:auth-changed', () => refreshLauncher());
  // ...and the campus, which can change with no auth event at all: an admin
  // switching the site to another university's view.
  window.addEventListener('shohoj:campus-changed', () => refreshLauncher());
}
