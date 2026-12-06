import { get, post, patch, del, qs } from '../api.js';
import { h, clear, debounce, fmtDate, fmtTime, fullName, allergyBadge, modal, field, select, toast, showError, spinner, confirmDialog } from '../ui.js';
import { previewAndPrint } from '../labels.js';

const SERVICE_KEY = 'sundaytag.service';

export async function render(main, ctx) {
  const boot = await ctx.reloadBoot();
  const state = {
    serviceId: Number(sessionStorage.getItem(`${SERVICE_KEY}.${boot.today}`)) || boot.suggestedServiceId,
    query: '',
    families: [],
    openFamilyId: null,
    selected: new Set(),
    selectedFor: null,
    counts: {},
  };
  if (!boot.services.some((s) => s.id === state.serviceId)) state.serviceId = boot.services[0]?.id;
  const dims = boot.label;

  const serviceBar = h('div.segmented', { role: 'radiogroup', 'aria-label': 'Service' });
  const searchInput = h('input.search-input', {
    type: 'search', placeholder: 'Child, parent or guardian name, or phone number', autocomplete: 'off', 'aria-label': 'Search families',
    oninput: debounce(() => { state.query = searchInput.value.trim(); search(); }, 200),
  });
  const results = h('div.results', { 'aria-live': 'polite' });

  const reg = boot.registrationFormUrl
    ? h('a.reg-link', { href: boot.registrationFormUrl, target: '_blank', rel: 'noopener' }, h('strong', 'New family? '), 'Open the registration form ↗')
    : h('span.reg-link.muted', 'Registration form link not set (Settings).');

  clear(main,
    h('section.checkin-head',
      h('div',
        h('h1', 'Check-in'),
        h('p.date-line', fmtDate(boot.today))),
      reg),
    serviceBar,
    h('div.search-row',
      searchInput,
      h('a.btn', { href: '#/families/new' }, '+ New family')),
    results);

  function renderServices() {
    clear(serviceBar, boot.services.map((s) => h(`button.seg${s.id === state.serviceId ? '.on' : ''}`, {
      type: 'button', role: 'radio', 'aria-checked': String(s.id === state.serviceId),
      onclick: () => {
        state.serviceId = s.id;
        sessionStorage.setItem(`${SERVICE_KEY}.${boot.today}`, String(s.id));
        renderServices();
        search();
      },
    }, h('span', s.name), h('span.count', { title: 'Checked in' }, String(state.counts[s.id] ?? 0)))));
  }

  async function refreshCounts() {
    try {
      const r = await get(`/api/roster${qs({ date: boot.today, serviceId: state.serviceId })}`);
      state.counts = Object.fromEntries(r.headcounts.map((c) => [c.serviceId, c.count]));
      renderServices();
    } catch { /* offline blips are shown on the next action */ }
  }

  let searchSeq = 0;
  async function search() {
    const q = state.query;
    if (q.length < 2) {
      clear(results, h('p.hint-big', 'Search by a child’s name, a parent or guardian’s name, or the last digits of a phone number.'));
      return;
    }
    const seq = ++searchSeq;
    try {
      const r = await get(`/api/families${qs({ q, serviceId: state.serviceId, date: boot.today })}`);
      if (seq !== searchSeq) return;
      state.families = r.families;
      if (state.families.length === 1) state.openFamilyId = state.families[0].id;
      renderResults();
    } catch (err) {
      showError(err);
    }
  }

  function renderResults() {
    if (!state.families.length) {
      clear(results, h('div.card.empty', h('p', `No families match “${state.query}”.`),
        h('p', 'Check the spelling, try a phone number, or ', h('a', { href: '#/families/new' }, 'add a new family'), '.')));
      return;
    }
    clear(results, state.families.map(familyCard));
  }

  function familyCard(f) {
    const open = state.openFamilyId === f.id;
    const kids = f.children.filter((c) => c.active);
    const head = h('button.family-head', {
      type: 'button', 'aria-expanded': String(open),
      onclick: () => {
        state.openFamilyId = open ? null : f.id;
        state.selectedFor = null;
        renderResults();
      },
    },
    h('div', h('h3', `${f.familyName} family`), h('p.muted', kids.map((c) => c.firstName).join(', ') || 'No active children')),
    h('div.head-right', h('span.muted', f.guardians.map(fullName).join(' · '))));
    if (!open) return h('article.card.family', head);

    if (state.selectedFor !== f.id) {
      state.selectedFor = f.id;
      state.selected = new Set(kids.filter((c) => !c.checkIn).map((c) => c.id));
    }
    const childRows = kids.map((c) => childRow(f, c));
    const toCheck = kids.filter((c) => state.selected.has(c.id) && !c.checkIn);
    const service = boot.services.find((s) => s.id === state.serviceId);
    return h('article.card.family.open', head,
      h('div.guardians', f.guardians.map((g) => h('div.guardian', h('strong', fullName(g)), g.relationship ? h('span.muted', ` (${g.relationship})`) : null,
        g.phone ? h('a.phone', { href: `tel:${g.phone}` }, g.phone) : h('span.muted', 'No phone')))),
      h('ul.child-list', childRows),
      h('div.family-actions',
        h('a.btn', { href: `#/families/${f.id}` }, 'Edit family'),
        h('button.btn.primary.big', {
          type: 'button',
          disabled: !toCheck.length,
          onclick: () => doCheckIn(f, toCheck),
        }, toCheck.length ? `Check in ${toCheck.length} for ${service?.name ?? ''} & print` : 'Nothing selected')));
  }

  function childRow(f, c) {
    const checked = !!c.checkIn;
    const box = h('input', {
      type: 'checkbox', checked: checked || state.selected.has(c.id), disabled: checked,
      'aria-label': `Check in ${fullName(c)}`,
      onchange: (e) => {
        if (e.target.checked) state.selected.add(c.id); else state.selected.delete(c.id);
        renderResults();
      },
    });
    return h(`li.child${checked ? '.done' : ''}`,
      h('label.child-pick', box,
        h('div.child-info',
          h('div.child-name', fullName(c), c.age != null ? h('span.muted', ` · age ${c.age}`) : null),
          h('div.child-meta',
            h('span.badge.room', c.classroomName ?? 'No classroom'),
            allergyBadge(c.allergyStatus, c.allergyDetails)))),
      h('div.child-actions',
        checked
          ? [h('span.status-in', `✓ Checked in ${fmtTime(c.checkIn.checkedInAt, boot.timezone)}`),
            h('button.btn.small', { type: 'button', onclick: () => reprint(c.checkIn.attendanceId) }, 'Reprint tag'),
            h('button.btn.small.ghost', { type: 'button', onclick: () => undo(c) }, 'Undo')]
          : h('button.btn.small.ghost', { type: 'button', onclick: () => quickEdit(c) }, c.allergyStatus === 'unknown' ? 'Add allergy info' : 'Edit allergy / room')));
  }

  async function doCheckIn(f, kids) {
    const missingRoom = kids.filter((c) => !c.classroomId);
    if (missingRoom.length) {
      toast(`Set a classroom for ${missingRoom.map((c) => c.firstName).join(', ')} first (Edit allergy / room).`, 'error');
      return;
    }
    try {
      const r = await post('/api/checkins', { serviceId: state.serviceId, childIds: kids.map((c) => c.id) });
      const fresh = r.results.filter((x) => !x.alreadyCheckedIn).map((x) => x.attendanceId);
      const labels = r.labels.filter((l) => fresh.includes(l.attendanceId));
      const dupes = r.results.length - fresh.length;
      if (dupes) toast(`${dupes} already checked in for this service; use Reprint if a tag is needed.`);
      await refreshCounts();
      await search();
      if (labels.length) await previewAndPrint(labels, dims, 'initial');
      state.openFamilyId = null;
      state.selectedFor = null;
      searchInput.value = '';
      state.query = '';
      search();
      searchInput.focus();
    } catch (err) {
      showError(err);
    }
  }

  async function reprint(attendanceId) {
    try {
      const r = await get(`/api/labels${qs({ ids: attendanceId })}`);
      await previewAndPrint(r.labels, dims, 'reprint');
    } catch (err) {
      showError(err);
    }
  }

  async function undo(c) {
    if (!(await confirmDialog('Undo check-in?', `Remove ${fullName(c)}'s check-in for this service? Use this only for mistakes.`, 'Undo check-in', true))) return;
    try {
      await del(`/api/attendance/${c.checkIn.attendanceId}`);
      toast('Check-in removed.');
      await refreshCounts();
      search();
    } catch (err) {
      showError(err);
    }
  }

  function quickEdit(c) {
    const editor = allergyEditor(c);
    const room = select([{ value: '', label: 'Choose classroom…' }, ...boot.classrooms.map((r) => ({ value: r.id, label: r.name }))], c.classroomId);
    modal({
      title: `${fullName(c)}`,
      body: h('div.form', field('Classroom / age group', room), editor.el),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Save', primary: true,
          onClick: async () => {
            await patch(`/api/children/${c.id}`, { ...editor.value(), classroomId: room.value || null });
            toast('Saved.', 'success');
            search();
          },
        },
      ],
    });
  }

  renderServices();
  search();
  refreshCounts();
  searchInput.focus();
  const timer = setInterval(refreshCounts, 15000);
  return () => clearInterval(timer);
}

/** Radio group distinguishing "Information not provided" from "No known allergies". */
export function allergyEditor(c, name = `allergy-${c.id ?? Math.random().toString(36).slice(2)}`) {
  let status = c.allergyStatus ?? 'unknown';
  const details = h('textarea', { rows: 2, placeholder: 'e.g. Peanuts and tree nuts (EpiPen in diaper bag)', 'aria-label': 'Allergy details' });
  details.value = c.allergyDetails ?? '';
  const opts = [
    ['unknown', 'Information not provided'],
    ['none', 'No known allergies'],
    ['has', 'Has allergies'],
  ];
  const wrap = h('div.allergy-detail');
  const sync = () => { wrap.hidden = status !== 'has'; };
  const el = h('fieldset.allergy-editor',
    h('legend', 'Allergies'),
    h('div.radio-row', opts.map(([v, label]) => h('label.radio', h('input', {
      type: 'radio', name, value: v, checked: status === v,
      onchange: () => { status = v; sync(); if (v === 'has') details.focus(); },
    }), label))),
    wrap);
  wrap.append(details);
  sync();
  return { el, value: () => ({ allergyStatus: status, allergyDetails: status === 'has' ? details.value.trim() : '' }) };
}
