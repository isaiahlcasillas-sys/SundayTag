// Tiny DOM helpers. All text goes through textContent, never innerHTML.

/** h('button.btn.primary', { onclick, type: 'button' }, 'Save') */
export function h(tag, props, ...children) {
  if (props == null || typeof props !== 'object' || props instanceof Node || Array.isArray(props)) {
    children.unshift(props);
    props = {};
  }
  const [name, ...rest] = tag.split(/(?=[.#])/);
  const el = document.createElement(name || 'div');
  for (const r of rest) {
    if (r[0] === '.') el.classList.add(r.slice(1));
    else el.id = r.slice(1);
  }
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className += ` ${v}`;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

// ---------- formatting ----------
export function fmtDate(ymd, opts = { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) {
  if (!ymd) return '';
  const d = new Date(`${ymd}T12:00:00Z`);
  return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' }).format(d);
}
export const fmtShortDate = (ymd) => fmtDate(ymd, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

export function fmtTime(iso, timeZone) {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso));
}

export const fullName = (p) => `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim();

export function allergyBadge(status, details) {
  if (status === 'has') return h('span.badge.allergy', { title: details }, `Allergy: ${details}`);
  if (status === 'none') return h('span.badge.ok', 'No known allergies');
  return h('span.badge.unknown', 'Allergy info not provided');
}

// ---------- toast ----------
let toastTimer;
export function toast(msg, kind = 'info') {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('div#toast', { role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  el.className = `show ${kind}`;
  el.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, kind === 'error' ? 6000 : 3500);
}

export function showError(err) {
  toast(err?.message || String(err), 'error');
}

// ---------- modal ----------
export function modal({ title, body, actions = [], wide = false, onClose }) {
  const backdrop = h('div.modal-backdrop');
  const close = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); onClose?.(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const box = h(`div.modal${wide ? '.wide' : ''}`, { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div.modal-head', h('h2', title), h('button.icon-btn', { type: 'button', 'aria-label': 'Close', onclick: close }, '×')),
    h('div.modal-body', body),
    actions.length ? h('div.modal-actions', actions.map((a) => h(`button.btn${a.primary ? '.primary' : ''}${a.danger ? '.danger' : ''}`, {
      type: 'button',
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const keepOpen = await a.onClick?.(close);
          if (keepOpen !== true) close();
        } catch (err) {
          showError(err);
        } finally {
          btn.disabled = false;
        }
      },
    }, a.label))) : null);
  backdrop.append(box);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  box.querySelector('input, select, textarea, button.primary')?.focus();
  return { close, box };
}

export function confirmDialog(title, message, label = 'Confirm', danger = false) {
  return new Promise((resolve) => {
    let answered = false;
    modal({
      title,
      body: h('p', message),
      actions: [
        { label: 'Cancel', onClick: () => {} },
        { label, primary: !danger, danger, onClick: () => { answered = true; resolve(true); } },
      ],
      onClose: () => { if (!answered) resolve(false); },
    });
  });
}

export function field(label, input, hint) {
  return h('label.field', h('span.label', label), input, hint ? h('span.hint', hint) : null);
}

export function select(options, value, props = {}) {
  const s = h('select', props);
  for (const o of options) {
    const opt = h('option', { value: String(o.value ?? '') }, o.label);
    if (String(o.value ?? '') === String(value ?? '')) opt.selected = true;
    s.append(opt);
  }
  return s;
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function spinner(text = 'Loading…') {
  return h('div.loading', h('span.spin'), text);
}
