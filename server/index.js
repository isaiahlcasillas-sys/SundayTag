import { openDb } from './db.js';
import { createApp } from './app.js';
import { hashPassword, validatePassword } from './auth.js';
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
    console.warn('No staff accounts yet. Run `npm run create-user -- --email you@example.org --name "Your Name" --role admin`.');
  }
}

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';
const server = createApp(db, { secureCookies: process.env.COOKIE_SECURE === '1' });
server.listen(port, host, () => {
  const g = googleStatus();
  console.log(`SundayTag running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port} (database: ${dbPath})`);
  console.log(g.configured ? `Google Sheets import: service account ${g.serviceAccountEmail}` : 'Google Sheets import: not configured (CSV upload still works).');
});

const shutdown = () => server.close(() => { db.close(); process.exit(0); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
