import { h, clear, modal, fmtDate, toast, showError } from './ui.js';
import { get, post } from './api.js';

/**
 * One name tag. Only label-safe data: name, classroom, service/date and an allergy alert flag.
 * Phone numbers and allergy details never appear on the tag.
 */
export function renderLabel(label, { widthIn, heightIn }) {
  const name = label.firstName;
  // Scale text to the label: first name dominates, shrink long names to fit the width.
  const base = Math.min(heightIn * 0.4, widthIn * 0.16);
  const nameSize = Math.min(base, (widthIn * (label.allergyAlert ? 0.72 : 0.92) * 1.7) / Math.max(name.length, 4));
  const small = Math.max(Math.min(heightIn * 0.13, 0.2), 0.085);
  return h('div.label', {
    style: { width: `${widthIn}in`, height: `${heightIn}in`, '--small': `${small}in` },
    dataset: { attendanceId: String(label.attendanceId) },
  },
  h('div.label-main',
    h('div.label-first', { style: { fontSize: `${nameSize}in` } }, name),
    h('div.label-last', { style: { fontSize: `${small * 1.15}in` } }, label.lastName)),
  label.allergyAlert ? h('div.label-alert', { style: { fontSize: `${small}in` } }, 'ALLERGY', h('br'), 'ALERT') : null,
  h('div.label-foot', { style: { fontSize: `${small}in` } },
    h('span.label-class', label.classroom || 'Classroom not set'),
    // With a pickup code on the tag, the classroom gets the room; the service name is dropped.
    h('span.label-svc', label.securityCode ? fmtDate(label.date, { month: 'short', day: 'numeric' }) : `${label.serviceName} · ${fmtDate(label.date, { month: 'short', day: 'numeric' })}`),
    label.securityCode ? h('span.label-code', label.securityCode) : null));
}

/** Parent pickup tag: the family's code, large, to match against the children's tags at pickup. */
export function renderPickupTag(tag, { widthIn, heightIn }) {
  const small = Math.max(Math.min(heightIn * 0.13, 0.2), 0.085);
  const codeSize = Math.min(heightIn * 0.48, widthIn * 0.2);
  return h('div.label.pickup-tag', { style: { width: `${widthIn}in`, height: `${heightIn}in` }, dataset: { pickup: tag.securityCode } },
    h('div.pickup-row',
      h('div.pickup-code', { style: { fontSize: `${codeSize}in` } }, tag.securityCode),
      h('div.pickup-info', { style: { fontSize: `${small}in` } },
        h('strong', 'PARENT PICKUP TAG'),
        h('span', `${tag.familyName}: ${tag.names.join(', ')}`))),
    h('div.label-foot', { style: { fontSize: `${small * 0.9}in` } },
      h('span', 'Show this tag to pick up your child'),
      h('span.label-svc', fmtDate(tag.date, { month: 'short', day: 'numeric' }))));
}

/** One pickup tag per family code among these child labels. */
export function pickupTagsFor(labels) {
  const byCode = new Map();
  for (const l of labels) {
    if (!l.securityCode) continue;
    if (!byCode.has(l.securityCode)) byCode.set(l.securityCode, { pickup: true, securityCode: l.securityCode, familyName: l.familyName, names: [], date: l.date });
    const t = byCode.get(l.securityCode);
    if (!t.names.includes(l.firstName)) t.names.push(l.firstName);
  }
  return [...byCode.values()];
}

export const renderAny = (item, dims) => (item.pickup ? renderPickupTag(item, dims) : renderLabel(item, dims));

let pageStyle;
function setPageSize({ widthIn, heightIn, rotate }) {
  if (!pageStyle) {
    pageStyle = document.createElement('style');
    pageStyle.id = 'label-page-size';
    document.head.append(pageStyle);
  }
  // Rotated mode: the page is the label stood on end (portrait), the way Dymo's Mac driver defines its labels.
  const [pw, ph] = rotate ? [heightIn, widthIn] : [widthIn, heightIn];
  pageStyle.textContent = `@page { size: ${pw}in ${ph}in; margin: 0; }`;
}

/** One printed page: exactly the page size, clipped, so a label can never spill onto a second page. */
function printPage(item, dims) {
  const { widthIn, heightIn, rotate } = dims;
  const label = renderAny(item, dims);
  if (rotate) {
    // Turn the label a quarter turn clockwise to fill the portrait page.
    label.style.position = 'absolute';
    label.style.top = '0';
    label.style.left = '0';
    label.style.transformOrigin = 'top left';
    label.style.transform = `translateX(${heightIn}in) rotate(90deg)`;
  }
  return h('div.label-page', { style: { width: `${rotate ? heightIn : widthIn}in`, height: `${rotate ? widthIn : heightIn}in` } }, label);
}

/** Print through the browser's print dialog, one label per page. */
export function printNow(labels, dims) {
  const root = document.getElementById('print-root');
  clear(root, labels.map((l) => printPage(l, dims)));
  setPageSize(dims);
  document.body.classList.add('printing-labels');
  try {
    window.print();
  } finally {
    // Keep the labels in place until the dialog closes (print() blocks in most browsers).
    setTimeout(() => document.body.classList.remove('printing-labels'), 500);
  }
}

/**
 * Show a preview of the tags, then print and record the print against each check-in record.
 * kind: 'initial' for new check-ins, 'reprint' for tags printed again from an existing record.
 */
export function previewAndPrint(labels, dims, kind = 'initial', { title } = {}) {
  return new Promise((resolve) => {
    let printed = false;
    modal({
      title: title ?? (kind === 'reprint' ? 'Reprint name tag' : `Print ${labels.length} name tag${labels.length === 1 ? '' : 's'}`),
      wide: true,
      body: h('div',
        h('p.muted', `Label size ${dims.widthIn}″ × ${dims.heightIn}″. In the print dialog choose the label printer, the matching paper size, margins “None” and scale 100%.`),
        h('div.label-preview', labels.map((l) => h('div.label-frame', renderAny(l, dims))))),
      actions: [
        { label: kind === 'reprint' ? 'Cancel' : 'Skip printing', onClick: () => {} },
        {
          label: labels.length === 1 ? 'Print tag' : `Print ${labels.length} tags`,
          primary: true,
          onClick: async () => {
            printNow(labels, dims);
            printed = true;
            try {
              await post('/api/labels/printed', { attendanceIds: labels.map((l) => l.attendanceId), kind });
            } catch (err) {
              showError(err);
            }
            toast(kind === 'reprint' ? 'Tag sent to printer.' : 'Tags sent to printer.', 'success');
          },
        },
      ],
      onClose: () => resolve(printed),
    });
  });
}

// ---------- where this device prints: here, or at the print station ----------
const TARGET_KEY = 'sundaytag.printTarget';

/**
 * 'station' sends tags to the computer running the Print station page; 'here' prints from this device;
 * 'none' means no printer where this device is (e.g. a late check-in in the kids building): volunteers
 * write the tags by hand from the pickup code shown on screen.
 * A device that hasn't chosen uses the print station whenever one has been running in the last few hours.
 */
export function printTarget(boot) {
  const v = localStorage.getItem(TARGET_KEY);
  if (v === 'here' || v === 'station' || v === 'none') return v;
  return boot?.printStation?.recentlyActive ? 'station' : 'here';
}
export function setPrintTarget(v) { localStorage.setItem(TARGET_KEY, v); }

/**
 * Queue tags at the print station. pickup: 'with' | 'none' | 'only'.
 * Returns { job, station }; warns when the station isn't connected (the tags wait in the queue).
 */
export async function sendToStation({ attendanceIds, pickup = 'with', kind = 'initial' }) {
  const r = await post('/api/print-jobs', { attendanceIds, pickup, kind });
  if (!r.station.online) toast('The print station isn’t connected. The tags will print as soon as it’s back.', 'warn');
  return r;
}

/** Show a queued job's progress in el: waiting → printed. Stops after a minute or when el leaves the page. */
export function watchJob(jobId, el) {
  const started = Date.now();
  const show = (job, station) => {
    el.className = `job-status ${job.status}`;
    el.textContent = job.status === 'sent' ? '✓ Printed at the print station'
      : job.status === 'queued' ? (station.online ? 'Sending to the print station…' : 'Waiting for the print station to connect…')
        : job.status === 'cancelled' ? 'Print cancelled' : 'Not printed (waited too long)';
    return job.status !== 'queued';
  };
  const tick = async () => {
    if (!el.isConnected || Date.now() - started > 60_000) return;
    try {
      const { job, station } = await get(`/api/print-jobs/${jobId}`);
      if (show(job, station)) return;
    } catch { /* keep trying */ }
    setTimeout(tick, 1000);
  };
  el.textContent = 'Sending to the print station…';
  el.className = 'job-status queued';
  setTimeout(tick, 300);
}
