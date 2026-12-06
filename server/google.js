// Minimal Google Sheets reader using a service account. Credentials never leave the server.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { HttpError } from './util.js';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
let cachedAccount;
let cachedToken = null; // { token, exp }

/**
 * The service-account key is read from GOOGLE_SERVICE_ACCOUNT_FILE (path to the JSON key
 * downloaded from Google Cloud) or GOOGLE_SERVICE_ACCOUNT_JSON (the JSON itself).
 */
export function loadServiceAccount() {
  if (cachedAccount !== undefined) return cachedAccount;
  let raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const file = process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
  if (!raw && file) {
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      console.error(`Could not read GOOGLE_SERVICE_ACCOUNT_FILE: ${err.message}`);
    }
  }
  cachedAccount = null;
  if (raw) {
    try {
      const j = JSON.parse(raw);
      if (j.client_email && j.private_key) {
        cachedAccount = { client_email: j.client_email, private_key: j.private_key, token_uri: j.token_uri || 'https://oauth2.googleapis.com/token' };
      } else {
        console.error('Google service account JSON is missing client_email or private_key.');
      }
    } catch (err) {
      console.error(`Google service account JSON is not valid JSON: ${err.message}`);
    }
  }
  return cachedAccount;
}

export function googleStatus() {
  const sa = loadServiceAccount();
  return sa ? { configured: true, serviceAccountEmail: sa.client_email } : { configured: false, serviceAccountEmail: null };
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

async function accessToken() {
  const sa = loadServiceAccount();
  if (!sa) throw new HttpError(400, 'Google credentials are not configured on the server. Set GOOGLE_SERVICE_ACCOUNT_FILE and restart.');
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp - 60 > now) return cachedToken.token;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: sa.token_uri, iat: now, exp: now + 3600 }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  const assertion = `${header}.${claims}.${b64url(signer.sign(sa.private_key))}`;
  const res = await fetch(sa.token_uri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  if (!res.ok) throw new HttpError(502, `Google sign-in for the service account failed (${res.status}).`);
  const j = await res.json();
  cachedToken = { token: j.access_token, exp: now + (j.expires_in || 3600) };
  return cachedToken.token;
}

/** Accept either a bare spreadsheet ID or a full docs.google.com URL. */
export function parseSpreadsheetId(input) {
  const s = String(input ?? '').trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  return /^[a-zA-Z0-9_-]{10,}$/.test(s) ? s : '';
}

/** Returns the sheet as a 2-D array of strings (first row = headers). */
export async function fetchSheetValues(spreadsheetId, tab) {
  if (!spreadsheetId) throw new HttpError(400, 'No Google Sheet is connected yet. An admin can set it under Settings.');
  const base = process.env.SHEETS_API_BASE || 'https://sheets.googleapis.com';
  const range = tab ? `'${tab.replace(/'/g, "''")}'` : 'A:ZZ';
  const url = `${base}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${await accessToken()}` } });
  if (res.status === 403 || res.status === 404) {
    const sa = loadServiceAccount();
    throw new HttpError(502, `Google refused access to the sheet (${res.status}). Share the response sheet with ${sa?.client_email} (Viewer) and check the sheet ID and tab name.`);
  }
  if (!res.ok) throw new HttpError(502, `Google Sheets request failed (${res.status}).`);
  const j = await res.json();
  return (j.values ?? []).map((row) => row.map((c) => String(c ?? '')));
}

export function _resetGoogleCacheForTests() {
  cachedAccount = undefined;
  cachedToken = null;
}
