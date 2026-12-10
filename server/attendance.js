import crypto from 'node:crypto';
import { tx, audit } from './db.js';
import { HttpError, isIsoDate, nowIso, str } from './util.js';

function requireService(db, serviceId) {
  const s = db.prepare('SELECT * FROM services WHERE id = ?').get(Number(serviceId));
  if (!s) throw new HttpError(400, 'Choose a service.');
  return s;
}

/**
 * Check in several children for one service on one date. A child already checked in for that
 * service keeps the original record (the UNIQUE constraint guarantees one row per child per service).
 */
export function checkIn(db, { childIds, serviceId, date, userId, source = 'desk', classroomOverrides = {}, note = '' }) {
  requireService(db, serviceId);
  if (!isIsoDate(date)) throw new HttpError(400, 'Invalid date.');
  const ids = [...new Set((childIds ?? []).map(Number).filter(Boolean))];
  if (!ids.length) throw new HttpError(400, 'Select at least one child.');
  return tx(db, () => {
    const results = [];
    for (const childId of ids) {
      const child = db.prepare('SELECT id, family_id, classroom_id, active FROM children WHERE id = ?').get(childId);
      if (!child) throw new HttpError(400, 'Unknown child.');
      const classroomId = classroomOverrides[childId] ? Number(classroomOverrides[childId]) : child.classroom_id;
      const code = familyCode(db, child.family_id, date);
      const ins = db.prepare(`INSERT INTO attendance (child_id, service_id, service_date, classroom_id, checked_in_at, checked_in_by, source, note, security_code)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (child_id, service_id, service_date) DO NOTHING`)
        .run(childId, serviceId, date, classroomId, nowIso(), userId, source, str(note, 500), code);
      const row = db.prepare('SELECT id FROM attendance WHERE child_id = ? AND service_id = ? AND service_date = ?').get(childId, serviceId, date);
      results.push({ attendanceId: row.id, childId, alreadyCheckedIn: ins.changes === 0 });
      if (ins.changes) audit(db, userId, source === 'manual' ? 'manual_add' : 'check_in', 'attendance', row.id, { childId, serviceId, date });
    }
    return results;
  });
}

// No look-alike characters (0/O, 1/I/L, 2/Z, 5/S, 8/B) so codes are easy to read off a tag.
const CODE_ALPHABET = 'ACDEFGHJKMNPQRTUVWXY34679';

/**
 * One pickup code per family per day: every child's tag and the parent's pickup tag share it,
 * even across services. Codes are unique among all families that day.
 */
export function familyCode(db, familyId, date) {
  const existing = db.prepare(`SELECT a.security_code FROM attendance a JOIN children c ON c.id = a.child_id
    WHERE c.family_id = ? AND a.service_date = ? AND a.security_code IS NOT NULL LIMIT 1`).get(familyId, date);
  if (existing) return existing.security_code;
  const taken = db.prepare('SELECT 1 FROM attendance WHERE service_date = ? AND security_code = ? LIMIT 1');
  for (let i = 0; i < 1000; i++) {
    const code = Array.from(crypto.randomBytes(3), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
    if (!taken.get(date, code)) return code;
  }
  throw new HttpError(500, 'Could not create a pickup code.');
}

export const normalizeCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

const ROW_SQL = `
  SELECT a.id, a.child_id, a.service_id, a.service_date, a.classroom_id, a.checked_in_at, a.source, a.note, a.updated_at,
         a.checked_out_at, a.checkout_method, a.picked_up_by, uo.name AS checked_out_by_name,
         c.first_name, c.last_name, c.family_id, c.allergy_status, c.allergy_details,
         r.name AS classroom_name, s.name AS service_name, s.start_time,
         u.name AS checked_in_by_name,
         (SELECT COUNT(*) FROM label_prints p WHERE p.attendance_id = a.id) AS print_count
  FROM attendance a
  JOIN children c ON c.id = a.child_id
  JOIN services s ON s.id = a.service_id
  LEFT JOIN classrooms r ON r.id = a.classroom_id
  LEFT JOIN users u ON u.id = a.checked_in_by
  LEFT JOIN users uo ON uo.id = a.checked_out_by`;

function serializeRow(r) {
  return {
    id: r.id,
    childId: r.child_id,
    familyId: r.family_id,
    firstName: r.first_name,
    lastName: r.last_name,
    serviceId: r.service_id,
    serviceName: r.service_name,
    date: r.service_date,
    classroomId: r.classroom_id,
    classroomName: r.classroom_name,
    checkedInAt: r.checked_in_at,
    checkedInBy: r.checked_in_by_name,
    source: r.source,
    note: r.note,
    updatedAt: r.updated_at,
    allergyStatus: r.allergy_status,
    allergyDetails: r.allergy_details,
    printCount: r.print_count,
    checkedOutAt: r.checked_out_at,
    checkoutMethod: r.checkout_method,
    pickedUpBy: r.picked_up_by,
    checkedOutBy: r.checked_out_by_name,
  };
}

export function getAttendance(db, id) {
  const r = db.prepare(`${ROW_SQL} WHERE a.id = ?`).get(Number(id));
  return r ? serializeRow(r) : null;
}

/** Live roster for one service: rows plus guardian phones for staff. */
export function roster(db, date, serviceId) {
  const rows = db.prepare(`${ROW_SQL} WHERE a.service_date = ? AND a.service_id = ? ORDER BY r.sort_order, r.name, c.last_name COLLATE NOCASE, c.first_name COLLATE NOCASE`)
    .all(date, Number(serviceId)).map(serializeRow);
  const guardianStmt = db.prepare('SELECT first_name, last_name, phone, relationship FROM guardians WHERE family_id = ? ORDER BY sort_order, id');
  const cache = new Map();
  for (const row of rows) {
    if (!cache.has(row.familyId)) cache.set(row.familyId, guardianStmt.all(row.familyId).map((g) => ({ name: `${g.first_name} ${g.last_name}`.trim(), phone: g.phone, relationship: g.relationship })));
    row.guardians = cache.get(row.familyId);
  }
  return rows;
}

export function headcounts(db, date) {
  const services = db.prepare('SELECT id, name, start_time, active FROM services ORDER BY sort_order, start_time').all();
  const counts = db.prepare('SELECT service_id, COUNT(*) AS n, SUM(checked_out_at IS NULL) AS still_in FROM attendance WHERE service_date = ? GROUP BY service_id').all(date);
  const byClass = db.prepare(`SELECT a.service_id, COALESCE(r.name, 'Unassigned') AS classroom, COUNT(*) AS n
    FROM attendance a LEFT JOIN classrooms r ON r.id = a.classroom_id WHERE a.service_date = ?
    GROUP BY a.service_id, a.classroom_id ORDER BY MIN(COALESCE(r.sort_order, 999))`).all(date);
  return services
    .filter((s) => s.active || counts.some((c) => c.service_id === s.id))
    .map((s) => ({
      serviceId: s.id,
      serviceName: s.name,
      startTime: s.start_time,
      count: counts.find((c) => c.service_id === s.id)?.n ?? 0,           // check-ins (pickup doesn't change it)
      stillIn: counts.find((c) => c.service_id === s.id)?.still_in ?? 0,  // not yet picked up
      byClassroom: byClass.filter((b) => b.service_id === s.id).map((b) => ({ classroom: b.classroom, count: b.n })),
    }));
}

/** Attendance lookup by date range, service, classroom and/or child. */
export function searchAttendance(db, f) {
  const where = [];
  const params = [];
  if (f.from) { if (!isIsoDate(f.from)) throw new HttpError(400, 'Invalid start date.'); where.push('a.service_date >= ?'); params.push(f.from); }
  if (f.to) { if (!isIsoDate(f.to)) throw new HttpError(400, 'Invalid end date.'); where.push('a.service_date <= ?'); params.push(f.to); }
  if (f.serviceId) { where.push('a.service_id = ?'); params.push(Number(f.serviceId)); }
  if (f.classroomId === 'none') where.push('a.classroom_id IS NULL');
  else if (f.classroomId) { where.push('a.classroom_id = ?'); params.push(Number(f.classroomId)); }
  if (f.childId) { where.push('a.child_id = ?'); params.push(Number(f.childId)); }
  if (f.familyId) { where.push('c.family_id = ?'); params.push(Number(f.familyId)); }
  if (f.child) {
    for (const t of String(f.child).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4)) {
      where.push('(lower(c.first_name) LIKE ? OR lower(c.last_name) LIKE ?)');
      params.push(`${t}%`, `${t}%`);
    }
  }
  const limit = Math.min(Number(f.limit) || 1000, 5000);
  const sql = `${ROW_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY a.service_date DESC, s.sort_order, s.start_time, r.sort_order, c.last_name COLLATE NOCASE, c.first_name COLLATE NOCASE LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit + 1).map(serializeRow);
  const truncated = rows.length > limit;
  if (truncated) rows.pop();
  const summaryMap = new Map();
  for (const r of rows) {
    const k = `${r.date}|${r.serviceId}`;
    if (!summaryMap.has(k)) summaryMap.set(k, { date: r.date, serviceId: r.serviceId, serviceName: r.serviceName, count: 0 });
    summaryMap.get(k).count++;
  }
  return { rows, truncated, total: rows.length, uniqueChildren: new Set(rows.map((r) => r.childId)).size, byService: [...summaryMap.values()] };
}

function assertMayModify(user, row, today) {
  if (user.role !== 'admin' && row.service_date !== today) {
    throw new HttpError(403, 'Only admins can change check-ins from earlier dates.');
  }
}

export function updateAttendance(db, id, payload, user, today) {
  const row = db.prepare('SELECT * FROM attendance WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'Check-in not found.');
  assertMayModify(user, row, today);
  const serviceId = payload.serviceId ? Number(payload.serviceId) : row.service_id;
  requireService(db, serviceId);
  const date = payload.date ?? row.service_date;
  if (!isIsoDate(date)) throw new HttpError(400, 'Invalid date.');
  if (date > today) throw new HttpError(400, 'Check-ins cannot be dated in the future.');
  if (user.role !== 'admin' && date !== today) throw new HttpError(403, 'Only admins can move a check-in to another date.');
  const classroomId = 'classroomId' in payload ? (payload.classroomId ? Number(payload.classroomId) : null) : row.classroom_id;
  const note = 'note' in payload ? str(payload.note, 500) : row.note;
  const clash = db.prepare('SELECT id FROM attendance WHERE child_id = ? AND service_id = ? AND service_date = ? AND id <> ?').get(row.child_id, serviceId, date, row.id);
  if (clash) throw new HttpError(409, 'This child is already checked in for that service and date.');
  tx(db, () => {
    db.prepare('UPDATE attendance SET service_id = ?, service_date = ?, classroom_id = ?, note = ?, updated_at = ?, updated_by = ? WHERE id = ?')
      .run(serviceId, date, classroomId, note, nowIso(), user.id, row.id);
    audit(db, user.id, 'correct', 'attendance', row.id, {
      from: { serviceId: row.service_id, date: row.service_date, classroomId: row.classroom_id, note: row.note },
      to: { serviceId, date, classroomId, note },
    });
  });
}

export function deleteAttendance(db, id, user, today) {
  const row = db.prepare('SELECT * FROM attendance WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'Check-in not found.');
  assertMayModify(user, row, today);
  tx(db, () => {
    db.prepare('DELETE FROM attendance WHERE id = ?').run(row.id);
    audit(db, user.id, 'delete', 'attendance', row.id, { childId: row.child_id, serviceId: row.service_id, date: row.service_date });
  });
}

/** Only what goes on the printed tag: no phone numbers, no allergy details. */
export function labelFor(db, id) {
  const r = db.prepare(`SELECT a.id, a.service_date, a.security_code, c.first_name, c.last_name, c.allergy_status, r.name AS classroom_name, s.name AS service_name,
      f.family_name
    FROM attendance a JOIN children c ON c.id = a.child_id JOIN families f ON f.id = c.family_id JOIN services s ON s.id = a.service_id
    LEFT JOIN classrooms r ON r.id = a.classroom_id WHERE a.id = ?`).get(Number(id));
  if (!r) throw new HttpError(404, 'Check-in not found.');
  return {
    attendanceId: r.id,
    firstName: r.first_name,
    lastName: r.last_name,
    classroom: r.classroom_name ?? '',
    serviceName: r.service_name,
    date: r.service_date,
    allergyAlert: r.allergy_status === 'has',
    securityCode: r.security_code ?? '',
    familyName: r.family_name,
  };
}

export function recordPrints(db, ids, kind, userId) {
  if (!['initial', 'reprint'].includes(kind)) throw new HttpError(400, 'Invalid print kind.');
  return tx(db, () => ids.map((id) => {
    if (!db.prepare('SELECT 1 FROM attendance WHERE id = ?').get(Number(id))) throw new HttpError(404, 'Check-in not found.');
    db.prepare('INSERT INTO label_prints (attendance_id, kind, printed_by) VALUES (?, ?, ?)').run(Number(id), kind, userId);
    return Number(id);
  }));
}

// ---------- pickup / checkout ----------

/** Today's children whose tags carry this pickup code (all services). */
export function pickupLookup(db, date, code) {
  const c = normalizeCode(code);
  if (c.length !== 3) return [];
  return db.prepare(`${ROW_SQL} WHERE a.service_date = ? AND a.security_code = ? ORDER BY s.sort_order, c.sort_order, c.id`)
    .all(date, c).map(serializeRow);
}

/**
 * Check children out. With a code, every record must carry that code. Without one (lost tag),
 * the volunteer must say who picked up; the checkout is marked "no_tag".
 */
export function checkOut(db, { attendanceIds, code, pickedUpBy, today, user }) {
  const ids = [...new Set((attendanceIds ?? []).map(Number).filter(Boolean))];
  if (!ids.length) throw new HttpError(400, 'Select at least one child.');
  const c = normalizeCode(code);
  const who = str(pickedUpBy, 120);
  if (!c && !who) throw new HttpError(400, 'Enter the pickup code from the parent’s tag, or say who is picking up.');
  return tx(db, () => ids.map((id) => {
    const row = db.prepare('SELECT * FROM attendance WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Check-in not found.');
    if (row.service_date !== today) throw new HttpError(400, 'Only today’s check-ins can be checked out.');
    if (c && row.security_code !== c) throw new HttpError(400, 'That pickup code doesn’t match this child.');
    if (row.checked_out_at) return { attendanceId: id, alreadyCheckedOut: true };
    db.prepare('UPDATE attendance SET checked_out_at = ?, checked_out_by = ?, checkout_method = ?, picked_up_by = ? WHERE id = ?')
      .run(nowIso(), user.id, c ? 'code' : 'no_tag', who, id);
    audit(db, user.id, 'check_out', 'attendance', id, { method: c ? 'code' : 'no_tag', pickedUpBy: who });
    return { attendanceId: id, alreadyCheckedOut: false };
  }));
}

export function undoCheckOut(db, attendanceIds, user, today) {
  return tx(db, () => (attendanceIds ?? []).map(Number).map((id) => {
    const row = db.prepare('SELECT * FROM attendance WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Check-in not found.');
    if (user.role !== 'admin' && row.service_date !== today) throw new HttpError(403, 'Only admins can change earlier dates.');
    db.prepare('UPDATE attendance SET checked_out_at = NULL, checked_out_by = NULL, checkout_method = NULL, picked_up_by = \'\' WHERE id = ?').run(id);
    audit(db, user.id, 'undo_check_out', 'attendance', id);
    return id;
  }));
}
