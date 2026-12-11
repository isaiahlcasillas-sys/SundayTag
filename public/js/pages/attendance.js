import { get, post, patch, del, qs } from '../api.js';
import { h, clear, fmtShortDate, fmtTime, modal, field, select, toast, showError, debounce, confirmDialog } from '../ui.js';

export async function render(main, ctx) {
  const boot = ctx.boot;
  const isAdmin = ctx.user.role === 'admin';
  const weekAgo = new Date(`${boot.today}T12:00:00Z`);
  weekAgo.setUTCDate(weekAgo.getUTCDate() - 28);
  const f = {
    from: ctx.query.from ?? weekAgo.toISOString().slice(0, 10),
    to: ctx.query.to ?? boot.today,
    serviceId: ctx.query.serviceId ?? '',
    classroomId: ctx.query.classroomId ?? '',
    child: ctx.query.child ?? '',
  };

  const from = h('input', { type: 'date', value: f.from });
  const to = h('input', { type: 'date', value: f.to });
  const svc = select([{ value: '', label: 'All services' }, ...boot.allServices.map((s) => ({ value: s.id, label: s.name }))], f.serviceId);
  const room = select([{ value: '', label: 'All classrooms' }, ...boot.allClassrooms.map((r) => ({ value: r.id, label: r.name })), { value: 'none', label: 'Unassigned' }], f.classroomId);
  const child = h('input', { type: 'search', placeholder: 'Child name', value: f.child });
  const out = h('div');
  // Downloads use the same filters as the lookup. Both open in Excel, Numbers or Google Sheets, ready to sort.
  const exportLink = h('a.btn', { download: '', title: 'One row per child per service' }, 'Export attendance CSV');
  const headcountLink = h('a.btn', { download: '', title: 'One row per service with a column per classroom' }, 'Export headcounts CSV');

  const form = h('form.filters.card', { onsubmit: (e) => { e.preventDefault(); load(); } },
    field('From', from), field('To', to), field('Service', svc), field('Classroom', room), field('Child', child),
    h('div.filter-actions', h('button.btn.primary', { type: 'submit' }, 'Look up'), exportLink, headcountLink));

  clear(main,
    h('section.page-head', h('div', h('h1', 'Attendance history'), h('p.muted', 'Look up attendance by date, service, classroom or child.')),
      isAdmin ? h('button.btn.primary', { type: 'button', onclick: () => addPastModal(ctx, load) }, '+ Add past check-in') : null),
    form, out);

  child.addEventListener('input', debounce(load, 300));
  for (const el of [from, to, svc, room]) el.addEventListener('change', load);

  async function load() {
    const params = { from: from.value, to: to.value, serviceId: svc.value, classroomId: room.value, child: child.value.trim() };
    exportLink.href = `/api/export/attendance.csv${qs(params)}`;
    headcountLink.href = `/api/export/headcounts.csv${qs({ from: params.from, to: params.to, serviceId: params.serviceId })}`;
    history.replaceState(null, '', `#/staff/attendance${qs(params)}`);
    try {
      const d = await get(`/api/attendance${qs(params)}`);
      draw(d);
    } catch (err) {
      showError(err);
    }
  }

  function draw(d) {
    const canModify = (r) => isAdmin || r.date === boot.today;
    clear(out,
      h('div.stats',
        h('div.stat', h('span.big-number', String(d.total)), h('span', 'check-ins')),
        h('div.stat', h('span.big-number', String(d.uniqueChildren)), h('span', 'different children')),
        h('div.stat', h('span.big-number', String(d.byService.length)), h('span', 'services'))),
      d.byService.length ? h('details.card', h('summary', 'Headcount by service'),
        h('table.table', h('thead', h('tr', h('th', 'Date'), h('th', 'Service'), h('th.num', 'Children'))),
          h('tbody', d.byService.map((s) => h('tr', h('td', fmtShortDate(s.date)), h('td', s.serviceName), h('td.num', String(s.count))))))) : null,
      d.truncated ? h('p.warn', 'Showing the first 1,000 results. Narrow the dates to see everything.') : null,
      d.rows.length
        ? h('div.card.table-wrap', h('table.table',
          h('thead', h('tr', h('th', 'Date'), h('th', 'Service'), h('th', 'Child'), h('th', 'Classroom'), h('th', 'Checked in'), h('th', ''))),
          h('tbody', d.rows.map((r) => h('tr',
            h('td', fmtShortDate(r.date)),
            h('td', r.serviceName),
            h('td', h('a', { href: `#/staff/families/${r.familyId}` }, `${r.firstName} ${r.lastName}`)),
            h('td', r.classroomName ?? 'Unassigned'),
            h('td', r.source === 'manual' ? h('span.badge', 'Added by staff') : `${fmtTime(r.checkedInAt, boot.timezone)}${r.checkedInBy ? ` · ${r.checkedInBy}` : ''}`,
              r.updatedAt ? h('span.muted.small', ' (corrected)') : null, r.note ? h('div.muted.small', r.note) : null),
            h('td.actions', canModify(r) ? [
              h('button.btn.small.ghost', { type: 'button', onclick: () => editAttendanceModal(r, ctx, load) }, 'Edit'),
              h('button.btn.small.ghost', { type: 'button', onclick: () => remove(r) }, 'Delete'),
            ] : null))))))
        : h('div.card.empty', h('p', 'No attendance matches these filters.')));
  }

  async function remove(r) {
    if (!(await confirmDialog('Delete check-in?', `Delete ${r.firstName} ${r.lastName}'s check-in for ${r.serviceName} on ${fmtShortDate(r.date)}?`, 'Delete', true))) return;
    try {
      await del(`/api/attendance/${r.id}`);
      toast('Deleted.');
      load();
    } catch (err) {
      showError(err);
    }
  }

  await load();
}

/** Correct a check-in: service, classroom, note, and (admins) the date. */
export function editAttendanceModal(r, ctx, onDone) {
  const boot = ctx.boot;
  const isAdmin = ctx.user.role === 'admin';
  const date = h('input', { type: 'date', value: r.date, max: boot.today, disabled: !isAdmin });
  const svc = select(boot.allServices.map((s) => ({ value: s.id, label: s.name })), r.serviceId);
  const room = select([{ value: '', label: 'Unassigned' }, ...boot.allClassrooms.map((c) => ({ value: c.id, label: c.name }))], r.classroomId);
  const note = h('input', { type: 'text', value: r.note ?? '', placeholder: 'Reason for the correction (optional)' });
  modal({
    title: `Correct check-in: ${r.firstName} ${r.lastName}`,
    body: h('div.form',
      field('Date', date, isAdmin ? null : 'Only admins can move a check-in to another date.'),
      field('Service', svc), field('Classroom', room), field('Note', note)),
    actions: [
      { label: 'Cancel' },
      {
        label: 'Save correction', primary: true,
        onClick: async () => {
          await patch(`/api/attendance/${r.id}`, { date: date.value, serviceId: Number(svc.value), classroomId: room.value || null, note: note.value });
          toast('Check-in corrected.', 'success');
          onDone?.();
        },
      },
    ],
  });
}

/** Admin: record attendance for an earlier date (paper sign-in sheets, missed check-ins). */
export function addPastModal(ctx, onDone, preset = []) {
  const boot = ctx.boot;
  const chosen = new Map(preset.map((c) => [c.id, c]));
  const date = h('input', { type: 'date', max: boot.today, value: boot.today });
  const svc = select(boot.allServices.filter((s) => s.active).map((s) => ({ value: s.id, label: s.name })), boot.suggestedServiceId);
  const room = select([{ value: '', label: "Each child's usual classroom" }, ...boot.classrooms.map((c) => ({ value: c.id, label: c.name }))], '');
  const note = h('input', { type: 'text', placeholder: 'e.g. Entered from paper sign-in sheet' });
  const chips = h('div.chips');
  const results = h('ul.typeahead');
  const q = h('input', { type: 'search', placeholder: 'Type a child’s name', 'aria-label': 'Find child' });

  const drawChips = () => clear(chips, [...chosen.values()].map((c) => h('span.chip.on', `${c.firstName} ${c.lastName}`,
    h('button.chip-x', { type: 'button', 'aria-label': `Remove ${c.firstName}`, onclick: () => { chosen.delete(c.id); drawChips(); } }, '×'))));
  q.addEventListener('input', debounce(async () => {
    const v = q.value.trim();
    if (v.length < 2) { clear(results); return; }
    const { children } = await get(`/api/children${qs({ q: v })}`);
    clear(results, children.map((c) => h('li', h('button', {
      type: 'button',
      onclick: () => { chosen.set(c.id, c); drawChips(); q.value = ''; clear(results); q.focus(); },
    }, `${c.firstName} ${c.lastName}`, h('span.muted', ` · ${c.familyName} family · ${c.classroomName ?? 'no classroom'}`)))));
  }, 200));
  drawChips();

  modal({
    title: 'Add past check-in',
    body: h('div.form',
      field('Children', h('div', chips, q, results)),
      h('div.grid2', field('Date', date), field('Service', svc)),
      field('Classroom', room), field('Note', note),
      h('p.muted.small', 'A child is only counted once per service; existing check-ins are left as they are.')),
    actions: [
      { label: 'Cancel' },
      {
        label: 'Add check-in', primary: true,
        onClick: async () => {
          if (!chosen.size) throw new Error('Choose at least one child.');
          const r = await post('/api/attendance', { childIds: [...chosen.keys()], date: date.value, serviceId: Number(svc.value), classroomId: room.value || null, note: note.value });
          const added = r.results.filter((x) => !x.alreadyCheckedIn).length;
          const dup = r.results.length - added;
          toast(`Added ${added} check-in${added === 1 ? '' : 's'}${dup ? `; ${dup} already recorded` : ''}.`, 'success');
          onDone?.();
        },
      },
    ],
  });
}
