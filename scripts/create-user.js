// Usage: npm run create-user -- --email name@example.org --name "Full Name" [--role admin|volunteer]
// The password is read from NEW_USER_PASSWORD or prompted for.
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { openDb } from '../server/db.js';
import { hashPassword, validatePassword } from '../server/auth.js';

const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string', default: 'volunteer' } } });
if (!values.email || !values.name || !['admin', 'volunteer'].includes(values.role)) {
  console.error('Usage: npm run create-user -- --email name@example.org --name "Full Name" [--role admin|volunteer]');
  process.exit(1);
}
let password = process.env.NEW_USER_PASSWORD;
if (!password) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  password = await rl.question('Password (10+ characters): ');
  rl.close();
}
try {
  validatePassword(password);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
const db = openDb(process.env.DB_PATH || 'data/sundaytag.db');
const email = values.email.toLowerCase();
const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
if (existing) {
  db.prepare('UPDATE users SET name = ?, role = ?, password_hash = ?, active = 1 WHERE id = ?').run(values.name, values.role, hashPassword(password), existing.id);
  console.log(`Updated ${email} (${values.role}).`);
} else {
  db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)').run(email, values.name, hashPassword(password), values.role);
  console.log(`Created ${email} (${values.role}).`);
}
db.close();
