import { get, post, put, del } from '../api.js';
import { h, clear, field, select, toast, showError, fmtShortDate, confirmDialog } from '../ui.js';
import { allergyEditor } from './checkin.js';
import { addPastModal } from './attendance.js';

export async function render(main, ctx) {
  const boot = ctx.boot;
  const isNew = ctx.params[0] === 'new';
  const fam = isNew
    ? { familyName: '', notes: '', guardians: [{ firstName: '', lastName: '', phone: '', relationship: '' }], children: [{ firstName: '', lastName: '', allergyStatus: 'unknown', allergyDetails: '', active: true }], attendance: [] }
    : await get(`/api/families/${ctx.params[0]}`);

  const familyName = h('input', { type: 'text', value: fam.familyName, required: true, placeholder: 'e.g. Garcia' });
  const notes = h('textarea', { rows: 2, placeholder: 'Optional notes for staff (custody, pickup instructions, etc.)' });
  notes.value = fam.notes ?? '';
  const gList = h('div.stack');
  const cList = h('div.stack');
  const guardianRows = [];
  const childRows = [];

  function addGuardian(g) {
    const first = h('input', { type: 'text', value: g.firstName ?? '', placeholder: 'First name', 'aria-label': 'Guardian first name' });
    const last = h('input', { type: 'text', value: g.lastName ?? '', placeholder: 'Last name', 'aria-label': 'Guardian last name' });
    const phone = h('input', { type: 'tel', value: g.phone ?? '', placeholder: '(512) 555-0100', 'aria-label': 'Phone' });
    const rel = h('input', { type: 'text', value: g.relationship ?? '', placeholder: 'Mother, Grandfather…', 'aria-label': 'Relationship' });
    const row = { id: g.id, el: null, value: () => ({ id: g.id, firstName: first.value, lastName: last.value, phone: phone.value, relationship: rel.value }) };
    row.el = h('div.row-card.guardian-edit',
      h('div.grid4', field('First name', first), field('Last name', last), field('Phone', phone), field('Relationship', rel)),
      h('button.btn.small.ghost', { type: 'button', onclick: () => { guardianRows.splice(guardianRows.indexOf(row), 1); row.el.remove(); } }, 'Remove guardian'));
    guardianRows.push(row);
    gList.append(row.el);
  }

  function addChild(c) {
    const first = h('input', { type: 'text', value: c.firstName ?? '', placeholder: 'First name', 'aria-label': 'Child first name' });
    const last = h('input', { type: 'text', value: c.lastName ?? (familyName.value || ''), placeholder: 'Last name', 'aria-label': 'Child last name' });
    const birth = h('input', { type: 'date', value: c.birthdate ?? '', max: boot.today, 'aria-label': 'Birthdate' });
    const room = select([{ value: '', label: 'Choose classroom…' }, ...boot.allClassrooms.filter((r) => r.active || r.id === c.classroomId).map((r) => ({ value: r.id, label: r.name }))], c.classroomId);
    const active = h('input', { type: 'checkbox', checked: c.active !== false });
    const allergy = allergyEditor(c, `allergy-${Math.random().toString(36).slice(2)}`);
    const notesIn = h('input', { type: 'text', value: c.notes ?? '', placeholder: 'Other notes for staff (optional)' });
    birth.addEventListener('change', () => {
      if (room.value || !birth.value) return;
      const age = ageOn(birth.value, boot.today);
      const match = boot.classrooms.find((r) => r.minAge != null && r.maxAge != null && age >= r.minAge && age <= r.maxAge);
      if (match) room.value = String(match.id);
    });
    const row = {
      id: c.id,
      value: () => ({ id: c.id, firstName: first.value, lastName: last.value, birthdate: birth.value || null, classroomId: room.value || null, ...allergy.value(), notes: notesIn.value, active: active.checked }),
    };
    row.el = h('div.row-card.child-edit',
      h('div.grid4', field('First name', first), field('Last name', last), field('Birthdate', birth), field('Classroom / age group', room)),
      allergy.el,
      field('Notes', notesIn),
      c.id ? h('label.check', active, ' Active (shows at check-in)')
        : h('button.btn.small.ghost', { type: 'button', onclick: () => { childRows.splice(childRows.indexOf(row), 1); row.el.remove(); } }, 'Remove child'));
    childRows.push(row);
    cList.append(row.el);
  }

  fam.guardians.forEach(addGuardian);
  fam.children.forEach(addChild);

  const save = async (e) => {
    e?.preventDefault();
    try {
      const payload = { familyName: familyName.value, notes: notes.value, guardians: guardianRows.map((r) => r.value()), children: childRows.map((r) => r.value()) };
      const r = isNew ? await post('/api/families', payload) : await put(`/api/families/${fam.id}`, payload);
      toast('Family saved.', 'success');
      if (isNew) location.hash = `#/staff/families/${r.id}`;
      else render(main, ctx);
    } catch (err) {
      showError(err);
    }
  };

  const history = isNew ? null : h('section.card',
    h('div.section-head', h('h2', 'Attendance'),
      ctx.user.role === 'admin' ? h('button.btn.small', { type: 'button', onclick: () => addPastModal(ctx, () => render(main, ctx), fam.children.filter((c) => c.active)) }, '+ Add past check-in') : null),
    fam.attendance.length
      ? h('table.table', h('thead', h('tr', h('th', 'Date'), h('th', 'Service'), h('th', 'Child'), h('th', 'Classroom'))),
        h('tbody', fam.attendance.map((a) => h('tr', h('td', fmtShortDate(a.date)), h('td', a.serviceName), h('td', a.firstName), h('td', a.classroomName ?? '—')))))
      : h('p.muted', 'No attendance recorded yet.'));

  clear(main,
    h('form.family-form', { onsubmit: save },
      h('section.page-head',
        h('div', h('a.back', { href: '#/staff/families' }, '← Families'), h('h1', isNew ? 'New family' : `${fam.familyName} family`)),
        h('div.head-actions',
          !isNew && ctx.user.role === 'admin' ? h('button.btn.ghost', { type: 'button', onclick: remove }, 'Delete family') : null,
          h('button.btn.primary', { type: 'submit' }, 'Save family'))),
      h('section.card', h('div.grid2', field('Family name', familyName), field('Notes', notes))),
      h('section.card', h('div.section-head', h('h2', 'Parents & guardians'), h('button.btn.small', { type: 'button', onclick: () => addGuardian({}) }, '+ Add guardian')), gList),
      h('section.card', h('div.section-head', h('h2', 'Children'), h('button.btn.small', { type: 'button', onclick: () => addChild({ lastName: familyName.value, allergyStatus: 'unknown', active: true }) }, '+ Add child')), cList),
      h('div.form-foot', h('button.btn.primary.big', { type: 'submit' }, 'Save family'))),
    history);

  async function remove() {
    if (!(await confirmDialog('Delete family?', `Delete the ${fam.familyName} family record? Families with attendance history can't be deleted.`, 'Delete', true))) return;
    try {
      await del(`/api/families/${fam.id}`);
      toast('Family deleted.');
      location.hash = '#/staff/families';
    } catch (err) {
      showError(err);
    }
  }
  if (isNew) familyName.focus();
}

function ageOn(birth, today) {
  const [by, bm, bd] = birth.split('-').map(Number);
  const [y, m, d] = today.split('-').map(Number);
  let a = y - by;
  if (m < bm || (m === bm && d < bd)) a--;
  return a;
}
