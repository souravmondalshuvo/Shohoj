// One-off CLI: flip the custom "admin" claim on a Firebase user.
//
// Setup
//   1. npm install
//   2. Firebase Console → Project settings → Service accounts → Generate new
//      private key. Keep the downloaded JSON OUTSIDE the repo so the live
//      private key never sits in the working tree. The key is located, in order:
//        a. $GOOGLE_APPLICATION_CREDENTIALS, if set
//        b. ~/.config/shohoj/shohoj-service-account.json (recommended)
//        c. repo-root shohoj-service-account.json (legacy; gitignored)
//
// Usage
//   npm run set:admin -- <uid>            # grant admin
//   npm run set:admin -- <uid> --revoke   # remove admin
//
// After a GRANT, the user must sign out and back in (or wait up to an hour)
// before the claim shows up in their ID token.
//
// A REVOKE also revokes the user's refresh tokens (#1043). Removing the claim
// alone left any already-issued ID token still saying `admin: true` for up to
// an hour, and the Worker's admin gate only re-checks the account, not the
// claim. Revoking moves the account's `validSince` forward. The Worker refuses
// every token from before that within its 60 s lookup cache, and the
// signed-out user must sign in again, getting a token without the claim.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';

/**
 * Grant or remove the admin claim. Removing it also revokes the user's refresh
 * tokens, so a demotion takes effect now and not when the last admin token
 * expires. `auth` is a firebase-admin Auth (or a test fake).
 */
export async function applyAdminClaim(auth, uid, { revoke }) {
  await auth.setCustomUserClaims(uid, { admin: !revoke });
  if (revoke) await auth.revokeRefreshTokens(uid);
}

async function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  // Prefer keys stored outside the repo; fall back to the legacy repo-root path
  // so existing setups keep working.
  const serviceAccountPath =
    process.env.GOOGLE_APPLICATION_CREDENTIALS
    || resolve(homedir(), '.config', 'shohoj', 'shohoj-service-account.json');
  const legacyRepoKeyPath = resolve(here, '..', 'shohoj-service-account.json');

  const [, , uid, ...flags] = process.argv;
  if (!uid) {
    console.error('Usage: npm run set:admin -- <uid> [--revoke]');
    process.exit(1);
  }
  const revoke = flags.includes('--revoke');

  let serviceAccount = null;
  for (const path of [serviceAccountPath, legacyRepoKeyPath]) {
    try {
      serviceAccount = JSON.parse(await readFile(path, 'utf8'));
      break;
    } catch {
      // Try the next candidate path.
    }
  }
  if (!serviceAccount) {
    console.error(`Could not read a service-account key (tried ${serviceAccountPath} and ${legacyRepoKeyPath}).`);
    console.error('See setup instructions at the top of this file.');
    process.exit(1);
  }

  const { default: admin } = await import('firebase-admin');
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  await applyAdminClaim(admin.auth(), uid, { revoke });
  if (revoke) {
    console.log(`Revoked admin claim for uid=${uid} and signed them out everywhere.`);
    console.log('Existing admin tokens stop working on the Worker within a minute.');
  } else {
    console.log(`Granted admin claim for uid=${uid}`);
    console.log('User must sign out and sign back in for the claim to take effect.');
  }
  process.exit(0);
}

// Run only as a CLI, so tests can import applyAdminClaim without side effects.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
