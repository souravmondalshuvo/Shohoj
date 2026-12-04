// worker/test/apiParity.test.js
//
// The handler, calendar-feed and reminder-cron paths on both stores (#908).
//
// One student's term, scripted end to end through `worker.fetch` and the
// reminder cron: sign in, add a semester and a course, set tasks with an
// assessment and a reminder, subscribe a calendar and rotate it, get
// reminded, finish and drop things. It runs once on Firestore (over a
// stateful REST fake) and once on D1 (over real SQLite running the real
// migrations), and every response must be the same: status, every header,
// and the body's exact text, with only what is random (ids, feed tokens,
// request ids) put in canonical form. The clock is frozen, so nothing made
// from it differs; it stands where Today, Overdue and Upcoming each have work
// in them. Every email the cron sends must be the same too, recipient and
// all. The D1 run must not touch Firestore at all.
//
// This is the acceptance line "/api/v1 responses are byte-for-byte
// unchanged" for the paths the store sits under; the existing suites assert
// Firestore's own document paths and stay as they are.

import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { exportJWK, exportPKCS8, generateKeyPair, SignJWT } from 'jose';

import worker, { __setTestJwksForTests, runReminderCron } from '../index.js';
import { createFakeD1 } from './helpers/fakeD1.js';
import { firestoreRest } from './helpers/firestoreRest.js';

const PROJECT = 'shohoj-test';
const ORIGIN = 'https://shohoj.example';
const BASE_ENV = {
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_ORIGINS: ORIGIN,
  RESEND_API_KEY: 're_test',
  EMAIL_FROM: 'Shohoj <alerts@shohoj.example>',
};
const CLAIMS = {
  sub: 'firebase-uid-parity',
  email: 'student@g.bracu.ac.bd',
  email_verified: true,
  name: 'Parity Student',
  firebase: { sign_in_provider: 'google.com' },
};
const TZ = 'Asia/Dhaka';
// The frozen clock: 10:00 on 28 February in Dhaka. One task is overdue, one
// is due tonight, and two fall in the next week.
const NOW = '2027-02-28T04:00:00.000Z';
const OVERDUE = '2027-02-27T10:00:00.000Z';
const TONIGHT = '2027-02-28T15:00:00.000Z';
const DUE = '2027-03-01T17:00:00.000Z';
const LATER_DUE = '2027-03-03T12:00:00.000Z';
const DAY_MINUTES = 24 * 60;

async function credentials() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'parity', alg: 'RS256', use: 'sig' };
  const token = await new SignJWT(CLAIMS)
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setIssuer(`https://securetoken.google.com/${PROJECT}`)
    .setAudience(PROJECT)
    .setSubject(CLAIMS.sub)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
  const { privateKey: saKey } = await generateKeyPair('RS256', { extractable: true });
  const serviceAccount = JSON.stringify({
    client_email: 'parity@shohoj-test.iam.gserviceaccount.com',
    private_key: await exportPKCS8(saKey),
    token_uri: 'https://oauth2.googleapis.com/token',
  });
  return { token, jwk, serviceAccount };
}

/**
 * The network both runs see: Google's token endpoint, Resend (each email
 * recorded), and Firestore, answered by the stateful fake. Firestore lists a
 * collection in document-id order, and runs the cron's collection-group query
 * (every `reminders` document whose status is the one asked for, in path
 * order, up to the limit).
 */
function network() {
  const firestore = firestoreRest();
  const firestoreCalls = [];
  const emails = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = init.method || 'GET';
    if (url.hostname === 'oauth2.googleapis.com') {
      return Response.json({ access_token: 'sa-token', expires_in: 3600 });
    }
    if (url.hostname === 'api.resend.com') {
      emails.push(JSON.parse(init.body));
      return Response.json({ id: `email_${emails.length}` });
    }
    if (url.hostname !== 'firestore.googleapis.com') throw new Error(`unexpected fetch: ${method} ${url}`);
    firestoreCalls.push(`${method} ${url.pathname}`);
    if (method === 'POST' && url.pathname.endsWith(':runQuery')) {
      const { structuredQuery: q } = JSON.parse(init.body);
      const [{ collectionId }] = q.from;
      const { fieldPath } = q.where.fieldFilter.field;
      const want = q.where.fieldFilter.value.stringValue;
      const rows = [...firestore.docs.entries()]
        .filter(([path]) => path.split('/').at(-2) === collectionId)
        .filter(([, doc]) => doc.fields[fieldPath]?.stringValue === want)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, q.limit ?? Infinity)
        .map(([path, doc]) => ({ document: { name: `projects/${PROJECT}/databases/(default)/documents/${path}`, fields: doc.fields } }));
      return Response.json(rows);
    }
    const res = await firestore.fetch(url.toString(), init);
    const path = url.pathname.split('/documents/')[1] ?? '';
    if (method === 'GET' && path.split('/').length % 2 === 1 && res.ok) {
      const body = await res.json();
      body.documents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return Response.json(body);
    }
    return res;
  };
  return { fetch, firestoreCalls, emails };
}

/**
 * Make the Worker's randomness repeat: ids and feed tokens come from
 * `crypto.getRandomValues`, and the two runs must mint the same ones in the
 * same order, or lists in id order would differ only because the ids did.
 */
function repeatableRandomness() {
  const original = crypto.getRandomValues;
  let state = 0x9e3779b9;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  Object.defineProperty(crypto, 'getRandomValues', {
    configurable: true,
    writable: true,
    value: (buf) => {
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = next() & 0xff;
      return buf;
    },
  });
  return () => Object.defineProperty(crypto, 'getRandomValues', { configurable: true, writable: true, value: original });
}

function call(method, path, token, body) {
  const headers = new Headers({ Origin: ORIGIN });
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return new Request(`https://worker.local${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** A response as it went out: status, every header, and the body's exact text. */
async function answer(res) {
  return { status: res.status, headers: [...res.headers], body: await res.text() };
}

/** The body, parsed, for the script to read ids and URLs from. */
function json(reply) {
  return JSON.parse(reply.body);
}

/** The calendar feed's token, from the URL the API hands back. */
function feedPath(feed) {
  const body = json(feed);
  const url = body?.feed?.url ?? body?.url;
  assert.ok(typeof url === 'string', `no feed url in ${feed.body}`);
  return new URL(url).pathname;
}

/**
 * One student's term. Returns every answer, in order, under a name, so a
 * mismatch says which step differed.
 */
async function term(env, token, net) {
  const out = {};
  const run = async (name, method, path, body, auth = token) => {
    out[name] = await answer(await worker.fetch(call(method, path, auth, body), env, {}));
    return out[name];
  };

  await run('me', 'GET', '/api/v1/me');
  await run('me again', 'GET', '/api/v1/me');
  const semester = await run('add semester', 'POST', '/api/v1/semesters', { sessionId: 20263, status: 'ACTIVE' });
  const semesterId = json(semester).semester.id;
  await run('semesters', 'GET', '/api/v1/semesters');
  await run('semester', 'GET', `/api/v1/semesters/${semesterId}`);
  await run('add semester twice', 'POST', '/api/v1/semesters', { sessionId: 20263, status: 'ACTIVE' });
  const course = await run('enrol', 'POST', '/api/v1/enrollments', { semesterId, courseCode: 'CSE220' });
  const enrollmentId = json(course).enrollment.id;
  await run('enrol in nothing', 'POST', '/api/v1/enrollments', { semesterId: 'sem_bracu_19991', courseCode: 'CSE220' });
  await run('courses', 'GET', `/api/v1/enrollments?semesterId=${semesterId}`);

  const first = await run('add task', 'POST', '/api/v1/tasks', { title: 'CSE220 Assignment 2', type: 'ASSIGNMENT', enrollmentId, dueAt: DUE });
  const taskId = json(first).task.id;
  const second = await run('add loose task', 'POST', '/api/v1/tasks', { title: 'Read chapter 4', type: 'ASSIGNMENT', dueAt: LATER_DUE });
  const looseId = json(second).task.id;
  await run('add overdue task', 'POST', '/api/v1/tasks', { title: 'Lab report 3', type: 'ASSIGNMENT', enrollmentId, dueAt: OVERDUE });
  await run('add task due tonight', 'POST', '/api/v1/tasks', { title: 'Quiz 2 prep', type: 'ASSIGNMENT', dueAt: TONIGHT });
  await run('add bad task', 'POST', '/api/v1/tasks', { title: '', type: 'ASSIGNMENT' });
  await run('tasks', 'GET', '/api/v1/tasks');
  await run('course tasks', 'GET', `/api/v1/tasks?enrollmentId=${enrollmentId}`);
  await run('rename task', 'PATCH', `/api/v1/tasks/${taskId}`, { title: 'CSE220 Assignment 2 (revised)' });
  await run('task', 'GET', `/api/v1/tasks/${taskId}`);
  await run('no such task', 'GET', `/api/v1/tasks/tsk_${'0'.repeat(32)}`);

  await run('set assessment', 'PUT', `/api/v1/tasks/${taskId}/assessment`, { totalMarks: 40, weightPercent: 40 });
  await run('assessment', 'GET', `/api/v1/tasks/${taskId}/assessment`);
  await run('assessments', 'GET', '/api/v1/assessments');

  await run('remind a day before', 'POST', `/api/v1/tasks/${taskId}/reminders`, { offsetMinutes: DAY_MINUTES });
  await run('remind twice', 'POST', `/api/v1/tasks/${taskId}/reminders`, { offsetMinutes: DAY_MINUTES });
  await run('remind an hour before', 'POST', `/api/v1/tasks/${looseId}/reminders`, { offsetMinutes: 60 });
  await run('reminders', 'GET', `/api/v1/tasks/${taskId}/reminders`);

  await run('today', 'GET', `/api/v1/tasks/today?tz=${encodeURIComponent(TZ)}`);
  await run('upcoming', 'GET', `/api/v1/tasks/upcoming?tz=${encodeURIComponent(TZ)}&days=7`);

  // The calendar: subscribe, read it with no token, rotate, the old URL dies.
  await run('no feed yet', 'GET', '/api/v1/tasks/feed');
  const feed = await run('subscribe', 'POST', '/api/v1/tasks/feed');
  const oldPath = feedPath(feed);
  await run('feed', 'GET', '/api/v1/tasks/feed');
  await run('calendar', 'GET', oldPath, undefined, null);
  const rotated = await run('rotate', 'POST', '/api/v1/tasks/feed');
  await run('old calendar', 'GET', oldPath, undefined, null);
  await run('new calendar', 'GET', feedPath(rotated), undefined, null);
  await run('unsubscribe', 'DELETE', '/api/v1/tasks/feed');
  await run('revoked calendar', 'GET', feedPath(rotated), undefined, null);

  // A minute after the day-before reminder falls due, the cron sends it; the
  // hour-before one on the other task is not due yet.
  const nowMs = Date.parse(DUE) - DAY_MINUTES * 60_000 + 60_000;
  out['cron'] = { status: 0, type: 'cron', body: await runReminderCron(env, nowMs) };
  out['emails'] = { status: 0, type: 'emails', body: net.emails };
  await run('reminders after', 'GET', `/api/v1/tasks/${taskId}/reminders`);
  out['cron again'] = { status: 0, type: 'cron', body: await runReminderCron(env, nowMs) };

  await run('finish loose task', 'PUT', `/api/v1/tasks/${looseId}/completion`, { completed: true });
  await run('done tasks', 'GET', '/api/v1/tasks?status=DONE');
  await run('delete loose task', 'DELETE', `/api/v1/tasks/${looseId}`);
  await run('drop course', 'DELETE', `/api/v1/enrollments/${enrollmentId}`);
  await run('tasks after drop', 'GET', '/api/v1/tasks');
  await run('assessments after drop', 'GET', '/api/v1/assessments');
  await run('delete semester', 'DELETE', `/api/v1/semesters/${semesterId}`);
  await run('semesters at the end', 'GET', '/api/v1/semesters');
  return out;
}

/**
 * Random values in canonical form: each id, feed token or request id
 * becomes the n-th one seen. Nothing else is touched; the clock is frozen, so timestamps match as
 * they are.
 */
function canonical(answers) {
  const seen = new Map();
  const text = JSON.stringify(answers)
    .replace(/\b[a-z]{3}_[0-9a-f]{32}\b/g, (id) => {
      if (!seen.has(id)) seen.set(id, `<id${seen.size}>`);
      return seen.get(id);
    })
    .replace(/\/feeds\/tasks\/([A-Za-z0-9_-]{20,})\.ics/g, (_, t) => {
      if (!seen.has(t)) seen.set(t, `<token${seen.size}>`);
      return `/feeds/tasks/${seen.get(t)}.ics`;
    })
    // Each response's x-request-id, from crypto.randomUUID.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, (uuid) => {
      if (!seen.has(uuid)) seen.set(uuid, `<uuid${seen.size}>`);
      return seen.get(uuid);
    });
  return JSON.parse(text);
}

test("a student's term answers the same on D1 as on Firestore, and D1 never calls Firestore", async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
  const { token, jwk, serviceAccount } = await credentials();
  __setTestJwksForTests({ keys: [jwk] });
  const realFetch = globalThis.fetch;
  try {
    const onFirestoreNet = network();
    globalThis.fetch = onFirestoreNet.fetch;
    let restore = repeatableRandomness();
    const onFirestore = await term({ ...BASE_ENV, SERVICE_ACCOUNT_JSON: serviceAccount }, token, onFirestoreNet).finally(restore);

    const onD1Net = network();
    globalThis.fetch = onD1Net.fetch;
    const db = createFakeD1();
    restore = repeatableRandomness();
    const onD1 = await term({ ...BASE_ENV, SERVICE_ACCOUNT_JSON: serviceAccount, ACADEMIC_STORE: 'd1', ACADEMIC_DB: db }, token, onD1Net).finally(restore);

    // The script did what it says on Firestore, so the comparison means something.
    assert.equal(onFirestore['add task'].status, 201);
    const today = json(onFirestore['today']);
    assert.equal(today.overdue.length, 1);
    assert.equal(today.dueToday.length, 1);
    assert.equal(json(onFirestore['upcoming']).items.length, 2);
    assert.equal(onFirestore['calendar'].status, 200);
    assert.match(onFirestore['calendar'].body, /BEGIN:VCALENDAR/);
    assert.equal(onFirestore['old calendar'].status, 404);
    assert.equal(onFirestore['cron'].body.emailed, 1);
    assert.equal(onFirestore['cron again'].body.emailed, 0);
    assert.equal(onFirestoreNet.emails.length, 1);
    assert.deepEqual(onFirestoreNet.emails[0].to, [CLAIMS.email]);

    const a = canonical(onFirestore);
    const b = canonical(onD1);
    for (const step of Object.keys(a)) assert.deepEqual(b[step], a[step], `step "${step}" differs`);
    assert.deepEqual(Object.keys(b), Object.keys(a));

    assert.deepEqual(onD1Net.firestoreCalls, []);
    assert.ok(db.statements.length > 0);
  } finally {
    globalThis.fetch = realFetch;
    __setTestJwksForTests(null);
    mock.timers.reset();
  }
});
