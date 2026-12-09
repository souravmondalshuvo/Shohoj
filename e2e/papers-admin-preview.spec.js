// The legacy Papers tab's moderation preview under #1043.
//
// A pending paper is read with admin power, so the papers Worker needs a
// sign-in from the last 30 minutes. The moderation preview used to drop the
// Worker's answer and do nothing. It now confirms the sign-in first, and if
// the Worker still refuses, it retries once after a forced re-sign-in or says
// why.
//
// Firebase is unreachable here (https is aborted), so firebase.js never loads
// and the identity and papers hooks it would publish are stubbed, the same
// seam e2e/campus-tabs.spec.js uses.

import { expect, test } from '@playwright/test';

// `downloads` answers the Nth download with downloads[N-1] (the last repeats).
async function boot(page, { downloads, ensure = true }) {
  await page.addInitScript(({ downloads, ensure }) => {
    try { localStorage.clear(); sessionStorage.clear(); } catch { /* storage unavailable */ }
    window.Chart = window.Chart || class { destroy() {} };
    window._shohoj_isAuthReady = () => true;
    window._shohoj_currentUid = () => 'u_admin';
    window._shohoj_userProfile = () => ({
      signedIn: true, uid: 'u_admin', email: 'admin@g.bracu.ac.bd', displayName: 'Admin', photoURL: null,
    });
    window._shohoj_isAdmin = () => true;
    window._shohoj_isPaperAdmin = () => true;
    window._shohoj_fetchRecentPapers = async () => [];
    window._shohoj_fetchUnapprovedPapers = async () => [
      { id: 'pending1', courseCode: 'CSE110', type: 'midterm', title: 'Pending midterm', uploaderUid: 'someone' },
    ];
    window._shohoj_fetchPaperReports = async () => [];
    window.__toasts = [];
    window._shohoj_showToast = (msg) => window.__toasts.push(String(msg));
    window.__ensureCalls = [];
    window._shohoj_ensureRecentAdminSignIn = async (opts) => {
      window.__ensureCalls.push(opts?.force === true ? 'force' : 'check');
      return ensure;
    };
    window.__downloads = 0;
    window._shohoj_paperDownload = async () => {
      window.__downloads += 1;
      return downloads[Math.min(window.__downloads, downloads.length) - 1];
    };
    window.__opened = [];
    window.open = (url) => { window.__opened.push(url); return null; };
  }, { downloads, ensure });
  await page.route('https://**/*', (route) => route.abort());
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.switchCalcTab === 'function');
  await page.evaluate(() => window.switchCalcTab('papers'));
  await page.locator('#papersModBtn').click();
  await expect(page.locator('[data-mod-action="preview"][data-id="pending1"]')).toBeVisible();
}

const preview = (page) => page.locator('[data-mod-action="preview"][data-id="pending1"]').click();

test('the moderation preview confirms the sign-in before it asks the Worker', async ({ page }) => {
  await boot(page, { downloads: [{ url: 'blob:pending1' }] });
  await preview(page);
  await expect.poll(() => page.evaluate(() => window.__opened)).toEqual(['blob:pending1']);
  expect(await page.evaluate(() => window.__ensureCalls)).toEqual(['check']);
});

test('a stale sign-in the Worker refuses triggers a forced re-sign-in and one retry', async ({ page }) => {
  await boot(page, {
    downloads: [
      { url: null, code: 'reauth_required', error: 'Sign in again to continue.' },
      { url: 'blob:retry' },
    ],
  });
  await preview(page);
  await expect.poll(() => page.evaluate(() => window.__opened)).toEqual(['blob:retry']);
  expect(await page.evaluate(() => window.__ensureCalls)).toEqual(['check', 'force']);
});

test('a dismissed re-sign-in shows the sign-in-again prompt instead of failing silently', async ({ page }) => {
  await boot(page, { downloads: [{ url: 'blob:never' }], ensure: false });
  await preview(page);
  await expect.poll(() => page.evaluate(() => window.__toasts)).toEqual([
    'Sign in again to continue. Admin actions need a sign-in from the last 30 minutes.',
  ]);
  expect(await page.evaluate(() => window.__downloads)).toBe(0);
});

test('a revoked account or an unavailable check is named, not hidden', async ({ page }) => {
  await boot(page, {
    downloads: [{
      url: null,
      code: 'admin_check_unavailable',
      error: 'Could not confirm your admin session right now. Try again shortly.',
    }],
  });
  await preview(page);
  await expect.poll(() => page.evaluate(() => window.__toasts)).toEqual([
    'Could not confirm your admin session right now. Try again shortly.',
  ]);
  expect(await page.evaluate(() => window.__ensureCalls)).toEqual(['check']);
});
