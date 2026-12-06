import { tx, audit } from './db.js';
import { HttpError, phoneDigits, formatPhone, parseDate, ageOn, str, nowIso } from './util.js';

export const ALLERGY_STATUSES = ['unknown', 'none', 'has'];

export function serializeChild(c, today) {
  return {
    id: c.id,
    familyId: c.family_id,
    firstName: c.first_name,
    lastName: c.last_name,
    birthdate: c.birthdate,
    age: c.birthdate && today ? ageOn(c.birthdate, today) : null,
    classroomId: c.classroom_id,
    classroomName: c.classroom_name ?? null,
    allergyStatus: c.allergy_status,
    allergyDetails: c.allergy_details,
    notes: c.notes,
    active: !!c.active,
  };
}

export function serializeGuardian(g) {
  return { id: g.id, firstName: g.first_name, lastName: g.last_name, phone: g.phone, relationship: g.relationship };
}

export function getFamily(db, id, today) {
  const f = db.prepare('SELECT * FROM families WHERE id = ?').get(id);
  if (!f) return null;
  const guardians = db.prepare('SELECT * FROM guardians WHERE family_id = ? ORDER BY sort_order, id').all(id);
  const children = db.prepare(`
    SELECT c.*, r.name AS classroom_name FROM children c
    LEFT JOIN classrooms r ON r.id = c.classroom_id
    WHERE c.family_id = ? ORDER BY c.active DESC, c.sort_order, c.id`).all(id);
  return {
    id: f.id,
    familyName: f.family_name,
    notes: f.notes,
    createdAt: f.created_at,
    updatedAt: f.updated_at,
    guardians: guardians.map(serializeGuardian),
    children: children.map((c) => serializeChild(c, today)),
  };
}

/** Search by child name, guardian name, family name or phone number. */
export function searchFamilies(db, q, { limit = 25 } = {}) {
  const query = str(q, 100);
  if (!query) return [];
  const hasLetters = /[a-z]/i.test(query);
  const digits = query.replace(/\D/g, '');
  let ids;
  if (!hasLetters && digits.length >= 3) {
    ids = db.prepare(`SELECT DISTINCT family_id AS id FROM guardians WHERE phone_digits LIKE ? LIMIT ?`).all(`%${digits}%`, limit);
  } else {
    const tokens = query.toLowerCase().split(/[\s,]+/).filter(Boolean).slice(0, 5);
    if (!tokens.length) return [];
    const conds = [];
    const params = [];
    for (const t of tokens) {
      const like = `${t.replace(/[%_]/g, '')}%`;
      conds.push(`(
        lower(f.family_name) LIKE ?
        OR EXISTS (SELECT 1 FROM children c WHERE c.family_id = f.id AND (lower(c.first_name) LIKE ? OR lower(c.last_name) LIKE ?))
        OR EXISTS (SELECT 1 FROM guardians g WHERE g.family_id = f.id AND (lower(g.first_name) LIKE ? OR lower(g.last_name) LIKE ?))
      )`);
      params.push(like, like, like, like, like);
    }
    ids = db.prepare(`SELECT f.id FROM families f WHERE ${conds.join(' AND ')} ORDER BY f.family_name COLLATE NOCASE LIMIT ?`).all(...params, limit);
  }
  return ids.map((r) => r.id);
}

export function listFamilies(db, { limit = 200, offset = 0 } = {}) {
  return db.prepare('SELECT id FROM families ORDER BY family_name COLLATE NOCASE, id LIMIT ? OFFSET ?').all(limit, offset).map((r) => r.id);
}

function cleanGuardian(g) {
  const firstName = str(g.firstName, 80);
  if (!firstName) throw new HttpError(400, 'Each guardian needs a first name.');
  return { id: g.id ? Number(g.id) : null, firstName, lastName: str(g.lastName, 80), phone: formatPhone(str(g.phone, 40)), relationship: str(g.relationship, 40) };
}

export function cleanAllergy(status, details) {
  const s = ALLERGY_STATUSES.includes(status) ? status : 'unknown';
  const d = s === 'has' ? str(details, 1000) : '';
  if (s === 'has' && !d) throw new HttpError(400, 'Describe the allergy, or choose "No known allergies" / "Information not provided".');
  return { allergyStatus: s, allergyDetails: d };
}

function cleanChild(db, c) {
  const firstName = str(c.firstName, 80);
  if (!firstName) throw new HttpError(400, 'Each child needs a first name.');
  let birthdate = null;
  if (c.birthdate) {
    birthdate = parseDate(c.birthdate);
    if (!birthdate) throw new HttpError(400, `Birthdate for ${firstName} is not a valid date.`);
  }
  let classroomId = c.classroomId ? Number(c.classroomId) : null;
  if (classroomId && !db.prepare('SELECT 1 FROM classrooms WHERE id = ?').get(classroomId)) throw new HttpError(400, 'Unknown classroom.');
  return {
    id: c.id ? Number(c.id) : null,
    firstName,
    lastName: str(c.lastName, 80),
    birthdate,
    classroomId,
    ...cleanAllergy(c.allergyStatus, c.allergyDetails),
    notes: str(c.notes, 1000),
    active: c.active === false ? 0 : 1,
  };
}

/** Create (id = null) or replace a family record from the editor payload. */
export function saveFamily(db, id, payload, userId) {
  const familyName = str(payload.familyName, 120);
  if (!familyName) throw new HttpError(400, 'Family name is required.');
  const guardians = (payload.guardians ?? []).map(cleanGuardian);
  const children = (payload.children ?? []).map((c) => cleanChild(db, c));
  if (!guardians.length) throw new HttpError(400, 'Add at least one parent or guardian.');
  if (!children.length) throw new HttpError(400, 'Add at least one child.');

  return tx(db, () => {
    let familyId = id;
    if (familyId) {
      if (!db.prepare('SELECT 1 FROM families WHERE id = ?').get(familyId)) throw new HttpError(404, 'Family not found.');
      db.prepare('UPDATE families SET family_name = ?, notes = ?, updated_at = ? WHERE id = ?').run(familyName, str(payload.notes, 2000), nowIso(), familyId);
    } else {
      familyId = Number(db.prepare('INSERT INTO families (family_name, notes) VALUES (?, ?)').run(familyName, str(payload.notes, 2000)).lastInsertRowid);
    }

    // Guardians: the payload is the full list.
    const keep = guardians.filter((g) => g.id).map((g) => g.id);
    const existingG = db.prepare('SELECT id FROM guardians WHERE family_id = ?').all(familyId).map((r) => r.id);
    for (const gid of existingG) if (!keep.includes(gid)) db.prepare('DELETE FROM guardians WHERE id = ?').run(gid);
    guardians.forEach((g, i) => upsertGuardian(db, familyId, g, i));

    // Children are never hard-deleted here (attendance history refers to them); mark inactive instead.
    children.forEach((c, i) => upsertChild(db, familyId, c, i));

    audit(db, userId, id ? 'update' : 'create', 'family', familyId, { familyName });
    return familyId;
  });
}

export function upsertGuardian(db, familyId, g, sortOrder = 0) {
  const digits = phoneDigits(g.phone);
  if (g.id) {
    const r = db.prepare('UPDATE guardians SET first_name = ?, last_name = ?, phone = ?, phone_digits = ?, relationship = ?, sort_order = ? WHERE id = ? AND family_id = ?')
      .run(g.firstName, g.lastName, g.phone, digits, g.relationship ?? '', sortOrder, g.id, familyId);
    if (!r.changes) throw new HttpError(400, 'Guardian does not belong to this family.');
    return g.id;
  }
  return Number(db.prepare('INSERT INTO guardians (family_id, first_name, last_name, phone, phone_digits, relationship, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(familyId, g.firstName, g.lastName, g.phone, digits, g.relationship ?? '', sortOrder).lastInsertRowid);
}

export function upsertChild(db, familyId, c, sortOrder = 0) {
  if (c.id) {
    const r = db.prepare(`UPDATE children SET first_name = ?, last_name = ?, birthdate = ?, classroom_id = ?, allergy_status = ?, allergy_details = ?,
      notes = ?, active = ?, sort_order = ?, updated_at = ? WHERE id = ? AND family_id = ?`)
      .run(c.firstName, c.lastName, c.birthdate, c.classroomId, c.allergyStatus, c.allergyDetails, c.notes ?? '', c.active ?? 1, sortOrder, nowIso(), c.id, familyId);
    if (!r.changes) throw new HttpError(400, 'Child does not belong to this family.');
    return c.id;
  }
  return Number(db.prepare(`INSERT INTO children (family_id, first_name, last_name, birthdate, classroom_id, allergy_status, allergy_details, notes, active, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(familyId, c.firstName, c.lastName, c.birthdate, c.classroomId, c.allergyStatus, c.allergyDetails, c.notes ?? '', c.active ?? 1, sortOrder).lastInsertRowid);
}

export function updateChildQuick(db, childId, payload, userId) {
  const child = db.prepare('SELECT * FROM children WHERE id = ?').get(childId);
  if (!child) throw new HttpError(404, 'Child not found.');
  const sets = [];
  const params = [];
  const details = {};
  if ('allergyStatus' in payload) {
    const a = cleanAllergy(payload.allergyStatus, payload.allergyDetails);
    sets.push('allergy_status = ?', 'allergy_details = ?');
    params.push(a.allergyStatus, a.allergyDetails);
    details.allergy = { from: [child.allergy_status, child.allergy_details], to: [a.allergyStatus, a.allergyDetails] };
  }
  if ('classroomId' in payload) {
    const cid = payload.classroomId ? Number(payload.classroomId) : null;
    if (cid && !db.prepare('SELECT 1 FROM classrooms WHERE id = ?').get(cid)) throw new HttpError(400, 'Unknown classroom.');
    sets.push('classroom_id = ?');
    params.push(cid);
    details.classroom = { from: child.classroom_id, to: cid };
  }
  if (!sets.length) throw new HttpError(400, 'Nothing to update.');
  db.prepare(`UPDATE children SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, nowIso(), childId);
  audit(db, userId, 'update', 'child', childId, details);
}

/** Pick a classroom for a child from age ranges. */
export function classroomForAge(classrooms, age) {
  if (age == null) return null;
  return classrooms.find((r) => r.active && r.min_age != null && r.max_age != null && age >= r.min_age && age <= r.max_age) ?? null;
}
