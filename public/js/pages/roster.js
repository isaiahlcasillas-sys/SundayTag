import { get, del, qs } from '../api.js';
import { h, clear, fmtDate, fmtTime, allergyBadge, toast, showError, confirmDialog } from '../ui.js';
import { previewAndPrint, printTarget, sendToStation } from '../labels.js';
import { editAttendanceModal } from './attendance.js';

export async function render(main, ctx) {
  const boot = ctx.boot;
  const state = { date: ctx.query.date || boot.today, serviceId: Number(ctx.query.service) || boot.suggestedServiceId, data: null, classroom: '' };

  const dateInput = h('input', { type: 'date', value: state.date, max: boot.today, onchange: () => { state.date = dateInput.value || boot.today; load(); } });
  const svcBar = h('div.segmented', { role: 'radiogroup', 'aria-label': 'Service' });
  const summary = h('div.roster-summary');
  const list = h('div.roster');
  const updated = h('span.muted.small');

  clear(main,
    h('section.page-head',
      h('div', h('h1', 'Live roster'), h('p.date-line', h('span.live-dot', { 'aria-hidden': 'true' }), ' Updates automatically · ', updated)),
      h('label.inline', 'Date ', dateInput)),
    svcBar, summary, list);

  async function load() {
    try {
      const d = await get(`/api/roster${qs({ date: state.date, serviceId: state.serviceId })}`);
      state.data = d;
      state.serviceId = d.serviceId;
      updated.textContent = `as of ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`;
      draw();
    } catch (err) {
      showError(err);
    }
  }

  function draw() {
    const d = state.data;
    clear(svcBar, d.headcounts.map((s) => h(`button.seg${s.serviceId === state.serviceId ? '.on' : ''}`, {
      type: 'button', role: 'radio', 'aria-checked': String(s.serviceId === state.serviceId),
      onclick: () => { state.serviceId = s.serviceId; state.classroom = ''; load(); },
    }, h('span', s.serviceName), h('span.count', String(s.count)))));

    const hc = d.headcounts.find((s) => s.serviceId === state.serviceId);
    clear(summary,
      h('div.headcount', { 'data-testid': 'headcount' }, h('span.big-number', String(hc?.count ?? 0)), h('span', `children checked in · ${hc?.stillIn ?? 0} still in rooms · ${hc?.serviceName ?? ''} · ${fmtDate(d.date)}`)),
      h('div.chips',
        h(`button.chip${state.classroom === '' ? '.on' : ''}`, { type: 'button', onclick: () => { state.classroom = ''; draw(); } }, `All ${hc?.count ?? 0}`),
        (hc?.byClassroom ?? []).map((b) => h(`button.chip${state.classroom === b.classroom ? '.on' : ''}`, { type: 'button', onclick: () => { state.classroom = b.classroom; draw(); } }, `${b.classroom} ${b.count}`))));

    const rows = d.rows.filter((r) => !state.classroom || (r.classroomName ?? 'Unassigned') === state.classroom);
    if (!rows.length) {
      clear(list, h('div.card.empty', h('p', 'No children checked in yet for this service.')));
      return;
    }
    const groups = new Map();
    for (const r of rows) {
      const k = r.classroomName ?? 'Unassigned';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    const canModify = (r) => ctx.user.role === 'admin' || r.date === boot.today;
    clear(list, [...groups].map(([room, rs]) => h('section.card.room-group',
      h('h2', room, h('span.count-pill', String(rs.length))),
      h('ul.roster-list', rs.map((r) => h('li.roster-row',
        h('div.r-main',
          h('a.r-name', { href: `#/staff/families/${r.familyId}` }, `${r.firstName} ${r.lastName}`),
          h('div.r-meta', allergyBadge(r.allergyStatus, r.allergyDetails),
            h('span.muted', `in ${fmtTime(r.checkedInAt, boot.timezone)}`),
            r.checkedOutAt
              ? h(`span.badge.${r.checkoutMethod === 'code' ? 'ok' : 'unknown'}`, `Picked up ${fmtTime(r.checkedOutAt, boot.timezone)}${r.checkoutMethod === 'code' ? ' · code' : ` · no tag: ${r.pickedUpBy}`}`)
              : h('span.badge.room', 'In room'),
            r.source === 'manual' ? h('span.badge', 'Added by staff') : null,
            r.printCount ? h('span.muted', `· ${r.printCount} tag${r.printCount === 1 ? '' : 's'} printed`)
              : h('span.badge.unknown', { title: 'Checked in without a printed tag (written by hand, or the print never happened)' }, 'No tag printed'))),
        h('div.r-guardians', r.guardians.map((g) => h('div', `${g.name}: `, g.phone ? h('a', { href: `tel:${g.phone}` }, g.phone) : 'no phone'))),
        h('div.r-actions',
          h('button.btn.small', { type: 'button', onclick: () => reprint(r) }, 'Reprint'),
          canModify(r) ? h('button.btn.small.ghost', { type: 'button', onclick: () => editAttendanceModal(r, ctx, load) }, 'Fix') : null,
          canModify(r) ? h('button.btn.small.ghost', { type: 'button', onclick: () => remove(r) }, 'Remove') : null)))))));
  }

  async function reprint(r) {
    try {
      if (printTarget(boot) === 'station') {
        const { station } = await sendToStation({ attendanceIds: [r.id], pickup: 'none', kind: 'reprint' });
        if (station.online) toast(`Reprint of ${r.firstName}’s tag sent to the print station.`, 'success');
      } else {
        const { labels } = await get(`/api/labels${qs({ ids: r.id })}`);
        await previewAndPrint(labels, boot.label, 'reprint');
      }
      load();
    } catch (err) {
      showError(err);
    }
  }

  async function remove(r) {
    if (!(await confirmDialog('Remove check-in?', `Remove ${r.firstName} ${r.lastName} from ${r.serviceName} on ${fmtDate(r.date)}?`, 'Remove', true))) return;
    try {
      await del(`/api/attendance/${r.id}`);
      toast('Check-in removed.');
      load();
    } catch (err) {
      showError(err);
    }
  }

  await load();
  const timer = setInterval(() => { if (!document.querySelector('.modal-backdrop')) load(); }, 10000);
  return () => clearInterval(timer);
}
