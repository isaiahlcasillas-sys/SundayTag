// Full volunteer workflow in a real browser:
// import a family with two children from the (mock) Google Sheet, check both in, print two labels,
// reprint one, and confirm the service headcount is still two.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startMockGoogle, startApp, client } from './helpers.js';
import { HEADERS, RIVERA, RIVERA_UPDATE } from './fixtures/sample-sheet.js';

// Loaded with require so a globally installed Playwright (NODE_PATH) also works.
const { chromium, devices } = createRequire(import.meta.url)('playwright');

const OUT = path.resolve(import.meta.dirname, '..', 'test-output');
fs.mkdirSync(OUT, { recursive: true });
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });

let google;
let app;
let browser;
let page;
let api;

const PRINT_STUB = () => {
  window.__prints = [];
  window.print = () => {
    window.__prints.push({
      bodyClass: document.body.className,
      pageRule: document.getElementById('label-page-size')?.textContent ?? '',
      labels: [...document.querySelectorAll('#print-root .label')].map((l) => ({ id: l.dataset.attendanceId, pickup: l.dataset.pickup ?? null, text: l.textContent })),
    });
  };
};

before(async () => {
  google = await startMockGoogle([HEADERS, RIVERA]);
  app = await startApp({ GOOGLE_SERVICE_ACCOUNT_JSON: google.keyJson, SHEETS_API_BASE: google.base });
  api = client(app.base);
  assert.equal((await api.login()).status, 200);
  const s = await api.put('/api/settings', {
    googleSheetId: 'https://docs.google.com/spreadsheets/d/test-sheet-1234567890/edit#gid=0',
    googleSheetTab: 'Form Responses 1',
    registrationFormUrl: 'https://forms.gle/example-registration',
  });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => console.error('pageerror:', e.message));
  await page.addInitScript(PRINT_STUB);
});

after(async () => {
  await browser?.close();
  await app?.stop();
  await google?.close();
});

test('staff must sign in before seeing family or attendance data', async () => {
  const anon = client(app.base);
  for (const url of ['/api/families?q=Rivera', '/api/roster', '/api/attendance', '/api/bootstrap', '/api/import/status', '/api/labels?ids=1']) {
    assert.equal((await anon.get(url)).status, 401, url);
  }
  await page.goto(app.base);
  await page.getByRole('button', { name: 'Sign in' }).waitFor();
  assert.equal(await page.locator('.family').count(), 0);
  await shot(page, '00-sign-in');
  await page.getByLabel('Email').fill('admin@example.org');
  await page.getByLabel('Password').fill('test-password-123');
  await page.getByRole('button', { name: 'Sign in' }).click();
  // The desk asks for the service first.
  await page.getByRole('dialog', { name: 'Which service are you checking in?' }).waitFor();
  // Registration form link is on the check-in screen.
  assert.equal(await page.locator('a.reg-link-small').getAttribute('href'), 'https://forms.gle/example-registration');
  // The desk has no staff navigation; history, imports and family edits live in the staff area.
  assert.equal(await page.locator('nav.nav').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Staff area' }).count(), 1);
});

test('import a family with two children from the Google Sheet', async () => {
  await page.goto(`${app.base}/#/staff/import`);
  await page.getByRole('button', { name: 'Check for new responses' }).click();
  const card = page.locator('.proposal');
  await card.first().waitFor();
  assert.equal(await card.count(), 1);
  assert.match(await card.innerText(), /Maria Rivera/);
  assert.match(await card.innerText(), /\(512\) 555-0142/);
  assert.match(await card.innerText(), /Allergy: Peanuts and tree nuts/);
  assert.match(await card.innerText(), /No known allergies/);
  assert.ok(await card.getByRole('radio', { name: /Create a new family/ }).isChecked());
  await shot(page, '01-import-preview');
  await page.getByRole('button', { name: 'Save decisions' }).click();
  await page.locator('#toast', { hasText: 'Saved: 1 new' }).waitFor();
  assert.equal(google.state.tokenRequests, 1, 'server obtained a Google token with the service account');

  const fam = (await api.get('/api/families?q=Rivera')).data.families;
  assert.equal(fam.length, 1);
  assert.deepEqual(fam[0].children.map((c) => [c.firstName, c.lastName, c.classroomName, c.allergyStatus]), [
    ['Sofia', 'Rivera', 'Elementary K–2', 'has'],
    ['Mateo', 'Rivera', 'Preschool', 'none'],
  ]);
  assert.equal(fam[0].guardians.length, 2);

  // Checking again finds nothing new: the response is tracked as imported.
  await page.getByRole('button', { name: 'Check for new responses' }).click();
  await page.getByText('No new responses to import.').waitFor();
  assert.match(await page.locator('.preview').innerText(), /1 already imported/);
});

test('returning family on one screen: search → tap kids → Check In & Print', async () => {
  await page.goto(`${app.base}/#/checkin`);
  const chooser = page.getByRole('dialog', { name: 'Which service are you checking in?' });
  await chooser.getByRole('button', { name: /9:00 Traditional/ }).click();
  // The active service stays visible at the top of the desk.
  assert.match(await page.locator('button.svc-pill').innerText(), /9:00 Traditional/);

  // Everything from here is what a volunteer does for each returning family.
  const started = Date.now();
  let actions = 0;
  await page.getByRole('searchbox', { name: 'Search families' }).fill('0142'); actions++; // last digits of a phone number
  const card = page.locator('.family-card');
  await card.waitFor();
  assert.match(await card.innerText(), /\(512\) 555-0142/, 'staff view shows phone numbers');
  assert.match(await card.innerText(), /Allergy: Peanuts and tree nuts/, 'staff view shows allergy details');
  assert.equal(await page.locator('.kid.on').count(), 0, 'nobody is pre-selected: the volunteer taps who is here');
  assert.ok(await page.locator('.action-bar').isHidden());

  await card.getByRole('button', { name: /^Sofia Rivera/ }).click(); actions++;
  await card.getByRole('button', { name: /^Mateo Rivera/ }).click(); actions++;
  assert.equal(await page.locator('.kid.on').count(), 2);
  await shot(page, '02-checkin-family');
  await page.getByRole('button', { name: 'Check In & Print (2)' }).click(); actions++;
  await page.locator('.confirm').waitFor();
  const elapsed = Date.now() - started;

  assert.equal(actions, 4, 'type, tap, tap, Check In & Print');
  assert.equal(await page.locator('.modal-backdrop').count(), 0, 'no extra dialog between the button and the printer');
  console.log(`# check-in: ${actions} volunteer actions, ${elapsed} ms of app time from search to print`);

  const prints = await page.evaluate(() => window.__prints);
  assert.equal(prints.length, 1, 'Check In & Print goes straight to the print dialog');
  const kidTags = prints[0].labels.filter((l) => !l.pickup);
  const pickupTags = prints[0].labels.filter((l) => l.pickup);
  assert.equal(kidTags.length, 2, 'two name tags printed');
  assert.equal(pickupTags.length, 1, 'plus one parent pickup tag');
  const code = pickupTags[0].pickup;
  assert.match(code, /^[A-Z0-9]{3}$/);
  for (const l of kidTags) assert.ok(l.text.includes(code), 'each child tag carries the family pickup code');
  assert.match(pickupTags[0].text, /PARENT PICKUP TAG/);
  assert.match(pickupTags[0].text, /Sofia, Mateo/);
  assert.match(prints[0].bodyClass, /printing-labels/);
  assert.match(prints[0].pageRule, /size: 3\.5in 1\.125in/);
  const [sofia, mateo] = kidTags;
  assert.match(sofia.text, /Sofia/);
  assert.match(sofia.text, /Elementary K–2/);
  assert.match(sofia.text, /ALLERGY\s*ALERT/);
  assert.match(mateo.text, /Mateo/);
  assert.match(mateo.text, /Preschool/);
  assert.doesNotMatch(mateo.text, /ALLERGY/);
  for (const l of prints[0].labels) {
    assert.doesNotMatch(l.text, /555|Peanut|nuts/i, 'no phone numbers or allergy details on tags');
  }

  // The confirmation previews exactly what was printed.
  const confirm = page.locator('.confirm');
  assert.match(await confirm.innerText(), /Sofia & Mateo checked in/);
  assert.equal(await confirm.locator('.label').count(), 3, 'two name tags + pickup tag previewed');
  await shot(page, '03-confirmation');

  // Render the actual print output to PDF: one label-sized page per child.
  await page.evaluate(() => document.body.classList.add('printing-labels'));
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true, path: path.join(OUT, 'printed-labels.pdf') });
  await page.evaluate(() => document.body.classList.remove('printing-labels'));
  const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  assert.equal(pages, 3, 'print output: two name tags and one pickup tag, each its own label page');
});

test('reprint one tag right from the confirmation', async () => {
  await page.getByRole('button', { name: 'Reprint Sofia' }).click();
  await page.locator('#toast', { hasText: 'Reprinted Sofia’s tag.' }).waitFor();
  const prints = await page.evaluate(() => window.__prints);
  assert.equal(prints.length, 2);
  assert.equal(prints[1].labels.length, 1);
  assert.match(prints[1].labels[0].text, /Sofia/);

  // Next family clears the desk; searching the same family shows both kids already in (with Reprint on the tile).
  await page.getByRole('button', { name: 'Next family' }).click();
  assert.equal(await page.getByRole('searchbox', { name: 'Search families' }).inputValue(), '');
  await page.getByRole('searchbox', { name: 'Search families' }).fill('Rivera');
  await page.locator('.kid.done').nth(1).waitFor();
  assert.equal(await page.locator('.kid.done').count(), 2);
  assert.equal(await page.locator('.kid.done').getByRole('button', { name: 'Reprint' }).count(), 2);
});

test('service headcount is still two', async () => {
  // A second check-in attempt for the same child and service does not add a row.
  const today = (await api.get('/api/bootstrap')).data;
  const svc = today.services.find((s) => s.name === '9:00 Traditional');
  const fam = (await api.get('/api/families?q=Rivera')).data.families[0];
  const again = await api.post('/api/checkins', { serviceId: svc.id, childIds: fam.children.map((c) => c.id) });
  assert.ok(again.data.results.every((r) => r.alreadyCheckedIn));

  // Into the staff area from the desk.
  await page.getByRole('link', { name: 'Staff area' }).click();
  await page.locator('nav.nav').waitFor();
  for (const name of ['Roster', 'Attendance', 'Families', 'Import', 'Settings']) assert.equal(await page.locator('nav.nav').getByRole('link', { name }).count(), 1, name);
  await page.getByRole('radio', { name: /9:00 Traditional/ }).click();
  await page.locator('[data-testid=headcount] .big-number', { hasText: '2' }).waitFor();
  assert.equal(await page.locator('[data-testid=headcount] .big-number').innerText(), '2');
  assert.equal(await page.locator('.roster-row').count(), 2);
  await shot(page, '04-roster');

  const roster = (await api.get(`/api/roster?serviceId=${svc.id}`)).data;
  const counts = roster.headcounts.find((h) => h.serviceId === svc.id);
  assert.equal(counts.count, 2);
  const prints = Object.fromEntries(roster.rows.map((r) => [r.firstName, r.printCount]));
  assert.deepEqual(prints, { Sofia: 2, Mateo: 1 }, 'three tags printed (2 + 1 reprint) for two check-ins');
  assert.equal(roster.headcounts.find((h) => h.serviceName === '11:00 Modern').count, 0);
});

test('pickup at the welcome desk: the code on the parent tag checks the children out', async () => {
  const prints = await page.evaluate(() => window.__prints);
  const code = prints[0].labels.find((l) => l.pickup).pickup;
  await page.getByRole('link', { name: '← Check-in desk' }).click();
  await page.getByRole('tab', { name: 'Check out' }).click();
  await page.getByRole('searchbox', { name: 'Pickup code or name' }).fill(code.toLowerCase());
  const card = page.locator('.code-match');
  await card.waitFor();
  assert.match(await card.innerText(), new RegExp(`Code ${code} matches`));
  assert.equal(await card.locator('.kid.on').count(), 2, 'both children on the tag are selected');
  await shot(page, '10-checkout-code');
  await page.getByRole('button', { name: 'Check Out (2)' }).click();
  await page.locator('.confirm', { hasText: 'Sofia & Mateo checked out' }).waitFor();
  assert.match(await page.locator('.confirm').innerText(), new RegExp(`Pickup code ${code} matched`));

  const svc = (await api.get('/api/bootstrap')).data.services.find((s) => s.name === '9:00 Traditional');
  const roster = (await api.get(`/api/roster?serviceId=${svc.id}`)).data;
  const hc = roster.headcounts.find((h) => h.serviceId === svc.id);
  assert.equal(hc.count, 2, 'headcount still 2 after pickup');
  assert.equal(hc.stillIn, 0);
  assert.ok(roster.rows.every((r) => r.checkoutMethod === 'code' && r.checkedOutAt));

  // A wrong code is refused by the server.
  const wrong = await api.post('/api/checkouts', { attendanceIds: [roster.rows[0].id], code: code === 'AAA' ? 'CCC' : 'AAA' });
  assert.equal(wrong.status, 400);

  // Searching the code again shows them as picked up, nothing left to select.
  await page.getByRole('button', { name: 'Next family' }).click();
  await page.getByRole('searchbox', { name: 'Pickup code or name' }).fill(code);
  await page.locator('.code-match .kid.done').nth(1).waitFor();
  assert.ok(await page.locator('.action-bar').isHidden());
  await page.getByRole('tab', { name: 'Check in' }).click();
});

test('New family is one tap from the desk, then straight to Check In & Print', async () => {
  // Switch service via the always-visible service bar.
  await page.locator('button.svc-pill').click();
  await page.getByRole('dialog', { name: 'Which service are you checking in?' }).getByRole('button', { name: /11:00 Modern/ }).click();
  assert.match(await page.locator('button.svc-pill').innerText(), /11:00 Modern/);

  await page.getByRole('button', { name: '+ New family' }).click();
  const dlg = page.getByRole('dialog', { name: 'New family' });
  await dlg.getByLabel('Family last name').fill('Okafor');
  await dlg.getByLabel('Parent 1 first name').fill('Grace');
  await dlg.getByLabel('Parent 1 phone').fill('512-555-0300');
  // "+ Another parent/guardian" adds a row; an extra row can be removed again.
  await dlg.getByRole('button', { name: '+ Another parent/guardian' }).click();
  await dlg.getByLabel('Parent 2 first name').fill('Samuel');
  await dlg.getByLabel('Parent 2 phone').fill('512-555-0301');
  await dlg.getByRole('button', { name: '+ Another parent/guardian' }).click();
  assert.equal(await dlg.locator('.guardian-row').count(), 3);
  await dlg.getByRole('button', { name: 'Remove parent 3' }).click();
  assert.equal(await dlg.locator('.guardian-row').count(), 2);
  await dlg.getByLabel('Child first name').fill('Ada');
  await dlg.getByLabel('Birthdate').fill('2021-02-10');
  assert.equal(await dlg.getByLabel('Classroom').inputValue() !== '', true, 'classroom suggested from birthdate');
  await dlg.getByLabel('No known allergies').check();
  await shot(page, '06-new-family');
  await dlg.getByRole('button', { name: 'Save & select kids' }).click();
  await page.getByRole('button', { name: 'Check In & Print (1)' }).click();
  await page.locator('.confirm', { hasText: 'Ada checked in' }).waitFor();
  const okafor = (await api.get('/api/families?q=Okafor')).data.families[0];
  assert.deepEqual(okafor.guardians.map((g) => `${g.firstName} ${g.lastName} ${g.phone}`), ['Grace Okafor (512) 555-0300', 'Samuel Okafor (512) 555-0301']);
  const prints = await page.evaluate(() => window.__prints);
  assert.equal(prints.at(-1).labels.filter((l) => !l.pickup).length, 1);
  assert.equal(prints.at(-1).labels.filter((l) => l.pickup).length, 1);
  assert.match(prints.at(-1).labels[0].text, /Ada/);

  const roster = (await api.get('/api/roster')).data.headcounts;
  assert.equal(roster.find((h) => h.serviceName === '9:00 Traditional').count, 2, '9:00 headcount unchanged');
  assert.equal(roster.find((h) => h.serviceName === '11:00 Modern').count, 1);

  // Grandma-forgot-the-tag case: check out by name, confirming who is picking up.
  await page.getByRole('button', { name: 'Next family' }).click();
  await page.getByRole('tab', { name: 'Check out' }).click();
  await page.getByRole('searchbox', { name: 'Pickup code or name' }).fill('Okafor');
  await page.getByRole('button', { name: /^Ada/ }).click();
  await page.getByRole('button', { name: 'Check Out (1)' }).click();
  const who = page.getByRole('dialog', { name: /who is picking up/ });
  await who.getByRole('button', { name: /Samuel Okafor/ }).waitFor();
  await who.getByRole('button', { name: /Grace Okafor/ }).click();
  await page.locator('.confirm', { hasText: 'Ada checked out' }).waitFor();
  assert.match(await page.locator('.confirm').innerText(), /Released to Grace Okafor — no pickup tag/);
  const modern = (await api.get('/api/roster?serviceId=' + roster.find((h) => h.serviceName === '11:00 Modern').serviceId)).data;
  assert.equal(modern.rows[0].checkoutMethod, 'no_tag');
  assert.equal(modern.rows[0].pickedUpBy, 'Grace Okafor');
  await page.getByRole('tab', { name: 'Check in' }).click();
});

test('returning family: review phone and allergy changes before saving', async () => {
  google.state.values = [HEADERS, RIVERA, RIVERA_UPDATE];
  await page.goto(`${app.base}/#/staff/import`);
  await page.getByRole('button', { name: 'Check for new responses' }).click();
  const card = page.locator('.proposal');
  await card.first().waitFor();
  assert.equal(await card.count(), 1, 'only the new response is offered');
  assert.ok(await card.getByRole('radio', { name: /Update the Rivera family/ }).isChecked());
  const changes = await card.locator('.change-list').innerText();
  assert.match(changes, /Phone for Maria Rivera[\s\S]*\(512\) 555-0142[\s\S]*\(512\) 555-0177/);
  assert.match(changes, /Allergies for Mateo[\s\S]*No known allergies[\s\S]*Allergy: Dairy/);
  assert.match(changes, /Add child Lucia Rivera/);
  assert.equal(await card.locator('.change-list li.review').count(), 2, 'phone and allergy changes flagged for review');
  await card.locator('.change-list').scrollIntoViewIfNeeded();
  await shot(page, '05-import-returning-family');
  await page.getByRole('button', { name: 'Save decisions' }).click();
  await page.locator('#toast', { hasText: '1 updated' }).waitFor();

  const fam = (await api.get('/api/families?q=Rivera')).data.families[0];
  assert.equal(fam.guardians.find((g) => g.firstName === 'Maria').phone, '(512) 555-0177');
  assert.ok(fam.guardians.find((g) => g.firstName === 'Daniel'), 'guardian not on the new response is kept');
  const mateo = fam.children.find((c) => c.firstName === 'Mateo');
  assert.deepEqual([mateo.allergyStatus, mateo.allergyDetails], ['has', 'Dairy']);
  const lucia = fam.children.find((c) => c.firstName === 'Lucia');
  assert.deepEqual([lucia.classroomName, lucia.allergyStatus], ['Nursery', 'unknown'], 'blank allergy answer = information not provided');

  const hist = (await api.get('/api/import/history')).data.history;
  assert.deepEqual(hist.map((h) => h.status).sort(), ['created', 'merged']);
});

test('admins can add and correct past check-ins; volunteers cannot', async () => {
  const boot = (await api.get('/api/bootstrap')).data;
  const [svc9, svc11] = boot.services;
  const fam = (await api.get('/api/families?q=Rivera')).data.families[0];
  const sofia = fam.children.find((c) => c.firstName === 'Sofia');
  const lastWeek = new Date(`${boot.today}T12:00:00Z`);
  lastWeek.setUTCDate(lastWeek.getUTCDate() - 7);
  const lw = lastWeek.toISOString().slice(0, 10);

  const add = await api.post('/api/attendance', { childIds: [sofia.id], date: lw, serviceId: svc11.id, note: 'Paper sign-in sheet' });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const id = add.data.results[0].attendanceId;
  // Fix a mistake: it was actually the 9:00 service.
  assert.equal((await api.patch(`/api/attendance/${id}`, { serviceId: svc9.id, note: 'Moved to 9:00' })).status, 200);
  const found = (await api.get(`/api/attendance?from=${lw}&to=${lw}&child=Sofia`)).data;
  assert.equal(found.total, 1);
  assert.equal(found.rows[0].serviceName, '9:00 Traditional');
  assert.equal((await api.post('/api/attendance', { childIds: [sofia.id], date: '2999-01-01', serviceId: svc9.id })).status, 400, 'no future dates');

  // Today's headcount is unaffected by the past entry.
  assert.equal((await api.get(`/api/roster?serviceId=${svc9.id}`)).data.headcounts.find((h) => h.serviceId === svc9.id).count, 2);

  assert.equal((await api.post('/api/users', { name: 'Val Volunteer', email: 'val@example.org', role: 'volunteer', password: 'volunteer-pass-1' })).status, 200);
  const vol = client(app.base);
  assert.equal((await vol.login('val@example.org', 'volunteer-pass-1')).status, 200);
  assert.equal((await vol.post('/api/attendance', { childIds: [sofia.id], date: lw, serviceId: svc11.id })).status, 403);
  assert.equal((await vol.patch(`/api/attendance/${id}`, { note: 'x' })).status, 403);
  assert.equal((await vol.del(`/api/attendance/${id}`)).status, 403);
  assert.equal((await vol.get('/api/settings')).status, 403);
  assert.equal((await vol.get('/api/families?q=Rivera')).status, 200, 'volunteers can search families');

  await page.goto(`${app.base}/#/staff/attendance?from=${lw}&to=${boot.today}`);
  await page.locator('.table-wrap table tbody tr').first().waitFor();
  assert.equal(await page.locator('.table-wrap table tbody tr').count(), 4, '3 today + 1 past check-in');
  await shot(page, '07-attendance-history');
});

test('responsive check-in screen on tablet and phone', async () => {
  for (const [name, device] of [['08-tablet', devices['iPad (gen 7)']], ['09-phone', devices['iPhone 13']]]) {
    const ctx = await browser.newContext({ ...device });
    const p = await ctx.newPage();
    await p.goto(app.base);
    await p.getByLabel('Email').fill('admin@example.org');
    await p.getByLabel('Password').fill('test-password-123');
    await p.getByRole('button', { name: 'Sign in' }).click();
    await p.getByRole('dialog', { name: 'Which service are you checking in?' }).getByRole('button', { name: /9:00 Traditional/ }).click();
    await p.getByRole('searchbox', { name: 'Search families' }).fill('Lucia');
    await p.locator('.family-card').waitFor();
    await p.getByRole('button', { name: /^Lucia Rivera/ }).click();
    await p.getByRole('button', { name: /Check In & Print \(1\)/ }).waitFor();
    assert.ok(await p.locator('button.svc-pill').isVisible(), `${name}: active service visible`);
    assert.ok(await p.getByRole('button', { name: '+ New family' }).isVisible(), `${name}: New family visible`);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `${name}: no horizontal scrolling (overflow ${overflow}px)`);
    await p.screenshot({ path: path.join(OUT, `${name}.png`) });
    await ctx.close();
  }
});
