// e2e-shell/assistant-drawer.spec.js
//
// #435: the Shohoj Assistant launcher + drawer against the built dist-shell/.
// The launcher is gated on BOTH a cloud-capable shell (papersWorkerUrl) and a
// signed-in user (via the __shohojAuthSource e2e seam) — the offline/anonymous
// cases render nothing. The chat turn is driven against a routed stand-in for
// the Worker endpoint, asserting the request carries the Firebase bearer token
// and only the client-shaped transcript (no uid — the Worker derives it).

import { expect, test, anonymousTest } from '../e2e-support/authFixture.js';
import {
  expectStreamFailure,
  expectStreamedTurn,
  installControlledStream,
} from '../e2e-support/assistantStream.js';

const VALID_GLOBALS = {
  _shohoj_firebase_config: {
    apiKey: 'AIzaKey',
    authDomain: 'shohoj.firebaseapp.com',
    projectId: 'shohoj',
    storageBucket: 'shohoj.appspot.com',
    messagingSenderId: '123',
    appId: '1:123:web:abc',
    measurementId: 'G-XYZ',
  },
  // The real Worker origin, not a placeholder: the built shell now ships a CSP
  // whose connect-src only allows this host, and CSP is enforced before
  // page.route() can intercept — a made-up origin would be blocked outright and
  // the assistant round-trip could never run. The request is still fully stubbed.
  _shohoj_papers_worker_url: 'https://shohoj-papers.souravmondal033.workers.dev',
  _shohoj_recaptcha_v3_site_key: 'sitekey',
  _shohoj_google_client_id: 'client-id',
};

const signedIn = async (page) => {
  await page.addInitScript((globals) => {
    Object.assign(window, globals);
    const snapshot = {
      status: 'authenticated',
      uid: 'e2e-uid',
      email: 'student@g.bracu.ac.bd',
      displayName: 'E2E Student',
      isAdmin: false,
    };
    window.__shohojAuthSource = {
      get: () => snapshot,
      subscribe: () => () => {},
      getIdToken: async () => 'e2e-id-token',
    };
  }, VALID_GLOBALS);
};

// The launcher now also requires the Worker's readiness probe (GET /ready) to
// report the Assistant configured (#455). Stub it so the "configured" tests
// see the launcher; the routes below override it to exercise the hidden cases.
const readyReports = async (page, assistant) => {
  await page.route('**/ready', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'ok', capabilities: { assistant } }),
    }),
  );
};

test('the offline shell renders no assistant launcher', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
  await expect(page.locator('.assistant-fab')).toHaveCount(0);
});

anonymousTest('a signed-out cloud shell renders no assistant launcher', async ({ page }) => {
  await page.addInitScript((globals) => {
    Object.assign(window, globals);
  }, VALID_GLOBALS);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  // Auth settles anonymous (no persisted session) → still no launcher.
  await expect(page.locator('.shell-auth').getByRole('button', { name: 'Sign in' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator('.assistant-fab')).toHaveCount(0);
});

test('signed in but assistant unconfigured: no launcher (#455)', async ({ page }) => {
  await signedIn(page);
  await readyReports(page, false);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  // Wait for auth to settle (the account menu appears) so we know the launcher
  // had its chance to render, then assert it did not.
  await expect(page.locator('.shell-auth')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Open Shohoj Assistant' })).toHaveCount(0);
});

test('signed in but readiness probe fails: no launcher (conservative)', async ({ page }) => {
  await signedIn(page);
  await page.route('**/ready', (route) => route.fulfill({ status: 500, body: 'boom' }));
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.shell-auth')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Open Shohoj Assistant' })).toHaveCount(0);
});

// The Assistant is built on BRACU's rules and data, so it is offered only where
// the campus registry says it is (#838). The Worker refuses everyone else; this
// is the launcher not inviting them in the first place.
const signedInAsNsu = async (page) => {
  await page.addInitScript((globals) => {
    Object.assign(window, globals);
    const snapshot = {
      status: 'authenticated',
      uid: 'e2e-nsu',
      email: 'student@northsouth.edu',
      displayName: 'E2E NSU Student',
      isAdmin: false,
      university: 'nsu',
    };
    window.__shohojAuthSource = {
      get: () => snapshot,
      subscribe: () => () => {},
      getIdToken: async () => 'e2e-id-token',
    };
  }, VALID_GLOBALS);
};

test('an NSU student gets no launcher, though the assistant is configured', async ({ page }) => {
  let probes = 0;
  await signedInAsNsu(page);
  await page.route('**/ready', (route) => {
    probes += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'ok', capabilities: { assistant: true } }),
    });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.shell-auth')).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);
  await expect(page.getByRole('button', { name: 'Open Shohoj Assistant' })).toHaveCount(0);
  // Not offered, so not even asked about.
  expect(probes).toBe(0);
});

test('a BRACU student still gets the launcher', async ({ page }) => {
  await signedIn(page);
  await readyReports(page, true);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Open Shohoj Assistant' })).toBeVisible({
    timeout: 15_000,
  });
});

test('signed in: example prompt round-trips through the endpoint with the bearer token', async ({ page }) => {
  await signedIn(page);
  await readyReports(page, true);

  const requests = [];
  await page.route('**/api/assistant', async (route) => {
    const request = route.request();
    requests.push({
      auth: request.headers()['authorization'],
      body: request.postDataJSON(),
    });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ reply: 'You need a 3.8 average on your next 12 credits.' }),
    });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const fab = page.getByRole('button', { name: 'Open Shohoj Assistant' });
  await expect(fab).toBeVisible({ timeout: 15_000 });
  await fab.click();

  const drawer = page.getByRole('dialog', { name: 'Shohoj Assistant' });
  await expect(drawer).toBeVisible();

  // Empty state offers tappable example prompts; tap the CGPA one.
  await drawer.getByRole('button', { name: 'What GPA do I need to reach a 3.5 CGPA?' }).click();
  await expect(drawer.locator('.assistant-bubble--user')).toHaveText(
    'What GPA do I need to reach a 3.5 CGPA?',
  );
  await expect(drawer.locator('.assistant-bubble--reply')).toHaveText(
    'You need a 3.8 average on your next 12 credits.',
  );

  expect(requests).toHaveLength(1);
  expect(requests[0].auth).toBe('Bearer e2e-id-token');
  // The panel asks for a streamed answer (#924); a JSON reply is handled as before.
  expect(requests[0].body).toEqual({
    messages: [{ role: 'user', content: 'What GPA do I need to reach a 3.5 CGPA?' }],
    stream: true,
  });

  // Reopening restores the conversation from the device.
  //
  // This block used to assert the opposite — that closing reset the transcript —
  // which was true when the drawer held it in component state. #543 moved it to
  // IndexedDB and this assertion was never updated, so it has been passing on a
  // race ever since: toHaveCount(0) succeeds the instant it observes an empty
  // log, which is before the async hydrate lands. A fast runner sees the
  // restored bubbles first and fails, three times on 2026-08-27, once blocking a
  // deploy. Waiting for content to APPEAR cannot race — Playwright retries until
  // it does — where waiting for absence passes spuriously on anything async.
  await drawer.getByRole('button', { name: 'Close assistant' }).click();
  await expect(drawer).toHaveCount(0);
  await fab.click();
  await expect(page.locator('.assistant-bubble--user')).toHaveText(
    'What GPA do I need to reach a 3.5 CGPA?',
  );
  await expect(page.locator('.assistant-bubble--reply')).toHaveText(
    'You need a 3.8 average on your next 12 credits.',
  );
  // Restored from IndexedDB, not re-fetched: the endpoint was never called again.
  expect(requests).toHaveLength(1);

  // Clear chat is the reset, and the only one — a device-local record with no
  // visible delete is a record the student cannot get rid of (#543).
  await page.getByRole('button', { name: 'Clear chat history' }).click();
  await expect(page.locator('.assistant-bubble')).toHaveCount(0);
});

// #1042: the Worker only replays assistant turns it signed. The signature has
// to survive the device-local history and go back exactly as it came.
// Twin of the check in e2e/assistant-fab.spec.js.
test('signed in: a reply\'s signature is kept with it and sent back on the next turn', async ({ page }) => {
  await signedIn(page);
  await readyReports(page, true);
  const signature = 'v1.' + 'S'.repeat(43);
  const requests = [];
  await page.route('**/api/assistant', async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ reply: `Answer ${requests.length}.`, signature }),
    });
  });

  const ask = async (question) => {
    const drawer = page.getByRole('dialog', { name: 'Shohoj Assistant' });
    await drawer.getByRole('textbox', { name: 'Message the assistant' }).fill(question);
    await drawer.getByRole('button', { name: 'Send' }).click();
  };
  const fab = page.getByRole('button', { name: 'Open Shohoj Assistant' });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(fab).toBeVisible({ timeout: 15_000 });
  await fab.click();
  await ask('what is my cgpa?');
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Answer 1.');

  // Through IndexedDB and back, not just component state.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(fab).toBeVisible({ timeout: 15_000 });
  await fab.click();
  await expect(page.locator('.assistant-bubble--reply')).toHaveText('Answer 1.');
  await ask('and next semester?');
  await expect(page.locator('.assistant-bubble--reply')).toHaveCount(2);

  expect(requests).toHaveLength(2);
  expect(requests[1].messages).toEqual([
    { role: 'user', content: 'what is my cgpa?' },
    { role: 'assistant', content: 'Answer 1.', signature },
    { role: 'user', content: 'and next semester?' },
  ]);
});

// #924: the answer is shown as it is written. Twin of the legacy check in
// e2e/assistant-fab.spec.js — one helper holds both panels to it.
const openDrawer = async (page) => {
  await signedIn(page);
  await readyReports(page, true);
  await installControlledStream(page, VALID_GLOBALS._shohoj_papers_worker_url);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const fab = page.getByRole('button', { name: 'Open Shohoj Assistant' });
  await expect(fab).toBeVisible({ timeout: 15_000 });
  await fab.click();
  const drawer = page.getByRole('dialog', { name: 'Shohoj Assistant' });
  return async () => {
    await drawer.getByRole('textbox', { name: 'Message the assistant' }).fill('what is my cgpa?');
    await drawer.getByRole('button', { name: 'Send' }).click();
  };
};

test('signed in: a streamed answer grows in place, and the final reply is what is kept', async ({ page }) => {
  await expectStreamedTurn(page, await openDrawer(page));
});

test('signed in: a stream that fails mid-answer keeps no half answer', async ({ page }) => {
  await expectStreamFailure(page, await openDrawer(page));
  await expect(page.locator('.assistant-bubble--user')).toHaveText('what is my cgpa?');
});

test('signed in: a failing endpoint surfaces the unavailable error state', async ({ page }) => {
  await signedIn(page);
  await readyReports(page, true);
  await page.route('**/api/assistant', (route) =>
    route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"assistant_unavailable"}' }),
  );

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const fab = page.getByRole('button', { name: 'Open Shohoj Assistant' });
  await expect(fab).toBeVisible({ timeout: 15_000 });
  await fab.click();

  const drawer = page.getByRole('dialog', { name: 'Shohoj Assistant' });
  await drawer.getByRole('textbox', { name: 'Message the assistant' }).fill('Are seats open in MAT216?');
  await drawer.getByRole('button', { name: 'Send' }).click();

  await expect(drawer.getByRole('alert')).toHaveText(
    'The assistant is temporarily unavailable. Please try again in a bit.',
  );
});

// A live source is required here: signedIn() intentionally freezes identity
// for the ordinary rendering tests above.
import { assistantPrivacyTests } from '../e2e-support/assistantPrivacy.js';
assistantPrivacyTests(test, async page => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(globals => {
    Object.assign(window, globals);
    let snapshot = {
      status: 'authenticated', uid: 'privacy-a', email: 'a@g.bracu.ac.bd',
      isAdmin: false, university: 'bracu',
    };
    const listeners = new Set();
    window.__shohojAuthSource = {
      get: () => snapshot,
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      getIdToken: async () => `token-${snapshot.uid}`,
    };
    window.__switchAssistantUser = uid => {
      snapshot = { ...snapshot, uid, email: `${uid}@g.bracu.ac.bd` };
      for (const listener of listeners) listener();
    };
  }, VALID_GLOBALS);
  await readyReports(page, true);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Open Shohoj Assistant' })).toBeVisible();
});
