import { get, post, setUnauthorizedHandler } from './api.js';
import { h, clear, showError, modal, field, toast } from './ui.js';
import * as checkin from './pages/checkin.js';
import * as roster from './pages/roster.js';
import * as attendance from './pages/attendance.js';
import * as families from './pages/families.js';
import * as family from './pages/family.js';
import * as importPage from './pages/import.js';
import * as settings from './pages/settings.js';

export const ctx = { user: null, boot: null, reloadBoot };

const appEl = document.getElementById('app');
let cleanup = null;

async function reloadBoot() {
  ctx.boot = await get('/api/bootstrap');
  return ctx.boot;
}

const ROUTES = [
  { re: /^\/checkin$/, page: checkin, nav: 'checkin' },
  { re: /^\/roster$/, page: roster, nav: 'roster' },
  { re: /^\/attendance$/, page: attendance, nav: 'attendance' },
  { re: /^\/families$/, page: families, nav: 'families' },
  { re: /^\/families\/(new|\d+)$/, page: family, nav: 'families' },
  { re: /^\/import$/, page: importPage, nav: 'import' },
  { re: /^\/settings$/, page: settings, nav: 'settings', admin: true },
];

const NAV = [
  ['checkin', '#/checkin', 'Check-in'],
  ['roster', '#/roster', 'Roster'],
  ['attendance', '#/attendance', 'Attendance'],
  ['families', '#/families', 'Families'],
  ['import', '#/import', 'Import'],
  ['settings', '#/settings', 'Settings', true],
];

function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/checkin';
  const [path, query = ''] = raw.split('?');
  return { path, query: Object.fromEntries(new URLSearchParams(query)) };
}

async function render() {
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  if (!ctx.user) return renderLogin();
  const { path, query } = parseHash();
  const r = ROUTES.find((x) => x.re.test(path));
  if (!r || (r.admin && ctx.user.role !== 'admin')) { location.hash = '#/checkin'; return; }
  const params = path.match(r.re).slice(1);
  const main = h('main#main', { tabindex: '-1' });
  clear(appEl, header(r.nav), main);
  try {
    cleanup = (await r.page.render(main, { ...ctx, params, query })) ?? null;
  } catch (err) {
    showError(err);
    clear(main, h('div.card', h('p', err.message)));
  }
}

function header(active) {
  const nav = h('nav.nav', { 'aria-label': 'Main' },
    NAV.filter(([, , , admin]) => !admin || ctx.user.role === 'admin')
      .map(([key, href, label]) => h(`a${key === active ? '.active' : ''}`, { href, 'aria-current': key === active ? 'page' : null }, label)));
  return h('header.topbar',
    h('div.brand', h('span.logo', { 'aria-hidden': 'true' }, 'ST'), h('div', h('strong', 'SundayTag'), h('small', ctx.boot?.churchName ?? ''))),
    nav,
    h('div.user-menu',
      h('button.link-btn', { type: 'button', onclick: changePassword, title: 'Change password' }, ctx.user.name),
      h('button.btn.small', { type: 'button', onclick: logout }, 'Sign out')));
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
        if (!location.hash) location.hash = '#/checkin';
        render();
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
  h('button.btn.primary.block', { type: 'submit' }, 'Sign in'));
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
    ctx.user = me.user;
    if (ctx.user) await reloadBoot();
  } catch (err) {
    showError(err);
  }
  render();
})();
