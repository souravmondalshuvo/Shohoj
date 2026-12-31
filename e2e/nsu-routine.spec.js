// Routine for a campus with no live feed.
//
// NSU's sections come from the campus database, generated into the same raw
// shape as BRACU's CONNECT feed (feeds/nsu-271.json, scripts/campus_feed.mjs),
// so the tab reads them with the code it already has. What must differ is
// everything about freshness: the data is a snapshot, so the tab says when it
// was true, shows no seat count, and never polls or offers BRACU's own tools.
//
// Every https request is aborted — the feed is same-origin, so this also proves
// the tab needs nothing from the CONNECT CDN — and identity comes from the
// bridge firebase.js installs, as in e2e/campus-tabs.spec.js.
import { expect, test } from '@playwright/test';

async function boot(page, email = 'student@northsouth.edu') {
  const external = [];
  await page.addInitScript((address) => {
    if (!sessionStorage.getItem('__seeded')) {
      try { localStorage.clear(); } catch { /* storage unavailable */ }
      sessionStorage.setItem('__seeded', '1');
    }
    window.Chart = window.Chart || class { destroy() {} };
    window._shohoj_isAuthReady = () => true;
    window._shohoj_currentUid = () => 'u1';
    window._shohoj_userProfile = () => ({
      signedIn: true, uid: 'u1', email: address, displayName: 'Test Student', photoURL: null,
    });
  }, email);
  await page.route('https://**/*', (route) => {
    external.push(route.request().url());
    return route.abort();
  });
  await page.goto('/#calculator/routine', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.switchCalcTab === 'function');
  await expect(page.locator('#tabRoutine')).toHaveClass(/active/);
  return { external };
}

async function addCourse(page, code) {
  await page.locator('#routineCourseInput').fill(code);
  await page.locator(`[data-action="routine:addFromSuggest"][data-code="${code}"]`).click();
}

test('an NSU student gets NSU’s sections, labelled as a snapshot', async ({ page }) => {
  const { external } = await boot(page);

  // Where the data came from, in the badge and — because a hover is not enough
  // for something this easy to mistake for live — in plain sight below it.
  await expect(page.locator('.routine-source-badge')).toHaveText(/As of 31 Dec 2026/);
  const note = page.getByTestId('routine-snapshot-note');
  await expect(note).toContainText('31 Dec 2026');
  await expect(note).toContainText('Seat counts');
  // The sections came out before the calendar: the page says so, in its own
  // words rather than CONNECT's.
  await expect(note).toContainText("class dates aren't known yet");
  const semester = page.locator('.routine-semester-badge');
  await expect(semester).toHaveText('Spring 2027');
  await expect(semester).toHaveAttribute('title', /Shohoj does not have this semester's class dates yet/);

  // BRACU's tools are not offered: nothing to refresh, no CONNECT to paste
  // from, no archive to switch to.
  await expect(page.locator('[data-action="routine:refresh"]')).toHaveCount(0);
  await expect(page.locator('[data-action="routine:toggleConnectImport"]')).toHaveCount(0);
  await expect(page.locator('#routineSemesterPicker')).toHaveCount(0);

  // And the CONNECT CDN was never asked.
  expect(external.filter((url) => url.includes('usis-cdn'))).toEqual([]);
});

test('sections list with times and rooms, and no seat or exam column', async ({ page }) => {
  await boot(page);
  await addCourse(page, 'ACT201');

  const rows = page.locator('.routine-section-row');
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeGreaterThan(1);

  const first = page.locator('.routine-section-row', { hasText: /^\s*Section 1\b/ }).first();
  await expect(first.locator('.routine-section-schedule')).toContainText('1:00 PM');
  await expect(first.locator('.routine-section-room')).toHaveText(/NAC/);
  // No seat count and no exam dates exist for a snapshot, so neither column
  // is drawn at all — not as a column of dashes.
  await expect(page.locator('.routine-section-seats')).toHaveCount(0);
  await expect(page.locator('.routine-section-exam')).toHaveCount(0);
  await expect(first).not.toContainText('0/0');
  await expect(first).not.toContainText('No exam dates');
  await expect(page.locator('.routine-section-head span')).toHaveText(['Sec', 'Faculty', 'Schedule', 'Room']);

  // Nothing to sort by, so the Seats sort is not offered.
  await expect(page.locator('.routine-sort-btn[data-sort="seats"]')).toHaveCount(0);
  await expect(page.locator('.routine-sort-btn[data-sort="time"]')).toHaveCount(1);
});

test('a picked section lands on the grid and survives a reload', async ({ page }) => {
  await boot(page);
  await addCourse(page, 'ACT201');
  await page.locator('.routine-section-row', { hasText: /^\s*Section 1\b/ }).first().click();

  // Section 1 meets Monday and Wednesday.
  const blocks = page.locator('.routine-grid-block');
  await expect(blocks).toHaveCount(2);
  await expect(blocks.first()).toContainText('ACT201');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.switchCalcTab === 'function');
  await expect(page.locator('.routine-grid-block')).toHaveCount(2);
});

test('with no class dates, Add to Calendar says why instead of saving an empty file', async ({ page }) => {
  await boot(page);
  await addCourse(page, 'ACT201');
  await page.locator('.routine-section-row', { hasText: /^\s*Section 1\b/ }).first().click();
  await expect(page.locator('.routine-grid-block')).toHaveCount(2);

  let downloads = 0;
  page.on('download', () => { downloads += 1; });
  await page.locator('[data-action="routine:calendar"]').click();
  await expect(page.locator('.routine-share-note')).toContainText("class dates aren't known");
  expect(downloads).toBe(0);
});

test('two sections in the same slot are flagged as a clash', async ({ page }) => {
  await boot(page);
  await addCourse(page, 'ACT201');
  await page.locator('.routine-section-row', { hasText: /^\s*Section 1\b/ }).first().click();

  // Find another course with a section in ACT201 section 1's slot, from the
  // same file the page loaded.
  const other = await page.evaluate(async () => {
    const feed = await (await fetch('feeds/nsu-271.json')).json();
    const slot = (s) => JSON.stringify(s.sectionSchedule.classSchedules);
    const mine = feed.find((s) => s.courseCode === 'ACT201' && s.sectionName === '1');
    const hit = feed.find((s) => s.courseCode !== 'ACT201' && slot(s) === slot(mine));
    return { code: hit.courseCode, section: hit.sectionName };
  });
  await addCourse(page, other.code);
  await page
    .locator(`.routine-section-row[data-code="${other.code}"]`, { hasText: new RegExp(`^\\s*Section ${other.section}\\b`) })
    .first()
    .click();

  await expect(page.locator('.routine-clash-warn')).toContainText('clash');
});

test('the section list lines up: every row has the head’s four columns', async ({ page }) => {
  await boot(page);
  await addCourse(page, 'ACT201');
  const row = page.locator('.routine-section-row').first();
  await expect(row).toBeVisible();

  // The head and the rows are separate grids; dropping two columns from one
  // and not the other would shift every cell out from under its label.
  const left = (locator) => locator.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  const headLefts = await left(page.locator('.routine-section-head span'));
  const cellLefts = await left(row.locator(
    '.routine-section-name, .routine-section-faculty, .routine-section-schedule, .routine-section-room',
  ));
  expect(headLefts).toHaveLength(4);
  expect(cellLefts).toEqual(headLefts);
});
