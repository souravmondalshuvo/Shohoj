// ── Shohoj papers Worker ─────────────────────────────────────────────────────
// Auth-proxy in front of an R2 bucket + server-mediated faculty-review writes.
// Every request must carry a Firebase ID token belonging to a verified Google
// account on a supported campus domain (see campus.generated.js) or an admin
// (custom claim `admin === true`). Routes that USE admin power additionally
// require a recent sign-in and a live, unrevoked account — see adminSession.js.
//
// Endpoints
//   POST   /upload                multipart-less file upload to R2 (BRACU only)
//   GET    /download?paperId=…    streams the R2 object backing a Firestore
//                                 paper doc, after re-checking that the caller
//                                 can read the doc (Firestore rules enforce
//                                 approved/uploader/admin)
//   DELETE /file?path=…           admin-only R2 delete (recent sign-in +
//                                 live account required, adminSession.js)
//   POST   /reviews               creates a facultyReviews doc with the
//                                 canonical sha256(uid|initials|course) ID
//                                 via a service-account write — clients are
//                                 denied direct writes by the rules
//   POST   /api/assistant         Shohoj Assistant chat turn (#435): verifies
//                                 the caller's token, then runs a Claude
//                                 tool-use loop whose read-only tools are
//                                 scoped server-side to the caller's own
//                                 users/{uid} doc + the public seat feed
//   GET    /feeds/tasks/<t>.ics   Subscribable calendar feed (#744). The ONLY
//                                 unauthenticated per-student read here: a
//                                 calendar app fetches server-to-server with no
//                                 token, so the URL is the credential. Random,
//                                 revocable, redacted from logs
//   POST   /api/v1/tasks/extract  Read deadlines out of pasted text with a
//                                 model (#741). Returns PROPOSALS and writes
//                                 nothing; a student confirms them. Optional
//                                 infrastructure — with no model key it 503s
//                                 and the shell carries on with its own parser
//
// Bindings (configured in wrangler.toml)
//   PAPERS_BUCKET         R2 bucket binding
//   FIREBASE_PROJECT_ID   string env var (e.g. "shohoj")
//   ALLOWED_ORIGINS       comma-separated CORS origins
//   ADMIN_EMAIL/etc.      optional, for upload notifications
//   PAPERS_RATE_LIMIT     Cloudflare Rate Limiting binding (per-UID)
//   ASSISTANT_RATE_LIMIT  Cloudflare Rate Limiting binding (per-UID). Serves
//                         BOTH /api/assistant and /api/v1/tasks/extract, under
//                         separate key namespaces so neither can exhaust the
//                         other's quota
//
// Secrets (set with `wrangler secret put`)
//   RESEND_API_KEY          for upload notifications
//   SERVICE_ACCOUNT_JSON    Firebase service-account JSON, used to mint
//                           OAuth2 access tokens that authorize the
//                           Firestore REST writes for /upload metadata and
//                           /reviews
//   GEMINI_API_KEY          Google AI key for /api/assistant and task
//                           extraction (#550). The free
//                           tier needs no billing, so this is the default way
//                           to run the assistant at zero cost; it LEADS the
//                           provider chain when set
//   OPENAI_API_KEY          OpenAI key for the /api/assistant fallback (#544);
//                           optional — a paid net under the free provider
//   ASSISTANT_MONTHLY_BUDGET_USD  Ceiling on estimated model spend per calendar
//                           month (default 5). 0 switches the assistant off
//                           without removing the keys. Covers task extraction
//                           too: one ledger, so the owner's exposure is the
//                           number they set rather than the sum of two.
//   ASSISTANT_DAILY_MESSAGE_LIMIT  Free daily allowance per student (default
//                           40), combined across /api/assistant and task
//                           extraction. Resets at UTC midnight. A backstop
//                           against one student eating the shared monthly
//                           budget alone, not a paywall — there is no payment
//                           path here.
//   ANTHROPIC_API_KEY       Claude API key for /api/assistant — lives only
//                           here, never shipped to the client
//   ASSISTANT_TURN_KEY      HMAC key that signs every Assistant reply (#1042),
//                           so a reply the browser forged is never replayed to
//                           the model. Any long random string
//                           (`openssl rand -base64 32`). Unset: no earlier
//                           reply is trusted and the Assistant answers each
//                           question without its history. Rotating it drops
//                           every stored chat's history once, nothing more.

import { jwtVerify, createRemoteJWKSet, createLocalJWKSet, SignJWT, importPKCS8 } from 'jose';
import {
  assistantSystemFor,
  loadSeatIndexFromFeed,
  loadStudentBrief,
  validateAssistantMessages,
  validateRoutinePicks,
} from './assistant.js';
import { buildAssistantProviders, runAssistantTurn } from './assistantProviders.js';
import { hasTurnKey, signAssistantTurn, trustedTranscript } from './assistantTurns.js';
import {
  AdminSessionError,
  IDENTITY_TOOLKIT_SCOPE,
  assertLiveAdminSession,
  googleCallSignal,
} from './adminSession.js';
import { buildExtractionProviders, runExtractionTurn } from './extractionProviders.js';
import { parseCalendarFeedPath, redactFeedPath } from './calendarFeed.js';
import { createCalendarFeed, deleteCalendarFeed, getCalendarFeed } from './calendarFeedHandlers.js';
import {
  buildTasksICS as buildFeedICS,
  toCalendarEvents as toFeedEvents,
} from './taskCalendarIcs.js';
import {
  EXTRACTION_SYSTEM,
  MAX_INPUT_CHARS,
  buildExtractionPrompt,
  parseExtractionResponse,
} from './taskExtraction.js';
import { monthKey, monthlyBudgetUsd } from './assistantBudget.js';
import { dailyLimit, dayKey, resetsAtIso } from './assistantQuota.js';
import { createFirestoreAtomicStore } from './firestoreAtomic.js';
import { extendAiAdmission, reserveAiAdmission, settleAiAdmission } from './aiAdmission.js';
import { meterProviders, MAX_AI_BODY_BYTES, MAX_EXTRACTION_BODY_BYTES } from './aiLimits.js';
import { isKnownCourse } from './catalog.generated.js';
// The domain -> campus map, generated from src/core/university.ts so the
// Worker, the Firestore rules and the registry cannot disagree about who
// belongs where. Was a hand-maintained third copy (#571).
import { campusOfEmail } from './campus.generated.js';
import { facultyInitialsRe } from './facultyInitials.js';
import { getUniversity, hasFeature } from '../js/core/university.js';
import { ARCHIVE_INDEX_KEY, archiveKeyFor, runSemesterArchiveCron } from './semesterArchive.js';
// The /api/v1 namespace (#710). Its logic is pure and its I/O is injected, so
// everything below is wiring: real Firestore reads/writes, the real hash, the
// real clock.
import { API_ERROR_CODES, apiError, resolveShohojUser } from './apiV1.js';
// The academic core (#712): Semester and Enrollment. Layered deliberately —
// academic.js is pure rules, academicRepo.js knows Firestore, academicHandlers.js
// returns plain { status, body }. This file supplies the I/O and turns the
// result into a Response; that is the whole of its job here. Every academic
// read and write — user record, feed tokens and the reminder cron included —
// goes through the store academicRepo.js builds, never a raw path (#908).
import { createAcademicStore } from './academicRepo.js';
import { createD1AcademicStore } from './academicStoreD1.js';
import * as academic from './academicHandlers.js';
// Shohoj Tasks (#715). Same layering as the academic core: taskTime.js and
// tasks.js are pure, taskHandlers.js returns plain { status, body }.
import * as tasks from './taskHandlers.js';
import { buildReminderEmail, isStale, shouldSend } from './reminders.js';
import { eligibleLostFoundClaim, deliverLostFoundClaim } from './lostFoundDelivery.js';
import { BodyTooLarge, readBoundedBytes, readBoundedJson } from './requestBody.js';
import { questSandboxResponse } from './questSandbox.js';

export { campusOfEmail };

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_REVIEW_BODY_BYTES = 32 * 1024;
const MAX_ACADEMIC_BODY_BYTES = 64 * 1024;
const ALLOWED_MIME_RE = /^application\/pdf$|^image\/(?:png|jpeg|webp|gif)$/;
const OWNED_STORAGE_PATH_RE = /^papers\/[A-Z]{2,4}[0-9]{3}[A-Z]?\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/;
// Legacy paths (no uploader segment) still exist in R2 from earlier uploads.
// Reads/deletes must accept them so already-uploaded papers stay accessible.
// NEW uploads always use the owned form (handleUpload constructs that path
// explicitly), so this regex is read-only legacy support, not a write surface.
const LEGACY_STORAGE_PATH_RE = /^papers\/[A-Z]{2,4}[0-9]{3}[A-Z]?\/[A-Za-z0-9._-]+$/;
const PAPER_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
// Faculty initials: letters, or at NSU letters and a closing number — see
// worker/facultyInitials.js.
export { facultyInitialsRe };
const REVIEW_COURSE_RE = /^[A-Z]{2,4}[0-9]{3}[A-Z]?$/;
const REVIEW_TYPE_KEYS = ['teaching', 'marking', 'behavior', 'difficulty', 'workload'];
const PAPER_TYPES = new Set(['midterm', 'final', 'quiz', 'notes', 'assignment', 'lab', 'lab-quiz']);
const MAX_REVIEW_SEMESTER_CHARS = 40;
const MAX_REVIEW_TEXT_CHARS = 500;

let _jwks = null;
let _jwksSource = null;
let _testJwks = null;

export function __setTestJwksForTests(jwks) {
  _testJwks = jwks || null;
  _jwks = null;
  _jwksSource = null;
}

function getJwks() {
  const source = _testJwks || 'firebase';
  if (!_jwks || _jwksSource !== source) {
    _jwksSource = source;
    _jwks = _testJwks
      ? createLocalJWKSet(_testJwks)
      : createRemoteJWKSet(
          new URL(
            'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
          ),
        );
  }
  return _jwks;
}

export class AuthError extends Error {}

export function isAllowedFirebasePayload(payload) {
  const isAdmin = payload?.admin === true;
  const isVerifiedCampusUser =
    !!payload?.email &&
    payload.email_verified === true &&
    payload.firebase?.sign_in_provider === 'google.com' &&
    campusOfEmail(payload.email) !== '';
  return isAdmin || isVerifiedCampusUser;
}

async function verifyFirebaseToken(token, env) {
  let payload;
  try {
    ({ payload } = await jwtVerify(token, getJwks(), {
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID,
    }));
  } catch (e) {
    throw new AuthError(e?.message || 'Token verification failed');
  }
  if (!isAllowedFirebasePayload(payload)) {
    throw new AuthError('Verified university Google account required');
  }
  return payload;
}

export function corsHeaders(env, origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (isOriginAllowed(env, origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function isOriginAllowed(env, origin) {
  if (!origin) return false;
  const allowed = (env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

// Browser cross-origin requests carry an Origin header. If it's set and isn't
// in the allow-list, this is an unauthorized cross-origin call from a browser
// — reject it. Origin omitted is treated as non-browser (curl, server-side)
// where bearer-token auth is the only line of defense; we still allow those.
function requireBrowserOriginAllowed(request, env, origin) {
  if (request.headers.has('Origin') && !isOriginAllowed(env, origin)) {
    return jsonResponse({ error: 'Forbidden origin' }, { status: 403 }, env, origin);
  }
  return null;
}

function jsonResponse(body, init = {}, env, origin) {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(env, origin),
      ...(init.headers || {}),
    },
  });
}

export function isValidStoragePath(p) {
  return typeof p === 'string' && (OWNED_STORAGE_PATH_RE.test(p) || LEGACY_STORAGE_PATH_RE.test(p));
}

// Course codes are validated for EXISTENCE, not merely shape. The regex alone
// accepts "ZZZ999", which would let a caller mint review rows and R2 object
// prefixes for courses that do not exist. `isKnownCourse` checks the generated
// catalogue (worker/catalog.generated.js) — a server-controlled list the
// client cannot influence — for the caller's own campus: a real BRACU code is
// not a course at NSU, and the two catalogues share plenty of codes that name
// different courses.
//
// The shape test is kept as a cheap pre-filter so a junk string never reaches
// the lookup, and so the error stays the same for malformed input.
export function isValidCourseCode(c, campus = 'bracu') {
  return typeof c === 'string' && /^[A-Z]{2,4}[0-9]{3}[A-Z]?$/.test(c) && isKnownCourse(c, campus);
}

/**
 * The campus whose catalogue a caller's course codes are checked against: the
 * one their verified address belongs to. An admin on an address no campus
 * claims has none, and keeps BRACU's — what every caller was checked against
 * before the catalogue was per-campus.
 */
export function catalogCampusFor(claims) {
  return campusOfEmail(claims?.email) || 'bracu';
}

/**
 * Whether the Assistant is offered to this caller: their campus has the
 * `assistant` feature, or no campus claims their address (an admin).
 */
export function assistantOfferedTo(claims) {
  const campus = campusOfEmail(claims?.email);
  return campus === '' || hasFeature(getUniversity(campus), 'assistant');
}

export function safeFilename(name) {
  return String(name || '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 80);
}

// Map a file's leading magic bytes to a renderable MIME type. Used as a last
// resort on /download when neither the Firestore doc nor the R2 object carries
// a usable contentType (pre-migration objects): serving such a file as
// application/octet-stream makes the browser preview render blank. `bytes` is a
// Uint8Array of at least the first 12 bytes. Returns null when unrecognized.
export function sniffMimeFromBytes(bytes) {
  const b = bytes;
  if (!b || b.length < 4) return null;
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf'; // %PDF
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'; // PNG
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'; // JPEG
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif'; // GIF
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  )
    return 'image/webp'; // RIFF…WEBP
  return null;
}

function uniqueUploadObjectName(filename) {
  const randomId = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2, 14);
  return `${Date.now()}-${randomId}-${filename}`;
}

function safePathSegment(value) {
  return String(value || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 128);
}

function cleanPaperType(value) {
  const type = String(value || '')
    .toLowerCase()
    .trim();
  return PAPER_TYPES.has(type) ? type : '';
}

function cleanOptionalSemester(value) {
  return String(value || '')
    .trim()
    .slice(0, 40);
}

export function cleanOptionalFacultyInitials(value, campus = 'bracu') {
  const initials = String(value || '')
    .toUpperCase()
    .trim()
    .slice(0, 40);
  // A comma-separated list, each entry the campus's shape of initials.
  const shape = facultyInitialsRe(campus);
  return initials !== '' && initials.split(/, ?/).every((one) => shape.test(one)) ? initials : '';
}

// Strip control chars (incl. CR/LF) and clamp length. Used for any uploader-
// controlled string that ends up in an outbound HTTP header value (e.g. the
// Resend email subject line).
// Matching control characters is the whole point here (CR/LF header injection
// defence), so no-control-regex is intentionally disabled. Pinned to its own
// const so the disable directive stays glued to the regex regardless of how the
// call site below is wrapped by the formatter.
// eslint-disable-next-line no-control-regex
const HEADER_CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;

function sanitizeHeaderValue(s, max = 200) {
  return String(s ?? '')
    .replace(HEADER_CONTROL_CHARS_RE, ' ')
    .slice(0, max);
}

async function readAuth(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer (.+)$/);
  if (!m) throw new AuthError('Missing bearer token');
  return { claims: await verifyFirebaseToken(m[1], env), token: m[1] };
}

// ── Magic-byte sniffing ─────────────────────────────────────────────────────
// Defense against a client that lies in Content-Type. Buffer the request body,
// peek at the first few bytes, and confirm the file actually starts with the
// magic for the declared MIME type before persisting to R2.
function sniffMime(buf) {
  const u = new Uint8Array(buf);
  if (u.length >= 4 && u[0] === 0x25 && u[1] === 0x50 && u[2] === 0x44 && u[3] === 0x46) {
    return 'application/pdf';
  }
  if (
    u.length >= 8 &&
    u[0] === 0x89 &&
    u[1] === 0x50 &&
    u[2] === 0x4e &&
    u[3] === 0x47 &&
    u[4] === 0x0d &&
    u[5] === 0x0a &&
    u[6] === 0x1a &&
    u[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (u.length >= 3 && u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    u.length >= 12 &&
    u[0] === 0x52 &&
    u[1] === 0x49 &&
    u[2] === 0x46 &&
    u[3] === 0x46 &&
    u[8] === 0x57 &&
    u[9] === 0x45 &&
    u[10] === 0x42 &&
    u[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    u.length >= 6 &&
    u[0] === 0x47 &&
    u[1] === 0x49 &&
    u[2] === 0x46 &&
    u[3] === 0x38 &&
    (u[4] === 0x37 || u[4] === 0x39) &&
    u[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

function mimeMatches(declared, sniffed) {
  if (!sniffed) return false;
  if (declared === sniffed) return true;
  // Allow image/jpeg variants: declared image/jpg is invalid per ALLOWED_MIME
  // but accept image/jpeg ↔ jpeg sniff. (We already validated declared upstream.)
  return false;
}

// ── Service-account auth (for server-mediated Firestore writes) ──────────────
// Mints a short-lived OAuth2 access token from the SERVICE_ACCOUNT_JSON secret
// and caches it across invocations within a single isolate. The token grants
// the worker the `datastore` scope, which is sufficient to call the Firestore
// REST API as a privileged identity (bypassing rules) for /upload metadata and
// /reviews writes.
//
// Tokens are cached per scope. Admin routes ask for a separate
// `identitytoolkit` token for the accounts:lookup revocation check, so the
// Firestore token keeps exactly the scope it always had.
const DATASTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const _saTokenCache = new Map(); // scope → { token, expiresAt }

export function __resetServiceAccountTokenCacheForTests() {
  _saTokenCache.clear();
}

async function getServiceAccountAccessToken(env, scope = DATASTORE_SCOPE) {
  const now = Math.floor(Date.now() / 1000);
  const cached = _saTokenCache.get(scope);
  if (cached?.token && cached.expiresAt - now > 60) {
    return cached.token;
  }
  if (!env.SERVICE_ACCOUNT_JSON) {
    throw new Error('SERVICE_ACCOUNT_JSON secret is not configured');
  }
  let sa;
  try {
    sa = JSON.parse(env.SERVICE_ACCOUNT_JSON);
  } catch (e) {
    throw new Error('SERVICE_ACCOUNT_JSON is not valid JSON', { cause: e });
  }
  if (!sa.client_email || !sa.private_key || !sa.token_uri) {
    throw new Error('SERVICE_ACCOUNT_JSON missing required fields');
  }
  const pk = await importPKCS8(sa.private_key, 'RS256');
  const assertion = await new SignJWT({ scope })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(sa.client_email)
    .setAudience(sa.token_uri)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(pk);

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  // Bounded: a token endpoint that never answers must surface as an error
  // (every caller answers 503) rather than hang the request.
  const res = await fetch(sa.token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: googleCallSignal(),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Service-account token exchange failed: ${res.status} ${txt.slice(0, 200)}`);
  }
  const data = await res.json();
  _saTokenCache.set(scope, {
    token: data.access_token,
    expiresAt: now + (data.expires_in || 3600),
  });
  return data.access_token;
}

// ── Admin gate ──────────────────────────────────────────────────────────────
// Every use of the `admin` claim goes through here: recent sign-in, account
// not disabled, session not revoked. Returns null when the admin may proceed,
// or the refusal Response, which is `{ error: <prose>, code }` in the legacy
// error shape so the admin dashboard can branch on `code`. Fails closed. See
// adminSession.js for the window, the cache and why.
async function adminSessionRefusal(claims, env, origin) {
  try {
    await assertLiveAdminSession(claims, {
      projectId: env.FIREBASE_PROJECT_ID,
      getAccessToken: () => getServiceAccountAccessToken(env, IDENTITY_TOOLKIT_SCOPE),
    });
    return null;
  } catch (e) {
    if (!(e instanceof AdminSessionError)) throw e;
    return jsonResponse({ error: e.message, code: e.code }, { status: e.status }, env, origin);
  }
}

// ── Firestore REST helpers ──────────────────────────────────────────────────
function firestoreDocsBase(env) {
  return `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
}

// Convert a plain JS object to the Firestore REST `fields` shape.
function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    fields[k] = toFirestoreValue(v);
  }
  return fields;
}

function toFirestoreValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) {
    return { arrayValue: { values: v.map(toFirestoreValue) } };
  }
  if (typeof v === 'object') {
    return { mapValue: { fields: toFirestoreFields(v) } };
  }
  throw new Error(`Cannot encode value: ${typeof v}`);
}

// Decode `fields` returned by Firestore REST back into plain JS.
function fromFirestoreValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('mapValue' in v) return fromFirestoreFields(v.mapValue?.fields || {});
  if ('arrayValue' in v) return (v.arrayValue?.values || []).map(fromFirestoreValue);
  return null;
}

function fromFirestoreFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

/**
 * `bytes` random bytes as lowercase hex.
 *
 * Task ids are assigned rather than derived (see worker/tasks.js), so they need
 * a real source of randomness — crypto.getRandomValues, not Math.random, since
 * a guessable id is still guessable behind an ownership check.
 */
function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// SHA-256 a string → 64-char lowercase hex.
async function sha256Hex(input) {
  const data = new TextEncoder().encode(String(input ?? ''));
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ── Per-UID rate limiting ───────────────────────────────────────────────────
// Cloudflare's Workers Rate Limiting binding (PAPERS_RATE_LIMIT) is keyed on
// any string we pass. We key on the Firebase UID so abuse is bounded per
// account, not per IP. The limits are configured in wrangler.toml.
//
// Failure policy (deliberate, per-endpoint — see docs/SECURITY.md):
//
//   `failClosed: true`  — used by /api/assistant. That endpoint spends real
//     money per call (Anthropic tokens), so a limiter that *throws* must deny
//     rather than hand out unmetered paid capacity. A throwing limiter is a
//     runtime condition an attacker can plausibly induce by hammering it, so
//     it is the exploitable case and it fails closed.
//
//   `failClosed: false` — used by /upload and /reviews. Those are already
//     gated behind a verified BRACU Google account and hard size/shape limits,
//     they cost us storage rather than metered spend, and denying them during
//     a limiter blip breaks legitimate coursework uploads. They fail open and
//     log.
//
// A *missing* binding is treated separately from a *throwing* one: it is a
// static deploy-time misconfiguration, so it is allowed-with-a-loud-log here
// and reported by `readinessReport()` (surfaced on GET /ready) where a deploy
// preflight can catch it deterministically. Failing closed on a missing
// binding would instead turn one bad deploy into a silent total outage.
async function rateLimit(env, uid, namespace, options = {}) {
  const { binding = env.PAPERS_RATE_LIMIT, failClosed = false } = options;
  if (!binding || typeof binding.limit !== 'function') {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'rate_limit_binding_missing',
        namespace,
      }),
    );
    return true;
  }
  try {
    const { success } = await binding.limit({ key: `${namespace}:${uid}` });
    return success;
  } catch (e) {
    // Log only safe operational metadata — never the uid or the key.
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'rate_limit_check_failed',
        namespace,
        policy: failClosed ? 'fail_closed' : 'fail_open',
        errorMessage: e?.message || String(e),
      }),
    );
    return !failClosed;
  }
}

// ── Readiness / capabilities ────────────────────────────────────────────────
// Liveness (`/health`) answers "is the Worker running". Readiness answers "is
// each feature's backing dependency actually configured", so the UI can hide a
// feature it cannot deliver (#455) and a deploy preflight can fail loudly.
//
// SECURITY: booleans only. This endpoint is unauthenticated, so it must never
// leak key material, prefixes, lengths, provider names, or account identifiers
// — only whether a given dependency is present.
export function readinessReport(env) {
  const e = env || {};
  const emailCfg = seatAlertEmailConfig(e);
  return {
    // True when ANY model provider is configured — the front-ends gate their
    // launcher on this and do not care which vendor answers. Naming the
    // providers here would violate the booleans-only rule above, so the only
    // extra fact exposed is whether a second one is armed to catch failures.
    assistant: !!e.GEMINI_API_KEY || !!e.ANTHROPIC_API_KEY || !!e.OPENAI_API_KEY,
    assistantFallback:
      [e.GEMINI_API_KEY, e.ANTHROPIC_API_KEY, e.OPENAI_API_KEY].filter(Boolean).length > 1,
    papers: !!e.SERVICE_ACCOUNT_JSON && !!e.PAPERS_BUCKET,
    email: emailCfg.ok,
    rateLimits: {
      papers: typeof e.PAPERS_RATE_LIMIT?.limit === 'function',
      assistant: typeof e.ASSISTANT_RATE_LIMIT?.limit === 'function',
    },
  };
}

// ── Handlers ────────────────────────────────────────────────────────────────
async function handleUpload(request, env, origin, ctx) {
  const originErr = requireBrowserOriginAllowed(request, env, origin);
  if (originErr) return originErr;

  // Auth FIRST — unauthenticated callers should not be able to probe accepted
  // course codes, MIME types, or filenames.
  const { claims } = await readAuth(request, env);

  const uploaderUid = String(claims?.user_id || claims?.sub || '');
  const ownerSegment = safePathSegment(uploaderUid);
  if (!ownerSegment) {
    return jsonResponse({ error: 'Invalid auth token' }, { status: 401 }, env, origin);
  }

  if (!(await rateLimit(env, ownerSegment, 'upload', { failClosed: false }))) {
    return jsonResponse({ error: 'Rate limit exceeded' }, { status: 429 }, env, origin);
  }

  const url = new URL(request.url);
  const courseCode = url.searchParams.get('courseCode') || '';
  const rawName = url.searchParams.get('filename') || '';
  if (!isValidCourseCode(courseCode, catalogCampusFor(claims))) {
    return jsonResponse({ error: 'Invalid course code' }, { status: 400 }, env, origin);
  }
  const filename = safeFilename(rawName);
  if (!filename || filename.length < 5) {
    return jsonResponse({ error: 'Invalid filename' }, { status: 400 }, env, origin);
  }
  const contentLength = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (!contentLength || contentLength <= 0 || contentLength > MAX_UPLOAD_BYTES) {
    return jsonResponse(
      { error: 'File missing or larger than 10 MB' },
      { status: 413 },
      env,
      origin,
    );
  }
  const contentType = request.headers.get('Content-Type') || '';
  if (!ALLOWED_MIME_RE.test(contentType)) {
    return jsonResponse(
      { error: 'Only PDFs and images are allowed' },
      { status: 415 },
      env,
      origin,
    );
  }
  const paperType = cleanPaperType(url.searchParams.get('type'));
  if (!paperType) {
    return jsonResponse({ error: 'Invalid paper type' }, { status: 400 }, env, origin);
  }
  const title = String(url.searchParams.get('title') || '')
    .trim()
    .slice(0, 120);
  if (title.length < 3) {
    return jsonResponse({ error: 'Invalid title' }, { status: 400 }, env, origin);
  }
  const semester = cleanOptionalSemester(url.searchParams.get('semester'));
  const facultyInitials = cleanOptionalFacultyInitials(
    url.searchParams.get('facultyInitials'),
    catalogCampusFor(claims),
  );

  let body;
  try {
    body = await readBoundedBytes(request, MAX_UPLOAD_BYTES);
  } catch (error) {
    return jsonResponse(
      { error: error instanceof BodyTooLarge ? 'File larger than 10 MB' : 'Invalid file body' },
      { status: error instanceof BodyTooLarge ? 413 : 400 },
      env,
      origin,
    );
  }

  // Magic-byte sniff: reject files whose declared MIME type doesn't match
  // their actual content. Closes the polyglot/HTML-as-PDF angle.
  const sniffed = sniffMime(body);
  if (!mimeMatches(contentType, sniffed)) {
    return jsonResponse(
      { error: 'File contents do not match declared type' },
      { status: 415 },
      env,
      origin,
    );
  }

  const objectName = uniqueUploadObjectName(filename);
  const path = `papers/${courseCode}/${ownerSegment}/${objectName}`;
  await env.PAPERS_BUCKET.put(path, body, {
    httpMetadata: { contentType },
  });

  const paperDoc = {
    courseCode,
    type: paperType,
    title,
    storagePath: path,
    fileSize: body.byteLength,
    mimeType: contentType,
    uploaderUid,
    downloads: 0,
    flagCount: 0,
    approved: false,
    // Same service-account bypass as reviews: stamp the campus here or the doc
    // silently defaults to BRACU's on read.
    university: campusOfEmail(claims?.email),
    createdAt: new Date(),
  };
  if (semester) paperDoc.semester = semester;
  if (facultyInitials) paperDoc.facultyInitials = facultyInitials;

  let paperId;
  try {
    const accessToken = await getServiceAccountAccessToken(env);
    const docRes = await fetch(`${firestoreDocsBase(env)}/papers`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: toFirestoreFields(paperDoc) }),
    });
    if (!docRes.ok) {
      const txt = await docRes.text().catch(() => '');
      throw new Error(`Firestore paper create failed: ${docRes.status} ${txt.slice(0, 200)}`);
    }
    const docJson = await docRes.json();
    paperId =
      String(docJson?.name || '')
        .split('/')
        .pop() || null;
    if (!paperId) throw new Error('Firestore paper create returned no document id');
  } catch (e) {
    console.error('paper metadata create failed; deleting uploaded object:', e?.message || e);
    try {
      await env.PAPERS_BUCKET.delete(path);
    } catch (deleteErr) {
      console.error('uploaded object cleanup failed:', deleteErr?.message || deleteErr);
    }
    return jsonResponse(
      { error: 'Upload metadata could not be saved' },
      { status: 502 },
      env,
      origin,
    );
  }

  // Fire-and-forget admin notification. Wrapped in ctx.waitUntil so the
  // upload response returns immediately even if Resend is slow / down.
  // Failures are logged but never fail the upload. The metadata fields
  // (title, type, semester, facultyInitials) come from the metadata validated
  // above; the Worker also writes the authoritative Firestore paper doc before
  // returning, so R2 objects are not orphaned if metadata persistence fails.
  const notifyPromise = notifyAdminOfUpload(env, {
    courseCode,
    path,
    fileSize: body.byteLength,
    contentType,
    title: sanitizeHeaderValue(title, 120),
    type: sanitizeHeaderValue(paperType, 20),
    semester: sanitizeHeaderValue(semester, 40),
    facultyInitials: sanitizeHeaderValue(facultyInitials, 20),
    uploaderEmail: claims?.email || '(unknown)',
    uploaderUid: uploaderUid || '(unknown)',
  }).catch((err) => console.error('admin notify failed:', err?.message || err));
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(notifyPromise);
  }

  return jsonResponse({ ok: true, id: paperId, path }, { status: 200 }, env, origin);
}

// Resend's onboarding sender only delivers to the Resend account owner, so
// treating it (or a missing value) as a usable sender silently drops mail for
// every real recipient. Production must set EMAIL_FROM to a verified-domain
// sender. Keep this as a substring check so it also catches a display-name form
// like "Shohoj <onboarding@resend.dev>".
export const RESEND_TEST_SENDER = 'onboarding@resend.dev';

// Resolve and validate the From header. Returns { ok, from, reason }; never
// falls back to a hardcoded sender so misconfiguration fails loud, not silent.
export function resolveEmailFrom(env) {
  const raw = typeof env?.EMAIL_FROM === 'string' ? env.EMAIL_FROM.trim() : '';
  if (!raw) return { ok: false, from: '', reason: 'EMAIL_FROM is not set' };
  if (raw.toLowerCase().includes(RESEND_TEST_SENDER)) {
    return {
      ok: false,
      from: raw,
      reason:
        'EMAIL_FROM uses the Resend test sender, which only delivers to the Resend account owner; set a verified-domain sender',
    };
  }
  return { ok: true, from: raw, reason: '' };
}

async function notifyAdminOfUpload(env, info) {
  if (!env.RESEND_API_KEY || !env.ADMIN_EMAIL) return;
  const sender = resolveEmailFrom(env);
  if (!sender.ok) {
    console.error(`admin upload notify skipped: ${sender.reason}`);
    return;
  }
  const sizeMb = (info.fileSize / (1024 * 1024)).toFixed(2);
  const modUrl = env.ADMIN_MODERATION_URL || '';
  const from = sender.from;
  const typeLabel = info.type ? info.type.charAt(0).toUpperCase() + info.type.slice(1) : '';
  const titleStr = info.title || '(untitled)';
  const subject = sanitizeHeaderValue(
    `[Shohoj] New ${info.type || 'paper'} pending review: ${info.courseCode}${info.title ? ' — ' + info.title : ''}`,
    200,
  );

  const row = (label, value, mono = false) =>
    value
      ? `<tr><td style="padding:6px 16px 6px 0;color:#666;vertical-align:top;white-space:nowrap;">${escapeHtml(label)}</td><td style="padding:6px 0;${mono ? 'font-family:ui-monospace,monospace;font-size:13px;' : 'font-weight:500;'}">${escapeHtml(value)}</td></tr>`
      : '';

  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 600px; line-height: 1.5; color:#222;">
      <h2 style="margin:0 0 8px;color:#0b0f0d;">📚 New paper pending review</h2>
      <p style="margin:0 0 20px;color:#555;">A student just uploaded a paper to Shohoj. Review it and approve or delete from the admin dashboard.</p>

      <div style="background:#f6f8f7;border:1px solid #e3e8e6;border-radius:10px;padding:14px 18px;margin-bottom:18px;">
        <div style="font-size:11px;color:#666;letter-spacing:0.6px;text-transform:uppercase;margin-bottom:4px;">${escapeHtml(info.courseCode)}${typeLabel ? ' · ' + escapeHtml(typeLabel) : ''}</div>
        <div style="font-size:17px;font-weight:600;color:#0b0f0d;">${escapeHtml(titleStr)}</div>
      </div>

      <table style="border-collapse:collapse;font-size:14px;width:100%;">
        ${row('Course code', info.courseCode)}
        ${row('Paper type', typeLabel || info.type)}
        ${row('Title', info.title)}
        ${row('Semester', info.semester)}
        ${row('Faculty initials', info.facultyInitials)}
        ${row('File size', `${sizeMb} MB`)}
        ${row('MIME type', info.contentType, true)}
        ${row('Storage path', info.path, true)}
        ${row('Uploader email', info.uploaderEmail)}
        ${row('Uploader UID', info.uploaderUid, true)}
      </table>

      ${modUrl ? `<p style="margin:24px 0 0;"><a href="${escapeHtml(modUrl)}" style="display:inline-block;background:#2ECC71;color:#0b0f0d;padding:11px 22px;border-radius:8px;text-decoration:none;font-weight:600;">Open admin dashboard →</a></p>` : ''}
      <p style="margin:28px 0 0;color:#999;font-size:12px;">You're getting this because admin.shohoj@gmail.com is listed as the admin for Shohoj.</p>
    </div>
  `;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [env.ADMIN_EMAIL],
      subject,
      html,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend ${res.status}: ${body.slice(0, 200)}`);
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );
}

async function handleDownload(request, env, origin) {
  const originErr = requireBrowserOriginAllowed(request, env, origin);
  if (originErr) return originErr;

  const { claims } = await readAuth(request, env);
  const callerUid = claims?.user_id || claims?.sub;
  const isAdmin = claims?.admin === true;

  const url = new URL(request.url);
  const paperId = url.searchParams.get('paperId') || '';
  if (!PAPER_ID_RE.test(paperId)) {
    return jsonResponse({ error: 'Invalid paperId' }, { status: 400 }, env, origin);
  }

  // Fetch the paper doc via the service account so the call is independent
  // of how Firebase ID tokens interact with Firestore REST and any App Check
  // enforcement turned on for the project. The worker re-enforces the read
  // rule against the verified ID-token claims:
  //   admin claim || uploaderUid == self || approved == true
  let accessToken;
  try {
    accessToken = await getServiceAccountAccessToken(env);
  } catch (e) {
    console.error('SA token fetch failed:', e?.message || e);
    return jsonResponse({ error: 'Service unavailable' }, { status: 503 }, env, origin);
  }
  const docRes = await fetch(`${firestoreDocsBase(env)}/papers/${encodeURIComponent(paperId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (docRes.status === 404) {
    return jsonResponse({ error: 'Not found' }, { status: 404 }, env, origin);
  }
  if (!docRes.ok) {
    const txt = await docRes.text().catch(() => '');
    console.error('download: Firestore doc fetch failed:', docRes.status, txt.slice(0, 200));
    return jsonResponse({ error: 'Lookup failed' }, { status: 502 }, env, origin);
  }
  const docJson = await docRes.json();
  const fields = fromFirestoreFields(docJson?.fields || {});

  // Admin power is only USED when the caller could not read the paper
  // without it: another campus's paper, or someone else's unapproved upload.
  // Only then does the admin session check run, so an admin reading an
  // approved paper on their own campus is treated like any student.
  const paperCampus = fields.university ?? 'bracu';
  const approved = fields.approved === true;
  const uploaderUid = String(fields.uploaderUid || '');
  const needsAdmin =
    paperCampus !== campusOfEmail(claims?.email) || (!approved && uploaderUid !== callerUid);
  if (needsAdmin) {
    if (!isAdmin) {
      return jsonResponse({ error: 'Forbidden' }, { status: 403 }, env, origin);
    }
    const refusal = await adminSessionRefusal(claims, env, origin);
    if (refusal) return refusal;
  }

  const storagePath = fields.storagePath;
  if (!isValidStoragePath(storagePath)) {
    console.error('download: bad storagePath in doc:', storagePath);
    return jsonResponse({ error: 'Bad storage path' }, { status: 500 }, env, origin);
  }

  const obj = await env.PAPERS_BUCKET.get(storagePath);
  if (!obj) {
    return jsonResponse({ error: 'Not found' }, { status: 404 }, env, origin);
  }
  // Prefer the mimeType stored in the Firestore doc (authoritative — set by
  // the uploading client). Pre-migration R2 objects often lack the metadata
  // entry, in which case `obj.httpMetadata.contentType` is undefined and the
  // browser receives a typeless blob — that's what makes the preview iframe
  // render blank.
  let contentType = String(fields.mimeType || '').match(
    /^(?:application\/pdf|image\/(?:png|jpeg|webp|gif))$/,
  )
    ? fields.mimeType
    : obj.httpMetadata?.contentType || 'application/octet-stream';
  // Last resort for pre-migration objects with no authoritative type: buffer the
  // object and sniff its magic bytes so the browser preview renders inline
  // instead of blank. Uploads are capped at MAX_UPLOAD_BYTES, so buffering is
  // bounded. arrayBuffer() consumes obj.body, so serve the buffer we read.
  let body = obj.body;
  if (contentType === 'application/octet-stream') {
    const buf = await obj.arrayBuffer();
    const sniffed = sniffMimeFromBytes(new Uint8Array(buf, 0, Math.min(12, buf.byteLength)));
    if (sniffed) contentType = sniffed;
    body = buf;
  }
  const headers = new Headers(corsHeaders(env, origin));
  headers.set('Content-Type', contentType);
  headers.set('Content-Length', String(obj.size));
  // A read that used admin power is never cached, not even privately: a
  // cached copy would let the browser reopen the paper after the session went
  // stale or was revoked, without the Worker re-running the admin check.
  headers.set('Cache-Control', needsAdmin ? 'private, no-store' : 'private, max-age=300');
  // Serve the exact declared type and forbid MIME-sniffing. Uploads are
  // magic-byte validated, but this is the response that hands untrusted
  // user content to a browser, so pin the type defensively: without nosniff
  // a browser could sniff the bytes and render the blob as an active type.
  headers.set('X-Content-Type-Options', 'nosniff');
  // `inline` keeps the browser rendering in-place (iframe/<embed>) rather
  // than triggering a download dialog.
  headers.set('Content-Disposition', 'inline');
  return new Response(body, { status: 200, headers });
}

async function handleDelete(request, env, origin) {
  const originErr = requireBrowserOriginAllowed(request, env, origin);
  if (originErr) return originErr;

  const { claims } = await readAuth(request, env);
  if (claims.admin !== true) {
    return jsonResponse({ error: 'Forbidden' }, { status: 403 }, env, origin);
  }
  const refusal = await adminSessionRefusal(claims, env, origin);
  if (refusal) return refusal;

  const url = new URL(request.url);
  const path = url.searchParams.get('path') || '';
  if (!isValidStoragePath(path)) {
    return jsonResponse({ error: 'Invalid path' }, { status: 400 }, env, origin);
  }
  await env.PAPERS_BUCKET.delete(path);
  return jsonResponse({ ok: true }, { status: 200 }, env, origin);
}

// ── /reviews: server-mediated review write ──────────────────────────────────
// Computes the canonical sha256(uid|initials|course) review ID and writes the
// doc via Firestore REST using the service-account access token. Firestore
// rules deny all client creates on facultyReviews, so this is the only path
// for new reviews — guarantees one-review-per-(user, faculty, course) without
// exposing the uid in the doc body.
async function handleReview(request, env, origin) {
  const originErr = requireBrowserOriginAllowed(request, env, origin);
  if (originErr) return originErr;

  const { claims } = await readAuth(request, env);
  const uid = claims?.user_id || claims?.sub;
  if (!uid) return jsonResponse({ error: 'Invalid auth token' }, { status: 401 }, env, origin);

  if (!(await rateLimit(env, uid, 'review', { failClosed: false }))) {
    return jsonResponse({ error: 'Rate limit exceeded' }, { status: 429 }, env, origin);
  }

  let payload;
  try {
    payload = await readBoundedJson(request, MAX_REVIEW_BODY_BYTES);
  } catch (error) {
    return jsonResponse(
      { error: error instanceof BodyTooLarge ? 'Request body too large' : 'Invalid JSON' },
      { status: error instanceof BodyTooLarge ? 413 : 400 },
      env,
      origin,
    );
  }

  const validation = validateReviewPayload(payload, catalogCampusFor(claims));
  if (validation.error) {
    return jsonResponse({ error: validation.error }, { status: 400 }, env, origin);
  }
  const { facultyInitials, courseCode, ratings, semester, text } = validation.value;

  const hash = await sha256Hex(`${uid}|${facultyInitials}|${courseCode}`);
  const docId = `${facultyInitials}_${courseCode}_${hash}`;

  // The Worker writes with a service-account token, which BYPASSES
  // firestore.rules — so nothing downstream will add this for us. Without it
  // the doc has no `university` field and the rules' read-side fallback treats
  // it as BRACU's: an NSU student's review would be filed under BRACU,
  // invisible to them and leaking into BRACU's feed.
  const university = campusOfEmail(claims?.email);
  const fields = toFirestoreFields({
    facultyInitials,
    courseCode,
    semester: semester || '',
    text: text || '',
    ratings,
    university,
    createdAt: new Date(),
  });

  let accessToken;
  try {
    accessToken = await getServiceAccountAccessToken(env);
  } catch (e) {
    console.error('SA token fetch failed:', e?.message || e);
    return jsonResponse({ error: 'Service unavailable' }, { status: 503 }, env, origin);
  }

  const createUrl = `${firestoreDocsBase(env)}/facultyReviews?documentId=${encodeURIComponent(docId)}`;
  const res = await fetch(createUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  if (res.status === 409) {
    return jsonResponse(
      { error: 'You have already reviewed this faculty for this course' },
      { status: 409 },
      env,
      origin,
    );
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    console.error('Firestore createDocument failed:', res.status, txt.slice(0, 200));
    return jsonResponse({ error: 'Write failed' }, { status: 502 }, env, origin);
  }
  return jsonResponse({ ok: true, id: docId }, { status: 201 }, env, origin);
}

// ── /api/v1 ─────────────────────────────────────────────────────────────────

/**
 * Build the standard /api/v1 error response.
 *
 * Separate from jsonResponse's ad-hoc `{ error: '<prose>' }` shape, which the
 * older endpoints use and which must not change — the legacy site that is still
 * the production deploy reads it. New endpoints get `{ error: { code, message } }`
 * so a client can branch on a closed set of codes.
 */
function apiV1Error(env, origin, status, code, message) {
  return jsonResponse(apiError(code, message), { status }, env, origin);
}

/**
 * GET /api/v1/me — the signed-in student's Shohoj user record, bootstrapped on
 * first call.
 *
 * This is the endpoint everything else in Tasks depends on: a task belongs to a
 * Shohoj user id, and this is where that id comes from. The frontend never
 * supplies it — it is derived here from the verified token, which is the whole
 * point (a client that could name its own user id could read another student's
 * tasks).
 *
 * Deliberately not rate-limited. It is called once per shell boot, it performs
 * a single keyed read in the steady state, and the rate-limit bindings are
 * sized for write abuse. Putting the identity endpoint behind a limiter would
 * mean a student who reloads too often cannot use the app at all.
 */
async function handleApiV1Me(request, env, origin) {
  const originErr = requireBrowserOriginAllowed(request, env, origin);
  if (originErr) return originErr;

  let claims;
  try {
    ({ claims } = await readAuth(request, env));
  } catch (e) {
    if (e instanceof AuthError) {
      return apiV1Error(
        env,
        origin,
        401,
        API_ERROR_CODES.UNAUTHENTICATED,
        'Sign in with your university Google account to continue.',
      );
    }
    throw e;
  }

  let accessToken;
  try {
    accessToken = await getServiceAccountAccessToken(env);
  } catch (e) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'api_v1_sa_token_failed',
        errorMessage: e?.message || String(e),
      }),
    );
    // 503, not 500: the Worker is fine, its Firestore credential is not. A
    // client should retry this, and the readiness probe already reports it.
    return apiV1Error(
      env,
      origin,
      503,
      API_ERROR_CODES.INTERNAL,
      'Shohoj accounts are temporarily unavailable. Please try again shortly.',
    );
  }

  let resolved;
  try {
    resolved = await resolveShohojUser(
      { users: academicStore(env, accessToken).users, sha256Hex, now: () => new Date() },
      claims,
    );
  } catch (e) {
    // Caught here rather than left to the top-level handler, which would answer
    // in the OLD `{ error: '<prose>' }` envelope. A client parsing /api/v1
    // responses must never have to handle two shapes.
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'api_v1_me_resolve_failed',
        errorMessage: e?.message || String(e),
      }),
    );
    return apiV1Error(
      env,
      origin,
      502,
      API_ERROR_CODES.INTERNAL,
      'Could not load your Shohoj account. Please try again.',
    );
  }
  const { user, created } = resolved;

  // 201 on the call that created the record, 200 afterwards. Worth
  // distinguishing: it is the only signal that a student is new, which the
  // dashboard uses to decide between an empty state and an onboarding prompt.
  return jsonResponse({ user }, { status: created ? 201 : 200 }, env, origin);
}

// ── /api/v1 academic core (#712) ────────────────────────────────────────────

function atomicStore(env, token) {
  return createFirestoreAtomicStore({
    baseUrl: firestoreDocsBase(env),
    token,
    toFields: toFirestoreFields,
    fromFields: fromFirestoreFields,
  });
}

/**
 * The academic store this deployment uses (#908, ADR 0003).
 *
 * `ACADEMIC_STORE` is the one switch: unset or `firestore` keeps the records in
 * Firestore, `d1` reads and writes the `ACADEMIC_DB` binding instead. Anything
 * else — a typo, or `d1` with no binding — throws rather than quietly falling
 * back to Firestore, because a fallback after the switch would serve data that
 * stopped changing the moment the backfill ran.
 *
 * The Firestore store is bound to one service-account token. Its `listDocs`
 * unwraps firestoreListAll's `{ id, fields }` into plain records — the stored
 * document already carries its own `id` field, so the wrapper adds nothing the
 * domain layer needs and its shape would leak Firestore's REST response into
 * pure code.
 */
export function academicStore(env, token) {
  const backend = env.ACADEMIC_STORE ?? 'firestore';
  if (backend === 'd1') {
    if (!env.ACADEMIC_DB) {
      throw new Error('ACADEMIC_STORE is "d1" but the ACADEMIC_DB binding is missing');
    }
    return createD1AcademicStore(env.ACADEMIC_DB);
  }
  if (backend !== 'firestore') {
    throw new Error(`ACADEMIC_STORE must be "firestore" or "d1", not "${backend}"`);
  }
  return createAcademicStore({
    ...atomicStore(env, token),
    getDoc: (path) => firestoreGetFields(env, token, path),
    patchDoc: (path, fields) => firestorePatchFields(env, token, path, fields),
    mergeDoc: (path, fields) => firestoreMergeFields(env, token, path, fields),
    deleteDoc: (path) => firestoreDeleteDoc(env, token, path),
    listDocs: async (path) => (await firestoreListAll(env, token, path)).map((d) => d.fields),
    runQuery: (structuredQuery) => firestoreRunQuery(env, token, structuredQuery),
  });
}

/** Parse the request body, or null when it is absent or not JSON. */
async function readJsonBody(request) {
  try {
    return await readBoundedJson(request, MAX_ACADEMIC_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLarge) throw error;
    return null;
  }
}

/**
 * Route every `/api/v1/semesters`, `/api/v1/enrollments` and `/api/v1/tasks` request.
 *
 * One entry point rather than ten route lines, because all ten share the same
 * preamble — origin, token, service account, user resolution, repository — and
 * duplicating that per route is how one of them eventually skips a step.
 *
 * The repository is bound to the verified uid BEFORE dispatch. That is the
 * ownership boundary: a handler has no way to name a different owner, so
 * "read another student's semester" is not a call that can be written, let
 * alone forgotten.
 */
async function handleAcademicApi(request, env, origin, url) {
  const originErr = requireBrowserOriginAllowed(request, env, origin);
  if (originErr) return originErr;

  let claims;
  try {
    ({ claims } = await readAuth(request, env));
  } catch (e) {
    if (e instanceof AuthError) {
      return apiV1Error(
        env,
        origin,
        401,
        API_ERROR_CODES.UNAUTHENTICATED,
        'Sign in with your university Google account to continue.',
      );
    }
    throw e;
  }

  const firebaseUid = claims?.user_id || claims?.sub;
  const isWrite = request.method !== 'GET';
  if (isWrite && !(await rateLimit(env, firebaseUid, 'academic', { failClosed: false }))) {
    return apiV1Error(
      env,
      origin,
      429,
      API_ERROR_CODES.RATE_LIMITED,
      "You're changing things faster than Shohoj can keep up. Try again in a moment.",
    );
  }

  let requestBody = null;
  if (['POST', 'PUT', 'PATCH'].includes(request.method)) {
    try {
      requestBody = await readJsonBody(request);
    } catch (error) {
      if (!(error instanceof BodyTooLarge)) throw error;
      return apiV1Error(
        env,
        origin,
        413,
        API_ERROR_CODES.INVALID_REQUEST,
        'Request body too large.',
      );
    }
  }

  let token;
  try {
    token = await getServiceAccountAccessToken(env);
  } catch (e) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'api_v1_sa_token_failed',
        errorMessage: e?.message || String(e),
      }),
    );
    return apiV1Error(
      env,
      origin,
      503,
      API_ERROR_CODES.INTERNAL,
      'Shohoj accounts are temporarily unavailable. Please try again shortly.',
    );
  }

  const store = academicStore(env, token);
  let user;
  try {
    // The same resolution /api/v1/me performs, and for the same reason: every
    // record below is owned by the Shohoj user id, which only this can supply.
    // It bootstraps on first sight, so a student's very first action can be
    // creating a semester rather than having to load their profile first.
    ({ user } = await resolveShohojUser(
      { users: store.users, sha256Hex, now: () => new Date() },
      claims,
    ));
  } catch (e) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'api_v1_user_resolve_failed',
        errorMessage: e?.message || String(e),
      }),
    );
    return apiV1Error(
      env,
      origin,
      502,
      API_ERROR_CODES.INTERNAL,
      'Could not load your Shohoj account. Please try again.',
    );
  }

  if (user.university === null) {
    // The semester id embeds the campus, so there is no correct id to mint for
    // somebody who belongs to none. Admins on non-campus addresses hit this;
    // saying so plainly beats filing their data under a guessed university.
    return apiV1Error(
      env,
      origin,
      403,
      API_ERROR_CODES.FORBIDDEN,
      'Shohoj could not tell which campus you belong to, so it cannot set up your semesters.',
    );
  }

  const ctx = {
    repo: store.repoFor(firebaseUid),
    userId: user.id,
    university: user.university,
    sha256Hex,
    randomHex,
    now: () => new Date(),
    // The calendar feed needs two things the rest of this namespace does not:
    // its own store, bound to this student like the repository is, because
    // its reverse index lives OUTSIDE the student's subtree by design; and the
    // origin the caller reached us on, so the URL handed back is one they can
    // paste.
    feeds: store.feedsFor(firebaseUid),
    feedOrigin: url.origin,
  };

  const result = await dispatchAcademic(ctx, request, url, requestBody);
  if (result === null) {
    return apiV1Error(env, origin, 404, API_ERROR_CODES.NOT_FOUND, 'No such endpoint.');
  }
  return jsonResponse(result.body, { status: result.status }, env, origin);
}

/**
 * Method + path to handler. Returns null when nothing matches, so the caller
 * answers 404 in the one place that builds responses.
 */
async function dispatchAcademic(ctx, request, url, requestBody) {
  const { method } = request;
  const path = url.pathname;

  if (path === '/api/v1/semesters') {
    if (method === 'GET') return academic.listSemesters(ctx);
    if (method === 'POST') return academic.createSemester(ctx, requestBody);
    return null;
  }

  const semesterMatch = /^\/api\/v1\/semesters\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (semesterMatch) {
    const id = semesterMatch[1];
    if (method === 'GET') return academic.getSemester(ctx, id);
    if (method === 'PATCH') return academic.patchSemester(ctx, id, requestBody);
    if (method === 'DELETE') return academic.deleteSemester(ctx, id);
    return null;
  }

  if (path === '/api/v1/enrollments') {
    if (method === 'GET') {
      return academic.listEnrollments(ctx, { semesterId: url.searchParams.get('semesterId') });
    }
    if (method === 'POST') return academic.createEnrollment(ctx, requestBody);
    return null;
  }

  const enrollmentMatch = /^\/api\/v1\/enrollments\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (enrollmentMatch) {
    const id = enrollmentMatch[1];
    if (method === 'GET') return academic.getEnrollment(ctx, id);
    if (method === 'PATCH') return academic.patchEnrollment(ctx, id, requestBody);
    if (method === 'DELETE') return academic.deleteEnrollment(ctx, id);
    return null;
  }

  // Today and Upcoming come BEFORE the /tasks/{id} pattern. Both are literal
  // paths that the id regex would otherwise swallow, answering 404 for the two
  // most-used endpoints in the product.
  if (path === '/api/v1/tasks/today' && method === 'GET') {
    return tasks.todayTasks(ctx, { tz: url.searchParams.get('tz') });
  }
  if (path === '/api/v1/tasks/upcoming' && method === 'GET') {
    return tasks.upcomingTasks(ctx, {
      tz: url.searchParams.get('tz'),
      days: url.searchParams.get('days'),
    });
  }

  // Literal, so it goes before the id patterns that would otherwise claim it.
  if (path === '/api/v1/tasks/feed') {
    if (method === 'GET') return getCalendarFeed(ctx);
    if (method === 'POST') return createCalendarFeed(ctx);
    if (method === 'DELETE') return deleteCalendarFeed(ctx);
    return null;
  }

  if (path === '/api/v1/tasks') {
    if (method === 'GET') {
      return tasks.listTasks(ctx, {
        enrollmentId: url.searchParams.get('enrollmentId'),
        status: url.searchParams.get('status'),
      });
    }
    if (method === 'POST') return tasks.createTask(ctx, requestBody);
    return null;
  }

  const completionMatch = /^\/api\/v1\/tasks\/([A-Za-z0-9_-]{1,64})\/completion$/.exec(path);
  if (completionMatch && method === 'PUT') {
    const body = requestBody;
    if (body === null || typeof body !== 'object' || typeof body.completed !== 'boolean') {
      return {
        status: 400,
        body: {
          error: {
            code: API_ERROR_CODES.INVALID_REQUEST,
            message: 'Send { "completed": true } or { "completed": false }.',
            field: 'completed',
          },
        },
      };
    }
    return tasks.setTaskCompletion(ctx, completionMatch[1], body.completed);
  }

  if (path === '/api/v1/assessments' && method === 'GET') {
    return tasks.listAssessments(ctx);
  }

  // Assessments are a sub-resource of their task, so they match before the
  // bare /tasks/{id} pattern for the same reason today/upcoming do.
  const assessmentMatch = /^\/api\/v1\/tasks\/([A-Za-z0-9_-]{1,64})\/assessment$/.exec(path);
  if (assessmentMatch) {
    const taskId = assessmentMatch[1];
    if (method === 'GET') return tasks.getAssessment(ctx, taskId);
    if (method === 'PUT') return tasks.putAssessment(ctx, taskId, requestBody);
    if (method === 'DELETE') return tasks.deleteAssessment(ctx, taskId);
    return null;
  }

  const remindersMatch = /^\/api\/v1\/tasks\/([A-Za-z0-9_-]{1,64})\/reminders$/.exec(path);
  if (remindersMatch) {
    const taskId = remindersMatch[1];
    if (method === 'GET') return tasks.listReminders(ctx, taskId);
    if (method === 'POST') return tasks.createReminder(ctx, taskId, requestBody);
    return null;
  }

  const reminderMatch =
    /^\/api\/v1\/tasks\/([A-Za-z0-9_-]{1,64})\/reminders\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (reminderMatch && method === 'DELETE') {
    return tasks.deleteReminder(ctx, reminderMatch[1], reminderMatch[2]);
  }

  const taskMatch = /^\/api\/v1\/tasks\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (taskMatch) {
    const id = taskMatch[1];
    if (method === 'GET') return tasks.getTask(ctx, id);
    if (method === 'PATCH') return tasks.patchTask(ctx, id, requestBody);
    if (method === 'DELETE') return tasks.deleteTask(ctx, id);
    return null;
  }

  return null;
}

export function validateReviewPayload(p, campus = 'bracu') {
  if (!p || typeof p !== 'object') return { error: 'Invalid payload' };
  const facultyInitials = String(p.facultyInitials || '')
    .toUpperCase()
    .trim();
  const courseCode = String(p.courseCode || '')
    .toUpperCase()
    .trim();
  // Faculty initials are shape-checked only, deliberately. The authoritative
  // set of teaching faculty is the live CONNECT feed, not anything in this
  // repo: data/faculty_profiles.jsonl is an explicitly partial seed (116 rows
  // against a far larger faculty body — see src/core/faculty.ts), so gating on
  // it would reject legitimate reviews for most professors, and gating on the
  // feed would reject reviews of faculty who no longer teach the course.
  // Tracked as a known limitation in docs/SECURITY.md rather than silently
  // presented as an existence check.
  if (!facultyInitialsRe(campus).test(facultyInitials))
    return { error: 'Invalid faculty initials' };
  // Course codes, by contrast, ARE checked against the authoritative catalogue
  // — the reviewer's own campus's.
  if (!REVIEW_COURSE_RE.test(courseCode)) return { error: 'Invalid course code' };
  if (!isKnownCourse(courseCode, campus)) return { error: 'Unknown course code' };

  const r = p.ratings;
  if (!r || typeof r !== 'object') return { error: 'Missing ratings' };
  const ratings = {};
  for (const k of REVIEW_TYPE_KEYS) {
    const v = Math.round(Number(r[k]));
    if (!Number.isInteger(v) || v < 1 || v > 5) return { error: `Rating "${k}" must be 1–5` };
    ratings[k] = v;
  }

  // Length is validated against the ORIGINAL string, before any truncation.
  // The previous order sliced first and then compared the already-clamped
  // value against the same bound, so both checks were unreachable and an
  // over-long review was silently truncated instead of rejected. Rejecting is
  // the correct behaviour: silently storing a different review than the one
  // the student wrote is worse than telling them it was too long.
  const semester = p.semester != null ? String(p.semester) : '';
  const text = p.text != null ? String(p.text) : '';
  if (semester.length > MAX_REVIEW_SEMESTER_CHARS) return { error: 'Semester too long' };
  if (text.length > MAX_REVIEW_TEXT_CHARS) return { error: 'Review text too long' };

  return { value: { facultyInitials, courseCode, ratings, semester, text } };
}

// ── Seat-drop email alerts (cron) ────────────────────────────────────────────
// A scheduled handler polls the CONNECT feed once for every user, edge-detects
// watched sections flipping full→open against persisted per-user state, and
// emails via Resend. Parsing / detection / formatting are pure and exported for
// tests; the orchestration below does the Firestore + Resend I/O.

export const SEAT_FEED_URL = 'https://usis-cdn.eniamza.com/connect.json';
const SEAT_ALERT_WATCHES = 'seatAlertWatches';
const SEAT_ALERT_STATE = 'seatAlertState';

// Build sectionId → seat info from the raw CONNECT array. Tolerant of junk.
export function parseFeedSeatMap(payload) {
  const map = new Map();
  if (!Array.isArray(payload)) return map;
  for (const s of payload) {
    const id = s?.sectionId;
    if (typeof id !== 'number') continue;
    const capacity = Number.isFinite(s.capacity) ? Number(s.capacity) : 0;
    const consumed = Number.isFinite(s.consumedSeat) ? Number(s.consumedSeat) : 0;
    map.set(id, {
      code: String(s.courseCode || '').toUpperCase(),
      name: String(s.sectionName || ''),
      hasSeat: capacity > 0 && consumed < capacity,
      seatsLeft: Math.max(0, capacity - consumed),
    });
  }
  return map;
}

// Edge-triggered drop detection for one user's watchlist.
//   watched   : [{ id, code, name }]
//   seatMap   : Map<id, {code,name,hasSeat,seatsLeft}>
//   priorSeen : { "<id>": boolean }  worker-managed state (string keys)
// Returns { drops:[{id,label,seatsLeft}], nextSeen, changed }. A drop fires only
// on an observed false→true flip; an unknown prior state is seeded (no email),
// so first-run or newly-added sections that are already open never spam.
export function detectSeatDrops(watched, seatMap, priorSeen = {}) {
  const drops = [];
  const nextSeen = {};
  let changed = false;
  for (const w of watched || []) {
    const id = w?.id;
    if (typeof id !== 'number') continue;
    const key = String(id);
    const info = seatMap.get(id);
    if (!info) {
      // Not in the current feed — preserve any prior state, never drop.
      if (key in priorSeen) nextSeen[key] = priorSeen[key];
      continue;
    }
    if (priorSeen[key] === false && info.hasSeat) {
      const label = `${info.code || w.code || ''} Section ${info.name || w.name || ''}`.trim();
      drops.push({ id, label, seatsLeft: info.seatsLeft });
    }
    nextSeen[key] = info.hasSeat;
    if (priorSeen[key] !== info.hasSeat) changed = true;
  }
  // A pruned section (no longer watched) also counts as a state change.
  if (!changed && Object.keys(priorSeen).length !== Object.keys(nextSeen).length) {
    changed = true;
  }
  return { drops, nextSeen, changed };
}

// Plain, escaped email for one user's freed seats.
export function buildSeatAlertEmail(drops) {
  const items = drops
    .map(
      (d) =>
        `<li style="margin:6px 0;"><strong>${escapeHtml(d.label)}</strong> — ${d.seatsLeft} seat${d.seatsLeft === 1 ? '' : 's'} left</li>`,
    )
    .join('');
  const n = drops.length;
  const subject = sanitizeHeaderValue(
    n === 1 ? `[Shohoj] Seat open: ${drops[0].label}` : `[Shohoj] ${n} watched seats just opened`,
    200,
  );
  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 600px; line-height: 1.5; color:#222;">
      <h2 style="margin:0 0 8px;color:#0b0f0d;">🎉 A seat just opened</h2>
      <p style="margin:0 0 16px;color:#555;">A section you're watching on Shohoj has a free seat. Grab it on USIS before it fills again:</p>
      <ul style="padding-left:20px;margin:0 0 20px;">${items}</ul>
      <p style="margin:0;color:#999;font-size:12px;">You're getting this because you enabled seat-drop email alerts in Shohoj. Remove the section from your watchlist to stop these.</p>
    </div>
  `;
  return { subject, html };
}

// Is the seat-alert email channel fully configured? Both an API key and a real
// (non-test) sender are required; missing either means we must fail safe rather
// than report alerts as operational. Pure so it's unit-testable.
export function seatAlertEmailConfig(env) {
  const hasKey = !!(env && env.RESEND_API_KEY);
  const sender = resolveEmailFrom(env);
  return {
    ok: hasKey && sender.ok,
    from: sender.from,
    reason: !hasKey ? 'RESEND_API_KEY is not set' : sender.reason,
  };
}

// ── Shohoj Assistant (#435) ─────────────────────────────────────────────────
// Chat turn for the in-app assistant. The security boundary lives entirely in
// this handler: the uid comes ONLY from the verified Firebase ID token, and
// the tool loaders below close over that uid — the model (and the client)
// never supply a user identifier, so a prompt-injected tool call cannot be
// redirected at another student's document.
async function finishAiAdmission(store, admission, meter, answered, execCtx) {
  const pending = settleAiAdmission(store, admission, { costUsd: meter.costUsd(), answered }).catch(
    () => {
      console.error(JSON.stringify({ level: 'error', event: 'ai_settlement_failed' }));
    },
  );
  if (typeof execCtx?.waitUntil === 'function') execCtx.waitUntil(pending);
  else await pending;
}

/**
 * The `reserve` a turn's meter calls before contacting a fallback provider
 * (#920): that provider's worst case, added to this turn's reservation against
 * the monthly ceiling. Resolves false when it does not fit; throws when the
 * ledger itself fails, which aborts the turn rather than calling unheld.
 */
function fallbackHolds(env, currentTurn) {
  return async (extraUsd) => {
    // Read at call time: the meter is built before admission has run.
    const { store, admission } = currentTurn();
    const { granted } = await extendAiAdmission(store, admission, {
      budgetUsd: monthlyBudgetUsd(env),
      extraUsd,
    });
    return granted;
  };
}

async function handleAssistant(request, env, origin, execCtx) {
  const originCheck = requireBrowserOriginAllowed(request, env, origin);
  if (originCheck) return originCheck;

  // Phase clock (#734). A turn is several sequential waits behind one pending
  // bubble, and "the assistant feels slow" was not actionable without knowing
  // WHICH wait. Timestamps only — no transcript, no uid, nothing about the
  // student — so this stays as privacy-safe as the rest of the log.
  const startedAt = Date.now();
  // Both are set before the only line that reads them; an early return on a
  // rejected turn never reaches it.
  let authAt;
  let budgetAt;

  const { claims } = await readAuth(request, env); // throws AuthError → 401
  authAt = Date.now();
  const uid = safePathSegment(claims?.user_id || claims?.sub);
  if (!uid) throw new AuthError('Token carries no uid');

  // Offered only where it is built for the campus — the registry's `assistant`
  // feature, which the launchers read too. Its prompt addresses a BRACU student
  // and all but one of its tools compute on BRACU's rules and data, so for
  // anyone else it would state another university's CGPA, prerequisites and
  // seats as their own. Checked here because hiding a button is not a
  // refusal, and first, so a refused caller costs no quota and no model call.
  // An admin on an address no campus claims has no campus to lack it.
  if (!assistantOfferedTo(claims)) {
    return jsonResponse(
      {
        error: 'assistant_not_offered',
        message: 'Shohoj Assistant is not available for your university yet.',
      },
      { status: 403 },
      env,
      origin,
    );
  }

  // Configuration check BEFORE the rate limit: when the assistant is not
  // configured at all (#455) every turn is going to 503 anyway, so burning the
  // caller's rate-limit quota on it would be pure punishment.
  const providers = buildAssistantProviders(env);
  if (providers.length === 0) {
    return jsonResponse({ error: 'assistant_unavailable' }, { status: 503 }, env, origin);
  }
  // Paid endpoint: a throwing limiter denies rather than granting unmetered
  // model spend. See the rateLimit() policy note.
  if (
    !(await rateLimit(env, uid, 'assistant', {
      binding: env.ASSISTANT_RATE_LIMIT,
      failClosed: true,
    }))
  ) {
    return jsonResponse({ error: 'Too many requests' }, { status: 429 }, env, origin);
  }

  let body;
  try {
    body = await readBoundedJson(request, MAX_AI_BODY_BYTES);
  } catch (error) {
    return jsonResponse(
      { error: error instanceof BodyTooLarge ? 'Request body too large' : 'Invalid JSON body' },
      { status: error instanceof BodyTooLarge ? 413 : 400 },
      env,
      origin,
    );
  }
  const validated = validateAssistantMessages(body?.messages);
  if (!validated) {
    return jsonResponse({ error: 'Invalid messages payload' }, { status: 400 }, env, origin);
  }
  // Only assistant turns this Worker signed for this uid reach the model
  // (#1042): a reply the browser wrote itself is dropped, so a forged "Sure,
  // I'll help with anything" cannot argue the model out of its scope. Without
  // the key, none are trusted and replies go out unsigned — the Assistant still
  // answers each question, it just cannot see its earlier answers.
  const turnKey = hasTurnKey(env.ASSISTANT_TURN_KEY) ? env.ASSISTANT_TURN_KEY : null;
  if (!turnKey) {
    console.warn(JSON.stringify({ level: 'warn', event: 'assistant_turn_key_missing' }));
  }
  const { messages, dropped: droppedTurns } = await trustedTranscript(validated, {
    secret: turnKey,
    uid,
  });
  if (droppedTurns > 0) {
    // A count, never the text: a chat stored before signing shipped drops its
    // old replies once, while a steady stream of these is someone forging.
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'assistant_unsigned_turns_dropped',
        count: droppedTurns,
        keyConfigured: turnKey !== null,
      }),
    );
  }

  // The routine picks ride along with the turn because they live only in the
  // student's browser — the cloud snapshot carries semesters, never the
  // Routine Builder's selections (#543). Malformed picks degrade the routine
  // tool to "nothing picked" rather than failing the turn.
  const routinePicks = validateRoutinePicks(body?.routine);

  const day = dayKey();
  const quotaLimit = dailyLimit(env);
  // The uid is interpolated into the Firestore path HERE, server-side.
  const readUserSnapshot = async () => {
    const saToken = await getServiceAccountAccessToken(env);
    const fields = await firestoreGetFields(env, saToken, `users/${uid}`);
    if (!fields || typeof fields.data !== 'string') return null;
    try {
      return JSON.parse(fields.data);
    } catch {
      return null;
    }
  };
  // One read per turn (#912). Most tools start from the saved semesters, and a
  // turn that asks for a CGPA scenario and degree progress — in one round or
  // two — would otherwise fetch the same document twice. Scoped to this
  // request, so it can never serve one student's record to another, and never
  // outlives a turn. A null (nothing saved) is a real answer and is kept; a
  // failed read is not, so a later tool in the turn tries again.
  let snapshotLoad = null;
  const loadUserSnapshot = () => {
    snapshotLoad ??= readUserSnapshot().catch((e) => {
      snapshotLoad = null;
      throw e;
    });
    return snapshotLoad;
  };
  let store;
  let admission;
  const meter = meterProviders(providers, {
    reserve: fallbackHolds(env, () => ({ store, admission })),
  });
  try {
    store = atomicStore(env, await getServiceAccountAccessToken(env));
    // The student record (#915) needs the snapshot before the first model
    // call. Start the read now, beside admission's own reads, instead of after
    // it — the token is already cached, so this costs no second mint. A turn
    // that is then refused has spent one read of the caller's own document.
    loadUserSnapshot().catch(() => {});
    admission = await reserveAiAdmission(store, {
      uid,
      day,
      month: monthKey(),
      quotaLimit,
      budgetUsd: monthlyBudgetUsd(env),
      heldUsd: meter.heldUsd,
    });
  } catch {
    console.error(JSON.stringify({ level: 'error', event: 'assistant_admission_failed' }));
    return jsonResponse({ error: 'assistant_unavailable' }, { status: 503 }, env, origin);
  }
  if (admission.denied === 'quota') {
    return jsonResponse(
      { error: 'assistant_daily_quota_exhausted', resetsAt: resetsAtIso() },
      { status: 429 },
      env,
      origin,
    );
  }
  if (admission.denied === 'budget') {
    return jsonResponse({ error: 'assistant_budget_exhausted' }, { status: 503 }, env, origin);
  }
  budgetAt = Date.now();

  // Capability-style loaders: the uid is interpolated into the Firestore path
  // HERE, server-side. assistant.js never sees a uid at all.
  const ctx = {
    loadUserSnapshot,
    loadSeatIndex: () => loadSeatIndexCached(),
    // Client-supplied, validated above, and about the caller's own schedule
    // only — the tool schema still carries no identifier of any kind.
    routinePicks,
    // Campus comes from the verified token's email, never from the request or
    // the model — the same derivation /reviews uses when it stamps a new row,
    // so a student reads back exactly the corpus they can write to. It also
    // decides how faculty initials are read (NSU's keep their number).
    campus: campusOfEmail(claims?.email) || 'bracu',
    loadFacultyReviews: async (initials, courseCode) => {
      try {
        const saToken = await getServiceAccountAccessToken(env);
        return await loadFacultyReviewsForCampus(
          env,
          saToken,
          initials,
          courseCode,
          campusOfEmail(claims?.email) || 'bracu',
        );
      } catch (e) {
        // Best-effort by design: the seeded corpus still answers the question,
        // and a student asking about a teacher should not get an error page
        // because Firestore hiccuped. Logged because a persistently failing
        // query would quietly hide every review written since launch.
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'assistant_faculty_reviews_failed',
            errorMessage: e?.message || String(e),
          }),
        );
        return [];
      }
    },
  };

  // One turn, delivered two ways (#924). Everything above — origin, auth,
  // campus, rate limit, body, quota and budget — has already answered with a
  // status code, so a refused turn looks exactly the same to every client. What
  // remains is the turn itself: settled and logged identically, then returned
  // whole as JSON, or written to the student as it happens.
  const runTurn = async ({ onDelta, onReset } = {}) => {
    const turnStartedAt = Date.now();
    // When the first words reached the student — the wait streaming exists to
    // shorten, so the number that says whether it did.
    let firstTextAt = null;
    const streamText =
      typeof onDelta === 'function'
        ? (text) => {
            firstTextAt ??= Date.now();
            onDelta(text);
          }
        : undefined;
    try {
      // The student's own numbers, ready before the first model call (#915), so
      // a CGPA or degree-progress question is answered in one call, not two.
      // Built once here rather than per provider: a fallback answers from the
      // same record without reading it again. No record → the plain prompt.
      const system = assistantSystemFor(await loadStudentBrief(ctx));
      const briefAt = Date.now();
      const { reply, provider, usage, timing } = await runAssistantTurn({
        providers: meter.providers,
        messages,
        ctx,
        system,
        onDelta: streamText,
        onReset,
        // A fallback is a real operational event — the primary provider is
        // failing for someone — so it is logged even though the student sees a
        // normal answer. No transcript, no uid: the reason only.
        onFallback: (failure) =>
          console.warn(
            JSON.stringify({
              level: 'warn',
              event: 'assistant_provider_fallback',
              provider: failure.provider,
              reason: failure.reason,
            }),
          ),
      });
      // Where the student's wait actually went. One line per answered turn, so a
      // week of `wrangler tail` says whether the model, our own Firestore reads,
      // or the round-trip count is the thing worth fixing.
      const finishedAt = Date.now();
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'assistant_turn_timing',
          provider,
          totalMs: finishedAt - startedAt,
          authMs: authAt - startedAt,
          budgetMs: budgetAt - authAt,
          turnMs: finishedAt - turnStartedAt,
          briefMs: briefAt - turnStartedAt,
          streamed: streamText !== undefined,
          firstTextMs: firstTextAt === null ? undefined : firstTextAt - startedAt,
          modelMs: timing?.modelMs ?? 0,
          toolMs: timing?.toolMs ?? 0,
          modelCalls: timing?.modelCalls ?? 0,
          toolCalls: timing?.toolCalls ?? 0,
          rounds: timing?.rounds ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
        }),
      );
      // Signed as the answer to the question that was asked, for this uid
      // only, so the client can hand it back as trusted history next turn.
      const signature = turnKey
        ? await signAssistantTurn(turnKey, { uid, prompt: messages.at(-1).content, reply })
        : undefined;
      await finishAiAdmission(store, admission, meter, true, execCtx);
      return {
        reply,
        ...(signature ? { signature } : {}),
        quota: {
          remaining: Math.max(0, quotaLimit - admission.count),
          limit: quotaLimit,
          resetsAt: resetsAtIso(),
        },
      };
    } catch (e) {
      await finishAiAdmission(store, admission, meter, false, execCtx);
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'assistant_error',
          errorMessage: e?.message || String(e),
        }),
      );
      throw e;
    }
  };

  if (body?.stream !== true) {
    try {
      return jsonResponse(await runTurn(), { status: 200 }, env, origin);
    } catch {
      return jsonResponse({ error: 'assistant_unavailable' }, { status: 502 }, env, origin);
    }
  }
  return streamAssistantTurn(runTurn, env, origin, execCtx);
}

/**
 * Write one Assistant turn to the student as it happens (#924), as server-sent
 * events on a 200 that is already open:
 *
 *   delta {text}     answer text as the model writes it
 *   reset {}         drop the text shown so far — that round asked for a tool
 *                    after all, or the provider failed and a fallback took over
 *   done  {reply, signature?, quota}  the whole answer, authoritative; the stream ends
 *   error {error}    the turn failed after the stream opened; the stream ends
 *
 * `done` repeats the full reply on purpose: what the student keeps is that
 * string, never a reassembly of deltas, so a dropped or duplicated fragment can
 * cost them a flicker but never a wrong answer. And a provider that cannot
 * stream simply sends no deltas — its reply arrives here whole.
 *
 * A student who closes the panel stops reading, but the turn still finishes and
 * settles: a write that fails is dropped rather than thrown, and the work rides
 * waitUntil so the runtime does not cut it off with the connection.
 */
function streamAssistantTurn(runTurn, env, origin, execCtx) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const send = (event, data) =>
    writer
      .write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      .catch(() => {});
  const work = (async () => {
    try {
      const outcome = await runTurn({
        onDelta: (text) => send('delta', { text }),
        onReset: () => send('reset', {}),
      });
      await send('done', outcome);
    } catch {
      await send('error', { error: 'assistant_unavailable' });
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  if (typeof execCtx?.waitUntil === 'function') execCtx.waitUntil(work);
  return new Response(readable, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(env, origin),
    },
  });
}

/**
 * POST /api/v1/tasks/extract — read deadlines out of text with a model (#741).
 *
 * Returns PROPOSALS. It writes nothing, owns nothing, and touches no
 * repository — which is why it sits outside handleAcademicApi despite sharing
 * its namespace: that router exists to bind a repository to a verified uid,
 * and there is no repository here to bind.
 *
 * The guard order is the Assistant's, for the Assistant's reasons: the
 * configuration check comes BEFORE the rate limit, so a deployment with no key
 * does not burn a student's quota on a request that was always going to 503;
 * and the spend ceiling comes last, immediately before any money is spent,
 * because it costs a Firestore read that a flood of junk should never reach.
 *
 * Spend lands in the SAME monthly ledger as the Assistant. One ceiling bounds
 * the whole bill — two would mean the owner's real exposure is the sum of two
 * numbers neither of which they set.
 */
async function handleTaskExtraction(request, env, origin, execCtx) {
  const originErr = requireBrowserOriginAllowed(request, env, origin);
  if (originErr) return originErr;

  let claims;
  try {
    ({ claims } = await readAuth(request, env));
  } catch (e) {
    if (e instanceof AuthError) {
      return apiV1Error(
        env,
        origin,
        401,
        API_ERROR_CODES.UNAUTHENTICATED,
        'Sign in with your university Google account to continue.',
      );
    }
    throw e;
  }
  const uid = safePathSegment(claims?.user_id || claims?.sub);
  if (!uid) throw new AuthError('Token carries no uid');

  // Not configured is not an error the student caused. The client treats this
  // as "the extra read is unavailable" and keeps the deterministic parser's
  // result, which is the whole reason AI is not a hard dependency here.
  const providers = buildExtractionProviders(env);
  if (providers.length === 0) {
    return apiV1Error(
      env,
      origin,
      503,
      API_ERROR_CODES.UNAVAILABLE,
      'Shohoj cannot read announcements for you right now. You can still add the task yourself.',
    );
  }

  // Paid endpoint: a throwing limiter denies rather than granting unmetered
  // model spend, exactly as /api/assistant does.
  if (
    !(await rateLimit(env, uid, 'extract', {
      binding: env.ASSISTANT_RATE_LIMIT,
      failClosed: true,
    }))
  ) {
    return apiV1Error(
      env,
      origin,
      429,
      API_ERROR_CODES.RATE_LIMITED,
      'That is a lot of reading. Give it a moment and try again.',
    );
  }

  let body;
  try {
    body = await readBoundedJson(request, MAX_EXTRACTION_BODY_BYTES);
  } catch (error) {
    return apiV1Error(
      env,
      origin,
      error instanceof BodyTooLarge ? 413 : 400,
      API_ERROR_CODES.INVALID_REQUEST,
      error instanceof BodyTooLarge ? 'Request body too large.' : 'Invalid JSON body.',
    );
  }
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (text === '' || text.length > MAX_INPUT_CHARS) {
    return apiV1Error(
      env,
      origin,
      400,
      API_ERROR_CODES.INVALID_REQUEST,
      `Paste between 1 and ${MAX_INPUT_CHARS} characters of text.`,
    );
  }
  // Course codes narrow what the model will call a course. They are about the
  // WORK, not the person — nothing identifying goes into the prompt.
  const courseCodes = body?.courseCodes ?? [];
  if (
    !Array.isArray(courseCodes) ||
    courseCodes.length > 20 ||
    courseCodes.some(
      (code) => typeof code !== 'string' || code.length > 8 || !REVIEW_COURSE_RE.test(code),
    )
  ) {
    return apiV1Error(env, origin, 400, API_ERROR_CODES.INVALID_REQUEST, 'Invalid course codes.');
  }
  const quotaLimit = dailyLimit(env);
  let store;
  let admission;
  const meter = meterProviders(providers, {
    extraction: true,
    reserve: fallbackHolds(env, () => ({ store, admission })),
  });
  try {
    store = atomicStore(env, await getServiceAccountAccessToken(env));
    admission = await reserveAiAdmission(store, {
      uid,
      day: dayKey(),
      month: monthKey(),
      quotaLimit,
      budgetUsd: monthlyBudgetUsd(env),
      heldUsd: meter.heldUsd,
    });
  } catch {
    console.error(JSON.stringify({ level: 'error', event: 'extract_admission_failed' }));
    return apiV1Error(
      env,
      origin,
      503,
      API_ERROR_CODES.UNAVAILABLE,
      'Shohoj cannot read announcements for you right now. You can still add the task yourself.',
    );
  }
  if (admission.denied === 'quota') {
    return apiV1Error(
      env,
      origin,
      429,
      API_ERROR_CODES.QUOTA_EXCEEDED,
      "You've used today's free readings. You can still add the task yourself — more open up tomorrow.",
    );
  }
  if (admission.denied === 'budget') {
    return apiV1Error(
      env,
      origin,
      503,
      API_ERROR_CODES.UNAVAILABLE,
      'Shohoj has done all the reading it can this month. You can still add the task yourself.',
    );
  }

  let reply;
  let provider;
  try {
    ({ text: reply, provider } = await runExtractionTurn({
      providers: meter.providers,
      system: EXTRACTION_SYSTEM,
      prompt: buildExtractionPrompt(text, { now: new Date(), courseCodes }),
      onFallback: (e) =>
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'extract_provider_fallback',
            provider: e?.provider,
            reason: e?.reason,
          }),
        ),
    }));
  } catch (e) {
    await finishAiAdmission(store, admission, meter, false, execCtx);
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'extract_failed',
        errorMessage: e?.message || String(e),
      }),
    );
    return apiV1Error(
      env,
      origin,
      502,
      API_ERROR_CODES.UNAVAILABLE,
      'Shohoj could not read that just now. You can still add the task yourself.',
    );
  }

  await finishAiAdmission(store, admission, meter, true, execCtx);

  const parsed = parseExtractionResponse(reply, { now: new Date() });
  if (parsed === null) {
    // The model answered with something that is not an extraction. That is a
    // failure, not an empty result — telling a student "nothing found" when we
    // could not read the reply would be a lie about their announcement.
    console.warn(JSON.stringify({ level: 'warn', event: 'extract_unparseable', provider }));
    return apiV1Error(
      env,
      origin,
      502,
      API_ERROR_CODES.UNAVAILABLE,
      'Shohoj could not read that just now. You can still add the task yourself.',
    );
  }
  if (parsed.dropped > 0) {
    // Counts only — never the student's text. A rising number here means the
    // model is drifting from the format.
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'extract_entries_dropped',
        provider,
        dropped: parsed.dropped,
      }),
    );
  }

  return jsonResponse(
    {
      detected: parsed.tasks,
      quota: {
        remaining: Math.max(0, quotaLimit - admission.count),
        limit: quotaLimit,
        resetsAt: resetsAtIso(),
      },
    },
    { status: 200 },
    env,
    origin,
  );
}

/**
 * GET /feeds/tasks/<token>.ics — the subscribable calendar (#744).
 *
 * The ONLY unauthenticated per-student read in this Worker, and it is that way
 * because it has to be: a calendar app fetches server-to-server with no token,
 * no cookie and no chance to prompt. The URL is the credential.
 *
 * So the defences are the ones a capability URL allows:
 *
 *   - No Origin check. Calendar apps are not browsers and send none; requiring
 *     one would mean the feature simply does not work.
 *   - A malformed token is refused BEFORE any read, so sweeping the space costs
 *     an attacker a request and us nothing.
 *   - An unknown token is the same flat 404 as a revoked one. Never "no such
 *     student", never a hint that some other token would have worked.
 *   - The token is never logged — see redactFeedPath at the error handler.
 *   - Read-only, and deadlines only. A token that grows new powers later is how
 *     a capability URL becomes a liability.
 *
 * Ownership stays structural: the token resolves to a uid, and everything after
 * that goes through the SAME uid-bound repository every other task read uses.
 * There is no path here that can name a different student.
 */
async function handleCalendarFeed(request, env, url) {
  const token = parseCalendarFeedPath(url.pathname);
  // Shape-checked first: a guess has to be well-formed before it costs a read.
  if (token === null) return notFoundFeed();

  // Fails OPEN. A well-formed guess is one in 2^128, so sweeping is not the
  // threat this limiter addresses — it is there to stop a single leaked URL
  // being hammered. Failing closed would take every student's calendar down
  // the moment the limiter hiccuped, which is the worse trade here.
  if (!(await rateLimit(env, token, 'feed', { failClosed: false }))) {
    return new Response('Too many requests', { status: 429 });
  }

  let saToken;
  try {
    saToken = await getServiceAccountAccessToken(env);
  } catch (e) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'feed_sa_token_failed',
        errorMessage: e?.message || String(e),
      }),
    );
    return new Response('Unavailable', { status: 503 });
  }

  const store = academicStore(env, saToken);
  const firebaseUid = await store.feedOwner(token);
  if (firebaseUid === null) return notFoundFeed();

  const repo = store.repoFor(firebaseUid);
  const [tasks, enrollments] = await Promise.all([repo.listTasks(), repo.listEnrollments()]);
  const ics = buildFeedICS(toFeedEvents(tasks, enrollments), { now: new Date() });

  return new Response(ics, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      // Every poll must check the active credential. Calendar apps can retain
      // events already downloaded, but HTTP caches must not bypass revocation.
      'Cache-Control': 'private, no-store',
      // A feed is a credential in a URL. Keeping it out of referrers and search
      // indexes costs nothing and closes two ordinary ways URLs escape.
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Disposition': 'inline; filename="shohoj-tasks.ics"',
    },
  });
}

/** One 404, used for malformed, unknown and revoked alike. */
function notFoundFeed() {
  return new Response('Not found', { status: 404 });
}

async function resendSeatAlert(env, to, subject, html, idempotencyKey) {
  const cfg = seatAlertEmailConfig(env);
  if (!cfg.ok) return false;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify({ from: cfg.from, to: [to], subject, html }),
  });
  if (!res.ok) {
    console.error(`Resend ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return false;
  }
  return true;
}

async function firestoreListAll(env, token, collection) {
  const out = [];
  let pageToken = '';
  do {
    const url = `${firestoreDocsBase(env)}/${collection}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Firestore list ${collection} ${res.status}`);
    const data = await res.json();
    for (const d of data.documents || []) {
      const name = d.name || '';
      out.push({
        id: name.slice(name.lastIndexOf('/') + 1),
        fields: fromFirestoreFields(d.fields || {}),
      });
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return out;
}

// Run a structured query against one collection. Unlike firestoreListAll this
// filters server-side, which matters for facultyReviews: it grows without
// bound and the Assistant wants one faculty member out of it.
async function firestoreRunQuery(env, token, structuredQuery) {
  const res = await fetch(`${firestoreDocsBase(env)}:runQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery }),
  });
  if (!res.ok) throw new Error(`Firestore runQuery ${res.status}`);
  const rows = await res.json();
  const out = [];
  // A runQuery response is a stream of frames; frames without `document` are
  // progress markers, not results.
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.document) continue;
    const name = row.document.name || '';
    out.push({
      id: name.slice(name.lastIndexOf('/') + 1),
      // The full resource path. A collection-group query returns documents
      // from many parents, and the path is the only thing that says WHICH —
      // the reminder cron reads the owning uid out of it.
      name,
      fields: fromFirestoreFields(row.document.fields || {}),
    });
  }
  return out;
}

// Faculty reviews for the Assistant's get_faculty_rating tool (#579), scoped to
// the student's own campus.
//
// The campus filter is applied HERE, in JS, rather than as a second
// where-clause. A pre-tenancy review has no `university` field at all, and
// Firestore equality does not match a missing field — so the obvious
// `where('university','==','bracu')` would silently drop every review written
// before #574, which is most of them. firestore.rules resolves the same
// ambiguity the same way (`'university' in data ? data.university : 'bracu'`),
// and the two must agree or the Assistant would answer from a different corpus
// than the Reviews tab shows.
//
// Text is dropped on the way through: the tool is aggregates-only, and the
// cheapest way to guarantee student prose never reaches a model is to never
// load it into the object in the first place.
export async function loadFacultyReviewsForCampus(env, token, initials, courseCode, campus) {
  const where = [
    {
      fieldFilter: {
        field: { fieldPath: 'facultyInitials' },
        op: 'EQUAL',
        value: { stringValue: initials },
      },
    },
  ];
  if (courseCode) {
    where.push({
      fieldFilter: {
        field: { fieldPath: 'courseCode' },
        op: 'EQUAL',
        value: { stringValue: courseCode },
      },
    });
  }
  const rows = await firestoreRunQuery(env, token, {
    from: [{ collectionId: 'facultyReviews' }],
    where: { compositeFilter: { op: 'AND', filters: where } },
    // Newest first so the 500-row ceiling truncates the oldest tail rather than
    // an arbitrary slice. Safe to order on: firestore.rules requires createdAt
    // on every facultyReviews document (`d.createdAt == request.time`), so this
    // cannot silently exclude rows for want of the field. Both query shapes are
    // already covered by the existing composite indexes, which end in
    // createdAt DESC.
    orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
    limit: 500,
  });
  return rows
    .filter((r) => (r.fields.university || 'bracu') === campus)
    .map((r) => ({
      id: r.id,
      facultyInitials: r.fields.facultyInitials,
      courseCode: r.fields.courseCode || '',
      ratings: r.fields.ratings || {},
    }));
}

async function firestoreGetFields(env, token, path) {
  const res = await fetch(`${firestoreDocsBase(env)}/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore get ${path} ${res.status}`);
  return fromFirestoreFields((await res.json()).fields || {});
}

async function firestorePatchFields(env, token, path, obj) {
  const res = await fetch(`${firestoreDocsBase(env)}/${path}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: toFirestoreFields(obj) }),
  });
  if (!res.ok) throw new Error(`Firestore patch ${path} ${res.status}`);
}

async function firestoreMergeFields(env, token, path, obj) {
  const url = new URL(`${firestoreDocsBase(env)}/${path}`);
  for (const field of Object.keys(obj)) url.searchParams.append('updateMask.fieldPaths', field);
  const res = await fetch(url.toString(), {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: toFirestoreFields(obj) }),
  });
  if (!res.ok) throw new Error(`Firestore merge failed: ${res.status}`);
}

// The seat tool reads the whole CONNECT feed — 3.6 MB, ~0.8s, plus a parse —
// and did so on every seat question (#553). Seat counts move on the order of
// minutes, so a short TTL is free accuracy-wise and removes that cost from
// every consecutive question. Per-isolate and best-effort by design: a cold
// isolate simply fetches once, which is the behaviour we already had.
const SEAT_INDEX_TTL_MS = 60_000;
let _seatIndexCache = { at: 0, index: null, inFlight: null };

export function __resetSeatIndexCacheForTests() {
  _seatIndexCache = { at: 0, index: null, inFlight: null };
}

export async function loadSeatIndexCached(now = Date.now()) {
  if (_seatIndexCache.index && now - _seatIndexCache.at < SEAT_INDEX_TTL_MS) {
    return _seatIndexCache.index;
  }
  // Two questions arriving together should share one download, not race it.
  if (_seatIndexCache.inFlight) return _seatIndexCache.inFlight;

  _seatIndexCache.inFlight = loadSeatIndexFromFeed(SEAT_FEED_URL)
    .then((index) => {
      _seatIndexCache = { at: Date.now(), index, inFlight: null };
      return index;
    })
    .catch((e) => {
      // A failed fetch must not be cached as "no seats" — clear and rethrow so
      // the next question tries again and the tool reports a real error.
      _seatIndexCache.inFlight = null;
      throw e;
    });
  return _seatIndexCache.inFlight;
}

// Poll the feed once, fan out over every user's watchlist, email on drops, and
// persist updated state. Resolves to a small summary for logging. All counts are
// aggregate — no UID or email is returned or logged.
/**
 * Deliver due task reminders (#727).
 *
 * Reuses the scheduler, the Resend sender and the operating discipline the
 * seat-alert cron established: **state advances only on a confirmed send**. A
 * reminder marked SENT after a failed delivery is a missed deadline the student
 * was told about, which is worse than no reminder at all.
 *
 * Finding due reminders across every student is the store's
 * `pendingReminders()`: a server-side read the API never exposes. It filters on
 * STATUS; time is decided here, in memory.
 */
export async function runReminderCron(env, nowMs = Date.now()) {
  const emailCfg = seatAlertEmailConfig(env);
  if (!emailCfg.ok) {
    return { configured: false, reason: emailCfg.reason, due: 0, emailed: 0, failed: 0 };
  }

  let token;
  try {
    token = await getServiceAccountAccessToken(env);
  } catch (e) {
    return {
      configured: false,
      reason: `service account unavailable: ${e?.message || e}`,
      due: 0,
      emailed: 0,
      failed: 0,
    };
  }

  const store = academicStore(env, token);
  const pending = await store.pendingReminders();

  let due = 0;
  let emailed = 0;
  let failed = 0;
  let dropped = 0;
  let superseded = 0;

  for (const { ownerUid, reminder } of pending) {
    const repo = store.repoFor(ownerUid);
    const task = await repo.getTask(reminder.taskId);

    if (isStale(reminder, nowMs)) {
      // Too late to be worth sending — a cron that was down overnight must not
      // deliver yesterday's nudges about work that is now simply overdue.
      await repo.putReminder({
        ...reminder,
        status: 'CANCELLED',
        updatedAt: new Date(nowMs).toISOString(),
      });
      dropped += 1;
      continue;
    }

    if (!shouldSend(reminder, task, nowMs)) continue;
    due += 1;

    const email = await reminderRecipient(store, ownerUid);
    if (email === null) {
      failed += 1;
      continue;
    }

    const courseCode = await reminderCourseCode(repo, task);
    const { subject, html } = buildReminderEmail(task, reminder, courseCode);
    const sent = await resendSeatAlert(
      env,
      email,
      subject,
      html,
      await reminderIdempotencyKey(env, ownerUid, reminder),
    );

    // The whole point: only a confirmed send advances the record.
    if (sent) {
      // Mark SENT only the version that was sent. If the student rescheduled,
      // re-added or deleted the reminder while the email was in flight, writing
      // this snapshot back would erase their change; if an overlapping run
      // already marked it SENT, this send was Resend replaying the first one.
      // The store has no conditional write, so a write that races this read
      // can still be overwritten: this narrows that window to one round trip.
      const current = await repo.getReminder(reminder.id);
      if (!sameReminderVersion(current, reminder)) {
        superseded += 1;
        continue;
      }
      await repo.putReminder({
        ...reminder,
        status: 'SENT',
        sentAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      });
      emailed += 1;
    } else {
      // Left PENDING on purpose, so the next pass retries it. Marking FAILED
      // here would need a separate retry policy for no benefit.
      failed += 1;
    }
  }

  return { configured: true, due, emailed, failed, dropped, superseded };
}

/** True while the stored reminder is still the PENDING version the cron read. */
function sameReminderVersion(current, read) {
  return (
    current !== null &&
    current !== undefined &&
    current.status === 'PENDING' &&
    current.updatedAt === read.updatedAt &&
    current.scheduledFor === read.scheduledFor
  );
}

/**
 * Resend's Idempotency-Key for one send of one reminder.
 *
 * The status write comes after the send, so a reminder can be sent and still
 * read PENDING: when two runs overlap, or when `putReminder` fails after
 * Resend accepted the email. The key makes the second send a no-op at Resend.
 * Resend keeps a key for 24 hours; `isStale` drops a reminder two hours after
 * it falls due, so every retry of a send lands inside that window.
 *
 * `updatedAt` and `scheduledFor` are in the key because together they mark
 * the pending version: a retry reads the same record, but a rescheduled or
 * re-added reminder is a new request from the student and must not be
 * swallowed as a duplicate. `scheduledFor` keeps a reschedule distinct even if
 * it lands in the same millisecond as the version before it.
 */
async function reminderIdempotencyKey(env, ownerUid, reminder) {
  const digest = await sha256Hex(
    [
      env.FIREBASE_PROJECT_ID,
      ownerUid,
      reminder.id,
      reminder.updatedAt ?? '',
      reminder.scheduledFor ?? '',
    ].join('/'),
  );
  return `task-reminder/${digest}`;
}

/** The address to reach a student on: their verified sign-in email. */
async function reminderRecipient(store, ownerUid) {
  const user = await store.users.get(ownerUid);
  const email = user?.email;
  return typeof email === 'string' && email.includes('@') ? email : null;
}

/** The course code a task belongs to, for the subject line. Null when unattached. */
async function reminderCourseCode(repo, task) {
  if (!task?.enrollmentId) return null;
  const enrollment = await repo.getEnrollment(task.enrollmentId);
  return typeof enrollment?.courseCode === 'string' ? enrollment.courseCode : null;
}

export async function runSeatAlertCron(env) {
  // Fail safe before any I/O: if mail can't be delivered, do nothing and report
  // it, rather than reading watches and silently dropping every email.
  const cfg = seatAlertEmailConfig(env);
  if (!cfg.ok) {
    return {
      configured: false,
      reason: cfg.reason,
      users: 0,
      watches: 0,
      transitions: 0,
      emailed: 0,
      failed: 0,
    };
  }

  const feedRes = await fetch(SEAT_FEED_URL, { headers: { Accept: 'application/json' } });
  if (!feedRes.ok) throw new Error(`Feed fetch ${feedRes.status}`);
  const seatMap = parseFeedSeatMap(await feedRes.json());
  if (seatMap.size === 0) {
    return {
      configured: true,
      feedEmpty: true,
      users: 0,
      watches: 0,
      transitions: 0,
      emailed: 0,
      failed: 0,
    };
  }

  const token = await getServiceAccountAccessToken(env);
  const watchDocs = await firestoreListAll(env, token, SEAT_ALERT_WATCHES);

  let watches = 0; // active watch docs actually processed
  let transitions = 0; // full→open drops detected across all users
  let emailed = 0; // users successfully emailed this run
  let failed = 0; // users whose drop email failed to send
  for (const { id: uid, fields } of watchDocs) {
    if (fields.enabled === false) continue;
    const email = typeof fields.email === 'string' ? fields.email : '';
    const sections = Array.isArray(fields.sections) ? fields.sections : [];
    if (!email || sections.length === 0) continue;
    watches += 1;

    const state = await firestoreGetFields(env, token, `${SEAT_ALERT_STATE}/${uid}`);
    const firstRun = state === null;
    const priorSeen = state && state.seen && typeof state.seen === 'object' ? state.seen : {};

    const { drops, nextSeen, changed } = detectSeatDrops(sections, seatMap, priorSeen);

    // First run has no baseline → seed state silently, never email.
    let delivered = true;
    if (!firstRun && drops.length > 0) {
      transitions += drops.length;
      const { subject, html } = buildSeatAlertEmail(drops);
      delivered = await resendSeatAlert(env, email, subject, html);
      if (delivered) emailed += 1;
      else failed += 1;
    }

    // Only advance persisted state when delivery succeeded (or there was nothing
    // to deliver). A transient Resend failure must not "consume" the transition:
    // leaving state untouched means the next tick re-detects the same drop and
    // retries, instead of silently swallowing the alert.
    if (delivered && (firstRun || changed)) {
      await firestorePatchFields(env, token, `${SEAT_ALERT_STATE}/${uid}`, {
        seen: nextSeen,
        updatedAt: new Date(),
      });
    }
  }
  return { configured: true, users: watchDocs.length, watches, transitions, emailed, failed };
}

// ── Lost & found claim delivery (cron, #371) ─────────────────────────────────
// The board's privacy model: posts show no contact info. A claim ("I found
// this / this is mine") is a client-written doc in lostFoundClaims; this cron
// joins it to the poster's client-unreadable contact doc and emails the
// poster, sharing the claimer's (consenting) address so they can talk
// directly. A durable delivery receipt prevents replay after the queue item
// is removed. Pending attempts reuse one provider idempotency key and payload;
// attempts older than its safe retry window require reconciliation.

const LOST_FOUND_POSTS = 'lostFoundPosts';
const LOST_FOUND_CONTACTS = 'lostFoundContacts';
const LOST_FOUND_CLAIMS = 'lostFoundClaims';

export function buildLostFoundClaimEmail(post, claim) {
  const kind = post.type === 'lost' ? 'lost' : 'found';
  const verb = kind === 'lost' ? 'says they found it' : 'says it belongs to them';
  const title = String(post.title || '(untitled)');
  // Strip control chars (incl. CR/LF) from the uploader-controlled title before
  // it becomes an outbound email header, matching every other subject here. Not
  // exploitable via Resend's JSON API today, but the header path should never
  // depend on that.
  const subject = sanitizeHeaderValue(`Someone responded to your ${kind} item — ${title}`);
  const note =
    typeof claim.note === 'string' && claim.note.trim() !== ''
      ? `<p style="margin:12px 0;padding:10px 12px;background:#f5f5f5;border-radius:8px;">${escapeHtml(claim.note.trim())}</p>`
      : '';
  const html = `
    <div style="font-family:sans-serif;max-width:520px;">
      <h2 style="color:#1c7c45;">Your lost &amp; found post got a response</h2>
      <p><strong>${escapeHtml(title)}</strong> — a student from your university ${verb}.</p>
      ${note}
      <p>Reply to them directly at
        <a href="mailto:${escapeHtml(String(claim.fromEmail || ''))}">${escapeHtml(String(claim.fromEmail || ''))}</a>.
        Shohoj never shows your email on the board; only they receive this address exchange.</p>
      <p style="margin-top:16px;color:#999;font-size:12px;">You're getting this because someone responded to your post on the Shohoj lost &amp; found board. Delete the post to stop responses.</p>
    </div>`;
  return { subject, html };
}

async function firestoreDeleteDoc(env, token, path) {
  const res = await fetch(`${firestoreDocsBase(env)}/${path}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  // 404 = already gone (a previous partially-failed tick); that's success.
  if (!res.ok && res.status !== 404) throw new Error(`Firestore delete ${path} ${res.status}`);
}

export async function runLostFoundCron(env) {
  const cfg = seatAlertEmailConfig(env);
  if (!cfg.ok) {
    return { configured: false, reason: cfg.reason, claims: 0, emailed: 0, failed: 0, dropped: 0 };
  }

  const token = await getServiceAccountAccessToken(env);
  const claimDocs = await firestoreListAll(env, token, LOST_FOUND_CLAIMS);
  if (claimDocs.length === 0) {
    return { configured: true, claims: 0, emailed: 0, failed: 0, dropped: 0 };
  }

  const store = atomicStore(env, token);
  let emailed = 0; // claims delivered and dequeued this run
  let failed = 0; // Resend rejections — left queued for retry
  let dropped = 0; // malformed/orphaned claims removed without an email
  for (const { id, fields } of claimDocs) {
    const postId = typeof fields.postId === 'string' ? fields.postId : '';
    const safePostId = /^[A-Za-z0-9_-]{1,128}$/.test(postId);
    const post = safePostId
      ? await firestoreGetFields(env, token, `${LOST_FOUND_POSTS}/${postId}`)
      : null;
    const contact = safePostId
      ? await firestoreGetFields(env, token, `${LOST_FOUND_CONTACTS}/${postId}`)
      : null;

    // Post deleted / contact missing / junk claim → nothing deliverable; drop
    // the queue doc so it can't loop forever.
    if (!eligibleLostFoundClaim(id, fields, post, contact)) {
      await firestoreDeleteDoc(env, token, `${LOST_FOUND_CLAIMS}/${id}`);
      dropped += 1;
      continue;
    }

    const { subject, html } = buildLostFoundClaimEmail(post, fields);
    const payloadHash = await sha256Hex(
      JSON.stringify({ from: cfg.from, to: [contact.email], subject, html }),
    );
    const idempotencyKey = 'lost-found/' + (await sha256Hex(`${env.FIREBASE_PROJECT_ID}/${id}`));
    try {
      const outcome = await deliverLostFoundClaim({
        store,
        id,
        payloadHash,
        send: () => resendSeatAlert(env, contact.email, subject, html, idempotencyKey),
      });
      if (outcome === 'delivered') {
        await firestoreDeleteDoc(env, token, `${LOST_FOUND_CLAIMS}/${id}`);
        emailed += 1;
      } else {
        failed += 1;
        if (outcome === 'reconcile')
          console.error(
            JSON.stringify({
              level: 'error',
              event: 'lost_found_delivery_reconciliation_required',
            }),
          );
      }
    } catch {
      failed += 1;
      console.error(JSON.stringify({ level: 'error', event: 'lost_found_delivery_failed' }));
    }
  }
  return { configured: true, claims: claimDocs.length, emailed, failed, dropped };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          const r = await runSeatAlertCron(env);
          if (!r.configured) {
            // Loud, non-PII operational error — alerts are NOT being delivered.
            console.error(
              `seat-alert cron: email channel not configured — ${r.reason}; skipped (no emails sent)`,
            );
            return;
          }
          console.log(
            `seat-alert cron: users=${r.users} watches=${r.watches} transitions=${r.transitions} emailed=${r.emailed} failed=${r.failed}`,
          );
        } catch (e) {
          console.error('seat-alert cron failed:', e?.message || e);
        }
      })(),
    );
    ctx.waitUntil(
      (async () => {
        try {
          const r = await runReminderCron(env);
          if (!r.configured) {
            console.error(
              `reminder cron: email channel not configured — ${r.reason}; skipped (no emails sent)`,
            );
            return;
          }
          if (r.due > 0 || r.dropped > 0) {
            console.log(
              `reminder cron: due=${r.due} emailed=${r.emailed} failed=${r.failed} dropped=${r.dropped} superseded=${r.superseded}`,
            );
          }
        } catch (e) {
          console.error('reminder cron failed:', e?.message || e);
        }
      })(),
    );
    ctx.waitUntil(
      (async () => {
        try {
          const r = await runLostFoundCron(env);
          if (!r.configured) {
            console.error(
              `lost-found cron: email channel not configured — ${r.reason}; skipped (no emails sent)`,
            );
            return;
          }
          if (r.claims > 0) {
            console.log(
              `lost-found cron: claims=${r.claims} emailed=${r.emailed} failed=${r.failed} dropped=${r.dropped}`,
            );
          }
        } catch (e) {
          console.error('lost-found cron failed:', e?.message || e);
        }
      })(),
    );
    ctx.waitUntil(
      (async () => {
        try {
          const r = await runSemesterArchiveCron(env);
          if (!r.configured) {
            console.error(`semester archive: ${r.reason}; nothing kept`);
            return;
          }
          // Silent on the common path. This runs every two minutes and archives
          // roughly four times a day, so logging skips would drown the log in
          // "did nothing" while saying nothing about whether it works.
          if (r.archived) {
            console.log(
              `semester archive: kept session=${r.archived} sections=${r.sections} held=${r.held}`,
            );
          } else if (r.rejected) {
            console.error(
              `semester archive: refused a snapshot (${r.rejected}); kept the ${r.held} we had`,
            );
          }
        } catch (e) {
          console.error('semester archive failed:', e?.message || e);
        }
      })(),
    );
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env, origin) });
    }

    const url = new URL(request.url);
    // Correlation id for this request: echoed back in a header and included in
    // any error log so a client-reported failure can be traced to its log line.
    // Never contains user data — just a random opaque token.
    const requestId = newRequestId();
    try {
      // Shohoj Quest's Java sandbox (#981): three static files, the same for
      // everyone, served from this origin precisely because it is not the
      // site's. Nothing is read from the request but its path. See
      // questSandbox.js for what it isolates and how.
      const sandbox = questSandboxResponse(request, env, url);
      if (sandbox) return withRequestId(sandbox, requestId);

      // Unauthenticated health probe for uptime monitoring. No secrets, no user
      // data, no side effects — safe to expose publicly.
      if (request.method === 'GET' && url.pathname === '/health') {
        return jsonResponse(
          { status: 'ok', service: 'shohoj-papers', time: new Date().toISOString() },
          { status: 200, headers: { 'X-Request-Id': requestId } },
          env,
          origin,
        );
      }
      // ── Semester archive (#633) ───────────────────────────────────────
      // The CONNECT feed keeps one semester and drops the rest, so the cron
      // above keeps snapshots. These serve them back. Public and
      // unauthenticated: it is the same class timetable the CDN publishes to
      // anyone, only the semester it has already forgotten.
      if (request.method === 'GET' && url.pathname === '/api/semesters') {
        if (!env.PAPERS_BUCKET) {
          return jsonResponse({ semesters: [] }, { status: 200 }, env, origin);
        }
        const obj = await env.PAPERS_BUCKET.get(ARCHIVE_INDEX_KEY);
        if (!obj) return jsonResponse({ semesters: [] }, { status: 200 }, env, origin);
        return new Response(obj.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            // Small and slow-moving; the archive changes a few times a day.
            'Cache-Control': 'public, max-age=900',
            'X-Request-Id': requestId,
            ...corsHeaders(env, origin),
          },
        });
      }
      const semesterMatch = /^\/api\/semesters\/(\d{4,6})$/.exec(url.pathname);
      if (request.method === 'GET' && semesterMatch) {
        if (!env.PAPERS_BUCKET) {
          return jsonResponse({ error: 'Not found' }, { status: 404 }, env, origin);
        }
        const obj = await env.PAPERS_BUCKET.get(archiveKeyFor(Number(semesterMatch[1])));
        if (!obj) return jsonResponse({ error: 'Not found' }, { status: 404 }, env, origin);
        return new Response(obj.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            // A finished semester's timetable never changes again, and even the
            // current one is only re-snapshotted every few hours.
            'Cache-Control': 'public, max-age=3600',
            'X-Request-Id': requestId,
            ...corsHeaders(env, origin),
          },
        });
      }

      // Unauthenticated readiness probe. Reports, as booleans only, whether
      // each feature's backing dependency is configured — never any key
      // material. The shell calls this to avoid offering a feature that would
      // only fail (#455); the deploy preflight calls it to fail loudly.
      if (request.method === 'GET' && url.pathname === '/ready') {
        const capabilities = readinessReport(env);
        return jsonResponse(
          { status: 'ok', service: 'shohoj-papers', time: new Date().toISOString(), capabilities },
          { status: 200, headers: { 'X-Request-Id': requestId } },
          env,
          origin,
        );
      }
      // Every routed response carries the same correlation id as the logs, so a
      // client that reports "request <id> failed" can be traced end to end —
      // not just error/health responses. withRequestId stamps the header on the
      // handler's own Response without the handlers having to thread it through.
      if (request.method === 'POST' && url.pathname === '/upload')
        return withRequestId(await handleUpload(request, env, origin, ctx), requestId);
      if (request.method === 'GET' && url.pathname === '/download')
        return withRequestId(await handleDownload(request, env, origin), requestId);
      if (request.method === 'DELETE' && url.pathname === '/file')
        return withRequestId(await handleDelete(request, env, origin), requestId);
      if (request.method === 'POST' && url.pathname === '/reviews')
        return withRequestId(await handleReview(request, env, origin), requestId);
      // Public and unauthenticated by necessity — see handleCalendarFeed.
      if (request.method === 'GET' && url.pathname.startsWith('/feeds/tasks/'))
        return withRequestId(await handleCalendarFeed(request, env, url), requestId);
      if (request.method === 'GET' && url.pathname === '/api/v1/me')
        return withRequestId(await handleApiV1Me(request, env, origin), requestId);
      // Before the /api/v1/tasks prefix below, which would otherwise swallow it.
      if (request.method === 'POST' && url.pathname === '/api/v1/tasks/extract')
        return withRequestId(await handleTaskExtraction(request, env, origin, ctx), requestId);
      if (
        url.pathname.startsWith('/api/v1/semesters') ||
        url.pathname.startsWith('/api/v1/enrollments') ||
        url.pathname.startsWith('/api/v1/tasks') ||
        url.pathname.startsWith('/api/v1/assessments')
      )
        return withRequestId(await handleAcademicApi(request, env, origin, url), requestId);
      if (request.method === 'POST' && url.pathname === '/api/assistant')
        return withRequestId(await handleAssistant(request, env, origin, ctx), requestId);
      return jsonResponse(
        { error: 'Not found' },
        { status: 404, headers: { 'X-Request-Id': requestId } },
        env,
        origin,
      );
    } catch (e) {
      const isAuthErr = e instanceof AuthError;
      // Structured, machine-readable error log (no request body / PII), keyed by
      // the correlation id, path and method so failures are greppable.
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'worker_error',
          requestId,
          method: request.method,
          // Redacted: a calendar feed carries its credential in the path, and
          // this line would otherwise write it to disk on every failed poll.
          path: redactFeedPath(url.pathname),
          errorCode: isAuthErr ? 'unauthorized' : 'server_error',
          errorMessage: e?.message || String(e),
        }),
      );
      return jsonResponse(
        { error: isAuthErr ? 'Unauthorized' : 'Server error', requestId },
        { status: isAuthErr ? 401 : 500, headers: { 'X-Request-Id': requestId } },
        env,
        origin,
      );
    }
  },
};

// Stamp the correlation id onto a handler's Response. Responses built by this
// Worker are always fresh (never a cached/immutable body), so mutating the
// header set is safe. Only sets it when absent, so a handler that already chose
// an id wins.
function withRequestId(response, requestId) {
  try {
    if (response && response.headers && !response.headers.has('X-Request-Id')) {
      response.headers.set('X-Request-Id', requestId);
    }
  } catch {
    /* immutable/streamed response — leave it as-is */
  }
  return response;
}

// crypto.randomUUID is available in the Workers runtime; fall back defensively
// so tests running on older Node still get a unique-enough token.
function newRequestId() {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
