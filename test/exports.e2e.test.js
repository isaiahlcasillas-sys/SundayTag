// CSV exports for spreadsheets, and the rotated print mode for Dymo printers on a Mac.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startApp, client } from './helpers.js';

const { chromium } = createRequire(import.meta.url)('playwright');

let app;
let api;
let fam;

/** Minimal CSV reader for checking our own output (quoted cells, doubled quotes). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; } else cell += ch;
  }
  return rows;
}
const asObjects = (text) => {
  const [header, ...rows] = parseCsv(text.replace(/^﻿/, ''));
  return rows.map((r) => Object.fromEntries(header.map((k, i) => [k, r[i]])));
};

before(async () => {
  app = await startApp();
  api = client(app.base);
  assert.equal((await api.login()).status, 200);
  const boot = (await api.get('/api/bootstrap')).data;
  const room = boot.classrooms.find((r) => r.name === 'Preschool');
  const id = (await api.post('/api/families', {
    familyName: 'Nguyen',
    guardians: [{ firstName: 'Lan', lastName: 'Nguyen', phone: '512-555-0142', relationship: 'Mother' }, { firstName: 'Minh', lastName: 'Nguyen', phone: '512-555-0143' }],
    children: [
      { firstName: 'An', lastName: 'Nguyen', birthdate: '2021-03-04', classroomId: room.id, allergyStatus: 'has', allergyDetails: 'Peanuts' },
      { firstName: '=SUM(A1)', lastName: 'Nguyen', classroomId: room.id, allergyStatus: 'none' },
    ],
  })).data.id;
  fam = (await api.get(`/api/families/${id}`)).data;
  const svc = boot.services[0];
  const ci = (await api.post('/api/checkins', { serviceId: svc.id, childIds: fam.children.map((c) => c.id) })).data;
  assert.equal(ci.results.length, 2);
  // Pick up one child with the matching code.
  const out = await api.post('/api/checkouts', { attendanceIds: [ci.results[0].attendanceId], code: ci.labels[0].securityCode });
  assert.equal(out.status, 200);
});

after(async () => { await app?.stop(); });

test('attendance CSV: one sortable row per child per service, local times, formulas neutralised', async () => {
  const r = await api.download('/api/export/attendance.csv');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="attendance-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.ok(r.text.startsWith('﻿'), 'starts with a byte-order mark so Excel reads UTF-8');
  const rows = asObjects(r.text);
  assert.equal(rows.length, 2);
  const an = rows.find((x) => x['First name'] === 'An');
  assert.match(an.Date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(an.Day.length > 0, true);
  assert.equal(an.Service, '9:00 Traditional');
  assert.equal(an['Service time'], '09:00');
  assert.equal(an.Classroom, 'Preschool');
  assert.equal(an.Family, 'Nguyen');
  assert.match(an.Age, /^\d+$/);
  assert.match(an['Checked in at'], /^\d{2}:\d{2}$/);
  assert.match(an['Picked up at'], /^\d{2}:\d{2}$/);
  assert.equal(an.Pickup, 'Code matched');
  assert.equal(an.Entered, 'Welcome desk');
  const other = rows.find((x) => x['First name'] !== 'An');
  assert.equal(other['First name'], "'=SUM(A1)", 'a name that looks like a formula is stored as text');
  assert.equal(other['Picked up at'], '');
  assert.ok(!/Peanuts|555-0142/.test(r.text), 'attendance export has no phones or allergy details');
  // Filters apply, and the old export link still works.
  assert.equal(asObjects((await api.download('/api/export/attendance.csv?child=an')).text).length, 1);
  assert.equal((await api.download('/api/attendance/export.csv')).status, 200);
});

test('headcount CSV: one row per service with a column per classroom', async () => {
  const rows = asObjects((await api.download('/api/export/headcounts.csv')).text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]['Total children'], '2');
  assert.equal(rows[0].Preschool, '2');
  assert.equal(rows[0].Nursery, '0');
});

test('family CSV: one row per child with guardians, admin only', async () => {
  const r = await api.download('/api/export/families.csv');
  assert.equal(r.status, 200);
  const rows = asObjects(r.text);
  assert.equal(rows.length, 2);
  const an = rows.find((x) => x['Child first name'] === 'An');
  assert.equal(an.Allergies, 'Has allergies');
  assert.equal(an['Allergy details'], 'Peanuts');
  assert.equal(an.Birthdate, '2021-03-04');
  assert.equal(an['Times attended'], '1');
  assert.equal(an['Guardian 1'], 'Lan Nguyen');
  assert.equal(an['Guardian 1 relationship'], 'Mother');
  assert.match(an['Guardian 1 phone'], /555-0142/);
  assert.equal(an['Guardian 2'], 'Minh Nguyen');
  assert.equal(rows.find((x) => x['Child first name'] !== 'An').Allergies, 'No known allergies');

  // Volunteers can export attendance but not the contact list; signed-out requests get nothing.
  assert.equal((await api.post('/api/users', { name: 'Vic Volunteer', email: 'vic@example.org', role: 'volunteer', password: 'volunteer-pass-1' })).status, 200);
  const vol = client(app.base);
  assert.equal((await vol.login('vic@example.org', 'volunteer-pass-1')).status, 200);
  assert.equal((await vol.download('/api/export/attendance.csv')).status, 200);
  assert.equal((await vol.download('/api/export/headcounts.csv')).status, 200);
  const denied = await vol.download('/api/export/families.csv');
  assert.equal(denied.status, 403);
  assert.ok(!/555-0142/.test(denied.text));
  for (const u of ['/api/export/attendance.csv', '/api/export/headcounts.csv', '/api/export/families.csv']) {
    assert.equal((await fetch(app.base + u)).status, 401, u);
  }
});

test('Dymo on a Mac: "turn labels on end" prints portrait pages with the label rotated', async () => {
  assert.equal((await api.put('/api/settings', { labelRotate: true })).status, 200);
  assert.equal((await api.get('/api/settings')).data.labelRotate, true);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.addInitScript(() => { window.print = () => { window.__printed = (window.__printed ?? 0) + 1; }; });
    await page.goto(app.base);
    await page.getByLabel('Email').fill('admin@example.org');
    await page.getByLabel('Password').fill('test-password-123');
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForSelector('.desk-bar, .modal');
    await page.goto(`${app.base}/#/staff/settings`);
    await page.getByRole('button', { name: 'Print test label' }).click();
    assert.equal(await page.evaluate(() => window.__printed), 1);
    assert.match(await page.evaluate(() => document.getElementById('label-page-size').textContent), /size: 1\.125in 3\.5in/);
    // Render the print as the printer would receive it: one portrait page, 81 × 252 points.
    await page.evaluate(() => document.body.classList.add('printing-labels'));
    const pdf = (await page.pdf({ preferCSSPageSize: true, printBackground: true })).toString('latin1');
    assert.equal((pdf.match(/\/Type\s*\/Page[^s]/g) ?? []).length, 1);
    assert.match(pdf, /\/MediaBox\s*\[\s*0 0 81(\.\d+)? 252\s*\]/);
    // The Export buttons on the Families and Attendance pages point at the downloads.
    await page.goto(`${app.base}/#/staff/families`);
    assert.equal(await page.getByRole('link', { name: 'Export CSV' }).getAttribute('href'), '/api/export/families.csv');
    await page.goto(`${app.base}/#/staff/attendance`);
    await page.getByRole('link', { name: 'Export headcounts CSV' }).waitFor();
    assert.match(await page.getByRole('link', { name: 'Export attendance CSV' }).getAttribute('href'), /^\/api\/export\/attendance\.csv\?/);
  } finally {
    await browser.close();
    await api.put('/api/settings', { labelRotate: false });
  }
});
