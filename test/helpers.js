import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** Fake Google OAuth + Sheets API that verifies the service-account JWT like Google does. */
export async function startMockGoogle(sheet) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const state = { values: sheet, tokenRequests: 0, sheetRequests: 0, token: crypto.randomBytes(16).toString('hex') };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();
    if (req.method === 'POST' && req.url === '/token') {
      state.tokenRequests++;
      const assertion = new URLSearchParams(body).get('assertion') ?? '';
      const [hd, cl, sig] = assertion.split('.');
      const ok = crypto.createVerify('RSA-SHA256').update(`${hd}.${cl}`).verify(publicKey, Buffer.from(sig ?? '', 'base64url'));
      const claims = ok ? JSON.parse(Buffer.from(cl, 'base64url').toString()) : {};
      if (!ok || claims.scope !== 'https://www.googleapis.com/auth/spreadsheets.readonly') { res.writeHead(401).end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: state.token, expires_in: 3600 }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/v4/spreadsheets/test-sheet-1234567890/values/')) {
      state.sheetRequests++;
      if (req.headers.authorization !== `Bearer ${state.token}`) { res.writeHead(401).end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ values: state.values }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const keyJson = JSON.stringify({
    type: 'service_account', client_email: 'sundaytag-import@test-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: `${base}/token`,
  });
  return { state, base, keyJson, close: () => new Promise((r) => server.close(r)) };
}

/** Start SundayTag in a child process with a fresh database. */
export async function startApp(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sundaytag-test-'));
  const port = 3400 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, DB_PATH: path.join(dir, 'test.db'), PORT: String(port), HOST: '127.0.0.1', ADMIN_EMAIL: 'admin@example.org', ADMIN_PASSWORD: 'test-password-123', ADMIN_NAME: 'Pat Admin', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${base}/api/me`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  return {
    base, dir, log: () => log,
    stop: () => new Promise((r) => { child.once('exit', r); child.kill(); }),
  };
}

/** Small cookie-keeping API client. */
export function client(base) {
  let cookie = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'x-sundaytag': '1', cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };
  // Raw download (CSV files): status, headers and body text.
  const download = async (url) => {
    const res = await fetch(base + url, { headers: { cookie } });
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, bytes, text: bytes.toString('utf8') };
  };
  return {
    download,
    get: (u) => call('GET', u), post: (u, b = {}) => call('POST', u, b), put: (u, b = {}) => call('PUT', u, b),
    patch: (u, b = {}) => call('PATCH', u, b), del: (u) => call('DELETE', u),
    login: (email = 'admin@example.org', password = 'test-password-123') => call('POST', '/api/login', { email, password }),
  };
}
