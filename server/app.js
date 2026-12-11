import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSettings, setSetting, audit, tx } from './db.js';
import * as auth from './auth.js';
import { getFamily, searchFamilies, listFamilies, saveFamily, updateChildQuick } from './families.js';
import * as att from './attendance.js';
import * as imp from './importer.js';
import * as exp from './exports.js';
import * as pj from './printjobs.js';
import { googleStatus, fetchSheetValues, parseSpreadsheetId } from './google.js';
import { HttpError, localDate, localTime, isValidTimeZone, isIsoDate, str } from './util.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

export function createApp(db, { secureCookies = false, version = '' } = {}) {
  const routes = [];
  const route = (method, pattern, access, handler) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, re, keys, access, handler });
  };

  const settings = () => getSettings(db);
  const tz = () => settings().timezone || 'America/Chicago';
  const today = () => localDate(tz());
  // With pickup tags turned off, children's tags don't show a code either.
  const tagLabel = (l) => (settings().pickup_tags === '0' ? { ...l, securityCode: '' } : l);
  const mapping = () => imp.normalizeMapping(JSON.parse(settings().import_mapping || 'null'));

  const servicesList = (all = false) => db.prepare(`SELECT id, name, start_time, sort_order, active FROM services ${all ? '' : 'WHERE active = 1'} ORDER BY sort_order, start_time`).all()
    .map((s) => ({ id: s.id, name: s.name, startTime: s.start_time, sortOrder: s.sort_order, active: !!s.active }));
  const classroomsList = (all = false) => db.prepare(`SELECT * FROM classrooms ${all ? '' : 'WHERE active = 1'} ORDER BY sort_order, name`).all()
    .map((r) => ({ id: r.id, name: r.name, description: r.description, minAge: r.min_age, maxAge: r.max_age, sortOrder: r.sort_order, active: !!r.active }));

  /** The service volunteers most likely want right now: the latest one that started (or starts within 60 min). */
  function suggestedService(services) {
    const [h, m] = localTime(tz()).split(':').map(Number);
    const now = h * 60 + m;
    let pick = services[0] ?? null;
    for (const s of services) {
      const [sh, sm] = s.startTime.split(':').map(Number);
      if (sh * 60 + sm - 60 <= now) pick = s;
    }
    return pick?.id ?? null;
  }

  // ---------- session ----------
  route('POST', '/api/login', 'public', ({ body, req, res }) => {
    const email = str(body.email, 200).toLowerCase();
    const key = `${req.socket.remoteAddress}|${email}`;
    auth.checkThrottle(key);
    const u = db.prepare('SELECT * FROM users WHERE email = ? AND active = 1').get(email);
    if (!u || !auth.verifyPassword(String(body.password ?? ''), u.password_hash)) {
      auth.recordFailure(key);
      throw new HttpError(401, 'Email or password is incorrect.');
    }
    auth.clearFailures(key);
    const { token, maxAge } = auth.createSession(db, u.id);
    res.setHeader('Set-Cookie', `${auth.COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`);
    audit(db, u.id, 'sign_in', 'user', u.id);
    return { user: { id: u.id, name: u.name, email: u.email, role: u.role } };
  });

  route('POST', '/api/logout', 'public', ({ req, res }) => {
    auth.destroySession(db, auth.parseCookies(req.headers.cookie)[auth.COOKIE]);
    res.setHeader('Set-Cookie', `${auth.COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookies ? '; Secure' : ''}`);
    return { ok: true };
  });

  route('GET', '/api/me', 'public', ({ user }) => {
    const s = settings();
    return {
      user: user ? { id: user.id, name: user.name, email: user.email, role: user.role } : null,
      churchName: s.church_name,
      version,
      needsSetup: !user && db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0,
    };
  });

  // First run: create the first admin from a browser on the computer running SundayTag.
  // Only allowed while there are no accounts, and only from that computer itself (not over Wi-Fi).
  route('POST', '/api/setup', 'public', ({ body, req, res }) => {
    const remote = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
      throw new HttpError(403, 'Finish setup on the computer that runs SundayTag (open http://localhost:3000 there).');
    }
    const email = str(body.email, 200).toLowerCase();
    const name = str(body.name, 100);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
    if (!name) throw new HttpError(400, 'Enter your name.');
    auth.validatePassword(body.password);
    const id = tx(db, () => {
      if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) throw new HttpError(409, 'Setup is already done. Sign in instead.');
      return Number(db.prepare("INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, 'admin')").run(email, name, auth.hashPassword(body.password)).lastInsertRowid);
    });
    audit(db, id, 'setup', 'user', id);
    const { token, maxAge } = auth.createSession(db, id);
    res.setHeader('Set-Cookie', `${auth.COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`);
    return { user: { id, name, email, role: 'admin' } };
  });

  route('POST', '/api/me/password', 'staff', ({ body, user }) => {
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
    if (!auth.verifyPassword(String(body.currentPassword ?? ''), u.password_hash)) throw new HttpError(400, 'Current password is incorrect.');
    auth.validatePassword(body.newPassword);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(body.newPassword), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(user.id, user.sid);
    audit(db, user.id, 'change_password', 'user', user.id);
    return { ok: true };
  });

  // ---------- reference data ----------
  route('GET', '/api/bootstrap', 'staff', () => {
    const s = settings();
    const services = servicesList();
    return {
      today: today(),
      timezone: tz(),
      churchName: s.church_name,
      registrationFormUrl: s.registration_form_url,
      label: { widthIn: Number(s.label_width_in) || 3.5, heightIn: Number(s.label_height_in) || 1.125, rotate: s.label_rotate === '1' },
      pickupTags: s.pickup_tags !== '0',
      printStation: pj.stationStatus(db),
      services,
      allServices: servicesList(true),
      suggestedServiceId: suggestedService(services),
      classrooms: classroomsList(),
      allClassrooms: classroomsList(true),
    };
  });

  // ---------- families ----------
  route('GET', '/api/families', 'staff', ({ query }) => {
    const d = query.date && isIsoDate(query.date) ? query.date : today();
    const ids = query.q ? searchFamilies(db, query.q) : listFamilies(db, { limit: Math.min(Number(query.limit) || 200, 1000), offset: Number(query.offset) || 0 });
    const families = ids.map((id) => getFamily(db, id, d));
    if (query.today) {
      // Checkout mode: every check-in today, any service. Pickup codes are deliberately not included.
      const stmt = db.prepare(`SELECT a.id, a.checked_in_at, a.checked_out_at, a.picked_up_by, s.name AS service_name FROM attendance a
        JOIN services s ON s.id = a.service_id WHERE a.child_id = ? AND a.service_date = ? ORDER BY s.sort_order`);
      for (const f of families) for (const c of f.children) {
        c.today = stmt.all(c.id, today()).map((a) => ({ attendanceId: a.id, serviceName: a.service_name, checkedInAt: a.checked_in_at, checkedOutAt: a.checked_out_at, pickedUpBy: a.picked_up_by }));
      }
    }
    if (query.serviceId) {
      const stmt = db.prepare('SELECT id, checked_in_at FROM attendance WHERE child_id = ? AND service_id = ? AND service_date = ?');
      for (const f of families) for (const c of f.children) {
        const a = stmt.get(c.id, Number(query.serviceId), d);
        c.checkIn = a ? { attendanceId: a.id, checkedInAt: a.checked_in_at } : null;
      }
    }
    return { families, total: db.prepare('SELECT COUNT(*) AS n FROM families').get().n };
  });

  route('GET', '/api/families/:id', 'staff', ({ params }) => {
    const f = getFamily(db, Number(params.id), today());
    if (!f) throw new HttpError(404, 'Family not found.');
    f.attendance = att.searchAttendance(db, { familyId: f.id, limit: 200 }).rows;
    return f;
  });
  route('POST', '/api/families', 'staff', ({ body, user }) => ({ id: saveFamily(db, null, body, user.id) }));
  route('PUT', '/api/families/:id', 'staff', ({ body, params, user }) => ({ id: saveFamily(db, Number(params.id), body, user.id) }));
  route('DELETE', '/api/families/:id', 'admin', ({ params, user }) => {
    const id = Number(params.id);
    if (db.prepare('SELECT 1 FROM attendance a JOIN children c ON c.id = a.child_id WHERE c.family_id = ? LIMIT 1').get(id)) {
      throw new HttpError(409, 'This family has attendance history. Mark the children inactive instead of deleting.');
    }
    tx(db, () => {
      db.prepare('DELETE FROM families WHERE id = ?').run(id);
      audit(db, user.id, 'delete', 'family', id);
    });
    return { ok: true };
  });
  route('PATCH', '/api/children/:id', 'staff', ({ body, params, user }) => {
    updateChildQuick(db, Number(params.id), body, user.id);
    return { ok: true };
  });
  route('GET', '/api/children', 'staff', ({ query }) => {
    const q = str(query.q, 80).toLowerCase();
    if (!q) return { children: [] };
    const tokens = q.split(/\s+/).filter(Boolean).slice(0, 4);
    const where = tokens.map(() => '(lower(c.first_name) LIKE ? OR lower(c.last_name) LIKE ?)').join(' AND ');
    const rows = db.prepare(`SELECT c.id, c.first_name, c.last_name, c.classroom_id, c.family_id, f.family_name, r.name AS classroom_name FROM children c
      JOIN families f ON f.id = c.family_id LEFT JOIN classrooms r ON r.id = c.classroom_id WHERE ${where} ORDER BY c.first_name, c.last_name LIMIT 25`)
      .all(...tokens.flatMap((t) => [`${t}%`, `${t}%`]));
    return { children: rows.map((r) => ({ id: r.id, firstName: r.first_name, lastName: r.last_name, classroomId: r.classroom_id, classroomName: r.classroom_name, familyId: r.family_id, familyName: r.family_name })) };
  });

  // ---------- check-in & attendance ----------
  route('POST', '/api/checkins', 'staff', ({ body, user }) => {
    // Desk check-ins always use the church's local date for today.
    const results = att.checkIn(db, { childIds: body.childIds, serviceId: body.serviceId, date: today(), userId: user.id, source: 'desk' });
    return { date: today(), results, labels: results.map((r) => tagLabel(att.labelFor(db, r.attendanceId))) };
  });

  route('POST', '/api/attendance', 'admin', ({ body, user }) => {
    // Authorized staff: add an older check-in (or one missed on Sunday morning).
    if (!isIsoDate(body.date)) throw new HttpError(400, 'Choose a date.');
    if (body.date > today()) throw new HttpError(400, 'Check-ins cannot be dated in the future.');
    const overrides = body.classroomId ? Object.fromEntries((body.childIds ?? []).map((id) => [id, body.classroomId])) : {};
    const results = att.checkIn(db, { childIds: body.childIds, serviceId: body.serviceId, date: body.date, userId: user.id, source: 'manual', classroomOverrides: overrides, note: body.note });
    return { results };
  });

  route('GET', '/api/attendance', 'staff', ({ query }) => att.searchAttendance(db, query));
  // CSV exports for spreadsheets. Attendance and headcounts: any signed-in staff.
  // The family list holds phone numbers and allergy details, so only admins can download it.
  const sendCsv = (res, name, body) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' });
    res.end(body);
  };
  const stamp = () => today();
  route('GET', '/api/attendance/export.csv', 'staff', ({ query, res }) => sendCsv(res, `attendance-${stamp()}.csv`, exp.attendanceCsv(db, query, tz())));
  route('GET', '/api/export/attendance.csv', 'staff', ({ query, res }) => sendCsv(res, `attendance-${stamp()}.csv`, exp.attendanceCsv(db, query, tz())));
  route('GET', '/api/export/headcounts.csv', 'staff', ({ query, res }) => sendCsv(res, `headcounts-${stamp()}.csv`, exp.headcountCsv(db, query)));
  route('GET', '/api/export/families.csv', 'admin', ({ res, user }) => {
    audit(db, user.id, 'export', 'families', null, {});
    sendCsv(res, `families-${stamp()}.csv`, exp.familiesCsv(db, today()));
  });
  route('GET', '/api/attendance/:id', 'staff', ({ params }) => {
    const a = att.getAttendance(db, params.id);
    if (!a) throw new HttpError(404, 'Check-in not found.');
    return a;
  });
  route('PATCH', '/api/attendance/:id', 'staff', ({ params, body, user }) => { att.updateAttendance(db, params.id, body, user, today()); return { ok: true }; });
  route('DELETE', '/api/attendance/:id', 'staff', ({ params, user }) => { att.deleteAttendance(db, params.id, user, today()); return { ok: true }; });

  route('GET', '/api/roster', 'staff', ({ query }) => {
    const date = query.date && isIsoDate(query.date) ? query.date : today();
    const counts = att.headcounts(db, date);
    const serviceId = Number(query.serviceId) || counts[0]?.serviceId;
    return { date, today: today(), serviceId, headcounts: counts, rows: serviceId ? att.roster(db, date, serviceId) : [] };
  });

  // ---------- pickup ----------
  route('GET', '/api/pickup', 'staff', ({ query }) => ({ rows: att.pickupLookup(db, today(), query.code) }));
  route('POST', '/api/checkouts', 'staff', ({ body, user }) => ({
    results: att.checkOut(db, { attendanceIds: body.attendanceIds, code: body.code, pickedUpBy: body.pickedUpBy, today: today(), user }),
  }));
  route('POST', '/api/checkouts/undo', 'staff', ({ body, user }) => ({ undone: att.undoCheckOut(db, body.attendanceIds, user, today()) }));

  route('GET', '/api/labels', 'staff', ({ query }) => ({
    labels: String(query.ids ?? '').split(',').filter(Boolean).slice(0, 50).map((id) => tagLabel(att.labelFor(db, id))),
  }));
  route('POST', '/api/labels/printed', 'staff', ({ body, user }) => ({
    recorded: att.recordPrints(db, (body.attendanceIds ?? []).slice(0, 50), body.kind, user.id),
  }));

  // ---------- print station ----------
  // Phones and tablets queue tags; the computer with the label printer runs the Print station page.
  const labelDims = () => { const s = settings(); return { widthIn: Number(s.label_width_in) || 3.5, heightIn: Number(s.label_height_in) || 1.125, rotate: s.label_rotate === '1' }; };
  route('GET', '/api/print-station/status', 'staff', () => pj.stationStatus(db));
  // Long poll: with wait, the request is held up to 20 s until a job arrives, so tags print at once
  // even when the station's browser window is in the background (where timers slow down).
  route('POST', '/api/print-station/poll', 'staff', async ({ body, res }) => {
    let job = pj.claimNext(db, body.name);
    if (!job && body.wait) {
      let gone = false;
      res.on('close', () => { gone = true; });
      await pj.waitForJob(body.name, 20_000);
      // Never hand a job to a station that has gone away: it would be marked printed but never print.
      if (gone || res.destroyed) return undefined;
      job = pj.claimNext(db, body.name);
    }
    return { job, label: labelDims() };
  });
  route('GET', '/api/print-jobs', 'staff', ({ query }) => ({ jobs: pj.recentJobs(db, query.limit), station: pj.stationStatus(db) }));
  route('POST', '/api/print-jobs', 'staff', ({ body, user }) => ({
    job: pj.createJob(db, { attendanceIds: body.attendanceIds, pickup: body.pickup, kind: body.kind, userId: user.id, tagLabel, pickupEnabled: settings().pickup_tags !== '0' }),
    station: pj.stationStatus(db),
  }));
  route('POST', '/api/print-jobs/test', 'staff', ({ user }) => ({ job: pj.createTestJob(db, { userId: user.id, today: today() }), station: pj.stationStatus(db) }));
  route('GET', '/api/print-jobs/:id', 'staff', ({ params }) => ({ job: pj.getJob(db, params.id), station: pj.stationStatus(db) }));
  route('POST', '/api/print-jobs/:id/again', 'staff', ({ params, user }) => ({ job: pj.againJob(db, params.id, user.id) }));
  route('POST', '/api/print-jobs/:id/cancel', 'staff', ({ params }) => ({ job: pj.cancelJob(db, params.id) }));

  // ---------- Google Form import ----------
  route('GET', '/api/import/status', 'staff', () => {
    const s = settings();
    return {
      google: googleStatus(),
      sheetId: s.google_sheet_id,
      sheetTab: s.google_sheet_tab,
      registrationFormUrl: s.registration_form_url,
      mapping: mapping(),
      importedCount: db.prepare('SELECT COUNT(*) AS n FROM import_responses').get().n,
    };
  });
  route('POST', '/api/import/preview', 'staff', async ({ body, user }) => {
    const s = settings();
    let values;
    let sourceId;
    let source;
    if (body.csv != null) {
      values = imp.parseCsv(String(body.csv).slice(0, 5_000_000));
      source = 'csv';
      sourceId = `sheet:${s.google_sheet_id || 'csv'}`; // CSV downloads of the same sheet share keys with the API import
    } else {
      values = await fetchSheetValues(s.google_sheet_id, s.google_sheet_tab);
      source = 'google';
      sourceId = `sheet:${s.google_sheet_id}`;
    }
    return imp.buildPreview(db, values, { source, sourceId, mapping: mapping(), today: today(), userId: user.id });
  });
  route('POST', '/api/import/headers', 'admin', async ({ body }) => {
    const s = settings();
    const values = body.csv != null ? imp.parseCsv(String(body.csv).slice(0, 5_000_000)) : await fetchSheetValues(s.google_sheet_id, s.google_sheet_tab);
    const { headers, records } = imp.toRecords(values);
    return { headers, sample: records[0]?.cells ?? null, suggested: imp.suggestMapping(headers) };
  });
  route('POST', '/api/import/diff', 'staff', ({ body }) => imp.diffForFamily(db, body.batchId, body.key, body.familyId, today()));
  route('POST', '/api/import/commit', 'staff', ({ body, user }) => ({ results: imp.commitBatch(db, body.batchId, body.decisions, user, today()) }));
  route('GET', '/api/import/history', 'staff', () => ({ history: imp.importHistory(db) }));
  route('DELETE', '/api/import/history/:id', 'admin', ({ params, user }) => {
    // Lets an admin re-import a response that was skipped by mistake.
    const r = db.prepare('SELECT * FROM import_responses WHERE id = ?').get(Number(params.id));
    if (!r) throw new HttpError(404, 'Not found.');
    db.prepare('DELETE FROM import_responses WHERE id = ?').run(r.id);
    audit(db, user.id, 'forget_import', 'import_response', r.id, { key: r.source_key, status: r.status });
    return { ok: true };
  });
  route('PUT', '/api/import/mapping', 'admin', ({ body, user }) => {
    const m = imp.normalizeMapping(body);
    setSetting(db, 'import_mapping', JSON.stringify(m));
    audit(db, user.id, 'update', 'settings', null, { key: 'import_mapping' });
    return { mapping: m };
  });

  // ---------- settings (admin) ----------
  route('GET', '/api/settings', 'admin', () => {
    const s = settings();
    return {
      churchName: s.church_name, timezone: s.timezone, registrationFormUrl: s.registration_form_url,
      googleSheetId: s.google_sheet_id, googleSheetTab: s.google_sheet_tab,
      labelWidthIn: Number(s.label_width_in), labelHeightIn: Number(s.label_height_in), labelRotate: s.label_rotate === '1',
      pickupTags: s.pickup_tags !== '0',
      google: googleStatus(),
      services: servicesList(true), classrooms: classroomsList(true),
    };
  });
  route('PUT', '/api/settings', 'admin', ({ body, user }) => {
    const updates = {};
    if ('churchName' in body) updates.church_name = str(body.churchName, 120) || 'Lake Travis United Methodist Church';
    if ('timezone' in body) {
      if (!isValidTimeZone(body.timezone)) throw new HttpError(400, 'Unknown time zone.');
      updates.timezone = body.timezone;
    }
    if ('registrationFormUrl' in body) {
      const u = str(body.registrationFormUrl, 500);
      if (u && !/^https:\/\//i.test(u)) throw new HttpError(400, 'Registration form link must start with https://');
      updates.registration_form_url = u;
    }
    if ('googleSheetId' in body) {
      const raw = str(body.googleSheetId, 300);
      const id = parseSpreadsheetId(raw);
      if (raw && !id) throw new HttpError(400, 'That does not look like a Google Sheet link or ID.');
      updates.google_sheet_id = id;
    }
    if ('pickupTags' in body) updates.pickup_tags = body.pickupTags ? '1' : '0';
    if ('labelRotate' in body) updates.label_rotate = body.labelRotate ? '1' : '0';
    if ('googleSheetTab' in body) updates.google_sheet_tab = str(body.googleSheetTab, 100);
    for (const [k, key, min, max] of [['labelWidthIn', 'label_width_in', 1, 8.5], ['labelHeightIn', 'label_height_in', 0.5, 11]]) {
      if (k in body) {
        const n = Number(body[k]);
        if (!(n >= min && n <= max)) throw new HttpError(400, `Label ${k === 'labelWidthIn' ? 'width' : 'height'} must be between ${min} and ${max} inches.`);
        updates[key] = String(Math.round(n * 1000) / 1000);
      }
    }
    tx(db, () => {
      for (const [k, v] of Object.entries(updates)) setSetting(db, k, v);
      audit(db, user.id, 'update', 'settings', null, { keys: Object.keys(updates) });
    });
    return { ok: true };
  });

  route('POST', '/api/services', 'admin', ({ body, user }) => {
    const { name, startTime } = cleanService(body);
    const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM services').get().m;
    const id = Number(db.prepare('INSERT INTO services (name, start_time, sort_order) VALUES (?, ?, ?)').run(name, startTime, max + 1).lastInsertRowid);
    audit(db, user.id, 'create', 'service', id, { name, startTime });
    return { id };
  });
  route('PUT', '/api/services/:id', 'admin', ({ body, params, user }) => {
    const { name, startTime } = cleanService(body);
    const r = db.prepare('UPDATE services SET name = ?, start_time = ?, active = ?, sort_order = ? WHERE id = ?')
      .run(name, startTime, body.active === false ? 0 : 1, Number(body.sortOrder) || 0, Number(params.id));
    if (!r.changes) throw new HttpError(404, 'Service not found.');
    audit(db, user.id, 'update', 'service', Number(params.id), { name, startTime, active: body.active !== false });
    return { ok: true };
  });
  function cleanService(b) {
    const name = str(b.name, 60);
    const startTime = str(b.startTime, 5);
    if (!name) throw new HttpError(400, 'Service name is required.');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) throw new HttpError(400, 'Start time must look like 09:00.');
    return { name, startTime };
  }

  route('POST', '/api/classrooms', 'admin', ({ body, user }) => {
    const c = cleanClassroom(body);
    const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM classrooms').get().m;
    try {
      const id = Number(db.prepare('INSERT INTO classrooms (name, description, min_age, max_age, sort_order) VALUES (?, ?, ?, ?, ?)').run(c.name, c.description, c.minAge, c.maxAge, max + 1).lastInsertRowid);
      audit(db, user.id, 'create', 'classroom', id, c);
      return { id };
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A classroom with that name already exists.');
      throw e;
    }
  });
  route('PUT', '/api/classrooms/:id', 'admin', ({ body, params, user }) => {
    const c = cleanClassroom(body);
    try {
      const r = db.prepare('UPDATE classrooms SET name = ?, description = ?, min_age = ?, max_age = ?, active = ?, sort_order = ? WHERE id = ?')
        .run(c.name, c.description, c.minAge, c.maxAge, body.active === false ? 0 : 1, Number(body.sortOrder) || 0, Number(params.id));
      if (!r.changes) throw new HttpError(404, 'Classroom not found.');
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A classroom with that name already exists.');
      throw e;
    }
    audit(db, user.id, 'update', 'classroom', Number(params.id), c);
    return { ok: true };
  });
  function cleanClassroom(b) {
    const name = str(b.name, 60);
    if (!name) throw new HttpError(400, 'Classroom name is required.');
    const age = (v) => (v === '' || v == null ? null : Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 25 ? Number(v) : NaN);
    const minAge = age(b.minAge);
    const maxAge = age(b.maxAge);
    if (Number.isNaN(minAge) || Number.isNaN(maxAge)) throw new HttpError(400, 'Ages must be whole numbers of years.');
    if (minAge != null && maxAge != null && minAge > maxAge) throw new HttpError(400, 'Youngest age must not be above oldest age.');
    return { name, description: str(b.description, 200), minAge, maxAge };
  }

  // ---------- users (admin) ----------
  route('GET', '/api/users', 'admin', () => ({
    users: db.prepare('SELECT id, email, name, role, active, created_at FROM users ORDER BY name COLLATE NOCASE').all()
      .map((u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, active: !!u.active, createdAt: u.created_at })),
  }));
  route('POST', '/api/users', 'admin', ({ body, user }) => {
    const email = str(body.email, 200).toLowerCase();
    const name = str(body.name, 100);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
    if (!name) throw new HttpError(400, 'Name is required.');
    if (!['volunteer', 'admin'].includes(body.role)) throw new HttpError(400, 'Choose a role.');
    auth.validatePassword(body.password);
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'A user with that email already exists.');
    const id = Number(db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)').run(email, name, auth.hashPassword(body.password), body.role).lastInsertRowid);
    audit(db, user.id, 'create', 'user', id, { email, role: body.role });
    return { id };
  });
  route('PUT', '/api/users/:id', 'admin', ({ body, params, user }) => {
    const id = Number(params.id);
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!target) throw new HttpError(404, 'User not found.');
    const role = body.role ?? target.role;
    const active = body.active === undefined ? target.active : body.active ? 1 : 0;
    if (!['volunteer', 'admin'].includes(role)) throw new HttpError(400, 'Choose a role.');
    if (id === user.id && (role !== 'admin' || !active)) throw new HttpError(400, 'You cannot remove your own admin access.');
    tx(db, () => {
      db.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(str(body.name, 100) || target.name, role, active, id);
      if (body.password) {
        auth.validatePassword(body.password);
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(body.password), id);
      }
      if (!active || body.password) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      audit(db, user.id, 'update', 'user', id, { role, active: !!active, passwordReset: !!body.password });
    });
    return { ok: true };
  });

  // ---------- HTTP plumbing ----------
  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 6_000_000) throw new HttpError(413, 'Request too large.');
      chunks.push(c);
    }
    if (!size) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'Invalid JSON.');
    }
  }

  function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel === '/' || !path.extname(rel)) rel = '/index.html';
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(404).end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found'); return; }
      // no-store: after an update, every device gets the new version on its next page load.
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
      serveStatic(req, res, url.pathname);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    try {
      const match = routes.map((r) => ({ r, m: r.method === req.method && url.pathname.match(r.re) })).find((x) => x.m);
      if (!match) throw new HttpError(404, 'Not found.');
      const { r, m } = match;
      // CSRF defence: state-changing API calls must carry our custom header (not settable cross-site without CORS).
      if (req.method !== 'GET' && req.headers['x-sundaytag'] !== '1') throw new HttpError(403, 'Missing request header.');
      const token = auth.parseCookies(req.headers.cookie)[auth.COOKIE];
      const user = auth.sessionUser(db, token);
      if (r.access !== 'public' && !user) throw new HttpError(401, 'Please sign in.');
      if (r.access === 'admin' && user.role !== 'admin') throw new HttpError(403, 'Only admins can do that.');
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = req.method === 'GET' ? {} : await readBody(req);
      const out = await r.handler({ req, res, params, query: Object.fromEntries(url.searchParams), body, user });
      if (out !== undefined && !res.headersSent) send(200, out);
    } catch (err) {
      if (err instanceof HttpError) send(err.status, { error: err.message, ...(err.extra ?? {}) });
      else {
        console.error(err);
        send(500, { error: 'Something went wrong on the server.' });
      }
    }
  });
}
