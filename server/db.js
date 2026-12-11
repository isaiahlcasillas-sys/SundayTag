import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
  // 1: initial schema
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('volunteer', 'admin')),
    active        INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE sessions (
    id           TEXT PRIMARY KEY,           -- sha256 of the cookie token
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL
  );

  CREATE TABLE classrooms (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    min_age     INTEGER,                    -- inclusive, whole years
    max_age     INTEGER,                    -- inclusive, whole years
    sort_order  INTEGER NOT NULL DEFAULT 0,
    active      INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE services (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    start_time TEXT NOT NULL,               -- HH:MM, church local time
    sort_order INTEGER NOT NULL DEFAULT 0,
    active     INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE families (
    id          INTEGER PRIMARY KEY,
    family_name TEXT NOT NULL,
    notes       TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE guardians (
    id           INTEGER PRIMARY KEY,
    family_id    INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
    first_name   TEXT NOT NULL,
    last_name    TEXT NOT NULL DEFAULT '',
    phone        TEXT NOT NULL DEFAULT '',
    phone_digits TEXT NOT NULL DEFAULT '',
    relationship TEXT NOT NULL DEFAULT '',
    sort_order   INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX guardians_family ON guardians(family_id);
  CREATE INDEX guardians_phone ON guardians(phone_digits);

  CREATE TABLE children (
    id              INTEGER PRIMARY KEY,
    family_id       INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
    first_name      TEXT NOT NULL,
    last_name       TEXT NOT NULL DEFAULT '',
    birthdate       TEXT,                   -- YYYY-MM-DD
    classroom_id    INTEGER REFERENCES classrooms(id) ON DELETE SET NULL,
    allergy_status  TEXT NOT NULL DEFAULT 'unknown'
                    CHECK (allergy_status IN ('unknown', 'none', 'has')),
    allergy_details TEXT NOT NULL DEFAULT '',
    notes           TEXT NOT NULL DEFAULT '',
    active          INTEGER NOT NULL DEFAULT 1,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX children_family ON children(family_id);

  CREATE TABLE attendance (
    id            INTEGER PRIMARY KEY,
    child_id      INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
    service_id    INTEGER NOT NULL REFERENCES services(id),
    service_date  TEXT NOT NULL,            -- YYYY-MM-DD in the church's time zone
    classroom_id  INTEGER REFERENCES classrooms(id) ON DELETE SET NULL,
    checked_in_at TEXT NOT NULL,            -- ISO UTC
    checked_in_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    source        TEXT NOT NULL DEFAULT 'desk' CHECK (source IN ('desk', 'manual')),
    note          TEXT NOT NULL DEFAULT '',
    updated_at    TEXT,
    updated_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    UNIQUE (child_id, service_id, service_date)   -- each child counts once per service
  );
  CREATE INDEX attendance_service ON attendance(service_date, service_id);

  CREATE TABLE label_prints (
    id            INTEGER PRIMARY KEY,
    attendance_id INTEGER NOT NULL REFERENCES attendance(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL CHECK (kind IN ('initial', 'reprint')),
    printed_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    printed_by    INTEGER REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE INDEX label_prints_attendance ON label_prints(attendance_id);

  CREATE TABLE import_responses (
    id            INTEGER PRIMARY KEY,
    source_key    TEXT NOT NULL UNIQUE,
    source        TEXT NOT NULL,            -- 'google' or 'csv'
    row_number    INTEGER,
    submitted_at  TEXT NOT NULL DEFAULT '',
    summary       TEXT NOT NULL DEFAULT '',
    raw_json      TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('created', 'merged', 'skipped')),
    family_id     INTEGER REFERENCES families(id) ON DELETE SET NULL,
    processed_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    processed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL
  );

  CREATE TABLE import_batches (
    id         TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    data_json  TEXT NOT NULL
  );

  CREATE TABLE audit_log (
    id        INTEGER PRIMARY KEY,
    at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action    TEXT NOT NULL,
    entity    TEXT NOT NULL,
    entity_id INTEGER,
    details   TEXT NOT NULL DEFAULT '{}'
  );
  `,
  // 2: pickup security codes and checkout
  `
  ALTER TABLE attendance ADD COLUMN security_code TEXT;
  ALTER TABLE attendance ADD COLUMN checked_out_at TEXT;
  ALTER TABLE attendance ADD COLUMN checked_out_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
  ALTER TABLE attendance ADD COLUMN checkout_method TEXT CHECK (checkout_method IN ('code', 'no_tag'));
  ALTER TABLE attendance ADD COLUMN picked_up_by TEXT NOT NULL DEFAULT '';
  CREATE INDEX attendance_code ON attendance(service_date, security_code);
  INSERT OR IGNORE INTO settings (key, value) VALUES ('pickup_tags', '1');
  `,
  // 3: print station queue (phones and tablets send tags to the computer with the label printer)
  `
  CREATE TABLE print_jobs (
    id             INTEGER PRIMARY KEY,
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind           TEXT NOT NULL CHECK (kind IN ('initial', 'reprint', 'test')),
    attendance_ids TEXT NOT NULL DEFAULT '[]',   -- JSON array; tag prints are recorded against these
    items_json     TEXT NOT NULL,                -- label-safe tag data only (no phones, no allergy details)
    summary        TEXT NOT NULL DEFAULT '',
    status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'cancelled', 'expired')),
    sent_at        TEXT,
    station        TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX print_jobs_status ON print_jobs(status, id);
  `,
];

export const DEFAULT_MAPPING = {
  responseIdColumn: 'Timestamp',
  family: { familyName: '', notes: '' },
  guardians: [
    { firstName: 'Parent/Guardian 1 First Name', lastName: 'Parent/Guardian 1 Last Name', fullName: '', phone: 'Parent/Guardian 1 Phone', relationship: '' },
    { firstName: 'Parent/Guardian 2 First Name', lastName: 'Parent/Guardian 2 Last Name', fullName: '', phone: 'Parent/Guardian 2 Phone', relationship: '' },
  ],
  children: [1, 2, 3, 4].map((n) => ({
    firstName: `Child ${n} First Name`,
    lastName: `Child ${n} Last Name`,
    fullName: '',
    birthdate: `Child ${n} Birthdate`,
    classroom: '',
    allergyFlag: '',
    allergies: `Child ${n} Allergies`,
  })),
  noAllergyPhrases: ['none', 'no', 'n/a', 'na', 'nka', 'nkda', 'no known allergies', 'none known', 'nope', 'no allergies'],
};

const DEFAULT_SETTINGS = {
  church_name: 'Lake Travis United Methodist Church',
  timezone: 'America/Chicago',
  registration_form_url: '',
  google_sheet_id: '',
  google_sheet_tab: 'Form Responses 1',
  label_width_in: '3.5',
  label_height_in: '1.125',
  label_rotate: '0', // '1' = print the label turned on end (Dymo LabelWriter on a Mac)
  import_mapping: JSON.stringify(DEFAULT_MAPPING),
};

const DEFAULT_CLASSROOMS = [
  ['Nursery', 'Infants through age 1', 0, 1],
  ['Toddlers', 'Ages 2–3', 2, 3],
  ['Preschool', 'Ages 4–5', 4, 5],
  ['Elementary K–2', 'Kindergarten through 2nd grade', 6, 8],
  ['Elementary 3–5', '3rd through 5th grade', 9, 11],
];

const DEFAULT_SERVICES = [
  ['9:00 Traditional', '09:00'],
  ['11:00 Modern', '11:00'],
];

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let i = version; i < MIGRATIONS.length; i++) {
    tx(db, () => {
      db.exec(MIGRATIONS[i]);
      if (i === 0) seed(db);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

function seed(db) {
  const setStmt = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) setStmt.run(k, v);
  const cls = db.prepare('INSERT INTO classrooms (name, description, min_age, max_age, sort_order) VALUES (?, ?, ?, ?, ?)');
  DEFAULT_CLASSROOMS.forEach(([n, d, a, b], i) => cls.run(n, d, a, b, i));
  const svc = db.prepare('INSERT INTO services (name, start_time, sort_order) VALUES (?, ?, ?)');
  DEFAULT_SERVICES.forEach(([n, t], i) => svc.run(n, t, i));
}

let txDepth = 0;
/** Run fn inside a transaction (nested calls join the outer one). */
export function tx(db, fn) {
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    txDepth--;
  }
}

export function getSettings(db) {
  const out = {};
  for (const row of db.prepare('SELECT key, value FROM settings').all()) out[row.key] = row.value;
  return out;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

export function audit(db, userId, action, entity, entityId, details = {}) {
  db.prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?)')
    .run(userId ?? null, action, entity, entityId ?? null, JSON.stringify(details));
}
