import { get, post, put, del } from '../api.js';
import { h, clear, field, select, toast, showError, spinner, fmtShortDate, confirmDialog } from '../ui.js';

const ALLERGY_TEXT = { unknown: 'Information not provided', none: 'No known allergies' };
const allergyText = (c) => (c.allergyStatus === 'has' ? `Allergy: ${c.allergyDetails}` : ALLERGY_TEXT[c.allergyStatus]);

export async function render(main, ctx) {
  const boot = ctx.boot;
  const isAdmin = ctx.user.role === 'admin';
  let status = await get('/api/import/status');

  const previewEl = h('div');
  const historyEl = h('div');
  const mappingEl = h('div');
  const csvInput = h('input', { type: 'file', accept: '.csv,text/csv', hidden: true, onchange: () => readCsv(csvInput, (csv) => runPreview({ csv })) });

  const sheetLine = status.sheetId
    ? h('span', 'Sheet ', h('code', status.sheetId.slice(0, 12) + '…'), ' · tab ', h('code', status.sheetTab || '(first)'))
    : h('span.warn', 'No Google Sheet connected yet', isAdmin ? [' — set it in ', h('a', { href: '#/staff/settings' }, 'Settings'), '.'] : '. Ask an admin to connect it.');

  clear(main,
    h('section.page-head', h('div', h('h1', 'Import registrations'), h('p.muted', 'Bring in new Google Form submissions, review possible matches, then save.')),
      status.registrationFormUrl ? h('a.btn', { href: status.registrationFormUrl, target: '_blank', rel: 'noopener' }, 'Open registration form ↗') : null),
    h('section.card.import-source',
      h('div',
        h('p', status.google.configured ? ['Google access: ', h('span.badge.ok', 'connected'), h('span.muted', ` as ${status.google.serviceAccountEmail}`)] : ['Google access: ', h('span.badge.unknown', 'not configured on server')]),
        h('p', sheetLine),
        h('p.muted.small', `${status.importedCount} response${status.importedCount === 1 ? '' : 's'} already processed. Processed responses are never imported twice.`)),
      h('div.btn-col',
        h('button.btn.primary.big', { type: 'button', disabled: !status.google.configured || !status.sheetId, onclick: () => runPreview({}) }, 'Check for new responses'),
        h('button.btn', { type: 'button', onclick: () => csvInput.click() }, 'Upload CSV instead…'), csvInput)),
    previewEl,
    h('section.card', h('h2', 'Import history'), historyEl),
    isAdmin ? h('section.card', h('h2', 'Field mapping'), h('p.muted', 'Match each SundayTag field to a question (column) in your form’s response sheet.'), mappingEl) : null);

  async function runPreview(body) {
    clear(previewEl, h('section.card', spinner('Reading responses…')));
    try {
      const p = await post('/api/import/preview', body);
      drawPreview(p);
    } catch (err) {
      clear(previewEl);
      showError(err);
    }
  }

  function drawPreview(p) {
    const decisions = new Map();
    const cards = p.proposals.map((prop) => proposalCard(prop, decisions, p.batchId));
    const commitBtn = h('button.btn.primary.big', {
      type: 'button',
      onclick: async () => {
        const list = [...decisions.entries()].map(([key, d]) => ({ key, action: d.action, familyId: d.familyId, acceptChanges: [...d.accept], classroomOverrides: d.classroomOverrides }));
        const todo = list.filter((d) => d.action !== 'later');
        if (!todo.length) { toast('Nothing to save — every response is set to “Decide later”.'); return; }
        commitBtn.disabled = true;
        try {
          const r = await post('/api/import/commit', { batchId: p.batchId, decisions: list });
          const n = (s) => r.results.filter((x) => x.status === s).length;
          toast(`Saved: ${n('created')} new, ${n('merged')} updated, ${n('skipped')} skipped.`, 'success');
          clear(previewEl);
          status = await get('/api/import/status');
          loadHistory();
        } catch (err) {
          showError(err);
        } finally {
          commitBtn.disabled = false;
        }
      },
    }, 'Save decisions');
    clear(previewEl, h('section.card.preview',
      h('div.section-head', h('h2', `${p.proposals.length} new response${p.proposals.length === 1 ? '' : 's'}`),
        h('span.muted', `${p.totalRows} rows in sheet · ${p.alreadyImported} already imported`)),
      p.missingColumns.length ? h('p.warn', 'These mapped columns are not in the sheet: ', p.missingColumns.join(', '), '. Check the field mapping.') : null,
      p.proposals.length ? cards : h('p.muted', 'No new responses to import.'),
      p.proposals.length ? h('div.form-foot', commitBtn) : null));
  }

  function proposalCard(prop, decisions, batchId) {
    const d = { action: prop.suggestedAction, familyId: prop.matches[0]?.familyId ?? null, accept: new Set(), classroomOverrides: {} };
    const matchesById = new Map(prop.matches.map((m) => [m.familyId, m]));
    const setDefaultAccept = () => {
      const m = matchesById.get(d.familyId);
      d.accept = new Set((m?.changes ?? []).map((c) => c.id));
    };
    if (d.action === 'merge') setDefaultAccept();
    decisions.set(prop.key, d);
    const name = `act-${prop.key.replace(/\W/g, '')}`;
    const changesEl = h('div');
    const childrenEl = h('div');

    const option = (value, label, extra, familyId) => h('label.radio.block', h('input', {
      type: 'radio', name, checked: d.action === value && (familyId == null || d.familyId === familyId),
      onchange: () => { d.action = value; if (familyId != null) { d.familyId = familyId; setDefaultAccept(); } drawChanges(); drawChildren(); },
    }), h('span', label, extra ? h('span.muted.small.block', extra) : null));

    function drawChildren() {
      // Classroom pickers matter for new children (new family, or added to an existing one).
      const m = matchesById.get(d.familyId);
      const addIdx = d.action === 'merge' ? new Set((m?.changes ?? []).filter((c) => c.type === 'add_child').map((c) => Number(c.id.split(':')[1]))) : null;
      clear(childrenEl, h('table.table.compact',
        h('thead', h('tr', h('th', 'Child'), h('th', 'Birthdate'), h('th', 'Classroom'), h('th', 'Allergies'))),
        h('tbody', prop.parsed.children.map((c, i) => {
          const editable = d.action === 'create' || (addIdx && addIdx.has(i));
          const cur = d.classroomOverrides[i] ?? c.classroomId;
          const room = editable
            ? select([{ value: '', label: 'Choose…' }, ...boot.classrooms.map((r) => ({ value: r.id, label: r.name }))], cur, {
              'aria-label': `Classroom for ${c.firstName}`,
              onchange: (e) => { d.classroomOverrides[i] = e.target.value ? Number(e.target.value) : null; },
            })
            : h('span', c.classroomName ?? '—');
          return h('tr', h('td', `${c.firstName} ${c.lastName}`), h('td', c.birthdate ? fmtShortDate(c.birthdate) : '—'),
            h('td', room, c.classroomSource === 'age' && editable ? h('span.muted.small.block', 'from age') : null),
            h('td', h(`span.badge.${c.allergyStatus === 'has' ? 'allergy' : c.allergyStatus === 'none' ? 'ok' : 'unknown'}`, allergyText(c))));
        }))));
    }

    function drawChanges() {
      if (d.action !== 'merge') { clear(changesEl); return; }
      const m = matchesById.get(d.familyId);
      if (!m) { clear(changesEl); return; }
      clear(changesEl, h('div.changes',
        h('h4', `Changes to the ${m.familyName} family`),
        m.changes.length ? h('ul.change-list', m.changes.map((c) => h(`li${c.review ? '.review' : ''}`, h('label.check',
          h('input', { type: 'checkbox', checked: d.accept.has(c.id), onchange: (e) => { if (e.target.checked) d.accept.add(c.id); else d.accept.delete(c.id); } }),
          h('span',
            c.review ? h('span.badge.review', 'Review') : null, ' ',
            h('strong', c.label),
            c.from !== undefined ? h('span.diff', ' ', h('del', String(c.from)), ' → ', h('ins', String(c.to))) : null)))))
          : h('p.muted', 'Nothing new — this response matches what is on file.'),
        h('p.muted.small', 'Unchecked changes are not applied. The response is still marked as imported.')));
    }

    drawChildren();
    drawChanges();
    return h('article.proposal',
      h('div.proposal-head', h('h3', prop.parsed.familyName), h('span.muted', `Row ${prop.rowNumber}${prop.submittedAt ? ` · submitted ${prop.submittedAt}` : ''}`)),
      h('div.grid2',
        h('div',
          h('h4', 'Parents & guardians'),
          h('ul.plain', prop.parsed.guardians.map((g) => h('li', `${g.firstName} ${g.lastName}`, g.phone ? h('span.muted', ` · ${g.phone}`) : h('span.muted', ' · no phone')))),
          h('h4', 'Children'), childrenEl,
          prop.parsed.warnings.length ? h('ul.warn-list', prop.parsed.warnings.map((w) => h('li', w))) : null,
          h('details', h('summary', 'Show the original response'), h('dl.raw', Object.entries(prop.raw).filter(([, v]) => v).map(([k, v]) => [h('dt', k), h('dd', v)])))),
        h('div',
          h('h4', prop.matches.length ? `Possible match${prop.matches.length === 1 ? '' : 'es'}` : 'No existing family looks like this one'),
          h('div.options',
            prop.matches.map((m) => option('merge', `Update the ${m.familyName} family`, m.reasons.join(' · '), m.familyId)),
            option('create', 'Create a new family'),
            option('skip', 'Skip — don’t import this response', 'It will be marked as processed.'),
            option('later', 'Decide later', 'Leave it for the next import.')),
          changesEl)));
  }

  async function loadHistory() {
    try {
      const { history } = await get('/api/import/history');
      if (!history.length) { clear(historyEl, h('p.muted', 'Nothing imported yet.')); return; }
      clear(historyEl, h('div.table-wrap', h('table.table',
        h('thead', h('tr', h('th', 'Processed'), h('th', 'Response'), h('th', 'Result'), h('th', 'By'), isAdmin ? h('th', '') : null)),
        h('tbody', history.map((r) => h('tr',
          h('td', new Date(r.processedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })),
          h('td', r.summary, h('span.muted.small.block', `${r.source === 'csv' ? 'CSV' : 'Google Sheet'} row ${r.rowNumber}${r.submittedAt ? ` · ${r.submittedAt}` : ''}`)),
          h('td', r.familyId ? h('a', { href: `#/staff/families/${r.familyId}` }, r.status) : r.status),
          h('td', r.processedBy ?? ''),
          isAdmin ? h('td', h('button.btn.small.ghost', {
            type: 'button', title: 'Allow this response to be imported again',
            onclick: async () => {
              if (!(await confirmDialog('Allow re-import?', 'This response will show up again the next time you check for new responses. Families already saved are not changed.', 'Allow re-import'))) return;
              await del(`/api/import/history/${r.id}`).catch(showError);
              loadHistory();
            },
          }, 'Re-import')) : null))))));
    } catch (err) {
      showError(err);
    }
  }

  // ---------- mapping editor ----------
  function drawMapping(headers = [], mapping = status.mapping) {
    const m = structuredClone(mapping);
    const colSelect = (obj, key, label) => {
      const opts = [{ value: '', label: '— not on form —' }, ...headers.map((x) => ({ value: x, label: x }))];
      if (obj[key] && !headers.includes(obj[key])) opts.push({ value: obj[key], label: `${obj[key]}${headers.length ? ' (not found in sheet)' : ''}` });
      return field(label, select(opts, obj[key], { onchange: (e) => { obj[key] = e.target.value; } }));
    };
    const G_FIELDS = [['firstName', 'First name'], ['lastName', 'Last name'], ['fullName', 'Full name (if one question)'], ['phone', 'Phone'], ['relationship', 'Relationship']];
    const C_FIELDS = [['firstName', 'First name'], ['lastName', 'Last name'], ['fullName', 'Full name (if one question)'], ['birthdate', 'Birthdate'], ['classroom', 'Classroom / grade'], ['allergyFlag', 'Has allergies? (yes/no)'], ['allergies', 'Allergy details']];
    const phrases = h('textarea', { rows: 2 });
    phrases.value = m.noAllergyPhrases.join(', ');
    const draw = () => clear(mappingEl,
      h('div.mapping-actions',
        h('button.btn', { type: 'button', disabled: !status.sheetId || !status.google.configured, onclick: () => loadHeaders({}) }, 'Load columns from Google Sheet'),
        h('button.btn', { type: 'button', onclick: () => { const inp = h('input', { type: 'file', accept: '.csv' }); inp.onchange = () => readCsv(inp, (csv) => loadHeaders({ csv })); inp.click(); } }, 'Load columns from CSV'),
        headers.length ? h('span.muted', `${headers.length} columns loaded`) : h('span.muted', 'Load columns to pick from a list.')),
      h('div.grid3', colSelect(m, 'responseIdColumn', 'Response ID column (usually Timestamp)'), colSelect(m.family, 'familyName', 'Family name'), colSelect(m.family, 'notes', 'Family notes')),
      h('h4', 'Parents & guardians'),
      m.guardians.map((g, i) => h('fieldset.slot', h('legend', `Guardian ${i + 1}`, h('button.link-btn', { type: 'button', onclick: () => { m.guardians.splice(i, 1); draw(); } }, 'remove')),
        h('div.grid5', G_FIELDS.map(([k, l]) => colSelect(g, k, l))))),
      h('button.btn.small', { type: 'button', onclick: () => { m.guardians.push({}); draw(); } }, '+ Guardian slot'),
      h('h4', 'Children'),
      m.children.map((c, i) => h('fieldset.slot', h('legend', `Child ${i + 1}`, h('button.link-btn', { type: 'button', onclick: () => { m.children.splice(i, 1); draw(); } }, 'remove')),
        h('div.grid4', C_FIELDS.map(([k, l]) => colSelect(c, k, l))))),
      h('button.btn.small', { type: 'button', onclick: () => { m.children.push({}); draw(); } }, '+ Child slot'),
      field('Answers that mean “No known allergies”', phrases, 'Comma-separated. A blank allergy answer is saved as “Information not provided”.'),
      h('div.form-foot',
        h('button.btn.primary', {
          type: 'button',
          onclick: async () => {
            m.noAllergyPhrases = phrases.value.split(',').map((s) => s.trim()).filter(Boolean);
            try {
              const r = await put('/api/import/mapping', m);
              status.mapping = r.mapping;
              toast('Field mapping saved.', 'success');
            } catch (err) {
              showError(err);
            }
          },
        }, 'Save mapping')));
    draw();

    async function loadHeaders(body) {
      try {
        const r = await post('/api/import/headers', body);
        const useSuggested = await confirmDialog('Columns loaded', `Found ${r.headers.length} columns. Fill in the mapping automatically from the column names? You can adjust it afterwards.`, 'Auto-fill');
        drawMapping(r.headers, useSuggested ? r.suggested : m);
      } catch (err) {
        showError(err);
      }
    }
  }

  loadHistory();
  if (isAdmin) drawMapping();
}

function readCsv(input, cb) {
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => cb(String(reader.result));
  reader.onerror = () => showError(new Error('Could not read that file.'));
  reader.readAsText(file);
  input.value = '';
}
