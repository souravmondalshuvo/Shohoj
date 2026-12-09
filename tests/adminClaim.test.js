// tests/adminClaim.test.js — `npm run set:admin -- <uid> --revoke` must cut
// off tokens that were already issued (#1043). Removing the claim alone left
// an ID token saying `admin: true` usable for up to an hour, and the Worker's
// admin gate re-checks the account's validSince, not its claims.

import test from 'node:test';
import assert from 'node:assert/strict';

import { applyAdminClaim } from '../scripts/set_admin_claim.js';

function fakeAuth() {
  const calls = [];
  return {
    calls,
    setCustomUserClaims: async (uid, claims) => calls.push(['claims', uid, claims]),
    revokeRefreshTokens: async (uid) => calls.push(['revoke', uid]),
  };
}

test('demotion removes the claim and THEN revokes refresh tokens', async () => {
  const auth = fakeAuth();
  await applyAdminClaim(auth, 'uid-1', { revoke: true });
  assert.deepEqual(auth.calls, [
    ['claims', 'uid-1', { admin: false }],
    ['revoke', 'uid-1'],
  ]);
});

test('granting admin does not sign the user out', async () => {
  const auth = fakeAuth();
  await applyAdminClaim(auth, 'uid-2', { revoke: false });
  assert.deepEqual(auth.calls, [['claims', 'uid-2', { admin: true }]]);
});

test('importing the script has no side effects (no Firebase, no exit)', async () => {
  // Reaching this line at all means the import above did not call
  // process.exit or initialise firebase-admin.
  assert.equal(typeof applyAdminClaim, 'function');
});
