import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, DEFAULT_MAPPING } from '../server/db.js';
import { interpretAllergy, parseCsv, toRecords, parseResponse, normalizeMapping, suggestMapping, buildPreview, commitBatch } from '../server/importer.js';
import { checkIn } from '../server/attendance.js';
import { parseDate, localDate, phoneDigits } from '../server/util.js';
import { HEADERS, RIVERA } from './fixtures/sample-sheet.js';

const phrases = DEFAULT_MAPPING.noAllergyPhrases;

test('allergy answers distinguish "no known allergies" from "not provided"', () => {
  assert.deepEqual(interpretAllergy('', '', phrases), { allergyStatus: 'unknown', allergyDetails: '' });
  assert.deepEqual(interpretAllergy('', 'None.', phrases), { allergyStatus: 'none', allergyDetails: '' });
  assert.deepEqual(interpretAllergy('', 'N/A', phrases), { allergyStatus: 'none', allergyDetails: '' });
  assert.deepEqual(interpretAllergy('', 'Peanuts', phrases), { allergyStatus: 'has', allergyDetails: 'Peanuts' });
  assert.deepEqual(interpretAllergy('No', '', phrases), { allergyStatus: 'none', allergyDetails: '' });
  assert.equal(interpretAllergy('Yes', '', phrases).allergyStatus, 'has');
});

test('dates, phones and the church-local date', () => {
  assert.equal(parseDate('3/14/2019'), '2019-03-14');
  assert.equal(parseDate('2019-03-14'), '2019-03-14');
  assert.equal(parseDate('2/30/2019'), null);
  assert.equal(phoneDigits('+1 (512) 555-0142'), '5125550142');
  // 1:30 AM UTC on a Sunday is still Saturday evening in Texas.
  assert.equal(localDate('America/Chicago', new Date('2026-12-06T01:30:00Z')), '2026-12-05');
});

test('CSV parsing handles quotes and embedded commas/newlines', () => {
  const rows = parseCsv('a,b\r\n"x, y","line1\nline2"\r\n"say ""hi""",2\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'line1\nline2'], ['say "hi"', '2']]);
});

test('field mapping parses a response and auto-suggests from headers', () => {
  const { records } = toRecords([HEADERS, RIVERA]);
  const db = openDb(':memory:');
  const classrooms = db.prepare('SELECT * FROM classrooms').all();
  const p = parseResponse(records[0].cells, normalizeMapping(DEFAULT_MAPPING), { classrooms, today: '2026-12-06' });
  assert.equal(p.familyName, 'Rivera');
  assert.equal(p.children[1].lastName, 'Rivera', 'blank child last name falls back to family name');
  assert.equal(p.children[1].classroomName, 'Preschool');
  const s = suggestMapping(HEADERS);
  assert.equal(s.responseIdColumn, 'Timestamp');
  assert.equal(s.guardians[0].phone, 'Parent/Guardian 1 Phone');
  assert.equal(s.children[2].birthdate, 'Child 3 Birthdate');
});

test('responses are imported once and children count once per service', () => {
  const db = openDb(':memory:');
  const user = { id: null };
  const opts = { source: 'csv', sourceId: 'sheet:x', mapping: normalizeMapping(DEFAULT_MAPPING), today: '2026-12-06', userId: null };
  const pv = buildPreview(db, [HEADERS, RIVERA], opts);
  assert.equal(pv.proposals.length, 1);
  commitBatch(db, pv.batchId, [{ key: pv.proposals[0].key, action: 'create' }], user, '2026-12-06');
  assert.equal(buildPreview(db, [HEADERS, RIVERA], opts).proposals.length, 0);
  const ids = db.prepare('SELECT id FROM children').all().map((r) => r.id);
  checkIn(db, { childIds: ids, serviceId: 1, date: '2026-12-06', userId: null });
  const again = checkIn(db, { childIds: ids, serviceId: 1, date: '2026-12-06', userId: null });
  assert.ok(again.every((r) => r.alreadyCheckedIn));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM attendance').get().n, 2);
});
