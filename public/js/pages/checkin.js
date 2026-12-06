// Welcome-desk check-in: one screen. Service → search → tap the kids who are here → Check In & Print.
import { get, post, patch, del, qs } from '../api.js';
import { h, clear, debounce, fmtDate, fmtTime, fullName, allergyBadge, modal, field, select, toast, showError, confirmDialog } from '../ui.js';
import { renderLabel, printNow } from '../labels.js';

const SERVICE_KEY = 'sundaytag.service';

export async function render(main, ctx) {
  const boot = await ctx.reloadBoot();
  const dims = boot.label;
  const storedKey = `${SERVICE_KEY}.${boot.today}`;
  const state = {
    serviceId: Number(localStorage.getItem(storedKey)) || null,
    query: '',
    families: [],
    sel: { familyId: null, ids: new Set() },  // selection is always within one family
    confirmation: null,                       // { family, labels, already }
    counts: {},
    busy: false,
  };
  if (!boot.services.some((s) => s.id === state.serviceId)) state.serviceId = null;
  const service = () => boot.services.find((s) => s.id === state.serviceId);

  // ---------- layout ----------
  const svcName = h('strong.svc-name');
  const svcCount = h('span.svc-count');
  const deskBar = h('div.desk-bar',
    h('button.svc-pill', { type: 'button', onclick: () => chooseService(), 'aria-label': 'Change service' },
      h('span.svc-label', 'Checking in to'), svcName, h('span.svc-meta', fmtDate(boot.today, { weekday: 'short', month: 'short', day: 'numeric' }), ' · ', svcCount),
      h('span.svc-change', 'Change')),
    h('button.btn.big.new-family', { type: 'button', onclick: () => newFamily() }, '+ New family'));
  const searchInput = h('input.search-input', {
    type: 'search', placeholder: 'Search child, parent or phone', autocomplete: 'off', enterkeyhint: 'search',
    'aria-label': 'Search families',
    oninput: debounce(() => {
      state.query = searchInput.value.trim();
      state.confirmation = null;
      search();
    }, 150),
  });
  const results = h('div.results', { 'aria-live': 'polite' });
  const actionBar = h('div.action-bar', { hidden: true });
  const regLink = boot.registrationFormUrl
    ? h('a.reg-link-small', { href: boot.registrationFormUrl, target: '_blank', rel: 'noopener' }, 'Registration form ↗')
    : null;

  clear(main, h('div.desk-sticky', deskBar, h('div.search-row', searchInput, regLink)), results, actionBar);

  // ---------- service ----------
  function drawService() {
    const s = service();
    svcName.textContent = s?.name ?? 'Choose a service';
    svcCount.textContent = `${state.counts[state.serviceId] ?? 0} checked in`;
  }

  function chooseService() {
    // A full-screen choice so nobody checks kids into the wrong service by accident.
    const now = boot.suggestedServiceId;
    const m = modal({
      title: 'Which service are you checking in?',
      body: h('div.service-choice', boot.services.map((s) => h(`button.service-btn${s.id === state.serviceId ? '.on' : ''}`, {
        type: 'button',
        onclick: () => {
          state.serviceId = s.id;
          localStorage.setItem(storedKey, String(s.id));
          state.sel = { familyId: null, ids: new Set() };
          state.confirmation = null;
          m.close();
          drawService();
          refreshCounts();
          search();
          searchInput.focus();
        },
      }, h('span.service-btn-name', s.name), s.id === now ? h('span.badge.ok', 'Now') : null,
      h('span.muted', `${state.counts[s.id] ?? 0} checked in`)))),
      onClose: () => { if (!state.serviceId) setTimeout(chooseService, 0); },
    });
  }

  async function refreshCounts() {
    try {
      const r = await get(`/api/roster${qs({ date: boot.today, serviceId: state.serviceId ?? undefined })}`);
      state.counts = Object.fromEntries(r.headcounts.map((c) => [c.serviceId, c.count]));
      drawService();
    } catch { /* a dropped connection shows up on the next action */ }
  }

  // ---------- search ----------
  let seq = 0;
  async function search() {
    drawActionBar();
    if (state.confirmation) { drawConfirmation(); return; }
    const q = state.query;
    if (q.length < 2) {
      clear(results, h('p.hint-big', 'Type a child’s or parent’s name, or the last 4 digits of a phone number.'));
      return;
    }
    const mine = ++seq;
    try {
      const r = await get(`/api/families${qs({ q, serviceId: state.serviceId, date: boot.today })}`);
      if (mine !== seq) return;
      state.families = r.families;
      drawResults();
    } catch (err) {
      showError(err);
    }
  }

  function drawResults() {
    if (!state.families.length) {
      clear(results, h('div.card.empty',
        h('p', `No family matches “${state.query}”.`),
        h('button.btn.primary.big', { type: 'button', onclick: () => newFamily() }, '+ Add as a new family')));
      return;
    }
    clear(results, state.families.map(familyCard));
  }

  function familyCard(f) {
    const kids = f.children.filter((c) => c.active);
    const selectedHere = state.sel.familyId === f.id;
    return h(`article.card.family-card${selectedHere && state.sel.ids.size ? '.has-sel' : ''}`,
      h('div.family-line',
        h('h3', `${f.familyName}`),
        h('span.muted', f.guardians.map((g) => [fullName(g), g.phone ? ` ${g.phone}` : ''].join('')).join(' · '))),
      h('div.kid-grid', kids.map((c) => kidTile(f, c))),
      kids.length > 1 && kids.some((c) => !c.checkIn)
        ? h('button.link-btn.select-all', { type: 'button', onclick: () => selectAll(f) }, selectedHere && kids.filter((c) => !c.checkIn).every((c) => state.sel.ids.has(c.id)) ? 'Clear' : 'Select all')
        : null);
  }

  function kidTile(f, c) {
    if (c.checkIn) {
      return h('div.kid.done',
        h('div.kid-name', c.firstName),
        h('div.kid-sub', h('span.status-in', `✓ In ${fmtTime(c.checkIn.checkedInAt, boot.timezone)}`)),
        h('button.btn.small', { type: 'button', onclick: () => reprint([c.checkIn.attendanceId]) }, 'Reprint'));
    }
    const on = state.sel.familyId === f.id && state.sel.ids.has(c.id);
    return h(`button.kid${on ? '.on' : ''}`, {
      type: 'button', 'aria-pressed': String(on), 'aria-label': `${fullName(c)}${on ? ', selected' : ''}`,
      onclick: () => toggleKid(f, c),
    },
    h('span.kid-check', { 'aria-hidden': 'true' }, on ? '✓' : ''),
    h('div.kid-name', c.firstName, c.age ? h('span.kid-age', ` ${c.age}`) : null),
    h('div.kid-sub', h('span.badge.room', c.classroomName ?? 'Tap to set room')),
    c.allergyStatus === 'has' ? h('div.kid-sub', allergyBadge(c.allergyStatus, c.allergyDetails))
      : c.allergyStatus === 'unknown' ? h('div.kid-sub', h('span.badge.unknown', 'Allergies: ask parent')) : null);
  }

  async function toggleKid(f, c) {
    if (!c.classroomId) {
      const roomId = await pickClassroom(c);
      if (!roomId) return;
      c.classroomId = roomId;
      c.classroomName = boot.classrooms.find((r) => r.id === roomId)?.name;
    }
    if (state.sel.familyId !== f.id) state.sel = { familyId: f.id, ids: new Set() };
    if (state.sel.ids.has(c.id)) state.sel.ids.delete(c.id); else state.sel.ids.add(c.id);
    drawResults();
    drawActionBar();
  }

  function selectAll(f) {
    const open = f.children.filter((c) => c.active && !c.checkIn && c.classroomId);
    const all = state.sel.familyId === f.id && open.every((c) => state.sel.ids.has(c.id));
    state.sel = { familyId: f.id, ids: all ? new Set() : new Set(open.map((c) => c.id)) };
    drawResults();
    drawActionBar();
  }

  function pickClassroom(c) {
    // The only edit allowed at the desk: a child can't get a tag without a classroom.
    return new Promise((resolve) => {
      let chosen = null;
      const m = modal({
        title: `Which room for ${c.firstName}?`,
        body: h('div.service-choice', boot.classrooms.map((r) => h('button.service-btn', {
          type: 'button',
          onclick: async () => {
            try {
              await patch(`/api/children/${c.id}`, { classroomId: r.id });
              chosen = r.id;
              m.close();
            } catch (err) { showError(err); }
          },
        }, h('span.service-btn-name', r.name), h('span.muted', r.description)))),
        onClose: () => resolve(chosen),
      });
    });
  }

  // ---------- action bar ----------
  function drawActionBar() {
    const fam = state.families.find((f) => f.id === state.sel.familyId);
    const kids = fam ? fam.children.filter((c) => state.sel.ids.has(c.id)) : [];
    actionBar.hidden = !kids.length || !!state.confirmation;
    document.body.classList.toggle('has-action-bar', !actionBar.hidden);
    if (actionBar.hidden) return;
    clear(actionBar,
      h('div.action-who', h('strong', kids.map((c) => c.firstName).join(', ')), h('span.muted', ` → ${service()?.name ?? ''}`)),
      h('button.btn.primary.big.go', {
        type: 'button', disabled: state.busy,
        onclick: () => checkInAndPrint(fam, kids),
      }, state.busy ? 'Printing…' : `Check In & Print (${kids.length})`));
  }

  async function checkInAndPrint(fam, kids) {
    if (state.busy) return;
    state.busy = true;
    drawActionBar();
    try {
      const r = await post('/api/checkins', { serviceId: state.serviceId, childIds: kids.map((c) => c.id) });
      const fresh = new Set(r.results.filter((x) => !x.alreadyCheckedIn).map((x) => x.attendanceId));
      const labels = r.labels.filter((l) => fresh.has(l.attendanceId));
      const already = r.labels.filter((l) => !fresh.has(l.attendanceId));
      if (labels.length) {
        printNow(labels, dims);
        post('/api/labels/printed', { attendanceIds: labels.map((l) => l.attendanceId), kind: 'initial' }).catch(showError);
      }
      state.confirmation = { family: fam, labels, already };
      state.sel = { familyId: null, ids: new Set() };
      drawConfirmation();
      refreshCounts();
    } catch (err) {
      showError(err);
    } finally {
      state.busy = false;
      drawActionBar();
    }
  }

  // ---------- confirmation ----------
  function drawConfirmation() {
    const { family, labels, already } = state.confirmation;
    const all = [...labels, ...already];
    const names = (ls) => ls.map((l) => l.firstName).join(' & ');
    clear(results, h('section.card.confirm', { role: 'status' },
      h('div.confirm-head',
        h('span.confirm-check', { 'aria-hidden': 'true' }, '✓'),
        h('div',
          h('h2', labels.length ? `${names(labels)} checked in` : 'Already checked in'),
          h('p.muted', `${family.familyName} family · ${service()?.name ?? ''}${labels.length ? ` · ${labels.length} tag${labels.length === 1 ? '' : 's'} sent to printer` : ''}`),
          already.length ? h('p.warn', `${names(already)} ${already.length === 1 ? 'was' : 'were'} already checked in for this service — no new tag printed. Use Reprint if needed.`) : null)),
      h('div.confirm-labels', all.map((l) => h('div.confirm-label',
        h('div.label-frame', renderLabel(l, dims)),
        h('button.btn.reprint', { type: 'button', onclick: () => reprint([l.attendanceId]) }, `Reprint ${l.firstName}`)))),
      h('div.confirm-actions',
        all.length > 1 ? h('button.btn', { type: 'button', onclick: () => reprint(all.map((l) => l.attendanceId)) }, 'Reprint all') : null,
        labels.length ? h('button.btn.ghost', { type: 'button', onclick: () => undo(labels) }, 'Undo check-in') : null,
        h('button.btn.primary.big.next', { type: 'button', onclick: nextFamily }, 'Next family'))));
  }

  function nextFamily() {
    state.confirmation = null;
    state.query = '';
    state.families = [];
    searchInput.value = '';
    search();
    searchInput.focus();
  }

  async function reprint(ids) {
    try {
      const { labels } = await get(`/api/labels${qs({ ids: ids.join(',') })}`);
      printNow(labels, dims);
      await post('/api/labels/printed', { attendanceIds: ids, kind: 'reprint' });
      toast(labels.length === 1 ? `Reprinted ${labels[0].firstName}’s tag.` : `Reprinted ${labels.length} tags.`, 'success');
    } catch (err) {
      showError(err);
    }
  }

  async function undo(labels) {
    if (!(await confirmDialog('Undo check-in?', `Remove the check-in for ${labels.map((l) => l.firstName).join(' & ')}? Use this only for mistakes.`, 'Undo check-in', true))) return;
    try {
      for (const l of labels) await del(`/api/attendance/${l.attendanceId}`);
      toast('Check-in removed.');
      state.confirmation = null;
      refreshCounts();
      search();
    } catch (err) {
      showError(err);
    }
  }

  // ---------- new family (one tap from the desk) ----------
  function newFamily() {
    const last = h('input', { type: 'text', placeholder: 'e.g. Garcia', autocomplete: 'off', 'aria-label': 'Family last name' });
    const g = { first: h('input', { type: 'text', 'aria-label': 'Parent first name' }), last: h('input', { type: 'text', 'aria-label': 'Parent last name' }), phone: h('input', { type: 'tel', placeholder: '(512) 555-0100', 'aria-label': 'Parent phone' }) };
    if (/^[a-z' -]+$/i.test(state.query)) last.value = state.query.split(/\s+/).pop().replace(/^./, (x) => x.toUpperCase());
    const kidsEl = h('div.stack');
    const kids = [];
    const addKid = () => {
      const k = {
        first: h('input', { type: 'text', 'aria-label': 'Child first name' }),
        birth: h('input', { type: 'date', max: boot.today, 'aria-label': 'Birthdate' }),
        room: select([{ value: '', label: 'Choose…' }, ...boot.classrooms.map((r) => ({ value: r.id, label: r.name }))], '', { 'aria-label': 'Classroom' }),
      };
      k.allergy = allergyEditor({ allergyStatus: 'unknown' });
      k.birth.addEventListener('change', () => {
        if (k.room.value || !k.birth.value) return;
        const age = ageOn(k.birth.value, boot.today);
        const match = boot.classrooms.find((r) => r.minAge != null && r.maxAge != null && age >= r.minAge && age <= r.maxAge);
        if (match) k.room.value = String(match.id);
      });
      kids.push(k);
      kidsEl.append(h('div.row-card', h('div.grid3', field('Child’s first name', k.first), field('Birthdate', k.birth), field('Classroom', k.room)), k.allergy.el));
      k.first.focus();
    };
    addKid();
    const m = modal({
      title: 'New family',
      wide: true,
      body: h('div.form',
        boot.registrationFormUrl ? h('p.muted.small', 'Quick add for today. Families can also fill out the ', h('a', { href: boot.registrationFormUrl, target: '_blank', rel: 'noopener' }, 'registration form ↗'), ' later.') : null,
        h('div.grid4', field('Family last name', last), field('Parent first name', g.first), field('Parent last name', g.last), field('Phone', g.phone)),
        h('h4', 'Children'), kidsEl,
        h('button.btn.small', { type: 'button', onclick: addKid }, '+ Another child')),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Save & select kids', primary: true,
          onClick: async () => {
            const fam = last.value.trim();
            if (kids.some((k) => k.first.value.trim() && !k.room.value)) throw new Error('Choose a classroom for each child.');
            const payload = {
              familyName: fam,
              guardians: [{ firstName: g.first.value, lastName: g.last.value || fam, phone: g.phone.value }],
              children: kids.filter((k) => k.first.value.trim()).map((k) => ({ firstName: k.first.value, lastName: fam, birthdate: k.birth.value || null, classroomId: k.room.value, ...k.allergy.value() })),
            };
            const { id } = await post('/api/families', payload);
            toast(`${fam} family added.`, 'success');
            m.close();
            // Show the new family with its kids selected, ready for Check In & Print.
            const r = await get(`/api/families/${id}`);
            state.confirmation = null;
            state.query = fam;
            searchInput.value = fam;
            state.families = [{ ...r, children: r.children.map((c) => ({ ...c, checkIn: null })) }];
            state.sel = { familyId: id, ids: new Set(r.children.filter((c) => c.active && c.classroomId).map((c) => c.id)) };
            drawResults();
            drawActionBar();
            return true;
          },
        },
      ],
    });
    last.focus();
  }

  drawService();
  await refreshCounts();
  if (!state.serviceId) chooseService(); else searchInput.focus();
  search();
  const timer = setInterval(refreshCounts, 15000);
  return () => { clearInterval(timer); document.body.classList.remove('has-action-bar'); };
}

function ageOn(birth, today) {
  const [by, bm, bd] = birth.split('-').map(Number);
  const [y, m, d] = today.split('-').map(Number);
  let a = y - by;
  if (m < bm || (m === bm && d < bd)) a--;
  return a;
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
