// ── Admin session checks ─────────────────────────────────────────────────────
// A Firebase ID token proves who signed in and that the token is unexpired. It
// does not prove the sign-in is recent, or that the account still exists and
// has not been disabled or had its sessions revoked since. jwtVerify cannot
// tell, so a stolen admin token, or a just-disabled admin, kept full power for
// up to an hour, and a sign-in from weeks ago could still delete R2 files
// (#1043).
//
// These checks run ONLY where a route acts on the `admin` claim. Student
// routes do not pay for them.
//
// 1. Freshness. `auth_time` is when the user last actually signed in. Token
//    refreshes do not move it. Admin actions need a sign-in within
//    ADMIN_MAX_AUTH_AGE_SEC. Thirty minutes covers a moderation sitting
//    without re-prompting mid-queue, and it still caps how long a token
//    stolen from a long-lived session is worth anything to an attacker. The
//    window is checked before the network lookup, so a stale token costs
//    nothing.
//
// 2. Liveness. Identity Toolkit `accounts:lookup` reports `disabled` and
//    `validSince`. `validSince` moves forward whenever an account's refresh
//    tokens are revoked. A token whose auth_time predates it comes from a
//    revoked session. firebase-admin's verifyIdToken(checkRevoked) makes the
//    same comparison. A deleted account comes back with no user and is
//    refused the same way.
//
// Lookups are cached per uid for ADMIN_LOOKUP_TTL_MS, so a revocation takes
// effect within that window. Only answers are cached, never failures.
//
// Fail CLOSED. If the lookup cannot be made (no service account, token
// exchange failed or timed out, Identity Toolkit errored or timed out), the
// admin action is refused with 503 `admin_check_unavailable`. These routes delete files and read other
// students' unapproved uploads. Being briefly unable to moderate is the cheap
// failure here, and silently skipping the check would not be.

export const ADMIN_MAX_AUTH_AGE_SEC = 30 * 60;
export const ADMIN_LOOKUP_TTL_MS = 60 * 1000;
export const IDENTITY_TOOLKIT_SCOPE = 'https://www.googleapis.com/auth/identitytoolkit';

// Tolerated clock skew for an auth_time slightly in the future. Beyond it the
// sign-in counts as stale, the same rule the legacy client applies before it
// opens the re-sign-in popup (js/auth/firebase.js).
export const ADMIN_MAX_FUTURE_SKEW_SEC = 5 * 60;

// Upper bound on each outbound Google call on an admin path: the
// service-account token exchange (worker/index.js) and accounts:lookup here.
// Without it, a Google endpoint that accepts the connection and never answers
// leaves the admin waiting on Cloudflare's own limit instead of getting the
// fail-closed 503. A timeout is a lookup failure like any other.
let googleCallTimeoutMs = 8000;

/** An AbortSignal that fires after the Google-call timeout. */
export function googleCallSignal() {
  return AbortSignal.timeout(googleCallTimeoutMs);
}

export function __setGoogleCallTimeoutForTests(ms) {
  googleCallTimeoutMs = ms ?? 8000;
}
// Admins are a handful of accounts. The bound only stops a flood of distinct
// uids from growing the isolate's memory.
const MAX_CACHE_ENTRIES = 256;

export const ADMIN_SESSION_CODES = Object.freeze({
  REAUTH_REQUIRED: 'reauth_required',
  ACCOUNT_REVOKED: 'account_revoked',
  CHECK_UNAVAILABLE: 'admin_check_unavailable',
});

/**
 * A refused admin action. `code` is stable and machine-readable. The legacy
 * admin dashboard branches on it. `message` is prose a client can show as-is.
 */
export class AdminSessionError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'AdminSessionError';
    this.code = code;
    this.status = status;
  }
}

const REAUTH_MESSAGE =
  'Sign in again to continue. Admin actions need a sign-in from the last 30 minutes.';

/** Throws reauth_required unless `claims.auth_time` is within the window. */
export function assertRecentSignIn(claims, nowSec = Math.floor(Date.now() / 1000)) {
  const authTime = Number(claims?.auth_time);
  if (!Number.isFinite(authTime) || authTime <= 0) {
    throw new AdminSessionError(ADMIN_SESSION_CODES.REAUTH_REQUIRED, REAUTH_MESSAGE, 401);
  }
  const age = nowSec - authTime;
  if (age > ADMIN_MAX_AUTH_AGE_SEC || age < -ADMIN_MAX_FUTURE_SKEW_SEC) {
    throw new AdminSessionError(ADMIN_SESSION_CODES.REAUTH_REQUIRED, REAUTH_MESSAGE, 401);
  }
}

/**
 * Decide from an accounts:lookup record whether the session is still live.
 * `record` is the user object, or null when the account no longer exists.
 */
export function assertAccountLive(claims, record) {
  const revoked = () =>
    new AdminSessionError(
      ADMIN_SESSION_CODES.ACCOUNT_REVOKED,
      'This account has been disabled or signed out everywhere. Sign in again.',
      401,
    );
  if (!record) throw revoked();
  if (record.disabled === true) throw revoked();
  // validSince is a decimal string of epoch seconds. It may be absent on an
  // account whose tokens were never revoked.
  if (record.validSince !== undefined && record.validSince !== null) {
    const validSince = Number(record.validSince);
    const authTime = Number(claims?.auth_time);
    if (!Number.isFinite(validSince) || !Number.isFinite(authTime) || authTime < validSince) {
      throw revoked();
    }
  }
}

const _cache = new Map(); // uid → { record, expiresAt }

export function __resetAdminLookupCacheForTests() {
  _cache.clear();
}

/**
 * Fetch one account from Identity Toolkit. Returns the user record, or null
 * when no account has this uid. Throws on any transport or API error.
 */
export async function lookupAccount(projectId, uid, accessToken, fetchFn = fetch) {
  const res = await fetchFn(
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ localId: [uid] }),
      signal: googleCallSignal(),
    },
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`accounts:lookup failed: ${res.status} ${txt.slice(0, 200)}`);
  }
  const data = await res.json();
  const users = Array.isArray(data?.users) ? data.users : [];
  return users.find((u) => u?.localId === uid) || null;
}

async function cachedLookup(uid, load, nowMs) {
  const hit = _cache.get(uid);
  if (hit && hit.expiresAt > nowMs) return hit.record;
  const record = await load();
  if (_cache.size >= MAX_CACHE_ENTRIES) _cache.clear();
  _cache.set(uid, { record, expiresAt: nowMs + ADMIN_LOOKUP_TTL_MS });
  return record;
}

/**
 * The full gate for a route about to use admin power. Callers must already
 * have confirmed `claims.admin === true`.
 *
 * @param {object} claims  verified Firebase ID-token payload
 * @param {object} deps
 * @param {string} deps.projectId
 * @param {() => Promise<string>} deps.getAccessToken  OAuth token with IDENTITY_TOOLKIT_SCOPE
 * @param {typeof fetch} [deps.fetchFn]
 * @param {number} [deps.nowMs]
 * @throws {AdminSessionError}
 */
export async function assertLiveAdminSession(claims, deps) {
  const nowMs = deps.nowMs ?? Date.now();
  assertRecentSignIn(claims, Math.floor(nowMs / 1000));

  const uid = String(claims?.user_id || claims?.sub || '');
  if (!uid) {
    throw new AdminSessionError(ADMIN_SESSION_CODES.ACCOUNT_REVOKED, 'Token carries no uid.', 401);
  }
  let record;
  try {
    record = await cachedLookup(
      uid,
      async () =>
        lookupAccount(deps.projectId, uid, await deps.getAccessToken(), deps.fetchFn || fetch),
      nowMs,
    );
  } catch (e) {
    console.error('admin session lookup failed (failing closed):', e?.message || e);
    throw new AdminSessionError(
      ADMIN_SESSION_CODES.CHECK_UNAVAILABLE,
      'Could not confirm your admin session right now. Try again shortly.',
      503,
    );
  }
  assertAccountLive(claims, record);
}
