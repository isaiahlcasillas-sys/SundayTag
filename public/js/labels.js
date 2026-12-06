import { h, clear, modal, fmtDate, toast, showError } from './ui.js';
import { post } from './api.js';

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
    h('span.label-svc', `${label.serviceName} · ${fmtDate(label.date, { month: 'short', day: 'numeric' })}`)));
}

let pageStyle;
function setPageSize({ widthIn, heightIn }) {
  if (!pageStyle) {
    pageStyle = document.createElement('style');
    pageStyle.id = 'label-page-size';
    document.head.append(pageStyle);
  }
  pageStyle.textContent = `@page { size: ${widthIn}in ${heightIn}in; margin: 0; }`;
}

/** Print through the browser's print dialog, one label per page. */
export function printNow(labels, dims) {
  const root = document.getElementById('print-root');
  clear(root, labels.map((l) => renderLabel(l, dims)));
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
        h('p.muted', `Label size ${dims.widthIn}″ × ${dims.heightIn}″. In the print dialog choose the label printer, margins “None” and scale 100%.`),
        h('div.label-preview', labels.map((l) => h('div.label-frame', renderLabel(l, dims))))),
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
