// Google Form registration import: parse sheet rows with a configurable field mapping,
// find possible matches with existing families, and apply staff-reviewed decisions.
import crypto from 'node:crypto';
import { tx, audit, DEFAULT_MAPPING } from './db.js';
import { getFamily, upsertGuardian, upsertChild, classroomForAge } from './families.js';
import { HttpError, phoneDigits, formatPhone, parseDate, ageOn, str, nowIso } from './util.js';

export const GUARDIAN_FIELDS = ['firstName', 'lastName', 'fullName', 'phone', 'relationship'];
export const CHILD_FIELDS = ['firstName', 'lastName', 'fullName', 'birthdate', 'classroom', 'allergyFlag', 'allergies'];

export function normalizeMapping(m) {
  const src = m && typeof m === 'object' ? m : DEFAULT_MAPPING;
  const pick = (o, fields) => Object.fromEntries(fields.map((f) => [f, str(o?.[f], 300)]));
  return {
    responseIdColumn: str(src.responseIdColumn, 300),
    family: { familyName: str(src.family?.familyName, 300), notes: str(src.family?.notes, 300) },
    guardians: (Array.isArray(src.guardians) ? src.guardians : []).slice(0, 6).map((g) => pick(g, GUARDIAN_FIELDS)),
    children: (Array.isArray(src.children) ? src.children : []).slice(0, 12).map((c) => pick(c, CHILD_FIELDS)),
    noAllergyPhrases: (Array.isArray(src.noAllergyPhrases) ? src.noAllergyPhrases : DEFAULT_MAPPING.noAllergyPhrases)
      .map((p) => str(p, 60).toLowerCase()).filter(Boolean).slice(0, 50),
  };
}

/** Turn a 2-D array (first row headers) into records keyed by header. */
export function toRecords(values) {
  if (!values.length) return { headers: [], records: [] };
  const seen = new Map();
  const headers = values[0].map((h) => {
    let name = String(h ?? '').trim() || 'Untitled column';
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    if (n > 1) name = `${name} (${n})`;
    return name;
  });
  const records = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (!row.some((c) => String(c ?? '').trim())) continue;
    const cells = {};
    headers.forEach((h, j) => { cells[h] = String(row[j] ?? '').trim(); });
    records.push({ rowNumber: i + 1, cells });
  }
  return { headers, records };
}

/** Minimal RFC-4180 CSV parser (handles quotes, commas and newlines in fields). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  const s = String(text ?? '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function splitName(full) {
  const parts = str(full, 160).split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { firstName: parts[0] ?? '', lastName: '' };
  return { firstName: parts.slice(0, -1).join(' '), lastName: parts[parts.length - 1] };
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9/ ]+/g, ' ').replace(/\s+/g, ' ').trim();

export function interpretAllergy(flagValue, detailValue, phrases) {
  const flag = norm(flagValue);
  const detail = str(detailValue, 1000);
  const isNone = (v) => phrases.includes(norm(v));
  if (flag) {
    if (isNone(flag)) return { allergyStatus: 'none', allergyDetails: '' };
    if (['yes', 'y', 'true'].includes(flag)) {
      return detail && !isNone(detail) ? { allergyStatus: 'has', allergyDetails: detail } : { allergyStatus: 'has', allergyDetails: 'Allergy reported (details not given)' };
    }
  }
  if (!detail) return { allergyStatus: 'unknown', allergyDetails: '' };
  if (isNone(detail)) return { allergyStatus: 'none', allergyDetails: '' };
  return { allergyStatus: 'has', allergyDetails: detail };
}

/** Parse one form response into a proposed family using the field mapping. */
export function parseResponse(cells, mapping, { classrooms, today }) {
  const get = (col) => (col ? str(cells[col], 1000) : '');
  const warnings = [];
  const guardians = [];
  for (const g of mapping.guardians) {
    let { firstName, lastName } = g.fullName ? splitName(get(g.fullName)) : { firstName: get(g.firstName), lastName: get(g.lastName) };
    if (g.fullName && (get(g.firstName) || get(g.lastName))) { firstName = get(g.firstName) || firstName; lastName = get(g.lastName) || lastName; }
    const phone = formatPhone(get(g.phone));
    if (!firstName && !lastName && !phone) continue;
    if (!firstName) { firstName = lastName || 'Guardian'; lastName = lastName && firstName === lastName ? '' : lastName; }
    if (phone && phoneDigits(phone).length < 7) warnings.push(`Phone "${phone}" for ${firstName} looks incomplete.`);
    guardians.push({ firstName, lastName, phone, relationship: get(g.relationship) });
  }
  const fallbackLast = get(mapping.family.familyName) || guardians[0]?.lastName || '';
  const children = [];
  for (const c of mapping.children) {
    let { firstName, lastName } = c.fullName ? splitName(get(c.fullName)) : { firstName: get(c.firstName), lastName: get(c.lastName) };
    if (c.fullName && get(c.firstName)) firstName = get(c.firstName);
    if (c.fullName && get(c.lastName)) lastName = get(c.lastName);
    if (!firstName) continue;
    if (!lastName) lastName = fallbackLast;
    const rawBirth = get(c.birthdate);
    const birthdate = parseDate(rawBirth);
    if (rawBirth && !birthdate) warnings.push(`Could not read birthdate "${rawBirth}" for ${firstName}.`);
    let classroom = null;
    let classroomSource = null;
    const rawClass = get(c.classroom);
    if (rawClass) {
      const n = norm(rawClass);
      classroom = classrooms.find((r) => norm(r.name) === n) ?? classrooms.find((r) => n && (norm(r.name).includes(n) || n.includes(norm(r.name))));
      if (classroom) classroomSource = 'form';
      else warnings.push(`Classroom "${rawClass}" for ${firstName} doesn't match a classroom.`);
    }
    if (!classroom && birthdate) {
      classroom = classroomForAge(classrooms, ageOn(birthdate, today));
      if (classroom) classroomSource = 'age';
    }
    if (!classroom) warnings.push(`Choose a classroom for ${firstName}.`);
    children.push({
      firstName,
      lastName,
      birthdate,
      classroomId: classroom?.id ?? null,
      classroomName: classroom?.name ?? null,
      classroomSource,
      ...interpretAllergy(get(c.allergyFlag), get(c.allergies), mapping.noAllergyPhrases),
    });
  }
  const familyName = fallbackLast || children[0]?.lastName || guardians[0]?.firstName || 'Unnamed family';
  if (!guardians.length) warnings.push('No parent or guardian found in this response.');
  if (!children.length) warnings.push('No children found in this response.');
  return { familyName, notes: get(mapping.family.notes), guardians, children, warnings };
}

export function responseKey(sourceId, cells, mapping, rowNumber) {
  const ts = mapping.responseIdColumn ? str(cells[mapping.responseIdColumn], 200) : '';
  const basis = ts ? `ts:${ts}` : `row:${rowNumber}:${crypto.createHash('sha256').update(JSON.stringify(cells)).digest('hex').slice(0, 16)}`;
  return `${sourceId}|${basis}`;
}

const lc = (s) => String(s ?? '').trim().toLowerCase();

/** Score existing families that may be the same household. */
export function findMatches(db, parsed) {
  const scores = new Map();
  const add = (familyId, pts, reason) => {
    const e = scores.get(familyId) ?? { familyId, score: 0, reasons: [] };
    e.score += pts;
    if (!e.reasons.includes(reason)) e.reasons.push(reason);
    scores.set(familyId, e);
  };
  for (const g of parsed.guardians) {
    const d = phoneDigits(g.phone);
    if (d.length >= 7) {
      for (const r of db.prepare('SELECT family_id, first_name, last_name FROM guardians WHERE phone_digits = ?').all(d)) {
        add(r.family_id, 60, `Phone ${g.phone} matches ${r.first_name} ${r.last_name}`.trim());
      }
    }
    if (g.firstName && g.lastName) {
      for (const r of db.prepare('SELECT family_id FROM guardians WHERE lower(first_name) = ? AND lower(last_name) = ?').all(lc(g.firstName), lc(g.lastName))) {
        add(r.family_id, 30, `Guardian ${g.firstName} ${g.lastName} already on file`);
      }
    }
  }
  for (const c of parsed.children) {
    for (const r of db.prepare('SELECT family_id, birthdate FROM children WHERE lower(first_name) = ? AND lower(last_name) = ?').all(lc(c.firstName), lc(c.lastName))) {
      add(r.family_id, c.birthdate && r.birthdate === c.birthdate ? 40 : 25, `Child ${c.firstName} ${c.lastName} already on file`);
    }
  }
  for (const r of db.prepare('SELECT id FROM families WHERE lower(family_name) = ?').all(lc(parsed.familyName))) {
    if (scores.has(r.id)) add(r.id, 5, `Family name ${parsed.familyName}`);
  }
  return [...scores.values()].filter((e) => e.score >= 25).sort((a, b) => b.score - a.score).slice(0, 5);
}

const allergyText = (s, d) => (s === 'has' ? `Allergy: ${d}` : s === 'none' ? 'No known allergies' : 'Information not provided');

/**
 * Compare a proposed family with an existing one. Change ids are deterministic
 * ("<type>:<incoming index>") so the server can recompute them at commit time.
 */
export function diffFamily(family, parsed) {
  const changes = [];
  parsed.guardians.forEach((g, i) => {
    const d = phoneDigits(g.phone);
    const match = family.guardians.find((e) => lc(e.firstName) === lc(g.firstName) && (lc(e.lastName) === lc(g.lastName) || !g.lastName || !e.lastName))
      ?? (d ? family.guardians.find((e) => phoneDigits(e.phone) === d) : null);
    if (!match) {
      changes.push({ id: `add_guardian:${i}`, type: 'add_guardian', review: false, label: `Add guardian ${g.firstName} ${g.lastName}${g.phone ? ` — ${g.phone}` : ''}`, to: g });
    } else if (d && phoneDigits(match.phone) !== d) {
      changes.push({ id: `guardian_phone:${i}`, type: 'guardian_phone', review: true, guardianId: match.id, label: `Phone for ${match.firstName} ${match.lastName}`.trim(), from: match.phone || '(none)', to: g.phone });
    }
  });
  parsed.children.forEach((c, i) => {
    const match = family.children.find((e) => lc(e.firstName) === lc(c.firstName) && (lc(e.lastName) === lc(c.lastName) || (c.birthdate && e.birthdate === c.birthdate)));
    if (!match) {
      changes.push({ id: `add_child:${i}`, type: 'add_child', review: false, label: `Add child ${c.firstName} ${c.lastName}`, to: c });
      return;
    }
    if (c.allergyStatus !== 'unknown' && (c.allergyStatus !== match.allergyStatus || (c.allergyStatus === 'has' && c.allergyDetails !== match.allergyDetails))) {
      changes.push({ id: `child_allergy:${i}`, type: 'child_allergy', review: true, childId: match.id, label: `Allergies for ${match.firstName}`,
        from: allergyText(match.allergyStatus, match.allergyDetails), to: allergyText(c.allergyStatus, c.allergyDetails),
        value: { allergyStatus: c.allergyStatus, allergyDetails: c.allergyDetails } });
    }
    if (c.birthdate && c.birthdate !== match.birthdate) {
      changes.push({ id: `child_birthdate:${i}`, type: 'child_birthdate', review: !!match.birthdate, childId: match.id, label: `Birthdate for ${match.firstName}`, from: match.birthdate || '(none)', to: c.birthdate });
    }
    if (c.classroomId && c.classroomSource === 'form' && c.classroomId !== match.classroomId) {
      changes.push({ id: `child_classroom:${i}`, type: 'child_classroom', review: false, childId: match.id, label: `Classroom for ${match.firstName}`, from: match.classroomName || '(none)', to: c.classroomName, value: c.classroomId });
    }
  });
  return changes;
}

function summarize(parsed) {
  const kids = parsed.children.map((c) => c.firstName).join(', ');
  return `${parsed.familyName} — ${parsed.guardians.length} guardian${parsed.guardians.length === 1 ? '' : 's'}; children: ${kids || 'none'}`;
}

/** Build a preview batch of new (not yet processed) responses. */
export function buildPreview(db, values, { source, sourceId, mapping, today, userId }) {
  const classrooms = db.prepare('SELECT * FROM classrooms WHERE active = 1 ORDER BY sort_order, name').all();
  const { headers, records } = toRecords(values);
  const done = db.prepare('SELECT 1 FROM import_responses WHERE source_key = ?');
  const missingColumns = new Set();
  const check = (col) => { if (col && !headers.includes(col)) missingColumns.add(col); };
  check(mapping.responseIdColumn);
  check(mapping.family.familyName); check(mapping.family.notes);
  mapping.guardians.forEach((g) => GUARDIAN_FIELDS.forEach((f) => check(g[f])));
  mapping.children.forEach((c) => CHILD_FIELDS.forEach((f) => check(c[f])));

  const proposals = [];
  let alreadyImported = 0;
  for (const rec of records) {
    const key = responseKey(sourceId, rec.cells, mapping, rec.rowNumber);
    if (done.get(key)) { alreadyImported++; continue; }
    const parsed = parseResponse(rec.cells, mapping, { classrooms, today });
    const matches = findMatches(db, parsed).map((m) => {
      const fam = getFamily(db, m.familyId, today);
      return { ...m, familyName: fam.familyName, family: fam, changes: diffFamily(fam, parsed) };
    });
    proposals.push({
      key,
      rowNumber: rec.rowNumber,
      submittedAt: mapping.responseIdColumn ? rec.cells[mapping.responseIdColumn] ?? '' : '',
      summary: summarize(parsed),
      raw: rec.cells,
      parsed,
      matches,
      suggestedAction: matches[0]?.score >= 60 ? 'merge' : 'create',
    });
  }
  const id = crypto.randomBytes(12).toString('base64url');
  db.prepare("DELETE FROM import_batches WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 days')").run();
  db.prepare('INSERT INTO import_batches (id, created_by, data_json) VALUES (?, ?, ?)')
    .run(id, userId, JSON.stringify({ source, sourceId, proposals: proposals.map(({ key, rowNumber, submittedAt, summary, raw, parsed }) => ({ key, rowNumber, submittedAt, summary, raw, parsed })) }));
  return { batchId: id, headers, totalRows: records.length, alreadyImported, missingColumns: [...missingColumns], proposals };
}

export function loadBatch(db, batchId) {
  const row = db.prepare('SELECT data_json FROM import_batches WHERE id = ?').get(String(batchId));
  if (!row) throw new HttpError(404, 'This preview has expired. Check for new responses again.');
  return JSON.parse(row.data_json);
}

/**
 * decisions: [{ key, action: 'create'|'merge'|'skip'|'later', familyId?, acceptChanges?: [changeId],
 *               classroomOverrides?: { [childIndex]: classroomId } }]
 */
export function commitBatch(db, batchId, decisions, user, today) {
  const batch = loadBatch(db, batchId);
  const byKey = new Map(batch.proposals.map((p) => [p.key, p]));
  const results = [];
  tx(db, () => {
    for (const d of decisions ?? []) {
      const p = byKey.get(d.key);
      if (!p) throw new HttpError(400, 'A response in this preview was not found.');
      if (d.action === 'later') continue;
      if (db.prepare('SELECT 1 FROM import_responses WHERE source_key = ?').get(p.key)) {
        results.push({ key: p.key, status: 'already-imported' });
        continue;
      }
      const parsed = structuredClone(p.parsed);
      for (const [idx, cid] of Object.entries(d.classroomOverrides ?? {})) {
        if (parsed.children[idx]) parsed.children[idx].classroomId = cid ? Number(cid) : null;
      }
      let familyId = null;
      let status;
      if (d.action === 'skip') {
        status = 'skipped';
      } else if (d.action === 'create') {
        if (!parsed.guardians.length || !parsed.children.length) throw new HttpError(400, `Response from row ${p.rowNumber} needs at least one guardian and one child. Skip it or fix the sheet.`);
        familyId = Number(db.prepare('INSERT INTO families (family_name, notes) VALUES (?, ?)').run(parsed.familyName, parsed.notes ?? '').lastInsertRowid);
        parsed.guardians.forEach((g, i) => upsertGuardian(db, familyId, g, i));
        parsed.children.forEach((c, i) => upsertChild(db, familyId, { ...c, notes: '', active: 1 }, i));
        status = 'created';
      } else if (d.action === 'merge') {
        familyId = Number(d.familyId);
        const fam = getFamily(db, familyId, today);
        if (!fam) throw new HttpError(400, 'The family chosen for an update no longer exists.');
        const accept = new Set(d.acceptChanges ?? []);
        const changes = diffFamily(fam, parsed).filter((c) => accept.has(c.id));
        let gOrder = fam.guardians.length;
        let cOrder = fam.children.length;
        for (const c of changes) {
          if (c.type === 'add_guardian') upsertGuardian(db, familyId, c.to, gOrder++);
          else if (c.type === 'guardian_phone') db.prepare('UPDATE guardians SET phone = ?, phone_digits = ? WHERE id = ? AND family_id = ?').run(c.to, phoneDigits(c.to), c.guardianId, familyId);
          else if (c.type === 'add_child') upsertChild(db, familyId, { ...c.to, notes: '', active: 1 }, cOrder++);
          else if (c.type === 'child_allergy') db.prepare('UPDATE children SET allergy_status = ?, allergy_details = ?, updated_at = ? WHERE id = ? AND family_id = ?').run(c.value.allergyStatus, c.value.allergyDetails, nowIso(), c.childId, familyId);
          else if (c.type === 'child_birthdate') db.prepare('UPDATE children SET birthdate = ?, updated_at = ? WHERE id = ? AND family_id = ?').run(c.to, nowIso(), c.childId, familyId);
          else if (c.type === 'child_classroom') db.prepare('UPDATE children SET classroom_id = ?, updated_at = ? WHERE id = ? AND family_id = ?').run(c.value, nowIso(), c.childId, familyId);
        }
        db.prepare('UPDATE families SET updated_at = ? WHERE id = ?').run(nowIso(), familyId);
        audit(db, user.id, 'import_merge', 'family', familyId, { key: p.key, applied: changes.map((c) => ({ id: c.id, from: c.from, to: c.to })) });
        status = 'merged';
      } else {
        throw new HttpError(400, 'Unknown import action.');
      }
      if (status === 'created') audit(db, user.id, 'import_create', 'family', familyId, { key: p.key });
      db.prepare(`INSERT INTO import_responses (source_key, source, row_number, submitted_at, summary, raw_json, status, family_id, processed_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(p.key, batch.source, p.rowNumber, p.submittedAt ?? '', p.summary, JSON.stringify(p.raw), status, familyId, user.id);
      results.push({ key: p.key, status, familyId });
    }
  });
  return results;
}

export function diffForFamily(db, batchId, key, familyId, today) {
  const batch = loadBatch(db, batchId);
  const p = batch.proposals.find((x) => x.key === key);
  if (!p) throw new HttpError(404, 'Response not found in this preview.');
  const fam = getFamily(db, Number(familyId), today);
  if (!fam) throw new HttpError(404, 'Family not found.');
  return { familyId: fam.id, familyName: fam.familyName, family: fam, changes: diffFamily(fam, p.parsed) };
}

export function importHistory(db, limit = 200) {
  return db.prepare(`SELECT i.id, i.source, i.row_number, i.submitted_at, i.summary, i.status, i.family_id, i.processed_at, u.name AS processed_by
    FROM import_responses i LEFT JOIN users u ON u.id = i.processed_by ORDER BY i.processed_at DESC, i.id DESC LIMIT ?`).all(limit)
    .map((r) => ({ id: r.id, source: r.source, rowNumber: r.row_number, submittedAt: r.submitted_at, summary: r.summary, status: r.status, familyId: r.family_id, processedAt: r.processed_at, processedBy: r.processed_by }));
}

/** Suggest a mapping from sheet headers (used by "Auto-fill from columns"). */
export function suggestMapping(headers) {
  const find = (...res) => headers.find((h) => res.every((re) => (typeof re === 'function' ? re(h) : re.test(h)))) ?? '';
  const guardians = [];
  const children = [];
  for (let n = 1; n <= 4; n++) {
    const gp = new RegExp(`(parent|guardian|adult)\\D*${n}\\b|^${n}\\D*(parent|guardian)`, 'i');
    const g = {
      firstName: find(gp, /first/i), lastName: find(gp, /last/i),
      fullName: find(gp, /name/i, (h) => !/first|last/i.test(h)), phone: find(gp, /phone|cell|mobile/i),
      relationship: find(gp, /relation/i),
    };
    if (Object.values(g).some(Boolean)) guardians.push(g);
    const cp = new RegExp(`(child|kid|student)\\D*${n}\\b`, 'i');
    const c = {
      firstName: find(cp, /first/i), lastName: find(cp, /last/i),
      fullName: find(cp, /name/i, (h) => !/first|last/i.test(h)), birthdate: find(cp, /birth|dob/i),
      classroom: find(cp, /class|grade|age group/i), allergyFlag: find(cp, /allerg/i, /\?|yes|any/i, (h) => !/describe|detail|list|explain/i.test(h)),
      allergies: find(cp, /allerg/i, /describe|detail|list|explain|allergies/i),
    };
    if (c.allergyFlag === c.allergies) c.allergyFlag = '';
    if (Object.values(c).some(Boolean)) children.push(c);
  }
  return {
    responseIdColumn: headers.find((h) => /^timestamp$/i.test(h)) ?? '',
    family: { familyName: find(/family|household/i, /name/i), notes: find(/note|comment|anything else/i) },
    guardians,
    children,
    noAllergyPhrases: DEFAULT_MAPPING.noAllergyPhrases,
  };
}
