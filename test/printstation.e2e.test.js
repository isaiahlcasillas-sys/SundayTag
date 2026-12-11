// Print station: phones and iPads queue tags; the computer with the label printer prints them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { startApp, client } from './helpers.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');

let app;
let api;
let fam;
let svc;

const PRINT_STUB = () => {
  window.__prints = [];
  window.print = () => {
    window.__prints.push({
      pageRule: document.getElementById('label-page-size')?.textContent ?? '',
      labels: [...document.querySelectorAll('#print-root .label')].map((l) => ({ pickup: l.dataset.pickup ?? null, text: l.textContent })),
    });
  };
};

async function signIn(page) {
  await page.getByLabel('Email').fill('admin@example.org');
  await page.getByLabel('Password').fill('test-password-123');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function newFamily(name, kids) {
  const boot = (await api.get('/api/bootstrap')).data;
  const room = boot.classrooms.find((r) => r.name === 'Preschool');
  const id = (await api.post('/api/families', {
    familyName: name,
    guardians: [{ firstName: 'Pat', lastName: name, phone: '512-555-0199' }],
    children: kids.map((k) => ({ firstName: k, lastName: name, classroomId: room.id, allergyStatus: k === kids[0] ? 'has' : 'none', allergyDetails: k === kids[0] ? 'Tree nuts' : '' })),
  })).data.id;
  return (await api.get(`/api/families/${id}`)).data;
}

before(async () => {
  app = await startApp();
  api = client(app.base);
  assert.equal((await api.login()).status, 200);
  svc = (await api.get('/api/bootstrap')).data.services[0];
  fam = await newFamily('Okoro', ['Ada', 'Chidi']);
});

after(async () => { await app?.stop(); });

test('queued tags wait for the station, print once, and count as printed', async () => {
  const ci = (await api.post('/api/checkins', { serviceId: svc.id, childIds: fam.children.map((c) => c.id) })).data;
  const ids = ci.results.map((r) => r.attendanceId);

  let st = (await api.get('/api/print-station/status')).data;
  assert.equal(st.online, false);
  assert.equal(st.recentlyActive, false);
  assert.equal((await api.get('/api/bootstrap')).data.printStation.online, false);

  const q = await api.post('/api/print-jobs', { attendanceIds: ids, pickup: 'with', kind: 'initial' });
  assert.equal(q.status, 200);
  assert.equal(q.data.station.online, false);
  assert.equal(q.data.job.status, 'queued');
  assert.equal(q.data.job.tagCount, 3);
  assert.equal(q.data.job.summary, 'Ada, Chidi + pickup tag');

  // The station picks it up: two children's tags and the parent pickup tag, label-safe data only.
  const p = (await api.post('/api/print-station/poll', { name: 'Desk laptop' })).data;
  assert.equal(p.job.id, q.data.job.id);
  assert.deepEqual(p.job.items.map((i) => i.pickup ? 'pickup' : i.firstName), ['Ada', 'Chidi', 'pickup']);
  assert.equal(p.job.items[0].allergyAlert, true);
  assert.ok(!/555-0199|Tree nuts/.test(JSON.stringify(p.job.items)), 'no phones or allergy details in print jobs');
  assert.deepEqual(Object.keys(p.label).sort(), ['heightIn', 'rotate', 'widthIn']);
  // Handed over once only.
  assert.equal((await api.post('/api/print-station/poll', { name: 'Desk laptop' })).data.job, null);
  assert.equal((await api.get(`/api/print-jobs/${q.data.job.id}`)).data.job.status, 'sent');

  st = (await api.get('/api/print-station/status')).data;
  assert.equal(st.online, true);
  assert.deepEqual(st.stations, ['Desk laptop']);

  // The print is recorded against each check-in; headcount unaffected.
  const roster = (await api.get(`/api/roster?serviceId=${svc.id}`)).data;
  assert.deepEqual(roster.rows.map((r) => r.printCount), [1, 1]);
  assert.equal(roster.headcounts.find((h) => h.serviceId === svc.id).count, 2);

  // Reprint options: one child's tag, the pickup tag only.
  const one = (await api.post('/api/print-jobs', { attendanceIds: [ids[1]], pickup: 'none', kind: 'reprint' })).data.job;
  assert.equal(one.summary, 'Chidi');
  const pick = (await api.post('/api/print-jobs', { attendanceIds: ids, pickup: 'only', kind: 'reprint' })).data.job;
  assert.equal(pick.summary, 'pickup tag');
  assert.equal((await api.post('/api/print-station/poll', { name: 'Desk laptop' })).data.job.id, one.id);
  assert.equal((await api.post('/api/print-station/poll', { name: 'Desk laptop' })).data.job.id, pick.id);
  assert.deepEqual((await api.get(`/api/roster?serviceId=${svc.id}`)).data.rows.map((r) => r.printCount), [1, 2]);

  // Bad requests and signed-out devices.
  assert.equal((await api.post('/api/print-jobs', { attendanceIds: [], pickup: 'with' })).status, 400);
  assert.equal((await api.post('/api/print-jobs', { attendanceIds: ids, pickup: 'sideways' })).status, 400);
  const anon = client(app.base);
  assert.equal((await anon.post('/api/print-station/poll', {})).status, 401);
  assert.equal((await anon.post('/api/print-jobs', { attendanceIds: ids })).status, 401);
  assert.equal((await anon.get('/api/print-jobs')).status, 401);
});

test('a waiting station gets a new job at once; a station that left never claims one', async () => {
  // Long poll: held open, answered as soon as a job is queued.
  const started = Date.now();
  const waiting = api.post('/api/print-station/poll', { name: 'Desk laptop', wait: true });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await api.get('/api/print-station/status')).data.online, true, 'a station in a long poll counts as connected');
  const job = (await api.post('/api/print-jobs/test', {})).data.job;
  const got = (await waiting).data.job;
  assert.equal(got.id, job.id);
  assert.ok(Date.now() - started < 3000, 'printed without waiting for the next poll');
  assert.equal(got.items[0].firstName, 'Test');

  // A station that closes mid-wait must not claim the next job (it would be lost).
  const cookie = await sessionCookie();
  const ac = new AbortController();
  const gone = fetch(`${app.base}/api/print-station/poll`, {
    method: 'POST', signal: ac.signal,
    headers: { 'x-sundaytag': '1', 'content-type': 'application/json', cookie },
    body: JSON.stringify({ name: 'Closing laptop', wait: true }),
  }).catch(() => null);
  await new Promise((r) => setTimeout(r, 300));
  ac.abort();
  await gone;
  await new Promise((r) => setTimeout(r, 100));
  const later = (await api.post('/api/print-jobs/test', {})).data.job;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await api.get(`/api/print-jobs/${later.id}`)).data.job.status, 'queued');
  assert.equal((await api.post('/api/print-station/poll', { name: 'Desk laptop' })).data.job.id, later.id);
});

test('tags left waiting for hours are dropped instead of printing later', async () => {
  const job = (await api.post('/api/print-jobs/test', {})).data.job;
  const db = new DatabaseSync(path.join(app.dir, 'test.db'));
  db.prepare("UPDATE print_jobs SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(job.id);
  db.close();
  assert.equal((await api.post('/api/print-station/poll', { name: 'Desk laptop' })).data.job, null);
  assert.equal((await api.get(`/api/print-jobs/${job.id}`)).data.job.status, 'expired');
});

test('iPad checks in, the print station prints: no print window on the iPad', async () => {
  const kids = await newFamily('Bello', ['Zara', 'Tobi']);
  const browser = await chromium.launch();
  try {
    // The church computer with the label printer runs the Print station page.
    const stationPage = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    stationPage.setDefaultTimeout(8000);
    stationPage.on('pageerror', (e) => console.error('station pageerror:', e.message));
    await stationPage.addInitScript(PRINT_STUB);
    await stationPage.goto(`${app.base}/#/print-station`);
    await signIn(stationPage);
    await stationPage.getByRole('heading', { name: 'Print station ready' }).waitFor();

    // An iPad at the desk. It defaults to the print station because one is running.
    const ipad = await browser.newContext({ ...devices['iPad (gen 7)'] });
    const tablet = await ipad.newPage();
    tablet.setDefaultTimeout(8000);
    tablet.on('pageerror', (e) => console.error('tablet pageerror:', e.message));
    await tablet.addInitScript(PRINT_STUB);
    await tablet.goto(app.base);
    await signIn(tablet);
    await tablet.getByRole('dialog', { name: 'Which service are you checking in?' }).getByRole('button', { name: new RegExp(svc.name) }).click();
    const printer = tablet.locator('button.print-target');
    assert.match(await printer.textContent(), /At station/);
    assert.equal(await printer.evaluate((el) => el.classList.contains('offline')), false);

    await tablet.getByRole('searchbox', { name: 'Search families' }).fill('Bello');
    const card = tablet.locator('.family-card', { hasText: 'Bello' });
    for (const k of kids.children) await card.getByRole('button', { name: new RegExp(k.firstName) }).click();
    await tablet.getByRole('button', { name: 'Check In & Print (2)' }).click();
    await tablet.getByText('✓ Printed at the print station').waitFor();
    assert.equal(await tablet.evaluate(() => window.__prints.length), 0, 'the iPad never opens a print window');

    await stationPage.waitForFunction(() => window.__prints.length === 1);
    const printed = await stationPage.evaluate(() => window.__prints[0]);
    assert.equal(printed.labels.length, 3);
    assert.match(printed.labels[0].text, /Zara/);
    assert.match(printed.labels[0].text, /ALLERGY\s*ALERT/);
    assert.ok(printed.labels[2].pickup, 'parent pickup tag');
    assert.match(printed.pageRule, /size: 3\.5in 1\.125in/);
    assert.ok(!printed.labels.some((l) => /555-0199|Tree nuts/.test(l.text)));

    // Reprint one tag from the iPad's confirmation.
    await tablet.getByRole('button', { name: 'Reprint Tobi' }).click();
    await stationPage.waitForFunction(() => window.__prints.length === 2);
    const re = await stationPage.evaluate(() => window.__prints[1].labels.map((l) => l.text));
    assert.equal(re.length, 1);
    assert.match(re[0], /Tobi/);

    // The station lists the jobs and can print one again (e.g. after a label jam).
    await stationPage.locator('.station-jobs').getByText('Tobi (reprint)').waitFor();
    await stationPage.locator('.station-jobs tr', { hasText: 'Zara, Tobi + pickup tag' }).getByRole('button', { name: 'Print again' }).click();
    await stationPage.waitForFunction(() => window.__prints.length === 3);
    assert.equal(await stationPage.evaluate(() => window.__prints[2].labels.length), 3);

    // The iPad can switch to printing on itself (e.g. with an AirPrint label printer).
    await printer.click();
    await tablet.getByRole('dialog', { name: 'Where should name tags print?' }).getByRole('button', { name: /On this device/ }).click();
    assert.match(await printer.textContent(), /On this device/);
    await tablet.getByRole('button', { name: 'Reprint Zara' }).click();
    await tablet.waitForFunction(() => window.__prints.length === 1);
    await tablet.screenshot({ path: path.join(import.meta.dirname, '..', 'docs', 'screenshots', '11-ipad-print-station.png') });

    // When the station closes, devices see it as not connected and tags wait in the queue.
    await printer.click();
    await tablet.getByRole('dialog', { name: 'Where should name tags print?' }).getByRole('button', { name: /At the print station/ }).click();
    await stationPage.screenshot({ path: path.join(import.meta.dirname, '..', 'docs', 'screenshots', '12-print-station.png') });
    await stationPage.close();
    await ipad.close();
  } finally {
    await browser.close();
  }
});

async function sessionCookie() {
  const r = await fetch(`${app.base}/api/login`, {
    method: 'POST', headers: { 'x-sundaytag': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.org', password: 'test-password-123' }),
  });
  return r.headers.get('set-cookie').split(';')[0];
}

test('no printer here: a late family at the kids building is checked in with a handwritten code', async () => {
  const late = await newFamily('Haddad', ['Layla', 'Omar']);
  const jobsBefore = (await api.get('/api/print-jobs?limit=100')).data.jobs.length;
  const browser = await chromium.launch();
  try {
    const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
    const phone = await phoneCtx.newPage();
    phone.setDefaultTimeout(8000);
    phone.on('pageerror', (e) => console.error('phone pageerror:', e.message));
    await phone.addInitScript(PRINT_STUB);
    await phone.goto(app.base);
    await signIn(phone);
    await phone.getByRole('dialog', { name: 'Which service are you checking in?' }).getByRole('button', { name: new RegExp(svc.name) }).click();

    // The kids-building phone is set once to "No printer here".
    await phone.locator('button.print-target').click();
    await phone.getByRole('dialog', { name: 'Where should name tags print?' }).getByRole('button', { name: /No printer here/ }).click();
    assert.match(await phone.locator('button.print-target').textContent(), /No printer/);

    await phone.getByRole('searchbox', { name: 'Search families' }).fill('Haddad');
    const card = phone.locator('.family-card', { hasText: 'Haddad' });
    for (const k of late.children) await card.getByRole('button', { name: new RegExp(k.firstName) }).click();
    await phone.getByRole('button', { name: 'Check In, no tags (2)' }).click();

    // The screen shows the pickup code and what to write on each sticker.
    await phone.getByRole('heading', { name: 'Layla & Omar checked in' }).waitFor();
    const code = (await phone.locator('.hand-code-value').textContent()).trim();
    assert.match(code, /^[A-Z0-9]{3}$/);
    assert.equal(await phone.locator('.hand-kid').count(), 2);
    assert.match(await phone.locator('.hand-kid', { hasText: 'Layla' }).textContent(), /ALLERGY ALERT/);
    assert.ok(!/555-0199|Tree nuts/.test(await phone.locator('.confirm').textContent()), 'no phone or allergy details on the screen for the parent');
    await phone.screenshot({ path: path.join(import.meta.dirname, '..', 'docs', 'screenshots', '13-no-printer-checkin.png') });

    // Nothing printed anywhere, and no print job queued.
    assert.equal(await phone.evaluate(() => window.__prints.length), 0);
    assert.equal((await api.get('/api/print-jobs?limit=100')).data.jobs.length, jobsBefore);

    // Counted in the headcount, flagged in the roster, and pickup with the handwritten code works.
    const roster = (await api.get(`/api/roster?serviceId=${svc.id}`)).data;
    const rows = roster.rows.filter((r) => r.lastName === 'Haddad');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.printCount), [0, 0]);
    const found = (await api.get(`/api/pickup?code=${code}`)).data;
    assert.deepEqual(found.rows.map((r) => r.firstName).sort(), ['Layla', 'Omar']);
    const out = await api.post('/api/checkouts', { attendanceIds: rows.map((r) => r.id), code });
    assert.equal(out.status, 200);
    await phoneCtx.close();
  } finally {
    await browser.close();
  }
});
