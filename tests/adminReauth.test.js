// tests/adminReauth.test.js — the legacy client's side of #1043.
//
// The papers Worker refuses reads that use admin power unless the admin
// signed in within the last 30 minutes, and says why with a `code`. These
// tests pin the client's freshness rule (js/auth/admin-service.js), including
// the clock-skew case, and the refusal handling every legacy preview path now
// goes through (js/core/papers.js).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ADMIN_FUTURE_SKEW_MS,
  ADMIN_REAUTH_AFTER_MS,
  adminSignInIsRecent,
} from '../js/auth/admin-service.js';
import {
  ADMIN_REFUSAL_MESSAGES,
  getPaperDownloadWithReauth,
  paperDownloadFailureMessage,
} from '../js/core/papers.js';

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;

test('adminSignInIsRecent: inside 25 minutes, yes; past it, no', () => {
  assert.equal(adminSignInIsRecent({ authTimeMs: NOW - 10 * MIN, nowMs: NOW }), true);
  assert.equal(adminSignInIsRecent({ authTimeMs: NOW - ADMIN_REAUTH_AFTER_MS, nowMs: NOW }), false);
  assert.equal(adminSignInIsRecent({ authTimeMs: NaN, nowMs: NOW }), false, 'unknown → ask');
});

test('adminSignInIsRecent: an auth time beyond the skew in the FUTURE is stale, not fresh', () => {
  // A browser clock running six minutes slow sees Google's auth_time six
  // minutes ahead. The Worker refuses that, so the client must prompt.
  assert.equal(adminSignInIsRecent({ authTimeMs: NOW + 6 * MIN, nowMs: NOW }), false);
  assert.equal(adminSignInIsRecent({ authTimeMs: NOW + ADMIN_FUTURE_SKEW_MS, nowMs: NOW }), true);
  assert.equal(ADMIN_FUTURE_SKEW_MS, 5 * MIN, 'the Worker allows the same five minutes');
});

test('adminSignInIsRecent: a re-sign-in just confirmed on this device is trusted, so a skewed clock does not loop', () => {
  // Still "in the future" by the device clock, but the admin just confirmed.
  assert.equal(
    adminSignInIsRecent({ authTimeMs: NOW + 6 * MIN, nowMs: NOW, lastReauthAtMs: NOW - MIN }),
    true,
  );
  // That trust also expires after 25 minutes on the device clock.
  assert.equal(
    adminSignInIsRecent({ authTimeMs: NOW + 6 * MIN, nowMs: NOW, lastReauthAtMs: NOW - ADMIN_REAUTH_AFTER_MS }),
    false,
  );
});

function withWindow(stubs, fn) {
  const saved = globalThis.window;
  globalThis.window = { ...stubs };
  return Promise.resolve(fn()).finally(() => {
    globalThis.window = saved;
  });
}

test('getPaperDownloadWithReauth: reauth_required → forced re-sign-in → one retry', async () => {
  const forced = [];
  let calls = 0;
  await withWindow(
    {
      _shohoj_paperDownload: async () => {
        calls += 1;
        return calls === 1 ? { url: null, code: 'reauth_required', error: 'Sign in again.' } : { url: 'blob:ok' };
      },
      _shohoj_ensureRecentAdminSignIn: async (opts) => {
        forced.push(opts?.force === true);
        return true;
      },
    },
    async () => {
      assert.deepEqual(await getPaperDownloadWithReauth('p1'), { url: 'blob:ok' });
    },
  );
  assert.equal(calls, 2);
  assert.deepEqual(forced, [true], 'forced: the Worker already said the sign-in is stale');
});

test('getPaperDownloadWithReauth: a dismissed popup keeps the refusal, so the reason is shown', async () => {
  await withWindow(
    {
      _shohoj_paperDownload: async () => ({ url: null, code: 'reauth_required', error: null }),
      _shohoj_ensureRecentAdminSignIn: async () => false,
    },
    async () => {
      const result = await getPaperDownloadWithReauth('p1');
      assert.equal(result.url, null);
      assert.equal(paperDownloadFailureMessage(result, 'fallback'), ADMIN_REFUSAL_MESSAGES.reauth_required);
    },
  );
});

test('getPaperDownloadWithReauth: revoked or unavailable never opens the popup', async () => {
  for (const code of ['account_revoked', 'admin_check_unavailable']) {
    let prompted = false;
    await withWindow(
      {
        _shohoj_paperDownload: async () => ({ url: null, code, error: `worker says ${code}` }),
        _shohoj_ensureRecentAdminSignIn: async () => {
          prompted = true;
          return true;
        },
      },
      async () => {
        const result = await getPaperDownloadWithReauth('p1');
        assert.equal(paperDownloadFailureMessage(result, 'fallback'), `worker says ${code}`);
      },
    );
    assert.equal(prompted, false, code);
  }
});

test('paperDownloadFailureMessage: ordinary failures keep the caller wording', () => {
  assert.equal(paperDownloadFailureMessage({ url: null }, 'Could not load preview.'), 'Could not load preview.');
  assert.equal(paperDownloadFailureMessage({ url: null, code: 'nope', error: 'x' }, 'fallback'), 'fallback');
  assert.equal(paperDownloadFailureMessage(null, 'fallback'), 'fallback');
});

test('older builds without _shohoj_paperDownload still work through the URL-or-null hook', async () => {
  await withWindow({ _shohoj_paperDownloadUrl: async () => 'blob:legacy' }, async () => {
    assert.deepEqual(await getPaperDownloadWithReauth('p1'), { url: 'blob:legacy' });
  });
});
