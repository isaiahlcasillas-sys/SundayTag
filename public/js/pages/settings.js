import { get, post, put } from '../api.js';
import { h, clear, field, select, toast, showError, modal } from '../ui.js';
import { renderLabel, renderPickupTag, printNow } from '../labels.js';

const LABEL_PRESETS = [
  ['3.5', '1.125', 'Dymo 30252 address (3½ × 1⅛″)'],
  ['3.5', '1.4', 'Dymo 30321 large address (3½ × 1.4″)'],
  ['2.125', '1', 'Dymo 30336 multipurpose (2⅛ × 1″)'],
  ['2.25', '1.25', 'Dymo 30334 multipurpose (2¼ × 1¼″)'],
  ['4', '2', 'Dymo 30256 shipping / Brother 4 × 2″'],
  ['2.4', '1.1', 'Brother DK-1201 (2.4 × 1.1″)'],
  ['4', '3', 'Brother DK-1241 (4 × 3″)'],
];

export async function render(main, ctx) {
  const s = await get('/api/settings');

  // ---- general ----
  const churchName = h('input', { type: 'text', value: s.churchName });
  const tz = h('input', { type: 'text', value: s.timezone, list: 'tz-list' });
  const tzList = h('datalist#tz-list', ['America/Chicago', 'America/New_York', 'America/Denver', 'America/Los_Angeles'].map((z) => h('option', { value: z })));
  const formUrl = h('input', { type: 'url', value: s.registrationFormUrl, placeholder: 'https://forms.gle/…' });
  const sheetId = h('input', { type: 'text', value: s.googleSheetId, placeholder: 'Paste the response sheet link or ID' });
  const sheetTab = h('input', { type: 'text', value: s.googleSheetTab, placeholder: 'Form Responses 1' });

  // ---- labels ----
  const w = h('input', { type: 'number', step: '0.01', min: '1', max: '8.5', value: s.labelWidthIn });
  const hgt = h('input', { type: 'number', step: '0.01', min: '0.5', max: '11', value: s.labelHeightIn });
  const preset = select([{ value: '', label: 'Choose a common size…' }, ...LABEL_PRESETS.map(([a, b, l]) => ({ value: `${a}x${b}`, label: l }))], '', {
    onchange: () => { if (preset.value) { const [a, b] = preset.value.split('x'); w.value = a; hgt.value = b; drawPreview(); } },
  });
  const pickup = h('input', { type: 'checkbox', checked: s.pickupTags !== false });
  const rotate = h('input', { type: 'checkbox', checked: !!s.labelRotate });
  const sample = () => ({ attendanceId: 0, firstName: 'Olivia', lastName: 'Martinez', classroom: 'Preschool', serviceName: '9:00 Traditional', date: ctx.boot.today, allergyAlert: true, securityCode: pickup.checked ? 'K7M' : '' });
  // Prints with the values on screen, before saving, so admins can try settings at the printer.
  const testPrint = () => printNow([sample()], { widthIn: Number(w.value) || 3.5, heightIn: Number(hgt.value) || 1.125, rotate: rotate.checked });
  const preview = h('div.label-preview');
  const drawPreview = () => {
    const dims = { widthIn: Number(w.value) || 3.5, heightIn: Number(hgt.value) || 1.125 };
    clear(preview,
      h('div.label-frame', renderLabel(sample(), dims)),
      h('div.label-frame', renderLabel({ attendanceId: 0, firstName: 'Christopher', lastName: 'Montgomery-Hale', classroom: 'Elementary K–2', serviceName: '11:00 Modern', date: ctx.boot.today, allergyAlert: false, securityCode: pickup.checked ? 'K7M' : '' }, dims)),
      pickup.checked ? h('div.label-frame', renderPickupTag({ securityCode: 'K7M', familyName: 'Martinez', names: ['Olivia', 'Christopher'], date: ctx.boot.today }, dims)) : null);
  };
  w.addEventListener('input', drawPreview);
  pickup.addEventListener('change', drawPreview);
  hgt.addEventListener('input', drawPreview);
  drawPreview();

  const saveGeneral = async () => {
    try {
      await put('/api/settings', {
        churchName: churchName.value, timezone: tz.value.trim(), registrationFormUrl: formUrl.value.trim(),
        googleSheetId: sheetId.value.trim(), googleSheetTab: sheetTab.value.trim(),
        labelWidthIn: Number(w.value), labelHeightIn: Number(hgt.value), labelRotate: rotate.checked, pickupTags: pickup.checked,
      });
      await ctx.reloadBoot();
      toast('Settings saved.', 'success');
      render(main, ctx);
    } catch (err) {
      showError(err);
    }
  };

  const services = h('div');
  const classrooms = h('div');
  const users = h('div');

  clear(main,
    h('section.page-head', h('div', h('h1', 'Settings'), h('p.muted', 'Admins only.')), h('button.btn.primary', { type: 'button', onclick: saveGeneral }, 'Save settings')),
    h('section.card', h('h2', 'Church'),
      h('div.grid2', field('Church name', churchName), field('Time zone', h('div', tz, tzList), 'Used for the check-in date. Lake Travis is America/Chicago.')),
      field('Registration form link', formUrl, 'Shown on the check-in screen for new families.')),
    h('section.card', h('h2', 'Google Sheet (form responses)'),
      h('p', s.google.configured
        ? ['Server credentials: ', h('span.badge.ok', 'configured'), '. Share the response sheet with ', h('code', s.google.serviceAccountEmail), ' as a Viewer.']
        : ['Server credentials: ', h('span.badge.unknown', 'not configured'), '. Set ', h('code', 'GOOGLE_SERVICE_ACCOUNT_FILE'), ' on the server (see README). CSV upload works without it.']),
      h('div.grid2', field('Response sheet link or ID', sheetId), field('Tab name', sheetTab))),
    h('section.card', h('h2', 'Name tag labels'),
      h('div.grid3', field('Preset', preset), field('Width (inches)', w), field('Height (inches)', hgt)),
      h('label.check', pickup, ' Print a parent pickup tag with a matching security code (checked at pickup)'),
      h('label.check', rotate, ' Turn labels on end when printing (try this if tags print sideways, tiny, cut off or across two labels — common with a Dymo LabelWriter on a Mac)'),
      h('p.muted', 'Preview (actual size on most screens):'), preview,
      h('div.btn-row', h('button.btn', { type: 'button', onclick: testPrint }, 'Print test label')),
      h('details.printer-help',
        h('summary', 'Print station: phones and iPads print on this computer’s label printer'),
        h('ol',
          h('li', 'Plug the label printer into the church computer and make it the computer’s ', h('strong', 'default printer'), ', with the label size set in its printing preferences (Windows: Settings → Bluetooth & devices → Printers & scanners → DYMO LabelWriter 450 → Printing preferences → Advanced → Paper size 30252 Address).'),
          h('li', 'Double-click ', h('strong', 'Start Print Station (Windows).bat'), ' (or the Mac version) in the SundayTag folder, after SundayTag itself is running. It opens the ', h('a', { href: '#/print-station' }, 'Print station page'), ' in its own Chrome window that prints without showing the print window. Sign in once.'),
          h('li', 'On each phone or iPad at the desk, tap the ', h('strong', 'Tags print'), ' button next to Check in / Check out and choose ', h('strong', 'At the print station'), '. Devices pick it automatically once a print station has been running.'),
          h('li', 'Use ', h('strong', 'Print test label'), ' on the Print station page to check the label before the first Sunday.'))),
      h('details.printer-help',
        h('summary', 'Setting up a Dymo LabelWriter 450 on a Mac'),
        h('ol',
          h('li', 'Install ', h('strong', 'DYMO Connect for Desktop'), ' (macOS) from dymo.com. It includes the LabelWriter driver. Then unplug the printer and plug it back in.'),
          h('li', 'Check that it appears in ', h('strong', 'System Settings → Printers & Scanners'), '. If not, click Add Printer and choose the DYMO LabelWriter 450.'),
          h('li', 'Use ', h('strong', 'Google Chrome'), ' at the desk. Safari ignores the label size SundayTag asks for.'),
          h('li', 'Click ', h('strong', 'Print test label'), '. In Chrome’s print window: Destination ', h('strong', 'DYMO LabelWriter 450'), '; open ', h('strong', 'More settings'), ' and set Paper size to your labels (', h('strong', '30252 Address'), ' for 3½ × 1⅛″), Margins ', h('strong', 'None'), ', Scale ', h('strong', 'Default'), ', and turn off ', h('strong', 'Headers and footers'), '. Chrome remembers these for next time.'),
          h('li', 'If the tag comes out sideways, very small, cut off or spread over two labels, tick ', h('strong', 'Turn labels on end'), ' above and print a test label again. Save settings when it looks right.'),
          h('li', 'If nothing prints at all, open the printer’s queue in Printers & Scanners: a paused queue or a “label out” light (blinking blue) stops every job. Reload the labels so the first one sits at the slot.')))),
    h('div.form-foot', h('button.btn.primary', { type: 'button', onclick: saveGeneral }, 'Save settings')),
    h('section.card', h('div.section-head', h('h2', 'Services'), h('button.btn.small', { type: 'button', onclick: () => editService({}) }, '+ Add service')), services),
    h('section.card', h('div.section-head', h('h2', 'Classrooms / age groups'), h('button.btn.small', { type: 'button', onclick: () => editClassroom({}) }, '+ Add classroom')), classrooms),
    h('section.card', h('div.section-head', h('h2', 'Staff accounts'), h('button.btn.small', { type: 'button', onclick: () => editUser({}) }, '+ Add staff')), users));

  const reload = async () => { const fresh = await get('/api/settings'); s.services = fresh.services; s.classrooms = fresh.classrooms; await ctx.reloadBoot(); drawLists(); };

  function drawLists() {
    clear(services, h('table.table', h('thead', h('tr', h('th', 'Service'), h('th', 'Start'), h('th', 'Status'), h('th', ''))),
      h('tbody', s.services.map((x) => h('tr', h('td', x.name), h('td', x.startTime), h('td', x.active ? 'Active' : 'Hidden'),
        h('td', h('button.btn.small.ghost', { type: 'button', onclick: () => editService(x) }, 'Edit')))))));
    clear(classrooms, h('table.table', h('thead', h('tr', h('th', 'Classroom'), h('th', 'Ages'), h('th', 'Description'), h('th', 'Status'), h('th', ''))),
      h('tbody', s.classrooms.map((x) => h('tr', h('td', x.name), h('td', x.minAge != null ? `${x.minAge}–${x.maxAge ?? ''}` : '—'), h('td', x.description), h('td', x.active ? 'Active' : 'Hidden'),
        h('td', h('button.btn.small.ghost', { type: 'button', onclick: () => editClassroom(x) }, 'Edit')))))));
  }

  function editService(x) {
    const name = h('input', { type: 'text', value: x.name ?? '' });
    const start = h('input', { type: 'time', value: x.startTime ?? '' });
    const order = h('input', { type: 'number', value: x.sortOrder ?? 0 });
    const active = h('input', { type: 'checkbox', checked: x.active !== false });
    modal({
      title: x.id ? 'Edit service' : 'Add service',
      body: h('div.form', field('Name', name), h('div.grid2', field('Start time', start), field('Sort order', order)), h('label.check', active, ' Active (shown at check-in)')),
      actions: [{ label: 'Cancel' }, {
        label: 'Save', primary: true,
        onClick: async () => {
          const body = { name: name.value, startTime: start.value, sortOrder: Number(order.value), active: active.checked };
          if (x.id) await put(`/api/services/${x.id}`, body); else await post('/api/services', body);
          await reload();
        },
      }],
    });
  }

  function editClassroom(x) {
    const name = h('input', { type: 'text', value: x.name ?? '' });
    const desc = h('input', { type: 'text', value: x.description ?? '' });
    const min = h('input', { type: 'number', min: 0, max: 25, value: x.minAge ?? '' });
    const max = h('input', { type: 'number', min: 0, max: 25, value: x.maxAge ?? '' });
    const order = h('input', { type: 'number', value: x.sortOrder ?? 0 });
    const active = h('input', { type: 'checkbox', checked: x.active !== false });
    modal({
      title: x.id ? 'Edit classroom' : 'Add classroom',
      body: h('div.form', field('Name (printed on tags)', name), field('Description', desc),
        h('div.grid3', field('Youngest age', min), field('Oldest age', max), field('Sort order', order)),
        h('p.muted.small', 'Ages are used to suggest a classroom from a birthdate when importing or adding a child.'),
        h('label.check', active, ' Active')),
      actions: [{ label: 'Cancel' }, {
        label: 'Save', primary: true,
        onClick: async () => {
          const body = { name: name.value, description: desc.value, minAge: min.value, maxAge: max.value, sortOrder: Number(order.value), active: active.checked };
          if (x.id) await put(`/api/classrooms/${x.id}`, body); else await post('/api/classrooms', body);
          await reload();
        },
      }],
    });
  }

  async function loadUsers() {
    const { users: list } = await get('/api/users');
    clear(users, h('table.table', h('thead', h('tr', h('th', 'Name'), h('th', 'Email'), h('th', 'Role'), h('th', 'Status'), h('th', ''))),
      h('tbody', list.map((u) => h('tr', h('td', u.name), h('td', u.email), h('td', u.role === 'admin' ? 'Admin' : 'Volunteer'), h('td', u.active ? 'Active' : 'Disabled'),
        h('td', h('button.btn.small.ghost', { type: 'button', onclick: () => editUser(u) }, 'Edit')))))),
    h('p.muted.small', 'Volunteers can check in, search and edit families, import registrations, and fix today’s check-ins. Admins can also add or correct past check-ins and change settings.'));
  }

  function editUser(u) {
    const name = h('input', { type: 'text', value: u.name ?? '' });
    const email = h('input', { type: 'email', value: u.email ?? '', disabled: !!u.id });
    const role = select([{ value: 'volunteer', label: 'Volunteer' }, { value: 'admin', label: 'Admin' }], u.role ?? 'volunteer');
    const pw = h('input', { type: 'password', autocomplete: 'new-password', placeholder: u.id ? 'Leave blank to keep current password' : 'At least 10 characters' });
    const active = h('input', { type: 'checkbox', checked: u.active !== false });
    modal({
      title: u.id ? `Edit ${u.name}` : 'Add staff account',
      body: h('div.form', field('Name', name), field('Email', email), field('Role', role), field(u.id ? 'Reset password' : 'Password', pw), u.id ? h('label.check', active, ' Active') : null),
      actions: [{ label: 'Cancel' }, {
        label: 'Save', primary: true,
        onClick: async () => {
          if (u.id) await put(`/api/users/${u.id}`, { name: name.value, role: role.value, active: active.checked, password: pw.value || undefined });
          else await post('/api/users', { name: name.value, email: email.value, role: role.value, password: pw.value });
          toast('Saved.', 'success');
          loadUsers();
        },
      }],
    });
  }

  drawLists();
  loadUsers().catch(showError);
}
