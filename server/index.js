import { openDb } from './db.js';
import { createApp } from './app.js';
import { hashPassword, validatePassword } from './auth.js';
import os from 'node:os';
import fs from 'node:fs';
import { googleStatus } from './google.js';

const dbPath = process.env.DB_PATH || 'data/sundaytag.db';
const db = openDb(dbPath);

// First run: create an admin from ADMIN_EMAIL / ADMIN_PASSWORD if there are no users yet.
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
  const { ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME } = process.env;
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    validatePassword(ADMIN_PASSWORD);
    db.prepare("INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, 'admin')")
      .run(ADMIN_EMAIL.toLowerCase(), ADMIN_NAME || 'Administrator', hashPassword(ADMIN_PASSWORD));
    console.log(`Created admin user ${ADMIN_EMAIL}.`);
  } else {
    console.log('No staff accounts yet: open SundayTag in a browser on THIS computer to create the admin account.');
  }
}

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';
const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const server = createApp(db, { secureCookies: process.env.COOKIE_SECURE === '1', version });
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('');
    console.error(`  SundayTag could not start: something is already using port ${port}.`);
    console.error('  Most likely an older SundayTag window is still open (check the taskbar for');
    console.error('  another black window, including minimized ones). Close it, then start this one again.');
    console.error('');
  } else {
    console.error(err);
  }
  process.exit(1);
});
server.listen(port, host, () => {
  const g = googleStatus();
  console.log('');
  console.log(`  SundayTag version ${version} is running. Keep this window open during check-in.`);
  console.log('');
  console.log(`  On this computer:          http://localhost:${port}`);
  if (host === '0.0.0.0') {
    const lan = Object.values(os.networkInterfaces()).flat()
      .filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
    for (const ip of lan) console.log(`  On tablets/phones (Wi-Fi): http://${ip}:${port}`);
  }
  console.log('');
  console.log(`  Data is saved in: ${dbPath}  (back up this folder regularly)`);
  console.log(g.configured ? `Google Sheets import: service account ${g.serviceAccountEmail}` : 'Google Sheets import: not configured (CSV upload still works).');
});

const shutdown = () => server.close(() => { db.close(); process.exit(0); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
