import { get, post, setUnauthorizedHandler } from './api.js';
import { h, clear, showError, modal, field, toast } from './ui.js';
import * as checkin from './pages/checkin.js';
import * as roster from './pages/roster.js';
import * as attendance from './pages/attendance.js';
import * as families from './pages/families.js';
import * as family from './pages/family.js';
import * as importPage from './pages/import.js';
import * as settings from './pages/settings.js';
import * as station from './pages/station.js';

export const ctx = { user: null, boot: null, reloadBoot };

const appEl = document.getElementById('app');
let cleanup = null;

async function reloadBoot() {
  ctx.boot = await get('/api/bootstrap');
  return ctx.boot;
}

const ROUTES = [
  { re: /^\/checkin$/, page: checkin, area: 'desk' },
  { re: /^\/print-station$/, page: station, area: 'station' },
  { re: /^\/staff\/roster$/, page: roster, nav: 'roster' },
  { re: /^\/staff\/attendance$/, page: attendance, nav: 'attendance' },
  { re: /^\/staff\/families$/, page: families, nav: 'families' },
  { re: /^\/staff\/families\/(new|\d+)$/, page: family, nav: 'families' },
  { re: /^\/staff\/import$/, page: importPage, nav: 'import' },
  { re: /^\/staff\/settings$/, page: settings, nav: 'settings', admin: true },
];

// Staff area: everything that is not the welcome-desk check-in.
const STAFF_NAV = [
  ['roster', '#/staff/roster', 'Roster'],
  ['attendance', '#/staff/attendance', 'Attendance'],
  ['families', '#/staff/families', 'Families'],
  ['import', '#/staff/import', 'Import'],
  ['settings', '#/staff/settings', 'Settings', true],
];

function parseHash() {
  let raw = location.hash.replace(/^#/, '') || '/checkin';
  // Older links (before the staff area existed) still work.
  raw = raw.replace(/^\/(roster|attendance|families|import|settings)(?=$|[/?])/, '/staff/$1');
  if (raw === '/staff') raw = '/staff/roster';
  const [path, query = ''] = raw.split('?');
  return { path, query: Object.fromEntries(new URLSearchParams(query)) };
}

async function render() {
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  // Dialogs belong to the page that opened them.
  document.querySelectorAll('.modal-backdrop').forEach((m) => m.remove());
  if (!ctx.user) return ctx.needsSetup ? renderSetup() : renderLogin();
  const { path, query } = parseHash();
  const r = ROUTES.find((x) => x.re.test(path));
  if (!r || (r.admin && ctx.user.role !== 'admin')) { location.hash = '#/checkin'; return; }
  const params = path.match(r.re).slice(1);
  const main = h(`main#main${r.area === 'desk' ? '.desk' : ''}`, { tabindex: '-1' });
  document.body.classList.toggle('desk-mode', r.area === 'desk');
  clear(appEl, r.area === 'desk' ? deskHeader() : r.area === 'station' ? stationHeader() : staffHeader(r.nav), main);
  try {
    cleanup = (await r.page.render(main, { ...ctx, params, query })) ?? null;
  } catch (err) {
    showError(err);
    clear(main, h('div.card', h('p', err.message)));
  }
}

const brand = (sub) => h('div.brand', h('span.logo', { 'aria-hidden': 'true' }, 'ST'), h('div', h('strong', 'SundayTag'), h('small', sub)));
const userMenu = () => h('div.user-menu',
  h('span.version-tag', { title: 'SundayTag version' }, `v${ctx.version ?? ''}`),
  h('button.link-btn', { type: 'button', onclick: changePassword, title: 'Change password' }, ctx.user.name),
  h('button.btn.small', { type: 'button', onclick: logout }, 'Sign out'));

/** Welcome desk: nothing but check-in, plus a way into the staff area. */
function deskHeader() {
  return h('header.topbar.desk-top',
    brand(ctx.boot?.churchName ?? ''),
    h('div.spacer'),
    h('a.btn.small.staff-link', { href: '#/staff/roster' }, 'Staff area'),
    userMenu());
}

/** Print station: the computer with the label printer. */
function stationHeader() {
  return h('header.topbar.station-top',
    h('a.btn.small.desk-link', { href: '#/checkin' }, '← Check-in desk'),
    brand('Print station'),
    h('div.spacer'),
    userMenu());
}

function staffHeader(active) {
  const nav = h('nav.nav', { 'aria-label': 'Staff area' },
    STAFF_NAV.filter(([, , , admin]) => !admin || ctx.user.role === 'admin')
      .map(([key, href, label]) => h(`a${key === active ? '.active' : ''}`, { href, 'aria-current': key === active ? 'page' : null }, label)));
  return h('header.topbar.staff-top',
    h('a.btn.small.desk-link', { href: '#/checkin' }, '← Check-in desk'),
    brand('Staff area'),
    nav,
    userMenu());
}

function changePassword() {
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const next = h('input', { type: 'password', autocomplete: 'new-password', minlength: 10 });
  modal({
    title: 'Change password',
    body: h('div.form', field('Current password', cur), field('New password', next, 'At least 10 characters.')),
    actions: [
      { label: 'Cancel' },
      { label: 'Change password', primary: true, onClick: async () => { await post('/api/me/password', { currentPassword: cur.value, newPassword: next.value }); toast('Password changed.', 'success'); } },
    ],
  });
}

async function logout() {
  await post('/api/logout').catch(() => {});
  ctx.user = null;
  ctx.boot = null;
  render();
}

function renderSetup() {
  const name = h('input', { type: 'text', name: 'name', autocomplete: 'name', required: true });
  const email = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true });
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'new-password', minlength: 10, required: true });
  const err = h('p.error', { role: 'alert' });
  const form = h('form.login-card', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        const r = await post('/api/setup', { name: name.value, email: email.value, password: password.value });
        ctx.user = r.user;
        ctx.needsSetup = false;
        await reloadBoot();
        location.hash = '#/staff/settings';
      } catch (ex) {
        err.textContent = ex.message;
      }
    },
  },
  h('div.brand.big', h('span.logo', 'ST'), h('div', h('strong', 'Welcome to SundayTag'), h('small', 'First-time setup'))),
  h('p', 'Create the administrator account. You’ll use it to add volunteers and change settings.'),
  field('Your name', name),
  field('Email', email),
  field('Password', password, 'At least 10 characters. Write it down somewhere safe.'),
  err,
  h('button.btn.primary.block', { type: 'submit' }, 'Create account & continue'));
  clear(appEl, h('div.login-wrap', form));
  name.focus();
}

function renderLogin(message) {
  const email = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true });
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
  const err = h('p.error', { role: 'alert' }, message ?? '');
  const form = h('form.login-card', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const btn = form.querySelector('button');
      btn.disabled = true;
      try {
        const r = await post('/api/login', { email: email.value, password: password.value });
        ctx.user = r.user;
        await reloadBoot();
        render(); // an empty hash already means the check-in desk; don't change it (that would render twice)
      } catch (ex) {
        err.textContent = ex.message;
      } finally {
        btn.disabled = false;
      }
    },
  },
  h('div.brand.big', h('span.logo', 'ST'), h('div', h('strong', 'SundayTag'), h('small', ctx.churchName ?? 'Kids check-in'))),
  h('p.muted', 'Staff and volunteers: sign in to check children in.'),
  field('Email', email),
  field('Password', password),
  err,
  h('button.btn.primary.block', { type: 'submit' }, 'Sign in'),
  h('p.muted.small.version', `Version ${ctx.version ?? ''}`));
  clear(appEl, h('div.login-wrap', form));
  email.focus();
}

setUnauthorizedHandler(() => {
  if (ctx.user) {
    ctx.user = null;
    renderLogin('Your session ended. Please sign in again.');
  }
});

window.addEventListener('hashchange', render);

(async function start() {
  try {
    const me = await get('/api/me');
    ctx.churchName = me.churchName;
    ctx.needsSetup = me.needsSetup;
    ctx.version = me.version;
    ctx.user = me.user;
    if (ctx.user) await reloadBoot();
  } catch (err) {
    showError(err);
  }
  render();
})();
