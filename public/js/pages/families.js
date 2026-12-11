import { get, qs } from '../api.js';
import { h, clear, debounce, fullName, allergyBadge, showError } from '../ui.js';

export async function render(main, ctx) {
  const q = h('input.search-input', { type: 'search', placeholder: 'Search families by child, guardian or phone', 'aria-label': 'Search families' });
  const list = h('div');
  const count = h('span.muted');
  clear(main,
    h('section.page-head', h('div', h('h1', 'Families'), count),
      h('div.head-actions',
        // Admin-only: the file includes phone numbers and allergy details.
        ctx?.user?.role === 'admin' ? h('a.btn', { href: '/api/export/families.csv', download: '', title: 'One row per child, with guardians and phones' }, 'Export CSV') : null,
        h('a.btn.primary', { href: '#/staff/families/new' }, '+ New family'))),
    h('div.search-row', q),
    list);

  async function load() {
    try {
      const d = await get(`/api/families${qs({ q: q.value.trim() })}`);
      count.textContent = `${d.total} famil${d.total === 1 ? 'y' : 'ies'} on file`;
      if (!d.families.length) {
        clear(list, h('div.card.empty', h('p', q.value ? 'No families match.' : 'No families yet. Import from the registration form or add one.')));
        return;
      }
      clear(list, h('div.card.table-wrap', h('table.table',
        h('thead', h('tr', h('th', 'Family'), h('th', 'Guardians'), h('th', 'Children'))),
        h('tbody', d.families.map((f) => h('tr.clickable', { onclick: () => { location.hash = `#/staff/families/${f.id}`; } },
          h('td', h('a', { href: `#/staff/families/${f.id}` }, f.familyName)),
          h('td', f.guardians.map((g) => h('div', fullName(g), g.phone ? h('span.muted', ` · ${g.phone}`) : null))),
          h('td', f.children.filter((c) => c.active).map((c) => h('div.child-line', `${c.firstName} `, h('span.badge.room', c.classroomName ?? 'No classroom'), ' ', allergyBadge(c.allergyStatus, c.allergyDetails))))))))));
    } catch (err) {
      showError(err);
    }
  }
  q.addEventListener('input', debounce(load, 250));
  q.focus();
  await load();
}
