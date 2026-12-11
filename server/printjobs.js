// Print station: phones and tablets queue name tags here; one computer with the label printer
// keeps the Print station page open, collects each job and prints it.
import { tx } from './db.js';
import { HttpError, nowIso } from './util.js';
import { labelFor, recordPrints } from './attendance.js';

const ONLINE_MS = 12_000;          // a station polls every ~1.5 s; silent this long = not connected
const RECENT_MS = 6 * 3600_000;    // a station used in the last 6 hours makes "print station" the default
const EXPIRE_MS = 2 * 3600_000;    // tags waiting this long are stale and never print (e.g. next Sunday)
const MAX_IDS = 50;

/** Last poll per station name. In memory: presence only matters while the server is running. */
const stations = new Map();
/** Stations waiting in a long poll right now (name → count), and how to wake them. */
const waiting = new Map();
const wakers = new Set();

/** Wait until a job is queued or ms pass. A station waiting here counts as connected. */
export function waitForJob(name, ms) {
  const key = String(name || 'Print station').slice(0, 60);
  waiting.set(key, (waiting.get(key) ?? 0) + 1);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      wakers.delete(done);
      waiting.set(key, waiting.get(key) - 1);
      if (!waiting.get(key)) waiting.delete(key);
      heartbeat(key);
      resolve();
    };
    const t = setTimeout(done, ms);
    wakers.add(done);
  });
}
function wakeStations() { for (const w of [...wakers]) w(); }

export function heartbeat(name) {
  stations.set(String(name || 'Print station').slice(0, 60), Date.now());
}

export function stationStatus(db) {
  const now = Date.now();
  for (const k of waiting.keys()) stations.set(k, now);
  const last = Math.max(0, ...stations.values());
  const queued = db.prepare("SELECT COUNT(*) AS n FROM print_jobs WHERE status = 'queued'").get().n;
  return {
    online: last > 0 && now - last < ONLINE_MS,
    recentlyActive: last > 0 && now - last < RECENT_MS,
    lastSeenSecondsAgo: last ? Math.round((now - last) / 1000) : null,
    stations: [...stations.entries()].filter(([, t]) => now - t < ONLINE_MS).map(([n]) => n),
    queued,
  };
}

/** One pickup tag per family code, same shape as the browser's pickupTagsFor(). */
function pickupTags(labels) {
  const byCode = new Map();
  for (const l of labels) {
    if (!l.securityCode) continue;
    if (!byCode.has(l.securityCode)) byCode.set(l.securityCode, { pickup: true, securityCode: l.securityCode, familyName: l.familyName, names: [], date: l.date });
    const t = byCode.get(l.securityCode);
    if (!t.names.includes(l.firstName)) t.names.push(l.firstName);
  }
  return [...byCode.values()];
}

function summarize(items) {
  const kids = items.filter((i) => !i.pickup).map((i) => i.firstName);
  const pickups = items.filter((i) => i.pickup).length;
  const parts = [];
  if (kids.length) parts.push(kids.join(', '));
  if (pickups) parts.push(pickups === 1 ? 'pickup tag' : `${pickups} pickup tags`);
  return parts.join(' + ');
}

/**
 * Queue tags for the print station.
 * pickup: 'with' (children's tags + parent pickup tag), 'none' (children's tags only), 'only' (pickup tag only).
 * tagLabel applies the church's settings (e.g. pickup codes turned off).
 */
export function createJob(db, { attendanceIds, pickup = 'with', kind = 'initial', userId, tagLabel, pickupEnabled }) {
  if (!['initial', 'reprint'].includes(kind)) throw new HttpError(400, 'Invalid print kind.');
  if (!['with', 'none', 'only'].includes(pickup)) throw new HttpError(400, 'Invalid pickup option.');
  const ids = [...new Set((attendanceIds ?? []).map(Number).filter(Boolean))].slice(0, MAX_IDS);
  if (!ids.length) throw new HttpError(400, 'Nothing to print.');
  const labels = ids.map((id) => tagLabel(labelFor(db, id)));
  const tags = pickupEnabled ? pickupTags(labels) : [];
  const items = pickup === 'only' ? tags : pickup === 'with' ? [...labels, ...tags] : labels;
  if (!items.length) throw new HttpError(400, 'There is no pickup tag to print for these children.');
  // A pickup-tag-only reprint is not a reprint of any child's tag.
  const recordIds = pickup === 'only' ? [] : ids;
  return insertJob(db, { kind, userId, recordIds, items });
}

export function createTestJob(db, { userId, today }) {
  const items = [{ attendanceId: 0, firstName: 'Test', lastName: 'Label', classroom: 'Print station', serviceName: 'Test print', date: today, allergyAlert: true, securityCode: 'TST', familyName: 'Test' }];
  return insertJob(db, { kind: 'test', userId, recordIds: [], items, summary: 'Test label' });
}

function insertJob(db, { kind, userId, recordIds, items, summary }) {
  const id = Number(db.prepare('INSERT INTO print_jobs (created_by, kind, attendance_ids, items_json, summary) VALUES (?, ?, ?, ?, ?)')
    .run(userId ?? null, kind, JSON.stringify(recordIds), JSON.stringify(items), summary ?? summarize(items)).lastInsertRowid);
  // Wake waiting stations once the job is committed (inserts here may run inside a transaction).
  setImmediate(wakeStations);
  return getJob(db, id);
}

const JOB_SQL = `SELECT j.*, u.name AS created_by_name FROM print_jobs j LEFT JOIN users u ON u.id = j.created_by`;

function serialize(j, { withItems = false } = {}) {
  return {
    id: j.id,
    createdAt: j.created_at,
    createdBy: j.created_by_name ?? '',
    kind: j.kind,
    summary: j.summary,
    status: j.status,
    sentAt: j.sent_at,
    station: j.station,
    tagCount: JSON.parse(j.items_json).length,
    ...(withItems ? { items: JSON.parse(j.items_json) } : {}),
  };
}

export function getJob(db, id) {
  const j = db.prepare(`${JOB_SQL} WHERE j.id = ?`).get(Number(id));
  if (!j) throw new HttpError(404, 'Print job not found.');
  return serialize(j);
}

function expireStale(db) {
  const cutoff = new Date(Date.now() - EXPIRE_MS).toISOString();
  db.prepare("UPDATE print_jobs SET status = 'expired' WHERE status = 'queued' AND created_at < ?").run(cutoff);
}

/**
 * Called by the print station on every poll: marks it connected and hands over the oldest waiting job.
 * The job is marked sent as it is handed over, so two stations never print the same tags.
 */
export function claimNext(db, stationName) {
  heartbeat(stationName);
  return tx(db, () => {
    expireStale(db);
    const j = db.prepare(`${JOB_SQL} WHERE j.status = 'queued' ORDER BY j.id LIMIT 1`).get();
    if (!j) return null;
    db.prepare("UPDATE print_jobs SET status = 'sent', sent_at = ?, station = ? WHERE id = ?").run(nowIso(), String(stationName || '').slice(0, 60), j.id);
    const ids = JSON.parse(j.attendance_ids).filter((id) => db.prepare('SELECT 1 FROM attendance WHERE id = ?').get(id));
    if (ids.length && j.kind !== 'test') recordPrints(db, ids, j.kind, j.created_by);
    return serialize({ ...j, status: 'sent' }, { withItems: true });
  });
}

export function recentJobs(db, limit = 25) {
  expireStale(db);
  return db.prepare(`${JOB_SQL} ORDER BY j.id DESC LIMIT ?`).all(Math.min(Number(limit) || 25, 100)).map((j) => serialize(j));
}

/** Print a job again (a reprint), e.g. after a label jam at the station. */
export function againJob(db, id, userId) {
  const j = db.prepare('SELECT * FROM print_jobs WHERE id = ?').get(Number(id));
  if (!j) throw new HttpError(404, 'Print job not found.');
  return insertJob(db, { kind: j.kind === 'test' ? 'test' : 'reprint', userId, recordIds: JSON.parse(j.attendance_ids), items: JSON.parse(j.items_json), summary: j.summary });
}

export function cancelJob(db, id) {
  const r = db.prepare("UPDATE print_jobs SET status = 'cancelled' WHERE id = ? AND status = 'queued'").run(Number(id));
  if (!r.changes) throw new HttpError(409, 'That job has already been printed.');
  return getJob(db, id);
}
