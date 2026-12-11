// Worker auth hardening (#1043):
//   1. Admin power needs a recent sign-in and a live, unrevoked account.
//   2. Production CORS does not trust localhost.
//   3. The auth refusal names no campus.
//
// Offline: Google's JWKS, OAuth exchange, Identity Toolkit and Firestore are
// all faked here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeJwt, exportJWK, exportPKCS8, generateKeyPair, SignJWT } from 'jose';
import worker, {
  __resetServiceAccountTokenCacheForTests,
  __setTestJwksForTests,
  corsHeaders,
} from '../index.js';
import {
  ADMIN_LOOKUP_TTL_MS,
  ADMIN_MAX_AUTH_AGE_SEC,
  AdminSessionError,
  IDENTITY_TOOLKIT_SCOPE,
  ADMIN_MAX_FUTURE_SKEW_SEC,
  __resetAdminLookupCacheForTests,
  __setGoogleCallTimeoutForTests,
  assertAccountLive,
  assertLiveAdminSession,
  assertRecentSignIn,
} from '../adminSession.js';
import { firestoreRest } from './helpers/firestoreRest.js';

const PROJECT = 'auth-hardening-test';
const LIVE_SITE = 'https://souravmondalshuvo.github.io';
const now = () => Math.floor(Date.now() / 1000);

const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...(await exportJWK(publicKey)), kid: 'auth-hardening', alg: 'RS256', use: 'sig' };

const STUDENT = {
  user_id: 'student',
  email: 'student@g.bracu.ac.bd',
  email_verified: true,
  firebase: { sign_in_provider: 'google.com' },
};
// An admin on an address no campus claims: every paper read uses admin power.
const ADMIN = {
  user_id: 'admin',
  email: 'admin@example.invalid',
  email_verified: true,
  admin: true,
  firebase: { sign_in_provider: 'google.com' },
};

const sign = (claims) =>
  new SignJWT(claims)
    .setSubject(claims.user_id)
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setAudience(PROJECT)
    .setIssuer(`https://securetoken.google.com/${PROJECT}`)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);

const BASE_ENV = {
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_ORIGINS: LIVE_SITE,
  SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'worker@auth-hardening-test.iam.gserviceaccount.com',
    private_key: await exportPKCS8(privateKey),
    token_uri: 'https://oauth.example.invalid/token',
  }),
};

/**
 * Run `fn` against the Worker with Google faked.
 * `account(uid)` answers Identity Toolkit: a user record, null (no such
 * account), or a Response to return as-is (an outage).
 */
async function harness(fn, { account = (uid) => ({ localId: uid }) } = {}) {
  __resetAdminLookupCacheForTests();
  __setTestJwksForTests({ keys: [jwk] });
  const db = firestoreRest();
  const deleted = [];
  const lookups = [];
  const tokenScopes = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === 'oauth.example.invalid') {
      const scope = decodeJwt(new URLSearchParams(String(init.body)).get('assertion')).scope;
      tokenScopes.push(scope);
      return Response.json({ access_token: `token-for:${scope}`, expires_in: 3600 });
    }
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const body = JSON.parse(init.body);
      lookups.push({ path: url.pathname, uid: body.localId[0], auth: init.headers.Authorization });
      const answer = account(body.localId[0]);
      if (answer instanceof Response) return answer;
      return Response.json(answer ? { users: [answer] } : { kind: 'identitytoolkit#GetAccountInfoResponse' });
    }
    return db.fetch(input, init);
  };
  const env = {
    ...BASE_ENV,
    PAPERS_BUCKET: {
      get: async () => ({ body: 'PDF', size: 3, httpMetadata: { contentType: 'application/pdf' } }),
      delete: async (path) => {
        deleted.push(path);
      },
    },
  };
  const request = async (method, path, claims, { origin } = {}) =>
    worker.fetch(
      new Request(`https://worker.example.invalid${path}`, {
        method,
        headers: {
          ...(claims ? { Authorization: `Bearer ${await sign(claims)}` } : {}),
          ...(origin ? { Origin: origin } : {}),
        },
      }),
      env,
      { waitUntil() {} },
    );
  try {
    await fn({ db, request, deleted, lookups, tokenScopes });
  } finally {
    globalThis.fetch = realFetch;
    __setTestJwksForTests(null);
  }
}

const FILE = '/file?path=papers/CSE110/student/x.pdf';
const fresh = (claims) => ({ ...claims, auth_time: now() - 60 });
const stale = (claims) => ({ ...claims, auth_time: now() - ADMIN_MAX_AUTH_AGE_SEC - 60 });

// ── 1. Admin session ────────────────────────────────────────────────────────

test('admin delete with a stale sign-in → 401 reauth_required, before any lookup', async () =>
  harness(async ({ request, deleted, lookups }) => {
    const res = await request('DELETE', FILE, stale(ADMIN));
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.code, 'reauth_required');
    assert.match(body.error, /sign in again/i);
    assert.deepEqual(deleted, []);
    assert.equal(lookups.length, 0, 'a stale token costs no network call');
  }));

test('admin delete with no auth_time at all is treated as stale', async () =>
  harness(async ({ request, deleted }) => {
    const res = await request('DELETE', FILE, ADMIN);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, 'reauth_required');
    assert.deepEqual(deleted, []);
  }));

test('fresh admin delete → 200, after one accounts:lookup with an identitytoolkit token', async () =>
  harness(async ({ request, deleted, lookups, tokenScopes }) => {
    const res = await request('DELETE', FILE, fresh(ADMIN));
    assert.equal(res.status, 200);
    assert.deepEqual(deleted, ['papers/CSE110/student/x.pdf']);
    assert.equal(lookups.length, 1);
    assert.equal(lookups[0].uid, 'admin');
    assert.equal(lookups[0].path, `/v1/projects/${PROJECT}/accounts:lookup`);
    assert.equal(lookups[0].auth, `Bearer token-for:${IDENTITY_TOOLKIT_SCOPE}`);
    assert.ok(tokenScopes.includes(IDENTITY_TOOLKIT_SCOPE));
    // The cached answer serves the next action.
    assert.equal((await request('DELETE', FILE, fresh(ADMIN))).status, 200);
    assert.equal(lookups.length, 1);
  }));

test('disabled admin account → 401 account_revoked, nothing deleted', async () =>
  harness(
    async ({ request, deleted }) => {
      const res = await request('DELETE', FILE, fresh(ADMIN));
      assert.equal(res.status, 401);
      assert.equal((await res.json()).code, 'account_revoked');
      assert.deepEqual(deleted, []);
    },
    { account: (uid) => ({ localId: uid, disabled: true }) },
  ));

test('revoked admin session (auth_time before validSince) → 401 account_revoked', async () =>
  harness(
    async ({ request, deleted }) => {
      const res = await request('DELETE', FILE, fresh(ADMIN));
      assert.equal(res.status, 401);
      assert.equal((await res.json()).code, 'account_revoked');
      assert.deepEqual(deleted, []);
    },
    // Sessions revoked 10 s ago. The token's sign-in was 60 s ago.
    { account: (uid) => ({ localId: uid, validSince: String(now() - 10) }) },
  ));

test('a sign-in AFTER the revocation is accepted', async () =>
  harness(
    async ({ request }) => {
      assert.equal((await request('DELETE', FILE, fresh(ADMIN))).status, 200);
    },
    { account: (uid) => ({ localId: uid, validSince: String(now() - 3600) }) },
  ));

test('deleted admin account (lookup finds no user) → 401 account_revoked', async () =>
  harness(
    async ({ request, deleted }) => {
      const res = await request('DELETE', FILE, fresh(ADMIN));
      assert.equal(res.status, 401);
      assert.equal((await res.json()).code, 'account_revoked');
      assert.deepEqual(deleted, []);
    },
    { account: () => null },
  ));

test('lookup outage fails CLOSED → 503 admin_check_unavailable, and is not cached', async () => {
  let down = true;
  await harness(
    async ({ request, deleted, lookups }) => {
      const res = await request('DELETE', FILE, fresh(ADMIN));
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, 'admin_check_unavailable');
      assert.deepEqual(deleted, []);
      down = false;
      assert.equal((await request('DELETE', FILE, fresh(ADMIN))).status, 200);
      assert.equal(lookups.length, 2, 'a failure is retried, not remembered');
    },
    {
      account: (uid) =>
        down ? new Response('{"error":{"code":403}}', { status: 403 }) : { localId: uid },
    },
  );
});

test('a network failure reaching Identity Toolkit fails closed too', async () =>
  harness(
    async ({ request, deleted }) => {
      const res = await request('DELETE', FILE, fresh(ADMIN));
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, 'admin_check_unavailable');
      assert.deepEqual(deleted, []);
    },
    {
      account: () => {
        throw new TypeError('fetch failed');
      },
    },
  ));

test('non-admin delete is still a plain 403 and triggers no lookup', async () =>
  harness(async ({ request, deleted, lookups }) => {
    const res = await request('DELETE', FILE, stale(STUDENT));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'Forbidden');
    assert.deepEqual(deleted, []);
    assert.equal(lookups.length, 0);
  }));

test('students are unaffected: a weeks-old sign-in still downloads an approved paper, no lookup', async () =>
  harness(async ({ db, request, lookups }) => {
    db.seed('papers/p1', { approved: true, university: 'bracu', uploaderUid: 'someone', storagePath: 'papers/CSE110/someone/p1.pdf', mimeType: 'application/pdf' });
    const res = await request('GET', '/download?paperId=p1', { ...STUDENT, auth_time: now() - 30 * 86400 });
    assert.equal(res.status, 200);
    assert.equal(lookups.length, 0);
  }));

test('an admin reading what any student could read is not asked to re-sign-in', async () =>
  harness(async ({ db, request, lookups }) => {
    db.seed('papers/p2', { approved: true, university: 'bracu', uploaderUid: 'someone', storagePath: 'papers/CSE110/someone/p2.pdf', mimeType: 'application/pdf' });
    const campusAdmin = { ...STUDENT, user_id: 'campus-admin', admin: true };
    const res = await request('GET', '/download?paperId=p2', stale(campusAdmin));
    assert.equal(res.status, 200);
    assert.equal(lookups.length, 0);
  }));

test('download that USES admin power (unapproved, not yours) is gated like delete', async () =>
  harness(async ({ db, request, lookups }) => {
    db.seed('papers/p3', { approved: false, university: 'bracu', uploaderUid: 'someone', storagePath: 'papers/CSE110/someone/p3.pdf', mimeType: 'application/pdf' });
    const campusAdmin = { ...STUDENT, user_id: 'campus-admin', admin: true };
    const staleRes = await request('GET', '/download?paperId=p3', stale(campusAdmin));
    assert.equal(staleRes.status, 401);
    assert.equal((await staleRes.json()).code, 'reauth_required');
    assert.equal((await request('GET', '/download?paperId=p3', fresh(campusAdmin))).status, 200);
    assert.equal(lookups.length, 1);
    // A student is still refused outright, with no lookup on their behalf.
    assert.equal((await request('GET', '/download?paperId=p3', fresh(STUDENT))).status, 403);
    assert.equal(lookups.length, 1);
  }));

test('adminSession: the window edges and the cache TTL', async () => {
  const t = 1_800_000_000;
  assert.doesNotThrow(() => assertRecentSignIn({ auth_time: t - ADMIN_MAX_AUTH_AGE_SEC }, t));
  assert.throws(() => assertRecentSignIn({ auth_time: t - ADMIN_MAX_AUTH_AGE_SEC - 1 }, t), AdminSessionError);
  assert.throws(() => assertRecentSignIn({ auth_time: 'yesterday' }, t), AdminSessionError);
  // A sign-in from an hour in the future is a forged or broken clock, not "fresh".
  assert.throws(() => assertRecentSignIn({ auth_time: t + 3600 }, t), AdminSessionError);

  assert.doesNotThrow(() => assertAccountLive({ auth_time: t }, { localId: 'a' }));
  assert.doesNotThrow(() => assertAccountLive({ auth_time: t }, { localId: 'a', validSince: String(t) }));
  assert.throws(() => assertAccountLive({ auth_time: t }, { localId: 'a', validSince: 'garbage' }), AdminSessionError);

  __resetAdminLookupCacheForTests();
  let calls = 0;
  const deps = (nowMs) => ({
    projectId: PROJECT,
    nowMs,
    getAccessToken: async () => 'tok',
    fetchFn: async () => {
      calls++;
      return Response.json({ users: [{ localId: 'ttl' }] });
    },
  });
  const claims = { user_id: 'ttl', auth_time: t };
  await assertLiveAdminSession(claims, deps(t * 1000));
  await assertLiveAdminSession(claims, deps(t * 1000 + ADMIN_LOOKUP_TTL_MS - 1));
  assert.equal(calls, 1, 'served from cache inside the TTL');
  await assertLiveAdminSession(claims, deps(t * 1000 + ADMIN_LOOKUP_TTL_MS));
  assert.equal(calls, 2, 're-checked once the TTL lapses');
  assert.ok(ADMIN_LOOKUP_TTL_MS <= 60_000, 'revocation must bite within a minute');
});

test('a future auth_time within the skew passes; beyond it counts as stale', () => {
  const t = 1_800_000_000;
  assert.doesNotThrow(() => assertRecentSignIn({ auth_time: t + ADMIN_MAX_FUTURE_SKEW_SEC }, t));
  assert.throws(
    () => assertRecentSignIn({ auth_time: t + ADMIN_MAX_FUTURE_SKEW_SEC + 1 }, t),
    (e) => e instanceof AdminSessionError && e.code === 'reauth_required',
  );
  // The legacy client applies the same five minutes before it opens the popup.
  assert.equal(ADMIN_MAX_FUTURE_SKEW_SEC, 5 * 60);
});

// A Google endpoint that accepts the request and never answers: it settles
// only when the caller's AbortSignal fires.
function hangUntilAborted(init) {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return; // no signal: hang forever, and the test times out
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function adminDeleteWith(fetchImpl) {
  __resetAdminLookupCacheForTests();
  __resetServiceAccountTokenCacheForTests();
  __setTestJwksForTests({ keys: [jwk] });
  __setGoogleCallTimeoutForTests(50);
  const deleted = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => fetchImpl(new URL(typeof input === 'string' ? input : input.url), init);
  try {
    const started = Date.now();
    const res = await worker.fetch(
      new Request(`https://worker.example.invalid${FILE}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${await sign(fresh({ ...ADMIN, user_id: `admin-${started}` }))}` },
      }),
      { ...BASE_ENV, PAPERS_BUCKET: { delete: async (p) => { deleted.push(p); } } },
      { waitUntil() {} },
    );
    return { res, deleted, elapsed: Date.now() - started };
  } finally {
    globalThis.fetch = realFetch;
    __setGoogleCallTimeoutForTests(null);
    __setTestJwksForTests(null);
  }
}

test('a stalled accounts:lookup times out into the fail-closed 503', async () => {
  const { res, deleted, elapsed } = await adminDeleteWith((url, init) => {
    if (url.hostname === 'oauth.example.invalid') return Response.json({ access_token: 'tok', expires_in: 3600 });
    if (url.hostname === 'identitytoolkit.googleapis.com') return hangUntilAborted(init);
    throw new Error(`unexpected ${url.hostname}`);
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'admin_check_unavailable');
  assert.deepEqual(deleted, []);
  assert.ok(elapsed < 5000, `answered in ${elapsed} ms, not left hanging`);
});

test('a stalled service-account token exchange times out into the same 503', async () => {
  const { res, deleted } = await adminDeleteWith((url, init) => {
    if (url.hostname === 'oauth.example.invalid') return hangUntilAborted(init);
    throw new Error(`unexpected ${url.hostname}`);
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'admin_check_unavailable');
  assert.deepEqual(deleted, []);
});

test('a read that used admin power is never cached; a student read keeps its short private cache', async () =>
  harness(async ({ db, request }) => {
    db.seed('papers/pending', { approved: false, university: 'bracu', uploaderUid: 'someone', storagePath: 'papers/CSE110/someone/pending.pdf', mimeType: 'application/pdf' });
    db.seed('papers/public', { approved: true, university: 'bracu', uploaderUid: 'someone', storagePath: 'papers/CSE110/someone/public.pdf', mimeType: 'application/pdf' });
    const campusAdmin = { ...STUDENT, user_id: 'campus-admin', admin: true };

    const adminRead = await request('GET', '/download?paperId=pending', fresh(campusAdmin));
    assert.equal(adminRead.status, 200);
    assert.equal(adminRead.headers.get('Cache-Control'), 'private, no-store');

    // Another campus's paper also uses admin power.
    const outsideAdmin = await request('GET', '/download?paperId=public', fresh(ADMIN));
    assert.equal(outsideAdmin.status, 200);
    assert.equal(outsideAdmin.headers.get('Cache-Control'), 'private, no-store');

    const studentRead = await request('GET', '/download?paperId=public', STUDENT);
    assert.equal(studentRead.status, 200);
    assert.equal(studentRead.headers.get('Cache-Control'), 'private, max-age=300');
  }));

// ── 2. CORS ─────────────────────────────────────────────────────────────────

const wranglerToml = readFileSync(fileURLToPath(new URL('../wrangler.toml', import.meta.url)), 'utf8');
const PROD_ORIGINS = wranglerToml.match(/^ALLOWED_ORIGINS\s*=\s*"([^"]*)"/m)?.[1];
const LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?$/i;

test('production ALLOWED_ORIGINS lists no loopback origin', () => {
  assert.ok(PROD_ORIGINS, 'ALLOWED_ORIGINS found in wrangler.toml [vars]');
  const origins = PROD_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  assert.deepEqual(origins, [LIVE_SITE], "production lists the live site and nothing else");
  for (const o of origins) assert.doesNotMatch(o, LOOPBACK, `${o} must live in .dev.vars, not wrangler.toml`);
});

test('under the production config, CORS denies localhost and allows the live site', async () => {
  const env = { ALLOWED_ORIGINS: PROD_ORIGINS };
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5174']) {
    assert.equal(corsHeaders(env, origin)['Access-Control-Allow-Origin'], undefined, origin);
  }
  assert.equal(corsHeaders(env, LIVE_SITE)['Access-Control-Allow-Origin'], LIVE_SITE);

  const res = await worker.fetch(
    new Request('https://worker.example.invalid/download?paperId=x', { headers: { Origin: 'http://localhost:5173' } }),
    { ...BASE_ENV, ALLOWED_ORIGINS: PROD_ORIGINS },
  );
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'Forbidden origin');
});

test('the dev-only example still lets local dev servers through', () => {
  const example = readFileSync(fileURLToPath(new URL('../.dev.vars.example', import.meta.url)), 'utf8');
  const dev = example.match(/^ALLOWED_ORIGINS="([^"]*)"/m)?.[1];
  assert.ok(dev, '.dev.vars.example sets ALLOWED_ORIGINS');
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5174']) {
    assert.equal(corsHeaders({ ALLOWED_ORIGINS: dev }, origin)['Access-Control-Allow-Origin'], origin);
  }
});

// ── 3. Campus-neutral refusal ───────────────────────────────────────────────

test('an outside account is refused with a campus-neutral reason', async () => {
  __setTestJwksForTests({ keys: [jwk] });
  const logged = [];
  const realError = console.error;
  console.error = (line) => logged.push(String(line));
  try {
    const outsider = { ...STUDENT, user_id: 'outsider', email: 'someone@gmail.com' };
    const res = await worker.fetch(
      new Request('https://worker.example.invalid/download?paperId=x', {
        headers: { Authorization: `Bearer ${await sign(outsider)}` },
      }),
      BASE_ENV,
    );
    assert.equal(res.status, 401);
  } finally {
    console.error = realError;
    __setTestJwksForTests(null);
  }
  const reason = logged.map((l) => { try { return JSON.parse(l).errorMessage; } catch { return null; } }).find(Boolean);
  assert.equal(reason, 'Verified university Google account required');
  assert.doesNotMatch(reason, /BRACU|NSU|DIU/);
});
