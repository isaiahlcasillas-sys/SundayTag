// CSV exports for spreadsheets (Excel, Numbers, Google Sheets).
// Every column holds one kind of value so the sheet sorts and filters cleanly:
// dates are YYYY-MM-DD, times are 24-hour HH:MM in the church's time zone, numbers are plain numbers.
import { HttpError, isIsoDate, localTime, ageOn } from './util.js';

const ALLERGY_TEXT = { none: 'No known allergies', has: 'Has allergies', unknown: 'Information not provided' };
const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** One CSV cell. Quotes when needed and stops spreadsheets from treating text as a formula. */
function cell(v) {
  if (v == null) return '';
  if (typeof v === 'number') return String(v);
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Excel opens UTF-8 correctly (accents, en dashes) only with a byte-order mark. */
export function toCsv(header, rows) {
  return `﻿${[header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

const dayOfWeek = (iso) => DAY[new Date(`${iso}T12:00:00Z`).getUTCDay()];
const clock = (tz, iso) => (iso ? localTime(tz, new Date(iso)) : '');

function dateFilters(f, where, params, col) {
  if (f.from) { if (!isIsoDate(f.from)) throw new HttpError(400, 'Invalid start date.'); where.push(`${col} >= ?`); params.push(f.from); }
  if (f.to) { if (!isIsoDate(f.to)) throw new HttpError(400, 'Invalid end date.'); where.push(`${col} <= ?`); params.push(f.to); }
}

/** One row per child per service attended. */
export function attendanceCsv(db, f, tz) {
  const where = [];
  const params = [];
  dateFilters(f, where, params, 'a.service_date');
  if (f.serviceId) { where.push('a.service_id = ?'); params.push(Number(f.serviceId)); }
  if (f.classroomId === 'none') where.push('a.classroom_id IS NULL');
  else if (f.classroomId) { where.push('a.classroom_id = ?'); params.push(Number(f.classroomId)); }
  if (f.child) {
    for (const t of String(f.child).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4)) {
      where.push('(lower(c.first_name) LIKE ? OR lower(c.last_name) LIKE ?)');
      params.push(`${t}%`, `${t}%`);
    }
  }
  const rows = db.prepare(`
    SELECT a.service_date, s.name AS service_name, s.start_time, r.name AS classroom_name,
           c.first_name, c.last_name, c.birthdate, fam.family_name,
           a.checked_in_at, u.name AS checked_in_by, a.checked_out_at, a.checkout_method, a.picked_up_by,
           uo.name AS checked_out_by, a.source, a.note
    FROM attendance a
    JOIN children c ON c.id = a.child_id
    JOIN families fam ON fam.id = c.family_id
    JOIN services s ON s.id = a.service_id
    LEFT JOIN classrooms r ON r.id = a.classroom_id
    LEFT JOIN users u ON u.id = a.checked_in_by
    LEFT JOIN users uo ON uo.id = a.checked_out_by
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY a.service_date, s.start_time, s.sort_order, r.sort_order, c.last_name COLLATE NOCASE, c.first_name COLLATE NOCASE`).all(...params);
  const header = ['Date', 'Day', 'Service', 'Service time', 'Classroom', 'First name', 'Last name', 'Age', 'Family',
    'Checked in at', 'Checked in by', 'Picked up at', 'Pickup', 'Picked up by', 'Checked out by', 'Entered', 'Note'];
  const out = rows.map((r) => [
    r.service_date, dayOfWeek(r.service_date), r.service_name, r.start_time, r.classroom_name ?? 'Unassigned',
    r.first_name, r.last_name, r.birthdate ? ageOn(r.birthdate, r.service_date) : '', r.family_name,
    clock(tz, r.checked_in_at), r.checked_in_by ?? '', clock(tz, r.checked_out_at),
    r.checkout_method === 'code' ? 'Code matched' : r.checkout_method === 'no_tag' ? 'No tag' : '',
    r.picked_up_by ?? '', r.checked_out_by ?? '', r.source === 'manual' ? 'Added later by staff' : 'Welcome desk', r.note,
  ]);
  return toCsv(header, out);
}

/** One row per date and service: total children plus a column for each classroom. */
export function headcountCsv(db, f) {
  const where = [];
  const params = [];
  dateFilters(f, where, params, 'a.service_date');
  if (f.serviceId) { where.push('a.service_id = ?'); params.push(Number(f.serviceId)); }
  const classrooms = db.prepare('SELECT id, name FROM classrooms ORDER BY sort_order, name').all();
  const counts = db.prepare(`
    SELECT a.service_date, a.service_id, s.name AS service_name, s.start_time, a.classroom_id, COUNT(*) AS n
    FROM attendance a JOIN services s ON s.id = a.service_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    GROUP BY a.service_date, a.service_id, a.classroom_id
    ORDER BY a.service_date, s.start_time, s.sort_order`).all(...params);
  const byKey = new Map();
  for (const c of counts) {
    const k = `${c.service_date}|${c.service_id}`;
    if (!byKey.has(k)) byKey.set(k, { date: c.service_date, service: c.service_name, time: c.start_time, total: 0, rooms: new Map() });
    const e = byKey.get(k);
    e.total += c.n;
    e.rooms.set(c.classroom_id ?? 'none', c.n);
  }
  const anyUnassigned = counts.some((c) => c.classroom_id == null);
  const header = ['Date', 'Day', 'Service', 'Service time', 'Total children', ...classrooms.map((r) => r.name), ...(anyUnassigned ? ['Unassigned'] : [])];
  const out = [...byKey.values()].map((e) => [
    e.date, dayOfWeek(e.date), e.service, e.time, e.total,
    ...classrooms.map((r) => e.rooms.get(r.id) ?? 0), ...(anyUnassigned ? [e.rooms.get('none') ?? 0] : []),
  ]);
  return toCsv(header, out);
}

/**
 * One row per child with the family's guardians and contact details.
 * Contains phone numbers and allergy details, so the route is admin-only.
 */
export function familiesCsv(db, today) {
  const kids = db.prepare(`
    SELECT c.*, fam.family_name, r.name AS classroom_name,
           (SELECT COUNT(*) FROM attendance a WHERE a.child_id = c.id) AS visits,
           (SELECT MIN(service_date) FROM attendance a WHERE a.child_id = c.id) AS first_visit,
           (SELECT MAX(service_date) FROM attendance a WHERE a.child_id = c.id) AS last_visit
    FROM children c JOIN families fam ON fam.id = c.family_id
    LEFT JOIN classrooms r ON r.id = c.classroom_id
    ORDER BY fam.family_name COLLATE NOCASE, fam.id, c.sort_order, c.id`).all();
  const guardianStmt = db.prepare('SELECT first_name, last_name, phone, relationship FROM guardians WHERE family_id = ? ORDER BY sort_order, id');
  const cache = new Map();
  const guardiansOf = (id) => {
    if (!cache.has(id)) cache.set(id, guardianStmt.all(id));
    return cache.get(id);
  };
  const header = ['Family', 'Family ID', 'Child first name', 'Child last name', 'Birthdate', 'Age', 'Classroom', 'Allergies', 'Allergy details',
    'Child notes', 'Active', 'Times attended', 'First visit', 'Last visit',
    'Guardian 1', 'Guardian 1 relationship', 'Guardian 1 phone', 'Guardian 2', 'Guardian 2 relationship', 'Guardian 2 phone', 'Other guardians'];
  const out = kids.map((c) => {
    const g = guardiansOf(c.family_id);
    const gcols = (x) => (x ? [`${x.first_name} ${x.last_name}`.trim(), x.relationship, x.phone] : ['', '', '']);
    return [
      c.family_name, c.family_id, c.first_name, c.last_name, c.birthdate ?? '', c.birthdate ? ageOn(c.birthdate, today) : '',
      c.classroom_name ?? '', ALLERGY_TEXT[c.allergy_status] ?? '', c.allergy_details, c.notes, c.active ? 'Yes' : 'No',
      c.visits, c.first_visit ?? '', c.last_visit ?? '',
      ...gcols(g[0]), ...gcols(g[1]),
      g.slice(2).map((x) => `${x.first_name} ${x.last_name}`.trim() + (x.phone ? ` (${x.phone})` : '')).join('; '),
    ];
  });
  return toCsv(header, out);
}
