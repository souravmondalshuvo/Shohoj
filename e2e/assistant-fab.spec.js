import { expect, test } from '@playwright/test';
import { unlockCalculator } from './helpers/gate.js';
import { selectCalcTab } from './helpers/tabs.js';
import { expectStreamFailure, expectStreamedTurn, installControlledStream } from '../e2e-support/assistantStream.js';

// Browser coverage for the Shohoj Assistant launcher on the legacy page (#533):
// the three-condition gate, one chat turn end to end, tab-aware starter
// prompts, and the transcript surviving a tab switch.
//
// All external requests are aborted except the stubbed Worker, so the real
// Firebase SDK (CDN imports) never boots and the _shohoj_* identity globals
// installed below stand — the same approach as the seats/profile specs.

// The real Worker origin, stubbed by page.route below. It has to be this exact
// host: the page's CSP connect-src allow-lists it, and a made-up test origin is
// blocked before the request leaves the page — so using one would test nothing
// but the CSP. Pinning it here also proves the endpoint stays reachable under
// the shipped policy.
const WORKER = 'https://shohoj-papers.souravmondal033.workers.dev';

// Identity + config the launcher gates on. Installed before any page script so
// the first refreshLauncher() call already sees a signed-in student.
function signedInStub(worker) {
  window._shohoj_papers_worker_url = worker;
  window.__uid = 'u1';
  window._shohoj_currentUid = () => window.__uid;
  window._shohoj_isAuthReady = () => true;
  window._shohoj_idToken = async () => 'id-token';
  // Records that the drawer flushed local edits before its first turn.
  window.__flushes = 0;
  window._shohoj_flushCloudSave = async () => {
    window.__flushes += 1;
    return true;
  };
}

/**
 * Boot the app with a stubbed Worker.
 * @param {object} opts
 *  - assistant: what GET /ready reports for capabilities.assistant
 *  - reply: the string POST /api/assistant answers with
 *  - status: HTTP status for the chat turn (default 200)
 *  - signature: the reply's signature, as the Worker issues one (#1042)
 *  - stub: init script (omit for the signed-out case)
 */
async function boot(page, opts = {}) {
  const {
    assistant = true, reply = 'Your CGPA is 3.42.', status = 200, stub = signedInStub, hold = null,
    signature = null,
  } = opts;
  const turns = [];
  page.on('dialog', d => d.accept());
  await page.addInitScript(() => {
    try { localStorage.clear(); sessionStorage.clear(); } catch {}
    window.Chart = window.Chart || class { destroy() {} };
  });
  if (stub) await page.addInitScript(stub, WORKER);

  await page.route('https://**/*', async route => {
    const url = route.request().url();
    const cors = { 'access-control-allow-origin': '*' };
    if (url === `${WORKER}/ready`) {
      return route.fulfill({
        status: 200, contentType: 'application/json', headers: cors,
        body: JSON.stringify({ capabilities: { assistant } }),
      });
    }
    if (url === `${WORKER}/api/assistant`) {
      turns.push({
        auth: route.request().headers().authorization,
        body: JSON.parse(route.request().postData() || '{}'),
      });
      // Optionally keep the turn in flight so the pending state can be examined.
      if (hold) await hold;
      return route.fulfill({
        status, contentType: 'application/json', headers: cors,
        body: JSON.stringify(
          status === 200 ? { reply, ...(signature ? { signature } : {}) } : { error: 'nope' },
        ),
      });
    }
    return route.abort();
  });

  await unlockCalculator(page);

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  return { turns };
}

const fab = page => page.locator('#assistantFab');
const drawer = page => page.locator('#assistantDrawer');

test('a signed-in student gets the launcher; opening it shows the chat drawer', async ({ page }) => {
  await boot(page);
  await expect(fab(page)).toBeVisible();

  await fab(page).click();
  await expect(drawer(page)).toBeVisible();
  await expect(drawer(page)).toContainText('Shohoj Assistant');
  // Where chats live is stated in the panel, not just in the code (#543).
  await expect(drawer(page)).toContainText('Chats stay on this device');
  // The launcher steps aside while the drawer is open.
  await expect(fab(page)).toBeHidden();
});

test('signed-out visitors get no launcher at all', async ({ page }) => {
  // No identity stub: the page boots with Firebase blocked, so nobody is signed in.
  await boot(page, { stub: null });
  await expect(fab(page)).toHaveCount(0);
});

test('the launcher stays hidden when the Worker reports the assistant unconfigured', async ({ page }) => {
  // #455: a launcher we cannot stand behind is worse than no launcher.
  await boot(page, { assistant: false });
  await expect(page.locator('.assistant-fab')).toHaveCount(0);
  // Give the probe room to land before trusting the absence.
  await page.waitForTimeout(300);
  await expect(page.locator('.assistant-fab')).toHaveCount(0);
});

// The Assistant is built on BRACU's rules and data — the CGPA scale and retake
// rule, prerequisites, programs, the section feed. A student of another campus
// would be handed another university's numbers as their own, so it is offered
// only where the campus registry says it is (and the Worker refuses the rest).
const NSU = 'first.last@northsouth.edu';
const BRACU = '21301234@g.bracu.ac.bd';

/** The signed-in stub, as a student with this address. */
async function becomeStudent(page, email) {
  await page.evaluate(address => {
    window._shohoj_userProfile = () => ({ signedIn: true, email: address });
    window.dispatchEvent(new Event('shohoj:auth-changed'));
  }, email);
}

test('an NSU student gets no launcher, though the Worker reports the assistant ready', async ({ page }) => {
  await page.addInitScript(address => {
    window._shohoj_userProfile = () => ({ signedIn: true, email: address });
  }, NSU);
  await boot(page);
  // Signed in and unlocked, so the launcher has had its chance to appear.
  await expect(page.locator('#calcTabs')).toBeVisible();
  // Long enough for the readiness probe to come back "ready" and be ignored.
  await page.waitForTimeout(800);
  await expect(fab(page)).toHaveCount(0);
});

test('the launcher follows the campus without a reload', async ({ page }) => {
  await boot(page);
  await becomeStudent(page, BRACU);
  await expect(fab(page)).toBeVisible();

  await becomeStudent(page, NSU);
  await expect(fab(page)).toHaveCount(0);

  await becomeStudent(page, BRACU);
  await expect(fab(page)).toBeVisible();
});

test('the launcher follows the auth state without a reload', async ({ page }) => {
  await boot(page, { stub: null });
  await expect(fab(page)).toHaveCount(0);

  await page.evaluate(worker => {
    window._shohoj_papers_worker_url = worker;
    window._shohoj_currentUid = () => 'u1';
    window._shohoj_isAuthReady = () => true;
    window.dispatchEvent(new CustomEvent('shohoj:auth-changed', { detail: { signedIn: true } }));
  }, WORKER);
  await expect(fab(page)).toBeVisible();

  await page.evaluate(() => {
    window._shohoj_currentUid = () => null;
    window.dispatchEvent(new CustomEvent('shohoj:auth-changed', { detail: { signedIn: false } }));
  });
  await expect(fab(page)).toHaveCount(0);
});

test('asking a question posts the transcript and renders the reply', async ({ page }) => {
  const { turns } = await boot(page);
  await fab(page).click();

  await page.locator('.assistant-input').fill('what is my cgpa?');
  await page.locator('.assistant-send').click();

  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');
  await expect(page.locator('.assistant-bubble--user')).toHaveText('what is my cgpa?');
  expect(turns).toHaveLength(1);
  expect(turns[0].auth).toBe('Bearer id-token');
  // The panel asks for a streamed answer (#924); a JSON reply is handled as before.
  expect(turns[0].body).toEqual({
    messages: [{ role: 'user', content: 'what is my cgpa?' }],
    stream: true,
  });
  // Pending local edits are pushed first, or the Worker reads stale Firestore data.
  expect(await page.evaluate(() => window.__flushes)).toBe(1);

  // Every turn flushes, not just the first: an edit made between questions sits
  // in the same debounce window, and a stale answer later is just as wrong.
  await page.locator('.assistant-input').fill('and next semester?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--user')).toHaveCount(2);
  expect(await page.evaluate(() => window.__flushes)).toBe(2);
});

// Campus machines are shared. One student's questions — and the model's answers
// about their grades — must not survive into the next student's session, on
// screen or in the payload.
test('a chat does not survive a sign-out into the next student session', async ({ page }) => {
  const { turns } = await boot(page);
  await fab(page).click();
  await page.locator('.assistant-input').fill('what is my cgpa?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');
  await page.keyboard.press('Escape');

  // Student A signs out, student B signs in on the same tab.
  await page.evaluate(() => {
    window.__uid = null;
    window.dispatchEvent(new CustomEvent('shohoj:auth-changed', { detail: { signedIn: false } }));
    window.__uid = 'u2';
    window.dispatchEvent(new CustomEvent('shohoj:auth-changed', { detail: { signedIn: true } }));
  });

  await fab(page).click();
  await expect(page.locator('.assistant-bubble')).toHaveCount(0);
  await expect(drawer(page)).toContainText('Try one:');

  // …and nothing of A's is replayed as B's context.
  await page.locator('.assistant-input').fill('what about me?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveCount(1);
  expect(turns[turns.length - 1].body).toEqual({
    messages: [{ role: 'user', content: 'what about me?' }],
    stream: true,
  });
});

test('a model reply is rendered as text, never as markup', async ({ page }) => {
  await boot(page, { reply: '<img src=x onerror="window.__xss=1">' });
  await fab(page).click();
  await page.locator('.assistant-input').fill('hi');
  await page.locator('.assistant-send').click();

  const bubble = page.locator('.assistant-bubble--reply');
  await expect(bubble).toHaveText('<img src=x onerror="window.__xss=1">');
  await expect(bubble.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
});

// A static "Thinking…" during a multi-second wait reads as a frozen panel.
test('the pending state animates, and still announces itself to screen readers', async ({ page }) => {
  // Hold the reply open so the pending state can be inspected mid-flight.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { turns } = await boot(page, { hold: held });
  await fab(page).click();
  await page.locator('.assistant-input').fill('what is my cgpa?');
  await page.locator('.assistant-send').click();

  const pending = page.locator('.assistant-bubble--pending');
  await expect(pending).toBeVisible();
  // Three dots, animating — not the word sitting still.
  await expect(pending.locator('.assistant-typing i')).toHaveCount(3);
  const animated = await pending.locator('.assistant-typing i').first().evaluate(
    (el) => getComputedStyle(el).animationName,
  );
  expect(animated).not.toBe('none');
  // The word remains for anyone who cannot see a pulse.
  await expect(pending.locator('.assistant-sr-only')).toHaveText('Thinking…');

  release();
  await expect(page.locator('.assistant-bubble--reply')).toContainText('3.42');
  expect(turns).toHaveLength(1);
});

// #924: the answer is shown as it is written. Twin of the shell's check in
// e2e-shell/assistant-drawer.spec.js — one helper holds both panels to it.
const askCgpa = page => async () => {
  await page.locator('.assistant-input').fill('what is my cgpa?');
  await page.locator('.assistant-send').click();
};

test('a streamed answer grows in place, and the final reply is what is kept', async ({ page }) => {
  await installControlledStream(page, WORKER);
  await boot(page);
  await fab(page).click();
  await expectStreamedTurn(page, askCgpa(page));
});

test('a stream that fails mid-answer keeps no half answer', async ({ page }) => {
  await installControlledStream(page, WORKER);
  await boot(page);
  await fab(page).click();
  await expectStreamFailure(page, askCgpa(page));
  await expect(page.locator('.assistant-bubble--user')).toHaveText('what is my cgpa?');
});

test('a failed turn shows an error and keeps the question in the log', async ({ page }) => {
  await boot(page, { status: 429 });
  await fab(page).click();
  await page.locator('.assistant-input').fill('seats in MAT216?');
  await page.locator('.assistant-send').click();

  await expect(page.locator('.assistant-error')).toContainText('Slow down');
  await expect(page.locator('.assistant-bubble--user')).toHaveText('seats in MAT216?');
});

test('starter prompts follow the tab the student is on', async ({ page }) => {
  await boot(page);
  await fab(page).click();
  const examples = page.locator('.assistant-example');
  await expect(examples).toHaveCount(3);
  await expect(examples.first()).toContainText('GPA');

  // Close, move to Seat Status, reopen: the seat question leads instead.
  await page.locator('.assistant-drawer-close').click();
  await selectCalcTab(page, 'seats');
  await fab(page).click();
  await expect(page.locator('.assistant-example').first()).toContainText(/seats/i);
});

// ── Device-local history (#543) ──────────────────────────────────────────────
// The transcript moved out of sessionStorage, which died with the tab, into an
// IndexedDB record on this device. These two tests are the only coverage that
// touches real IndexedDB — the unit tests inject a fake — so they are the ones
// that prove the store actually works in a browser.

test('the transcript survives a reload, not just a tab switch', async ({ page }) => {
  await boot(page);
  await fab(page).click();
  await page.locator('.assistant-input').fill('what is my cgpa?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');

  // A new day, or a new tab: everything in memory and in sessionStorage is gone.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await fab(page).click();
  await expect(page.locator('.assistant-bubble--user')).toHaveText('what is my cgpa?');
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');
});

test('"Clear chat" deletes the history, and it stays deleted', async ({ page }) => {
  await boot(page);
  await fab(page).click();
  await page.locator('.assistant-input').fill('what is my cgpa?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');

  await page.locator('.assistant-drawer-clear').click();
  await expect(page.locator('.assistant-bubble--user')).toHaveCount(0);
  // The starter prompts come back, which is what an empty drawer looks like.
  await expect(drawer(page)).toContainText('Try one:');

  // A record that outlives the tab has to be deletable for real, not just
  // cleared from the screen.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await fab(page).click();
  await expect(page.locator('.assistant-bubble--user')).toHaveCount(0);
});

test('a turn carries the routine picks the Worker cannot look up', async ({ page }) => {
  const { turns } = await boot(page);
  // What the Routine Builder persists for this student, in this browser.
  await page.evaluate(() => {
    localStorage.setItem('shohoj_routine_v1', JSON.stringify({ picks: { CSE220: 11 } }));
  });

  await fab(page).click();
  await page.locator('.assistant-input').fill('when is my first class on Sunday?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveCount(1);

  expect(turns[0].body.routine).toEqual({ picks: { CSE220: 11 } });
});

// #1042: the Worker only replays assistant turns it signed. The signature has
// to survive the device-local history and go back exactly as it came.
// Twin of the check in e2e-shell/assistant-drawer.spec.js.
test('a reply\'s signature is kept with it and sent back on the next turn', async ({ page }) => {
  const signature = 'v1.' + 'S'.repeat(43);
  const { turns } = await boot(page, { signature });
  await fab(page).click();
  await page.locator('.assistant-input').fill('what is my cgpa?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');

  // Through IndexedDB and back, not just memory.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await fab(page).click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');
  await page.locator('.assistant-input').fill('and next semester?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveCount(2);

  expect(turns).toHaveLength(2);
  expect(turns[1].body.messages).toEqual([
    { role: 'user', content: 'what is my cgpa?' },
    { role: 'assistant', content: 'Your CGPA is 3.42.', signature },
    { role: 'user', content: 'and next semester?' },
  ]);
});

test('the transcript survives closing the drawer and switching tabs', async ({ page }) => {
  await boot(page);
  await fab(page).click();
  await page.locator('.assistant-input').fill('what is my cgpa?');
  await page.locator('.assistant-send').click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');

  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
  await selectCalcTab(page, 'seats');

  await fab(page).click();
  await expect(page.locator('.assistant-bubble--user')).toHaveText('what is my cgpa?');
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Your CGPA is 3.42.');
});

import { assistantPrivacyTests } from '../e2e-support/assistantPrivacy.js';
assistantPrivacyTests(test, async page => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await boot(page);
  await page.evaluate(() => {
    window.__switchAssistantUser = uid => {
      window.__uid = uid;
      window.dispatchEvent(new CustomEvent('shohoj:auth-changed'));
    };
  });
  await expect(fab(page)).toBeVisible();
});
