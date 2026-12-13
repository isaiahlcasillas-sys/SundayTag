// Welcome desk: one screen.
// Check in: service → search → tap the kids who are here → Check In & Print.
// Check out: type the code from the parent's pickup tag → Check Out.
import { get, post, patch, del, qs } from '../api.js';
import { h, clear, debounce, fmtDate, fmtTime, fullName, allergyBadge, modal, field, select, toast, showError, confirmDialog } from '../ui.js';
import { renderAny, printNow, pickupTagsFor, printTarget, setPrintTarget, sendToStation, watchJob } from '../labels.js';

const SERVICE_KEY = 'sundaytag.service';
const MODE_KEY = 'sundaytag.mode';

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
    stillIn: {},
    busy: false,
    mode: sessionStorage.getItem(MODE_KEY) === 'out' ? 'out' : 'in',
    pickup: null,                             // check-out: { code, rows } when a pickup code matched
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
  const modeBar = h('div.mode-switch', { role: 'tablist', 'aria-label': 'Desk mode' });
  // Where this device's tags print: here, or at the print station (the computer with the label printer).
  let station = boot.printStation ?? { online: false };
  const printerBtn = h('button.print-target', { type: 'button', onclick: () => choosePrinter() });
  const drawPrinter = () => {
    const target = printTarget(boot);
    const atStation = target === 'station';
    printerBtn.classList.toggle('station', atStation);
    printerBtn.classList.toggle('offline', atStation && !station.online);
    printerBtn.classList.toggle('no-printer', target === 'none');
    printerBtn.title = atStation ? (station.online ? 'Tags print at the print station (connected)' : 'Tags print at the print station — not connected')
      : target === 'none' ? 'No printer here: write tags by hand' : 'Tags print from this device';
    printerBtn.setAttribute('aria-label', `Printer: ${printerBtn.title}`);
    clear(printerBtn,
      h('span.pt-small', 'Tags print'),
      h('strong.pt-where', atStation ? [h('span.pt-dot', { 'aria-hidden': 'true' }), 'At station'] : target === 'none' ? 'No printer' : 'On this device'));
  };
  const refreshStation = async () => {
    try { station = await get('/api/print-station/status'); } catch { /* keep the last known state */ }
    drawPrinter();
  };
  const stationTimer = setInterval(refreshStation, 10_000);
  drawPrinter();
  const outBar = h('div.desk-bar.out-bar', { hidden: true },
    h('div.svc-pill.out-pill', h('span.svc-label', 'Checking out'), h('strong.svc-name', 'Pickup'), h('span.svc-meta.out-meta')));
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

  clear(main, h('div.desk-sticky', h('div.desk-row', modeBar, printerBtn), deskBar, outBar, h('div.search-row', searchInput, regLink)), results, actionBar);

  // ---------- mode: check in / check out ----------
  function drawMode() {
    const out = state.mode === 'out';
    clear(modeBar, [['in', 'Check in'], ['out', 'Check out']].map(([m, label]) => h(`button.mode-btn${state.mode === m ? '.on' : ''}`, {
      type: 'button', role: 'tab', 'aria-selected': String(state.mode === m),
      onclick: () => setMode(m),
    }, label)));
    deskBar.hidden = out;
    outBar.hidden = !out;
    if (regLink) regLink.hidden = out;
    searchInput.placeholder = out ? 'Pickup code from the parent’s tag (e.g. K7M), or a name' : 'Search child, parent or phone';
    searchInput.setAttribute('aria-label', out ? 'Pickup code or name' : 'Search families');
    searchInput.autocapitalize = out ? 'characters' : 'off';
    main.classList.toggle('checkout-mode', out);
  }

  function setMode(m) {
    if (state.mode === m) return;
    state.mode = m;
    sessionStorage.setItem(MODE_KEY, m);
    state.sel = { familyId: null, ids: new Set() };
    state.confirmation = null;
    state.pickup = null;
    state.families = [];
    state.query = '';
    searchInput.value = '';
    drawMode();
    search();
    if (m === 'in' && !state.serviceId) chooseService(); else searchInput.focus();
  }

  // ---------- service ----------
  function drawService() {
    const s = service();
    svcName.textContent = s?.name ?? 'Choose a service';
    svcCount.textContent = `${state.counts[state.serviceId] ?? 0} checked in`;
    const stillIn = Object.values(state.stillIn).reduce((a, b) => a + b, 0);
    outBar.querySelector('.out-meta').textContent = `All services today · ${stillIn} still in rooms`;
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
      state.stillIn = Object.fromEntries(r.headcounts.map((c) => [c.serviceId, c.stillIn]));
      drawService();
    } catch { /* a dropped connection shows up on the next action */ }
  }

  // ---------- search ----------
  let seq = 0;
  async function search() {
    drawActionBar();
    if (state.confirmation) { drawConfirmation(); return; }
    if (state.mode === 'out') { searchOut(); return; }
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
    if (state.mode === 'out') {
      const n = state.sel.ids.size;
      actionBar.hidden = !n || !!state.confirmation;
      document.body.classList.toggle('has-action-bar', !actionBar.hidden);
      if (actionBar.hidden) return;
      const names = selectedOutNames();
      clear(actionBar,
        h('div.action-who', h('strong', names.join(', ')), h('span.muted', state.sel.via === 'code' ? ` · code ${state.sel.code} ✓` : ' · no pickup tag')),
        h('button.btn.primary.big.go.out', { type: 'button', disabled: state.busy, onclick: doCheckOut }, state.busy ? 'Saving…' : `Check Out (${names.length})`));
      return;
    }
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
      }, state.busy ? (printTarget(boot) === 'none' ? 'Checking in…' : 'Printing…')
        : printTarget(boot) === 'none' ? `Check In, no tags (${kids.length})` : `Check In & Print (${kids.length})`));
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
      let jobId = null;
      const handwritten = printTarget(boot) === 'none';
      if (labels.length && !handwritten) {
        if (printTarget(boot) === 'station') {
          // The print station prints the tags and records the print.
          const q = await sendToStation({ attendanceIds: labels.map((l) => l.attendanceId), pickup: 'with', kind: 'initial' }).catch((err) => { showError(err); return null; });
          jobId = q?.job.id ?? null;
        } else {
          printNow([...labels, ...pickupFor(labels)], dims);
          post('/api/labels/printed', { attendanceIds: labels.map((l) => l.attendanceId), kind: 'initial' }).catch(showError);
        }
      }
      state.confirmation = { family: fam, labels, already, jobId, handwritten };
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
    if (state.confirmation.out) { drawOutConfirmation(); return; }
    if (state.confirmation.handwritten) { drawHandwrittenConfirmation(); return; }
    const { family, labels, already, jobId } = state.confirmation;
    const all = [...labels, ...already];
    const names = (ls) => ls.map((l) => l.firstName).join(' & ');
    const jobEl = h('p.job-status');
    if (jobId) watchJob(jobId, jobEl);
    clear(results, h('section.card.confirm', { role: 'status' },
      h('div.confirm-head',
        h('span.confirm-check', { 'aria-hidden': 'true' }, '✓'),
        h('div',
          h('h2', labels.length ? `${names(labels)} checked in` : 'Already checked in'),
          h('p.muted', `${family.familyName} family · ${service()?.name ?? ''}${labels.length ? ` · ${labels.length} tag${labels.length === 1 ? '' : 's'} sent to ${jobId ? 'the print station' : 'printer'}` : ''}`),
          jobId ? jobEl : null,
          already.length ? h('p.warn', `${names(already)} ${already.length === 1 ? 'was' : 'were'} already checked in for this service — no new tag printed. Use Reprint if needed.`) : null)),
      h('div.confirm-labels',
        all.map((l) => h('div.confirm-label',
          h('div.label-frame', renderAny(l, dims)),
          h('button.btn.reprint', { type: 'button', onclick: () => reprint([l.attendanceId]) }, `Reprint ${l.firstName}`))),
        pickupFor(all).map((t) => h('div.confirm-label',
          h('div.label-frame', renderAny(t, dims)),
          h('button.btn.reprint', { type: 'button', onclick: () => reprint(all.map((l) => l.attendanceId), { pickupOnly: true }) }, 'Reprint pickup tag')))),
      h('div.confirm-actions',
        all.length > 1 || pickupFor(all).length ? h('button.btn', { type: 'button', onclick: () => reprint(all.map((l) => l.attendanceId), { withPickup: true }) }, 'Reprint all') : null,
        labels.length ? h('button.btn.ghost', { type: 'button', onclick: () => undo(labels) }, 'Undo check-in') : null,
        h('button.btn.primary.big.next', { type: 'button', onclick: nextFamily }, 'Next family'))));
  }

  /**
   * No printer here (e.g. a late family at the kids building): show what to write on each sticker
   * and the pickup code for the parent. Pickup works exactly as with printed tags.
   */
  function drawHandwrittenConfirmation() {
    const { family, labels, already } = state.confirmation;
    const all = [...labels, ...already];
    const code = all.find((l) => l.securityCode)?.securityCode ?? '';
    const names = (ls) => ls.map((l) => l.firstName).join(' & ');
    clear(results, h('section.card.confirm.handwritten', { role: 'status' },
      h('div.confirm-head',
        h('span.confirm-check', { 'aria-hidden': 'true' }, '✓'),
        h('div',
          h('h2', labels.length ? `${names(labels)} checked in` : 'Already checked in'),
          h('p.muted', `${family.familyName} family · ${service()?.name ?? ''} · no tags printed`),
          already.length ? h('p.warn', `${names(already)} ${already.length === 1 ? 'was' : 'were'} already checked in for this service.`) : null)),
      code ? h('div.hand-code',
        h('span.hand-code-label', 'Pickup code'),
        h('strong.hand-code-value', { 'aria-label': `Pickup code ${code.split('').join(' ')}` }, code),
        h('span.hand-code-help', 'Write this code for the parent, or let them take a photo of this screen. They show it at pickup.')) : null,
      h('h3.hand-title', 'Write a sticker for each child'),
      h('ul.hand-list', all.map((l) => h('li.hand-kid',
        h('strong.hand-name', `${l.firstName} ${l.lastName}`),
        h('span', l.classroom || 'Classroom not set'),
        l.allergyAlert ? h('span.badge.allergy', 'ALLERGY ALERT — write it on the sticker and tell the teacher') : null,
        code ? h('span.hand-kid-code', code) : null))),
      h('div.confirm-actions',
        labels.length ? h('button.btn.ghost', { type: 'button', onclick: () => undo(labels) }, 'Undo check-in') : null,
        h('button.btn.primary.big.next', { type: 'button', onclick: nextFamily }, 'Next family'))));
  }

  function nextFamily() {
    state.confirmation = null;
    state.pickup = null;
    state.query = '';
    state.families = [];
    searchInput.value = '';
    search();
    searchInput.focus();
  }

  async function reprint(ids, { withPickup = false, pickupOnly = false } = {}) {
    try {
      if (printTarget(boot) === 'station') {
        const { station: st } = await sendToStation({ attendanceIds: ids, pickup: pickupOnly ? 'only' : withPickup ? 'with' : 'none', kind: 'reprint' });
        if (st.online) toast('Reprint sent to the print station.', 'success');
        return;
      }
      const { labels } = await get(`/api/labels${qs({ ids: ids.join(',') })}`);
      if (pickupOnly) {
        printNow(pickupFor(labels), dims);
        toast('Reprinted the pickup tag.', 'success');
        return;
      }
      printNow(withPickup ? [...labels, ...pickupFor(labels)] : labels, dims);
      await post('/api/labels/printed', { attendanceIds: ids, kind: 'reprint' });
      toast(labels.length === 1 && !withPickup ? `Reprinted ${labels[0].firstName}’s tag.` : `Reprinted ${labels.length + (withPickup ? pickupFor(labels).length : 0)} tags.`, 'success');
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

  // ---------- printer ----------
  async function choosePrinter() {
    await refreshStation();
    const msg = { station: 'Tags will print at the print station.', here: 'Tags will print from this device.', none: 'No printer: check-ins show the pickup code to write on stickers.' };
    const pick = (v) => { setPrintTarget(v); m.close(); drawPrinter(); drawActionBar(); toast(msg[v], 'success'); };
    const cur = printTarget(boot);
    const m = modal({
      title: 'Where should name tags print?',
      body: h('div.service-choice',
        h(`button.service-btn${cur === 'station' ? '.on' : ''}`, { type: 'button', onclick: () => pick('station') },
          h('span.service-btn-name', 'At the print station'),
          station.online ? h('span.badge.ok', 'Connected') : h('span.badge.unknown', 'Not connected'),
          h('span.muted', 'For phones and iPads. Tags print on the computer that has the label printer and the Print station page open.')),
        h(`button.service-btn${cur === 'here' ? '.on' : ''}`, { type: 'button', onclick: () => pick('here') },
          h('span.service-btn-name', 'On this device'),
          h('span.muted', 'Use this on the computer with the label printer plugged in, or an iPad with an AirPrint label printer.')),
        h(`button.service-btn${cur === 'none' ? '.on' : ''}`, { type: 'button', onclick: () => pick('none') },
          h('span.service-btn-name', 'No printer here'),
          h('span.muted', 'For late check-ins at the kids building. Kids are checked in as usual and the screen shows the pickup code to write on stickers by hand.'))),
      actions: [{ label: 'Cancel' }],
    });
  }

  // ---------- new family (one tap from the desk) ----------
  function newFamily() {
    const last = h('input', { type: 'text', placeholder: 'e.g. Garcia', autocomplete: 'off', 'aria-label': 'Family last name' });
    // Parents/guardians: one row to start, "+ Another parent/guardian" adds more.
    const guardiansEl = h('div.stack');
    const guardians = [];
    const addGuardian = () => {
      const n = guardians.length + 1;
      const g = {
        first: h('input', { type: 'text', 'aria-label': `Parent ${n} first name` }),
        last: h('input', { type: 'text', placeholder: 'Same as family', 'aria-label': `Parent ${n} last name` }),
        phone: h('input', { type: 'tel', placeholder: '(512) 555-0100', 'aria-label': `Parent ${n} phone` }),
      };
      g.row = h('div.row-card.guardian-row',
        h('div.grid3', field('Parent/guardian first name', g.first), field('Last name', g.last), field('Phone', g.phone)),
        n > 1 ? h('button.btn.small.ghost.remove-row', {
          type: 'button', 'aria-label': `Remove parent ${n}`,
          onclick: () => { guardians.splice(guardians.indexOf(g), 1); g.row.remove(); },
        }, 'Remove') : null);
      guardians.push(g);
      guardiansEl.append(g.row);
      if (n > 1) g.first.focus();
    };
    addGuardian();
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
        field('Family last name', last),
        h('h4', 'Parents / guardians'), guardiansEl,
        h('button.btn.small', { type: 'button', onclick: addGuardian }, '+ Another parent/guardian'),
        h('h4', 'Children'), kidsEl,
        h('button.btn.small', { type: 'button', onclick: addKid }, '+ Another child')),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Save & select kids', primary: true,
          onClick: async () => {
            const fam = last.value.trim();
            if (kids.some((k) => k.first.value.trim() && !k.room.value)) throw new Error('Choose a classroom for each child.');
            const filled = guardians.filter((g) => g.first.value.trim() || g.last.value.trim() || g.phone.value.trim());
            if (filled.some((g) => !g.first.value.trim())) throw new Error('Enter a first name for each parent/guardian, or remove the empty one.');
            if (!filled.length) throw new Error('Enter at least one parent or guardian.');
            const payload = {
              familyName: fam,
              guardians: filled.map((g) => ({ firstName: g.first.value, lastName: g.last.value.trim() || fam, phone: g.phone.value })),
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

  const pickupFor = (labels) => (boot.pickupTags ? pickupTagsFor(labels) : []);

  // ---------- check out (pickup) ----------
  let outSeq = 0;
  async function searchOut() {
    const q = state.query;
    const code = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (q.length < 2) {
      clear(results, h('p.hint-big', boot.pickupTags
        ? 'Type the 3-character code from the parent’s pickup tag. No tag? Search by name instead.'
        : 'Search by child’s or parent’s name, or phone number.'));
      return;
    }
    const mine = ++outSeq;
    try {
      const [byCode, byName] = await Promise.all([
        code.length === 3 && boot.pickupTags ? get(`/api/pickup${qs({ code })}`) : { rows: [] },
        /[a-z]/i.test(q) || q.replace(/\D/g, '').length >= 3 ? get(`/api/families${qs({ q, today: 1 })}`) : { families: [] },
      ]);
      if (mine !== outSeq) return;
      state.pickup = byCode.rows.length ? { code, rows: byCode.rows } : null;
      state.families = byName.families;
      // A matching code selects everyone on that tag who is still here.
      if (state.pickup && state.sel.via !== 'code') {
        state.sel = { familyId: `code:${code}`, ids: new Set(state.pickup.rows.filter((r) => !r.checkedOutAt).map((r) => r.id)), via: 'code', code };
      }
      drawOut();
    } catch (err) {
      showError(err);
    }
  }

  function drawOut() {
    const parts = [];
    if (state.pickup) parts.push(codeCard(state.pickup));
    const nameFamilies = state.families.filter((f) => f.children.some((c) => c.today?.length));
    const notIn = state.families.filter((f) => !f.children.some((c) => c.today?.length));
    if (nameFamilies.length) {
      parts.push(h('p.muted.no-tag-note', state.pickup ? 'Name matches (no pickup tag):' : boot.pickupTags ? 'No pickup tag? You’ll confirm who is picking up.' : ''));
      parts.push(nameFamilies.map(outFamilyCard));
    }
    if (!parts.length) {
      parts.push(h('div.card.empty', h('p', notIn.length
        ? `${notIn.map((f) => f.familyName).join(', ')}: no children checked in today.`
        : `No checked-in child matches “${state.query}”.`)));
    }
    clear(results, parts);
    drawActionBar();
  }

  function outTile(key, name, info, rows) {
    // rows: today's check-ins for one child (normally one).
    const open = rows.filter((r) => !r.checkedOutAt);
    if (!open.length) {
      const r = rows[rows.length - 1];
      return h('div.kid.done', h('div.kid-name', name), h('div.kid-sub', h('span.status-in', `Picked up ${fmtTime(r.checkedOutAt, boot.timezone)}`)),
        r.pickedUpBy ? h('div.kid-sub.muted', `by ${r.pickedUpBy}`) : null);
    }
    const ids = open.map((r) => r.id);
    const on = state.sel.familyId === key && ids.every((id) => state.sel.ids.has(id));
    return h(`button.kid${on ? '.on' : ''}`, {
      type: 'button', 'aria-pressed': String(on), 'aria-label': `${name}${on ? ', selected' : ''}`,
      onclick: () => {
        if (state.sel.familyId !== key) state.sel = { familyId: key, ids: new Set(), via: key.startsWith('code:') ? 'code' : 'name', code: key.startsWith('code:') ? key.slice(5) : null };
        for (const id of ids) { if (on) state.sel.ids.delete(id); else state.sel.ids.add(id); }
        drawOut();
      },
    }, h('span.kid-check', { 'aria-hidden': 'true' }, on ? '✓' : ''), h('div.kid-name', name), info);
  }

  function codeCard({ code, rows }) {
    const byChild = new Map();
    for (const r of rows) { if (!byChild.has(r.childId)) byChild.set(r.childId, []); byChild.get(r.childId).push(r); }
    const first = rows[0];
    return h('article.card.family-card.code-match',
      h('div.family-line', h('span.badge.ok', `✓ Code ${code} matches`), h('h3', `${first.lastName}`), h('span.muted', 'Pickup tag verified')),
      h('div.kid-grid', [...byChild.values()].map((rs) => outTile(`code:${code}`, rs[0].firstName,
        h('div.kid-sub', h('span.badge.room', rs[0].classroomName ?? ''), h('span.muted', ` ${rs.map((r) => r.serviceName).join(', ')}`)), rs))));
  }

  function outFamilyCard(f) {
    const key = `fam:${f.id}`;
    const kids = f.children.filter((c) => c.today?.length);
    return h('article.card.family-card',
      h('div.family-line', h('h3', f.familyName), h('span.muted', f.guardians.map((g) => [fullName(g), g.phone ? ` ${g.phone}` : ''].join('')).join(' · '))),
      h('div.kid-grid', kids.map((c) => outTile(key, c.firstName, h('div.kid-sub', h('span.muted', c.today.map((t) => t.serviceName).join(', '))),
        c.today.map((t) => ({ id: t.attendanceId, checkedOutAt: t.checkedOutAt, pickedUpBy: t.pickedUpBy }))))));
  }

  function selectedOutNames() {
    if (state.sel.via === 'code' && state.pickup) {
      return [...new Set(state.pickup.rows.filter((r) => state.sel.ids.has(r.id)).map((r) => r.firstName))];
    }
    const fam = state.families.find((f) => `fam:${f.id}` === state.sel.familyId);
    return fam ? fam.children.filter((c) => c.today?.some((t) => state.sel.ids.has(t.attendanceId))).map((c) => c.firstName) : [];
  }

  async function doCheckOut() {
    const ids = [...state.sel.ids];
    const names = selectedOutNames();
    let pickedUpBy = '';
    if (state.sel.via !== 'code') {
      const fam = state.families.find((f) => `fam:${f.id}` === state.sel.familyId);
      pickedUpBy = await whoIsPickingUp(fam, names);
      if (!pickedUpBy) return;
    }
    state.busy = true;
    drawActionBar();
    try {
      await post('/api/checkouts', { attendanceIds: ids, code: state.sel.via === 'code' ? state.sel.code : undefined, pickedUpBy });
      state.confirmation = { out: true, names, ids, via: state.sel.via, code: state.sel.code, pickedUpBy };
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

  /** Lost or no pickup tag: the volunteer confirms which adult is taking the children. */
  function whoIsPickingUp(fam, names) {
    return new Promise((resolve) => {
      let chosen = '';
      const other = h('input', { type: 'text', placeholder: 'Name of the adult', 'aria-label': 'Someone else' });
      const m = modal({
        title: 'No pickup tag — who is picking up?',
        body: h('div',
          h('p.warn', `Check the adult’s ID before releasing ${names.join(' & ')}. This pickup is recorded as “no tag”.`),
          h('div.service-choice', (fam?.guardians ?? []).map((g) => h('button.service-btn', {
            type: 'button', onclick: () => { chosen = fullName(g); m.close(); },
          }, h('span.service-btn-name', fullName(g)), g.relationship ? h('span.muted', g.relationship) : null, g.phone ? h('span.muted', g.phone) : null))),
          field('Someone else (not on the family record)', other)),
        actions: [
          { label: 'Cancel' },
          { label: 'Release to this person', primary: true, onClick: () => { if (!other.value.trim()) throw new Error('Type the adult’s name, or tap a parent above.'); chosen = `${other.value.trim()} (not on record)`; } },
        ],
        onClose: () => resolve(chosen),
      });
    });
  }

  function drawOutConfirmation() {
    const c = state.confirmation;
    clear(results, h('section.card.confirm', { role: 'status' },
      h('div.confirm-head',
        h('span.confirm-check', { 'aria-hidden': 'true' }, '✓'),
        h('div',
          h('h2', `${c.names.join(' & ')} checked out`),
          h('p.muted', c.via === 'code' ? `Pickup code ${c.code} matched` : `Released to ${c.pickedUpBy} — no pickup tag`))),
      h('div.confirm-actions',
        h('button.btn.ghost', {
          type: 'button',
          onclick: async () => {
            try {
              await post('/api/checkouts/undo', { attendanceIds: c.ids });
              toast('Checkout undone.');
              state.confirmation = null;
              refreshCounts();
              search();
            } catch (err) { showError(err); }
          },
        }, 'Undo checkout'),
        h('button.btn.primary.big.next', { type: 'button', onclick: nextFamily }, 'Next family'))));
  }

  drawMode();
  drawService();
  await refreshCounts();
  if (!state.serviceId && state.mode === 'in') chooseService(); else searchInput.focus();
  search();
  const timer = setInterval(refreshCounts, 15000);
  return () => { clearInterval(timer); clearInterval(stationTimer); document.body.classList.remove('has-action-bar'); };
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
